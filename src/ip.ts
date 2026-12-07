import { isIPv4, isIPv6 } from 'node:net';

export type ParsedIp = { v: 4; n: number } | { v: 6; n: bigint };

/** Dual-stack sockets report IPv4 peers as `::ffff:a.b.c.d`. */
export const normalizeIp = (ip: string): string => {
  const lower = ip.toLowerCase();

  return lower.startsWith('::ffff:') && isIPv4(lower.slice(7)) ? lower.slice(7) : lower;
};

export const ipv4ToInt = (ip: string): number | null => {
  if (!isIPv4(ip)) return null;

  return ip.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
};

export const ipv6ToBigInt = (ip: string): bigint | null => {
  if (!isIPv6(ip)) return null;

  let text = ip.toLowerCase();
  const v4Tail = text.match(/(\d+\.\d+\.\d+\.\d+)$/);

  if (v4Tail?.[1]) {
    const n = ipv4ToInt(v4Tail[1])!;

    text = text.slice(0, -v4Tail[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }

  const [head = '', tail] = text.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const fill = tail === undefined ? [] : Array<string>(8 - headParts.length - tailParts.length).fill('0');

  return [...headParts, ...fill, ...tailParts].reduce((acc, part) => (acc << 16n) + BigInt(parseInt(part, 16)), 0n);
};

export const parseIp = (raw: string): ParsedIp | null => {
  const ip = normalizeIp(raw);
  const v4 = ipv4ToInt(ip);

  if (v4 !== null) return { v: 4, n: v4 };

  const v6 = ipv6ToBigInt(ip);

  return v6 === null ? null : { v: 6, n: v6 };
};

export interface Cidr { v: 4 | 6; base: bigint; bits: number }

export const parseCidr = (text: string): Cidr | null => {
  const [addr = '', len] = text.trim().split('/');
  const ip = parseIp(addr);

  if (!ip) return null;

  const max = ip.v === 4 ? 32 : 128;
  const bits = len === undefined ? max : Number(len);

  if (!Number.isInteger(bits) || bits < 0 || bits > max) return null;

  return { v: ip.v, base: BigInt(ip.n) >> BigInt(max - bits), bits };
};

export const cidrContains = (cidr: Cidr, ip: ParsedIp): boolean => {
  const max = ip.v === 4 ? 32 : 128;

  return cidr.v === ip.v && BigInt(ip.n) >> BigInt(max - cidr.bits) === cidr.base;
};

/** Rate limits key IPv4 by address and IPv6 by its /64, since one host usually holds a whole /64. */
export const rateKey = (raw: string): string => {
  const ip = parseIp(raw);

  if (!ip) return raw;
  if (ip.v === 4) return normalizeIp(raw);

  return `${(ip.n >> 64n).toString(16)}::/64`;
};

export const isLoopback = (raw: string): boolean => {
  const ip = normalizeIp(raw);

  return ip === '::1' || ip.startsWith('127.');
};
