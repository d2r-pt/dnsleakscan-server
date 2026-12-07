import { Reader, type CityResponse } from 'mmdb-lib';
import { normalizeIp } from '../ip.ts';

export interface GeoInfo { country: string | null; countryCode: string | null; region: string | null; city: string | null }

export interface Geo { lookup(ip: string): GeoInfo | null }

/** DB-IP Lite City in MMDB format. Also reads DB-IP Lite Country, which simply has no city. */
export class MmdbGeo implements Geo {
  readonly #reader: Reader<CityResponse>;

  constructor(db: Buffer) {
    this.#reader = new Reader<CityResponse>(db);
  }

  /** The raw record, throwing on a damaged database where lookup() would answer null. */
  probe = (ip: string): CityResponse | null => this.#reader.get(normalizeIp(ip));

  lookup(ip: string): GeoInfo | null {
    let rec: CityResponse | null;

    try {
      rec = this.probe(ip);
    } catch {
      return null;
    }

    if (!rec) return null;

    return {
      country: rec.country?.names?.en ?? null,
      countryCode: rec.country?.iso_code ?? null,
      region: rec.subdivisions?.[0]?.names?.en ?? null,
      city: rec.city?.names?.en ?? null,
    };
  }
}
