import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.ts';
import { AsnDb } from './ipdata/asn.ts';
import { MmdbGeo } from './ipdata/geo.ts';
import { CidrList, createIpData, dataLoaded } from './ipdata/index.ts';
import { startService } from './service.ts';

const cfg = loadConfig();
const file = (name: string) => readFileSync(join(cfg.dataDir, name));
const asn = await AsnDb.fromGzipFile(join(cfg.dataDir, 'ip2asn-combined.tsv.gz'));
const geo = new MmdbGeo(file('dbip-lite.mmdb'));
const cloudflare = new CidrList(`${file('cloudflare-ips-v4.txt')}\n${file('cloudflare-ips-v6.txt')}`);

if (cfg.trustProxy === 'cloudflare-ranges' && cloudflare.size === 0) throw new Error('No Cloudflare ranges loaded');

const service = await startService(cfg, { ipData: createIpData(asn, geo), cloudflare, dataOk: dataLoaded(asn, geo) });

// Never log client or resolver addresses here. The privacy page promises they stay in memory.
console.log(`leaktest up: zone ${cfg.zone}, DNS port ${cfg.dnsPort}, API ${cfg.apiHost}:${service.apiPort}, ${asn.ranges} ASN ranges, ${cloudflare.size} Cloudflare ranges`);

const stop = () => {
  service.close().then(() => process.exit(0), () => process.exit(1));
};

process.on('SIGTERM', stop);
process.on('SIGINT', stop);
