import { isIPv4 } from 'node:net';
import { ipv6ToBigInt } from '../ip.ts';

export const TYPE = { A: 1, NS: 2, SOA: 6, AAAA: 28, ANY: 255 } as const;
const CLASS_IN = 1;
const HEADER = 12;
const MAX_QUERY = 512;
const DOT = 0x2e;

export const FLAG = { QR: 0x8000, AA: 0x0400, RD: 0x0100 } as const;

export interface Query {
  id: number;
  flags: number;
  opcode: number;
  /** Wire labels as received, case kept. */
  labels: string[];
  /** Byte offset of each label's length byte. */
  offsets: number[];
  qtype: number;
  qclass: number;
  /** Bytes from the end of the header to the end of the question. */
  questionLength: number;
}

/**
 * Reads the header and the one question straight from the bytes, before anything is allocated
 * for the rest of the message. Anything that isn't a plain query gets null and is dropped unanswered.
 * This runs on every packet, spoofed ones included, so it stays cheap.
 */
export const parseQuery = (msg: Buffer): Query | null => {
  if (msg.length < HEADER + 5 || msg.length > MAX_QUERY) return null;

  const flags = msg.readUInt16BE(2);

  if (flags & FLAG.QR) return null;
  if (msg.readUInt16BE(4) !== 1 || msg.readUInt16BE(6) !== 0 || msg.readUInt16BE(8) !== 0 || msg.readUInt16BE(10) > 1) return null;

  const labels: string[] = [];
  const offsets: number[] = [];
  let i = HEADER;

  while (true) {
    if (i >= msg.length) return null;

    const len = msg[i]!;

    if (len === 0) break;
    // No compression pointers in a question, and no dots inside a label, which would read as two labels.
    if (len > 63 || i + 1 + len > msg.length || msg.subarray(i + 1, i + 1 + len).includes(DOT)) return null;
    offsets.push(i);
    labels.push(msg.toString('latin1', i + 1, i + 1 + len));
    i += len + 1;
    if (i - HEADER > 255) return null;
  }

  if (i + 5 > msg.length) return null;

  return {
    id: msg.readUInt16BE(0),
    flags,
    opcode: (flags >> 11) & 0xf,
    labels,
    offsets,
    qtype: msg.readUInt16BE(i + 1),
    qclass: msg.readUInt16BE(i + 3),
    questionLength: i + 5 - HEADER,
  };
};

/** Lowercase dotted name, ASCII letters only, so case can't change a match. */
export const qname = (q: Query) => q.labels.map((l) => l.replace(/[A-Z]/g, (c) => c.toLowerCase())).join('.');

const nameLabels = (name: string) => name.replace(/\.$/, '').split('.').filter(Boolean);

/**
 * Encodes `name`, ending in a pointer to the question where they share a suffix of whole labels.
 * Offsets come from the wire, so a pointer always lands on a real label boundary.
 */
export const encodeName = (name: string, q: Query): Buffer => {
  const own = nameLabels(name);
  const lower = q.labels.map((l) => l.toLowerCase());
  const parts: Buffer[] = [];

  for (let i = 0; i < own.length; i++) {
    const suffix = own.slice(i).join('.').toLowerCase();
    const at = lower.findIndex((_, j) => lower.slice(j).join('.') === suffix);

    if (at >= 0) {
      const ptr = Buffer.alloc(2);

      ptr.writeUInt16BE(0xc000 | q.offsets[at]!);
      return Buffer.concat([...parts, ptr]);
    }

    const label = Buffer.from(own[i]!, 'ascii');

    parts.push(Buffer.from([label.length]), label);
  }

  return Buffer.concat([...parts, Buffer.from([0])]);
};

export interface Rr { type: number; ttl: number; rdata: Buffer }

export const aRdata = (ip: string): Buffer => Buffer.from(ip.split('.').map(Number));

export const aaaaRdata = (ip: string): Buffer => {
  const n = ipv6ToBigInt(ip)!;
  const buf = Buffer.alloc(16);

  buf.writeBigUInt64BE(n >> 64n, 0);
  buf.writeBigUInt64BE(n & 0xffffffffffffffffn, 8);

  return buf;
};

export const addressRr = (ip: string, ttl: number): Rr =>
  isIPv4(ip) ? { type: TYPE.A, ttl, rdata: aRdata(ip) } : { type: TYPE.AAAA, ttl, rdata: aaaaRdata(ip) };

export const soaRdata = (soa: { mname: string; rname: string; serial: number; refresh: number; retry: number; expire: number; minimum: number }, q: Query): Buffer => {
  const nums = Buffer.alloc(20);

  [soa.serial, soa.refresh, soa.retry, soa.expire, soa.minimum].forEach((v, i) => nums.writeUInt32BE(v >>> 0, i * 4));

  return Buffer.concat([encodeName(soa.mname, q), encodeName(soa.rname, q), nums]);
};

/**
 * Our header, the query's question bytes copied as received (so a resolver's DNS 0x20 case pattern
 * comes back exactly), then answers whose owner is a pointer to the question name.
 */
export const buildResponse = (msg: Buffer, q: Query, flags: number, answers: Rr[] = []): Buffer => {
  const header = Buffer.alloc(HEADER);

  header.writeUInt16BE(q.id, 0);
  header.writeUInt16BE(flags, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);

  const rrs = answers.map((rr) => {
    const fixed = Buffer.alloc(12);

    fixed.writeUInt16BE(0xc000 | HEADER, 0);
    fixed.writeUInt16BE(rr.type, 2);
    fixed.writeUInt16BE(CLASS_IN, 4);
    fixed.writeUInt32BE(rr.ttl, 6);
    fixed.writeUInt16BE(rr.rdata.length, 10);

    return Buffer.concat([fixed, rr.rdata]);
  });

  return Buffer.concat([header, msg.subarray(HEADER, HEADER + q.questionLength), ...rrs]);
};

/** A plain SOA query, as the health check sends it. */
export const soaQuery = (name: string, id: number): Buffer => {
  const header = Buffer.alloc(HEADER);
  const tail = Buffer.alloc(5);

  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(1, 4);
  tail.writeUInt16BE(TYPE.SOA, 1);
  tail.writeUInt16BE(CLASS_IN, 3);

  return Buffer.concat([header, ...nameLabels(name).flatMap((l) => [Buffer.from([l.length]), Buffer.from(l, 'ascii')]), tail]);
};

/** True when `res` is an authoritative NOERROR reply to `query` whose first answer is an SOA record. */
export const isSoaAnswer = (query: Buffer, res: Buffer): boolean => {
  const q = parseQuery(query);

  if (!q || res.length < HEADER + q.questionLength) return false;

  const flags = res.readUInt16BE(2);
  const end = HEADER + q.questionLength;

  if (res.readUInt16BE(0) !== q.id || !(flags & FLAG.QR) || !(flags & FLAG.AA) || (flags & 0xf) !== 0 || res.readUInt16BE(6) < 1) return false;
  if (!res.subarray(HEADER, end).equals(query.subarray(HEADER, end))) return false;

  let i = end;

  while (i < res.length) {
    const len = res[i]!;

    if (len === 0 || (len & 0xc0) === 0xc0) {
      i += len === 0 ? 1 : 2;
      break;
    }
    i += len + 1;
  }

  return i + 10 <= res.length && res.readUInt16BE(i) === TYPE.SOA && res.readUInt16BE(i + 2) === CLASS_IN && i + 10 + res.readUInt16BE(i + 8) <= res.length;
};
