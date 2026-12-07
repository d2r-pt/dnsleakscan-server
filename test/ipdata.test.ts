import { describe, expect, test } from 'vitest';
import { clientIp } from '../src/http/api.ts';
import { AsnDb, ownerName } from '../src/ipdata/asn.ts';
import { ASN_TSV, CF_RANGES, ipData } from './fixtures.ts';

describe('ASN lookups', () => {
  const db = AsnDb.fromText(ASN_TSV);

  test('finds IPv4 and IPv6 ranges, including edges', () => {
    expect(db.lookup('1.1.1.0')).toEqual({ asn: 13335, owner: 'Cloudflare, Inc.' });
    expect(db.lookup('1.1.1.255')?.asn).toBe(13335);
    expect(db.lookup('1.1.2.0')).toBeNull();
    expect(db.lookup('2001:db8::53')).toEqual({ asn: 64502, owner: 'Example VPN Network' });
    expect(db.lookup('::ffff:203.0.113.9')?.asn).toBe(64502);
  });

  test('treats "Not routed" and junk as unknown', () => {
    expect(db.lookup('192.0.2.1')).toBeNull();
    expect(db.lookup('not an ip')).toBeNull();
  });

  test('owner names drop the registry handle', () => {
    expect(ownerName('CLOUDFLARENET - Cloudflare, Inc.')).toBe('Cloudflare, Inc.');
    expect(ownerName('ADGUARD AdGuard Software Limited')).toBe('AdGuard Software Limited');
    expect(ownerName('LONELYHANDLE')).toBe('LONELYHANDLE');
  });

  test('tags public resolvers by ASN', () => {
    expect(ipData().describe('1.1.1.1').publicResolver).toBe('Cloudflare');
    expect(ipData().describe('198.51.100.53').publicResolver).toBeNull();
  });
});

describe('client IP', () => {
  test('believes CF-Connecting-IP only from a Cloudflare range in cloudflare-ranges mode', () => {
    expect(clientIp('173.245.48.10', '203.0.113.45', 'cloudflare-ranges', CF_RANGES)).toBe('203.0.113.45');
    expect(clientIp('::ffff:173.245.48.10', '2001:db8::1', 'cloudflare-ranges', CF_RANGES)).toBe('2001:db8::1');
    expect(clientIp('198.51.100.9', '203.0.113.45', 'cloudflare-ranges', CF_RANGES)).toBe('198.51.100.9');
    expect(clientIp('127.0.0.1', '203.0.113.45', 'cloudflare-ranges', CF_RANGES)).toBe('127.0.0.1');
  });

  test('believes it only from loopback in loopback mode, for cloudflared', () => {
    expect(clientIp('127.0.0.1', '203.0.113.45', 'loopback', CF_RANGES)).toBe('203.0.113.45');
    expect(clientIp('::1', '203.0.113.45', 'loopback', CF_RANGES)).toBe('203.0.113.45');
    expect(clientIp('173.245.48.10', '203.0.113.45', 'loopback', CF_RANGES)).toBe('173.245.48.10');
  });

  test('ignores a header that is not an IP, or a repeated header', () => {
    expect(clientIp('127.0.0.1', 'evil, 1.2.3.4', 'loopback', CF_RANGES)).toBe('127.0.0.1');
    expect(clientIp('127.0.0.1', ['1.2.3.4', '5.6.7.8'], 'loopback', CF_RANGES)).toBe('127.0.0.1');
    expect(clientIp('127.0.0.1', '203.0.113.45', 'none', CF_RANGES)).toBe('127.0.0.1');
  });
});
