import { connect, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { DnsLimits } from '../src/dns/limits.ts';
import { startDns, type DnsServer } from '../src/dns/server.ts';
import { TestStore } from '../src/store.ts';
import { decode, query, zoneConfig } from './fixtures.ts';

const PORT = 5301;
let dns: DnsServer;

beforeAll(async () => {
  dns = await startDns({
    hosts: ['127.0.0.1'],
    port: PORT,
    zone: zoneConfig(),
    store: new TestStore(),
    limits: new DnsLimits(),
    tcp: { perSource: 2, total: 3, idleMs: 300, lifetimeMs: 600, drainMs: 200 },
  });
});

afterAll(() => dns?.close());

const open = (host = '127.0.0.1', port = PORT) => new Promise<Socket>((resolve, reject) => {
  const s = connect(port, host, () => resolve(s));

  s.on('error', reject);
});

/** Milliseconds until the server closes the socket. */
const closedAfter = (s: Socket) => {
  const start = Date.now();

  return new Promise<number>((resolve) => s.on('close', () => resolve(Date.now() - start)));
};

const framed = (msg: Buffer) => {
  const out = Buffer.alloc(msg.length + 2);

  out.writeUInt16BE(msg.length, 0);
  msg.copy(out, 2);

  return out;
};

describe('TCP listener', () => {
  test('answers one framed query, then closes', async () => {
    const s = await open();
    const data = new Promise<Buffer>((resolve) => s.on('data', resolve));

    s.write(framed(query('example.com')));

    const res = await data;

    expect(decode(res.subarray(2)).rcode).toBe('REFUSED');
    await closedAfter(s);
  });

  test('a client dripping one byte at a time is closed at the lifetime limit', async () => {
    const s = await open();
    const closed = closedAfter(s);
    const msg = framed(query('example.com'));
    let i = 0;
    const drip = setInterval(() => { if (!s.destroyed && i < msg.length) s.write(msg.subarray(i, ++i)); }, 100);
    const ms = await closed;

    clearInterval(drip);
    expect(ms).toBeLessThan(1000);
  });

  test('an oversized length prefix closes the socket at once', async () => {
    const s = await open();
    const closed = closedAfter(s);

    s.write(Buffer.from([0xff, 0xff, 0, 0]));
    expect(await closed).toBeLessThan(200);
  });

  test('connections past the per-source cap are destroyed at once', async () => {
    const a = await open();
    const b = await open();
    const c = await open();

    expect(await closedAfter(c)).toBeLessThan(200);
    a.destroy();
    b.destroy();
  });
});

describe('TCP caps across listeners', () => {
  test('the total holds for the whole service, not per listener', async () => {
    const both = await startDns({
      hosts: ['127.0.0.1', '::1'],
      port: 5302,
      zone: zoneConfig(),
      store: new TestStore(),
      limits: new DnsLimits(),
      tcp: { perSource: 2, total: 3, idleMs: 2_000, lifetimeMs: 3_000, drainMs: 200 },
    });
    const kept = [await open('127.0.0.1', 5302), await open('127.0.0.1', 5302), await open('::1', 5302)];
    const extra = await open('::1', 5302);

    expect(await closedAfter(extra)).toBeLessThan(200);
    expect(both.tcpConnections()).toBe(3);
    kept.forEach((s) => s.destroy());
    await both.close();
  });
});
