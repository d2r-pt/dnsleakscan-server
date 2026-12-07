import { isIP } from 'node:net';
import type { TrustProxy } from './http/api.ts';

export interface Config {
  zone: string;
  nsName: string;
  hostmaster: string;
  answerV4: string[];
  answerV6: string[];
  dnsHosts: string[];
  dnsPort: number;
  apiHost: string;
  apiPort: number;
  allowedOrigins: string[];
  trustProxy: TrustProxy;
  dataDir: string;
}

const list = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

const port = (v: string | undefined, fallback: number): number => {
  const n = Number(v ?? fallback);

  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`Invalid port: ${v}`);

  return n;
};

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => {
  const trustProxy = env.TRUST_PROXY ?? 'cloudflare-ranges';
  const answerV4 = list(env.ANSWER_V4);
  const answerV6 = list(env.ANSWER_V6);

  if (trustProxy !== 'cloudflare-ranges' && trustProxy !== 'loopback' && trustProxy !== 'none') throw new Error(`Invalid TRUST_PROXY: ${trustProxy}`);
  if (answerV4.length === 0) throw new Error('ANSWER_V4 is required: the address test names resolve to');
  if (![...answerV4, ...answerV6].every((ip) => isIP(ip))) throw new Error('ANSWER_V4 and ANSWER_V6 must be IP addresses');

  return {
    zone: (env.ZONE ?? 't.dnsleakscan.com').toLowerCase().replace(/\.$/, ''),
    nsName: env.NS_NAME ?? 'ns1.dnsleakscan.com',
    hostmaster: env.HOSTMASTER ?? 'hostmaster.dnsleakscan.com',
    answerV4,
    answerV6,
    dnsHosts: list(env.DNS_HOST ?? '0.0.0.0,::'),
    dnsPort: port(env.DNS_PORT, 53),
    apiHost: env.API_HOST ?? '127.0.0.1',
    apiPort: port(env.API_PORT, 8787),
    allowedOrigins: list(env.ALLOWED_ORIGINS ?? 'https://dnsleakscan.com'),
    trustProxy,
    dataDir: env.DATA_DIR ?? new URL('../data/', import.meta.url).pathname,
  };
};
