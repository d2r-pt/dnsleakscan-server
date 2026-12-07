import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { ipv4ToInt, ipv6ToBigInt, parseIp } from '../ip.ts';

export interface AsnInfo { asn: number; owner: string }

/**
 * iptoasn.com descriptions are a handle then a name, as in "CLOUDFLARENET - Cloudflare, Inc.".
 * Some have no separator ("ADGUARD AdGuard Software Limited"), so the leading handle goes too.
 */
export const ownerName = (description: string): string => {
  const dash = description.indexOf(' - ');

  if (dash > 0) return description.slice(dash + 3).trim();

  const words = description.trim().split(/\s+/);

  return words.length > 1 ? words.slice(1).join(' ') : description.trim();
};

/** Ranges in parallel typed arrays. Tuples per range cost about 100 MB more at this size. */
interface Tables {
  v4Start: Uint32Array; v4End: Uint32Array; v4Info: Uint32Array;
  /** IPv6 as high and low 64-bit halves. */
  v6StartHi: BigUint64Array; v6StartLo: BigUint64Array; v6EndHi: BigUint64Array; v6EndLo: BigUint64Array; v6Info: Uint32Array;
}

const MASK64 = 0xffffffffffffffffn;

/** Index of the last range starting at or before the key, given a comparator against range i. */
const lastStartAtOrBefore = (length: number, startCmp: (i: number) => number): number => {
  let lo = 0;
  let hi = length - 1;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;

    if (startCmp(mid) <= 0) lo = mid + 1;
    else hi = mid - 1;
  }

  return hi;
};

const cmp128 = (aHi: bigint, aLo: bigint, bHi: bigint, bLo: bigint) => (aHi < bHi ? -1 : aHi > bHi ? 1 : aLo < bLo ? -1 : aLo > bLo ? 1 : 0);

/** Row order by start address. The iptoasn file is already sorted, so this is usually the identity. */
const order = (n: number, before: (i: number, j: number) => number): Uint32Array => {
  const idx = Uint32Array.from({ length: n }, (_, i) => i);

  for (let i = 1; i < n; i++) {
    if (before(i - 1, i) > 0) return idx.sort((a, b) => before(a, b));
  }

  return idx;
};

class Builder {
  readonly infos: AsnInfo[] = [];
  readonly #byKey = new Map<string, number>();
  readonly v4: number[] = [];
  readonly v6: bigint[] = [];
  readonly v4Info: number[] = [];
  readonly v6Info: number[] = [];

  /** One `ip2asn-combined.tsv` row: range start, range end, AS number, country, description. AS 0 is "Not routed" and skipped. */
  add(line: string) {
    const [start, end, asnText, , description = ''] = line.split('\t');
    const asn = Number(asnText);

    if (!start || !end || !asn) return;

    const key = `${asn}\t${description}`;
    let idx = this.#byKey.get(key);

    if (idx === undefined) {
      idx = this.infos.push({ asn, owner: ownerName(description) }) - 1;
      this.#byKey.set(key, idx);
    }

    const s4 = ipv4ToInt(start);
    const e4 = ipv4ToInt(end);

    if (s4 !== null && e4 !== null) {
      this.v4.push(s4, e4);
      this.v4Info.push(idx);
      return;
    }

    const s6 = ipv6ToBigInt(start);
    const e6 = ipv6ToBigInt(end);

    if (s6 !== null && e6 !== null) {
      this.v6.push(s6, e6);
      this.v6Info.push(idx);
    }
  }

  build(): Tables {
    const n4 = this.v4Info.length;
    const n6 = this.v6Info.length;
    const o4 = order(n4, (i, j) => this.v4[i * 2]! - this.v4[j * 2]!);
    const o6 = order(n6, (i, j) => { const a = this.v6[i * 2]!; const b = this.v6[j * 2]!; return a < b ? -1 : a > b ? 1 : 0; });
    const t: Tables = {
      v4Start: new Uint32Array(n4), v4End: new Uint32Array(n4), v4Info: new Uint32Array(n4),
      v6StartHi: new BigUint64Array(n6), v6StartLo: new BigUint64Array(n6), v6EndHi: new BigUint64Array(n6), v6EndLo: new BigUint64Array(n6), v6Info: new Uint32Array(n6),
    };

    o4.forEach((src, i) => {
      t.v4Start[i] = this.v4[src * 2]!;
      t.v4End[i] = this.v4[src * 2 + 1]!;
      t.v4Info[i] = this.v4Info[src]!;
    });
    o6.forEach((src, i) => {
      const s = this.v6[src * 2]!;
      const e = this.v6[src * 2 + 1]!;

      t.v6StartHi[i] = s >> 64n;
      t.v6StartLo[i] = s & MASK64;
      t.v6EndHi[i] = e >> 64n;
      t.v6EndLo[i] = e & MASK64;
      t.v6Info[i] = this.v6Info[src]!;
    });

    return t;
  }
}

export class AsnDb {
  readonly #t: Tables;
  readonly #infos: AsnInfo[];

  private constructor(b: Builder) {
    this.#infos = b.infos;
    this.#t = b.build();
  }

  static fromText(tsv: string): AsnDb {
    const b = new Builder();

    for (const line of tsv.split('\n')) b.add(line);

    return new AsnDb(b);
  }

  /** Streams the gzipped file line by line. Reading it whole as one string tripled peak memory. */
  static async fromGzipFile(path: string): Promise<AsnDb> {
    const b = new Builder();
    const lines = createInterface({ input: createReadStream(path).pipe(createGunzip()), crlfDelay: Infinity });

    for await (const line of lines) b.add(line);

    return new AsnDb(b);
  }

  get ranges() { return this.#t.v4Start.length + this.#t.v6Info.length; }

  lookup(raw: string): AsnInfo | null {
    const ip = parseIp(raw);

    if (!ip) return null;

    const t = this.#t;

    if (ip.v === 4) {
      const i = lastStartAtOrBefore(t.v4Start.length, (k) => t.v4Start[k]! - ip.n);

      return i >= 0 && ip.n <= t.v4End[i]! ? this.#infos[t.v4Info[i]!]! : null;
    }

    const hi = ip.n >> 64n;
    const lo = ip.n & MASK64;
    const i = lastStartAtOrBefore(t.v6Info.length, (k) => cmp128(t.v6StartHi[k]!, t.v6StartLo[k]!, hi, lo));

    return i >= 0 && cmp128(hi, lo, t.v6EndHi[i]!, t.v6EndLo[i]!) <= 0 ? this.#infos[t.v6Info[i]!]! : null;
  }
}
