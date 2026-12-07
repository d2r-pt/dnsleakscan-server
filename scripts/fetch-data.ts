/**
 * Downloads the offline IP data into data/ (git-ignored). Each file is checked, then moved into
 * place with a rename, so a running service never reads a half-written file.
 * Run by hand or from the monthly refresh, then restart the service.
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { AsnDb } from '../src/ipdata/asn.ts';
import { MmdbGeo } from '../src/ipdata/geo.ts';
import { CidrList } from '../src/ipdata/index.ts';

const dir = process.env.DATA_DIR ?? new URL('../data/', import.meta.url).pathname;
/** City shows the visitor's city. Country is about 125 MB smaller in memory and shows the country only. */
const edition = process.env.DBIP_EDITION ?? 'city';

if (edition !== 'city' && edition !== 'country') throw new Error('DBIP_EDITION must be city or country');
const month = (offset: number) => {
  const d = new Date();

  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - offset);

  return d.toISOString().slice(0, 7);
};

const get = async (url: string): Promise<Buffer> => {
  const res = await fetch(url, { headers: { 'User-Agent': 'leaktest-data-fetch' } });

  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);

  return Buffer.from(await res.arrayBuffer());
};

const put = (name: string, data: Buffer) => {
  const tmp = join(dir, `.${name}.tmp`);

  writeFileSync(tmp, data);
  renameSync(tmp, join(dir, name));
  console.log(`${name}: ${(data.length / 1e6).toFixed(1)} MB`);
};

/** DB-IP publishes during the first days of the month, so fall back to last month's file. */
const dbip = async (): Promise<{ data: Buffer; release: string }> => {
  for (const release of [month(0), month(1)]) {
    try {
      return { data: gunzipSync(await get(`https://download.db-ip.com/free/dbip-${edition}-lite-${release}.mmdb.gz`)), release };
    } catch (err) {
      console.warn(`DB-IP ${release} not available: ${(err as Error).message}`);
    }
  }

  throw new Error(`No DB-IP ${edition} Lite release found`);
};

mkdirSync(dir, { recursive: true });

const asnGz = await get('https://iptoasn.com/data/ip2asn-combined.tsv.gz');
const asn = AsnDb.fromText(gunzipSync(asnGz).toString('utf8'));

if (asn.ranges < 100_000 || !asn.lookup('1.1.1.1')) throw new Error(`iptoasn data looks wrong: ${asn.ranges} ranges`);

const geo = await dbip();

if (!new MmdbGeo(geo.data).lookup('8.8.8.8')?.country) throw new Error('DB-IP data looks wrong');

const cfText = await Promise.all(['https://www.cloudflare.com/ips-v4/', 'https://www.cloudflare.com/ips-v6/'].map(async (u) => (await get(u)).toString('utf8')));

if (cfText.some((t) => new CidrList(t).size === 0)) throw new Error('Cloudflare range lists are empty');

put('ip2asn-combined.tsv.gz', asnGz);
put('dbip-lite.mmdb', geo.data);
put('cloudflare-ips-v4.txt', Buffer.from(cfText[0]!));
put('cloudflare-ips-v6.txt', Buffer.from(cfText[1]!));
put('SOURCES.txt', Buffer.from([
  `Fetched ${new Date().toISOString()}`,
  'ip2asn-combined.tsv.gz: https://iptoasn.com/ , Public Domain Dedication and License (PDDL v1.0).',
  `dbip-lite.mmdb: DB-IP IP to ${edition === 'city' ? 'City' : 'Country'} Lite ${geo.release}, https://db-ip.com/ , Creative Commons Attribution 4.0. Pages that show results must link to https://db-ip.com ("IP Geolocation by DB-IP").`,
  'cloudflare-ips-v4.txt, cloudflare-ips-v6.txt: https://www.cloudflare.com/ips/',
  '',
].join('\n')));
