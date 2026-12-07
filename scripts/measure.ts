/**
 * Memory and responsiveness at the worst case: real data loaded and the store full of extended
 * tests, each at its resolver and lookup caps. Run on the target server before setting the
 * container memory limit. Uses high ports and fake resolver addresses, never real traffic.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { loadConfig } from '../src/config.ts';
import { AsnDb } from '../src/ipdata/asn.ts';
import { MmdbGeo } from '../src/ipdata/geo.ts';
import { CidrList, createIpData, dataLoaded } from '../src/ipdata/index.ts';
import { startService } from '../src/service.ts';
import { MAX_LIVE, MAX_RESOLVERS } from '../src/store.ts';

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(0)} MB`;
const mem = (label: string) => {
  const m = process.memoryUsage();

  console.log(`${label}: rss ${mb(m.rss)}, heap used ${mb(m.heapUsed)}, external ${mb(m.external)}`);
};

mem('start');

const cfg = loadConfig({ ...process.env, DNS_PORT: '5310', API_PORT: '8797', DNS_HOST: '127.0.0.1', ANSWER_V4: '127.0.0.1', TRUST_PROXY: 'none' });
const file = (name: string) => readFileSync(join(cfg.dataDir, name));
const t0 = performance.now();
const asn = await AsnDb.fromGzipFile(join(cfg.dataDir, 'ip2asn-combined.tsv.gz'));
const geo = new MmdbGeo(file('dbip-lite.mmdb'));
const cloudflare = new CidrList(`${file('cloudflare-ips-v4.txt')}\n${file('cloudflare-ips-v6.txt')}`);

console.log(`data loaded in ${((performance.now() - t0) / 1000).toFixed(1)} s: ${asn.ranges} ASN ranges, ${cloudflare.size} Cloudflare ranges`);
globalThis.gc?.();
mem('data loaded');

const ipData = createIpData(asn, geo);

for (const ip of ['1.1.1.1', '8.8.8.8', '9.9.9.9', '208.67.222.222', '94.140.14.14', '45.90.28.0', '2606:4700:4700::1111', '81.2.69.142']) {
  const d = ipData.describe(ip);

  console.log(`  ${ip}: AS${d.asn} ${d.owner} | ${d.city ?? '-'}, ${d.country ?? '-'} | public: ${d.publicResolver ?? 'no'}`);
}

const service = await startService(cfg, { ipData, cloudflare, dataOk: dataLoaded(asn, geo) });
const eld = monitorEventLoopDelay({ resolution: 10 });

eld.enable();

const t1 = performance.now();
let last = '';

for (let i = 0; i < MAX_LIVE; i++) {
  const test = service.store.create('extended', `198.51.${(i >> 8) & 255}.${i & 255}`)!;

  for (let r = 0; r < MAX_RESOLVERS; r++) for (let n = 1; n <= 4; n++) service.store.record(test.id, ((r * 4 + n) % 36) + 1, `100.64.${r}.${i & 255}`);
  for (let k = 0; k < 16; k++) service.store.record(test.id, 1, '100.64.0.0');
  last = test.id;
}

console.log(`filled ${service.store.size} tests in ${((performance.now() - t1) / 1000).toFixed(1)} s`);
globalThis.gc?.();
mem('store full');

const t2 = performance.now();
const res = await fetch(`http://127.0.0.1:${service.apiPort}/v1/tests/${last}`);
const body = await res.text();

console.log(`GET full test: ${res.status}, ${body.length} bytes, ${(performance.now() - t2).toFixed(1)} ms`);
eld.disable();
console.log(`event loop delay during fill: p50 ${(eld.percentile(50) / 1e6).toFixed(1)} ms, p99 ${(eld.percentile(99) / 1e6).toFixed(1)} ms, max ${(eld.max / 1e6).toFixed(1)} ms`);
await service.close();
