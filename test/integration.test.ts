import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { TTL_MS } from '../src/store.ts';
import { startService, type Service } from '../src/service.ts';
import { CF_RANGES, ipData, testConfig } from './fixtures.ts';

const run = promisify(execFile);
const hasDig = await run('dig', ['-v']).then(() => true, () => false);
const API = 'http://127.0.0.1:8787';

const dig = async (...args: string[]) => (await run('dig', ['@127.0.0.1', '-p', '5300', '+tries=1', '+time=2', ...args])).stdout;

let clockMs = Date.now();
let service: Service;

beforeAll(async () => {
  service = await startService(testConfig(), { ipData: ipData(), cloudflare: CF_RANGES, dataOk: true, now: () => clockMs });
});

afterAll(() => service?.close());

describe.skipIf(!hasDig)('service on 127.0.0.1:5300 and :8787, queried with dig', () => {
  test('dig on every hostname of a test shows up as 127.0.0.1 with the right count', async () => {
    const created = await fetch(`${API}/v1/tests?type=standard`, { method: 'POST' });
    const body = await created.json() as { id: string; hostnames: string[]; visitor: { ip: string; asn: number } };

    expect(created.status).toBe(201);
    expect(body.hostnames).toHaveLength(6);
    expect(body.visitor).toMatchObject({ ip: '127.0.0.1', asn: 64500 });

    const outputs = [];

    for (const host of body.hostnames) outputs.push(await dig(host, 'A'));

    console.log(`$ dig @127.0.0.1 -p 5300 ${body.hostnames[0]} A\n${outputs[0]}`);
    for (const out of outputs) {
      expect(out).toContain('status: NOERROR');
      expect(out).toMatch(/flags: qr aa rd;/);
      expect(out).toMatch(/IN\s+A\s+127\.0\.0\.1/);
    }

    const result = await (await fetch(`${API}/v1/tests/${body.id}`)).json() as { answered: number; total: number; resolvers: { ip: string; lookups: number; asn: number; owner: string }[] };

    console.log(`GET /v1/tests/${body.id}\n${JSON.stringify(result, null, 2)}`);
    expect(result.answered).toBe(6);
    expect(result.total).toBe(6);
    expect(result.resolvers).toEqual([expect.objectContaining({ ip: '127.0.0.1', lookups: 6, names: [1, 2, 3, 4, 5, 6], asn: 64500, owner: 'Loopback Test Network' })]);
  });

  test('dig for a name outside the zone gets REFUSED and no recursion', async () => {
    const out = await dig('example.com');

    console.log(`$ dig @127.0.0.1 -p 5300 example.com\n${out}`);
    expect(out).toContain('status: REFUSED');
    expect(out).not.toMatch(/flags:[^;]*\bra\b/);
    expect(out).toContain('ANSWER: 0');
  });

  test('the same over TCP', async () => {
    const created = await (await fetch(`${API}/v1/tests?type=standard`, { method: 'POST' })).json() as { id: string; hostnames: string[] };
    const out = await dig('+tcp', created.hostnames[0]!, 'A');

    expect(out).toContain('status: NOERROR');
    expect(await dig('+tcp', 'example.com')).toContain('status: REFUSED');

    const result = await (await fetch(`${API}/v1/tests/${created.id}`)).json() as { answered: number };

    expect(result.answered).toBe(1);
  });

  test('a test expires 10 minutes after creation, on the injected clock', async () => {
    const created = await (await fetch(`${API}/v1/tests?type=extended`, { method: 'POST' })).json() as { id: string; hostnames: string[] };

    expect(created.hostnames).toHaveLength(36);
    clockMs += TTL_MS - 1000;
    expect((await fetch(`${API}/v1/tests/${created.id}`)).status).toBe(200);
    clockMs += 1000;
    expect((await fetch(`${API}/v1/tests/${created.id}`)).status).toBe(404);
    expect(await dig(created.hostnames[0]!, 'A')).toContain('status: NXDOMAIN');
  });

  test('DELETE removes a test at once', async () => {
    const created = await (await fetch(`${API}/v1/tests?type=standard`, { method: 'POST' })).json() as { id: string };

    expect((await fetch(`${API}/v1/tests/${created.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await fetch(`${API}/v1/tests/${created.id}`)).status).toBe(404);
  });
});

describe('HTTP API', () => {
  test('/v1/me describes the caller', async () => {
    const res = await fetch(`${API}/v1/me`);

    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({ ip: '127.0.0.1', asn: 64500, owner: 'Loopback Test Network', publicResolver: null });
  });

  test('CORS only for configured origins', async () => {
    const ok = await fetch(`${API}/v1/me`, { headers: { Origin: 'http://localhost:4321' } });
    const other = await fetch(`${API}/v1/me`, { headers: { Origin: 'https://evil.example' } });

    expect(ok.headers.get('access-control-allow-origin')).toBe('http://localhost:4321');
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('rejects bad types, bodies and unknown routes', async () => {
    expect((await fetch(`${API}/v1/tests?type=huge`, { method: 'POST' })).status).toBe(400);
    expect((await fetch(`${API}/v1/tests`, { method: 'POST', body: 'x'.repeat(2000) })).status).toBe(413);
    expect((await fetch(`${API}/v1/tests/not-an-id`)).status).toBe(404);
    expect((await fetch(`${API}/nope`)).status).toBe(404);
  });

  test('limits test creation per client to 10 a minute', async () => {
    const statuses = [];

    for (let i = 0; i < 12; i++) statuses.push((await fetch(`${API}/v1/tests?type=standard`, { method: 'POST' })).status);

    const limited = await fetch(`${API}/v1/tests?type=standard`, { method: 'POST' });

    expect(statuses).toContain(429);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});
