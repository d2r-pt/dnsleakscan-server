import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { DnsLimits } from '../src/dns/limits.ts';
import { startDns } from '../src/dns/server.ts';
import { dnsAnswers } from '../src/health.ts';
import { AsnDb } from '../src/ipdata/asn.ts';
import { dataLoaded } from '../src/ipdata/index.ts';
import { startService, type Service } from '../src/service.ts';
import { MAX_LIVE, TTL_MS, TestStore } from '../src/store.ts';
import { ASN_TSV, CF_RANGES, ZONE, ipData, testConfig, zoneConfig } from './fixtures.ts';

const get = async (svc: Service, path: string) => {
  const res = await fetch(`http://127.0.0.1:${svc.apiPort}${path}`);

  return { status: res.status, type: res.headers.get('content-type'), cache: res.headers.get('cache-control'), body: await res.json() as unknown };
};

const start = (dnsPort: number, deps: { dataOk?: boolean; now?: () => number; dnsProbe?: () => Promise<boolean> } = {}) =>
  startService(testConfig({ dnsPort, apiPort: 0 }), { ipData: ipData(), cloudflare: CF_RANGES, dataOk: true, ...deps });

describe('DNS self-check', () => {
  test('passes against a running server, fails on the wrong zone and on a port nobody listens on', async () => {
    const dns = await startDns({ hosts: ['127.0.0.1'], port: 5303, zone: zoneConfig(), store: new TestStore(), limits: new DnsLimits() });

    try {
      expect(await dnsAnswers(['127.0.0.1'], 5303, ZONE)).toBe(true);
      expect(await dnsAnswers(['0.0.0.0'], 5303, ZONE)).toBe(true);
      expect(await dnsAnswers(['127.0.0.1'], 5303, 'example.com')).toBe(false);
    } finally {
      await dns.close();
    }
    expect(await dnsAnswers(['127.0.0.1'], 5303, ZONE)).toBe(false);
  });
});

describe('data check', () => {
  test('fails on an empty ASN table or a geo database that throws', () => {
    const ok = { probe: () => ({}) };
    const missing = { probe: () => null };
    const broken = { probe: () => { throw new Error('bad tree'); } };

    expect(dataLoaded(AsnDb.fromText(ASN_TSV), ok)).toBe(true);
    expect(dataLoaded(AsnDb.fromText(''), ok)).toBe(false);
    expect(dataLoaded(AsnDb.fromText(ASN_TSV), broken)).toBe(false);
    expect(dataLoaded(AsnDb.fromText(ASN_TSV), missing)).toBe(false);
  });
});

describe('capacity', () => {
  test('counts only live tests', () => {
    let t = 1_000_000;
    const store = new TestStore(() => t, 2);

    store.create('standard', 'a');
    store.create('standard', 'b');
    expect(store.hasCapacity()).toBe(false);
    t += TTL_MS;
    expect(store.hasCapacity()).toBe(true);
    expect(store.size).toBe(0);
  });
});

describe('/healthz and /readyz on a real service', () => {
  let clockMs = Date.now();
  let svc: Service;

  beforeAll(async () => {
    svc = await start(5304, { now: () => clockMs });
    await svc.health.checkDns();
  });

  afterAll(() => svc?.close());

  test('both pass while DNS answers, as JSON and never cached', async () => {
    const live = await get(svc, '/healthz');
    const ready = await get(svc, '/readyz');

    expect(live).toEqual({ status: 200, type: 'application/json', cache: 'no-store', body: { status: 'pass' } });
    expect(ready).toEqual({ status: 200, type: 'application/json', cache: 'no-store', body: { status: 'pass', checks: { dns: 'pass', data: 'pass', capacity: 'pass' } } });
  });

  test('robots.txt keeps crawlers out of the API', async () => {
    const res = await fetch(`http://127.0.0.1:${svc.apiPort}/robots.txt`);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('User-agent: *\nDisallow: /\n');
  });

  test('readyz fails capacity while the store is full, and recovers once those tests expire', async () => {
    for (let i = 0; i < MAX_LIVE; i++) svc.store.create('standard', '198.51.100.1');

    expect(await get(svc, '/readyz')).toMatchObject({ status: 503, body: { status: 'fail', checks: { dns: 'pass', data: 'pass', capacity: 'fail' } } });
    clockMs += TTL_MS;
    expect(await get(svc, '/readyz')).toMatchObject({ status: 200, body: { checks: { capacity: 'pass' } } });
  });

  test('a closed listener fails both', async () => {
    await svc.dns.close();

    expect(await get(svc, '/healthz')).toMatchObject({ status: 503, body: { status: 'fail' } });
    expect(await get(svc, '/readyz')).toMatchObject({ status: 503, body: { status: 'fail', checks: { dns: 'fail', data: 'pass', capacity: 'pass' } } });
  });
});

describe('/readyz with failing checks', () => {
  test('data fail', async () => {
    const svc = await start(5305, { dataOk: false });

    try {
      await svc.health.checkDns();
      expect(await get(svc, '/readyz')).toEqual(expect.objectContaining({ status: 503, body: { status: 'fail', checks: { dns: 'pass', data: 'fail', capacity: 'pass' } } }));
      expect((await get(svc, '/healthz')).status).toBe(200);
    } finally {
      await svc.close();
    }
  });

  test('dns fails before the first self-check completes, and when the self-check fails', async () => {
    let release = (_ok: boolean) => {};
    const first = new Promise<boolean>((r) => { release = r; });
    const svc = await start(5306, { dnsProbe: () => first });

    try {
      expect(await get(svc, '/readyz')).toMatchObject({ status: 503, body: { status: 'fail', checks: { dns: 'fail', data: 'pass', capacity: 'pass' } } });
      release(false);
      await svc.health.checkDns();
      expect(await get(svc, '/readyz')).toMatchObject({ status: 503, body: { checks: { dns: 'fail' } } });
      expect((await get(svc, '/healthz')).status).toBe(200);
    } finally {
      await svc.close();
    }
  });
});
