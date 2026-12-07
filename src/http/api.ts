import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import type { Health } from '../health.ts';
import type { CidrList, IpData } from '../ipdata/index.ts';
import { isLoopback, normalizeIp, rateKey } from '../ip.ts';
import { KeyedBuckets } from '../ratelimit.ts';
import type { TestRecord, TestStore, TestType } from '../store.ts';

export type TrustProxy = 'cloudflare-ranges' | 'loopback' | 'none';

export interface ApiOptions {
  zone: string;
  store: TestStore;
  ipData: IpData;
  allowedOrigins: string[];
  trustProxy: TrustProxy;
  cloudflare: CidrList;
  health: Health;
  now?: () => number;
}

const ID_PATH = /^\/v1\/tests\/([a-z2-7]{20})$/;

/**
 * `CF-Connecting-IP` is believed only from a peer that can only be Cloudflare: one of its published
 * ranges, or cloudflared on loopback when the API sits behind a tunnel. Anything else could forge it.
 */
export const clientIp = (peer: string, header: string | string[] | undefined, trust: TrustProxy, cloudflare: CidrList): string => {
  const ip = normalizeIp(peer);
  const forwarded = typeof header === 'string' ? header.trim() : '';
  const trusted = (trust === 'cloudflare-ranges' && cloudflare.contains(ip)) || (trust === 'loopback' && isLoopback(ip));

  return trusted && isIP(forwarded) ? normalizeIp(forwarded) : ip;
};

const testJson = (test: TestRecord, ipData: IpData) => ({
  id: test.id,
  type: test.type,
  total: test.total,
  answered: test.seen.size,
  truncated: test.truncated,
  expiresAt: new Date(test.expiresAt).toISOString(),
  visitor: ipData.describe(test.visitorIp),
  resolvers: [...test.resolvers].map(([ip, names]) => ({ ...ipData.describe(ip), lookups: names.size, names: [...names].sort((a, b) => a - b) })),
});

export const createApi = (opts: ApiOptions): Server => {
  const { zone, store, ipData, allowedOrigins, trustProxy, cloudflare, health, now = Date.now } = opts;
  const limits = {
    create: new KeyedBuckets(10 / 60, 10, { now }),
    poll: new KeyedBuckets(2, 120, { now }),
    me: new KeyedBuckets(30 / 60, 30, { now }),
  };

  const send = (res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'Cache-Control': 'no-store', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };

  const limited = (res: ServerResponse, buckets: KeyedBuckets, key: string): boolean => {
    if (buckets.take(key)) return false;
    send(res, 429, { error: 'Too many requests' }, { 'Retry-After': String(Math.max(1, buckets.retryAfter(key))) });

    return true;
  };

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const origin = req.headers.origin;

    if (origin && allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }

    const length = Number(req.headers['content-length'] ?? 0);

    if (req.headers['transfer-encoding'] || length > (req.method === 'POST' ? 1024 : 0)) {
      send(res, 413, { error: 'Request body not accepted' }, { Connection: 'close' });
      return;
    }

    const url = new URL(req.url ?? '/', 'http://api.invalid');
    const ip = clientIp(req.socket.remoteAddress ?? '', req.headers['cf-connecting-ip'], trustProxy, cloudflare);
    const key = rateKey(ip);
    const idMatch = ID_PATH.exec(url.pathname);

    if (req.method === 'OPTIONS') {
      send(res, 204, undefined, { 'Access-Control-Allow-Methods': 'GET, POST, DELETE', 'Access-Control-Max-Age': '600' });
      return;
    }
    // Crawlers find the API through the page's markup. Keep them out instead of letting them log 404s.
    if (req.method === 'GET' && url.pathname === '/robots.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
      res.end('User-agent: *\nDisallow: /\n');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/healthz') {
      const live = health.live();

      send(res, live ? 200 : 503, { status: live ? 'pass' : 'fail' });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/readyz') {
      const ready = health.ready();

      send(res, ready.status === 'pass' ? 200 : 503, ready);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/me') {
      if (!limited(res, limits.me, key)) send(res, 200, ipData.describe(ip));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/tests') {
      const type = url.searchParams.get('type') ?? 'standard';

      if (type !== 'standard' && type !== 'extended') {
        send(res, 400, { error: 'type must be standard or extended' });
        return;
      }
      if (limited(res, limits.create, key)) return;

      const test = store.create(type satisfies TestType, ip);

      if (!test) {
        send(res, 503, { error: 'Busy, try again in a minute' }, { 'Retry-After': '60' });
        return;
      }

      send(res, 201, {
        id: test.id,
        type: test.type,
        hostnames: Array.from({ length: test.total }, (_, i) => `${test.id}-${i + 1}.${zone}`),
        expiresAt: new Date(test.expiresAt).toISOString(),
        visitor: ipData.describe(ip),
      });
      return;
    }
    if (idMatch?.[1] && req.method === 'GET') {
      if (limited(res, limits.poll, key)) return;

      const test = store.get(idMatch[1]);

      if (test) send(res, 200, testJson(test, ipData));
      else send(res, 404, { error: 'Test not found or expired' });
      return;
    }
    if (idMatch?.[1] && req.method === 'DELETE') {
      if (limited(res, limits.poll, key)) return;
      store.delete(idMatch[1]);
      send(res, 204);
      return;
    }

    send(res, 404, { error: 'Not found' });
  };

  const server = createServer({ headersTimeout: 5_000, requestTimeout: 10_000, keepAliveTimeout: 5_000, maxHeaderSize: 8_192 }, (req, res) => {
    try {
      handle(req, res);
    } catch {
      if (!res.headersSent) send(res, 500, { error: 'Internal error' });
    }
  });

  server.maxConnections = 500;
  server.on('clientError', (_err, sock) => sock.destroy());
  server.on('close', () => clearInterval(sweep));

  const sweep = setInterval(() => Object.values(limits).forEach((b) => b.sweep()), 60_000);

  sweep.unref();

  return server;
};
