import { cidrContains, parseCidr, parseIp, type Cidr } from '../ip.ts';
import type { AsnDb } from './asn.ts';
import type { Geo } from './geo.ts';
import { PUBLIC_RESOLVERS } from './public-resolvers.ts';

export interface IpDescription {
  ip: string;
  asn: number | null;
  owner: string | null;
  country: string | null;
  countryCode: string | null;
  region: string | null;
  city: string | null;
  publicResolver: string | null;
}

export interface IpData { describe(ip: string): IpDescription }

export const createIpData = (asn: AsnDb, geo: Geo): IpData => ({
  describe(ip) {
    const a = asn.lookup(ip);
    const g = geo.lookup(ip);

    return {
      ip,
      asn: a?.asn ?? null,
      owner: a?.owner ?? null,
      country: g?.country ?? null,
      countryCode: g?.countryCode ?? null,
      region: g?.region ?? null,
      city: g?.city ?? null,
      publicResolver: a ? PUBLIC_RESOLVERS.get(a.asn) ?? null : null,
    };
  },
});

/** For /readyz. Any record will do, the point is that both tables loaded and cover a well-known address. */
export const dataLoaded = (asn: AsnDb, geo: { probe(ip: string): unknown }): boolean => {
  if (asn.ranges === 0) return false;

  try {
    return geo.probe('1.1.1.1') != null;
  } catch {
    return false;
  }
};

export class CidrList {
  readonly #cidrs: Cidr[];

  /** One CIDR per line, as in https://www.cloudflare.com/ips-v4/. Blank lines and junk are skipped. */
  constructor(text: string) {
    this.#cidrs = text.split(/\s+/).map(parseCidr).filter((c): c is Cidr => c !== null);
  }

  get size() { return this.#cidrs.length; }

  contains(raw: string): boolean {
    const ip = parseIp(raw);

    return ip !== null && this.#cidrs.some((c) => cidrContains(c, ip));
  }
}
