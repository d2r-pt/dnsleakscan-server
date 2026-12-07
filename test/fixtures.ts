import * as dnsPacket from 'dns-packet';
import type { Packet } from 'dns-packet';
import type { Config } from '../src/config.ts';
import type { ZoneConfig } from '../src/dns/zone.ts';
import { AsnDb } from '../src/ipdata/asn.ts';
import type { Geo } from '../src/ipdata/geo.ts';
import { CidrList, createIpData } from '../src/ipdata/index.ts';

export const ZONE = 't.dnsleakscan.com';

export const ASN_TSV = [
  '1.1.1.0\t1.1.1.255\t13335\tUS\tCLOUDFLARENET - Cloudflare, Inc.',
  '127.0.0.0\t127.255.255.255\t64500\tZZ\tLOOP-AS - Loopback Test Network',
  '198.51.100.0\t198.51.100.255\t64501\tPT\tISP-AS - Example Internet Provider',
  '203.0.113.0\t203.0.113.255\t64502\tNL\tVPN-AS - Example VPN Network',
  '2001:db8::\t2001:db8:ffff:ffff:ffff:ffff:ffff:ffff\t64502\tNL\tVPN-AS - Example VPN Network',
  '192.0.2.0\t192.0.2.255\t0\tNone\tNot routed',
].join('\n');

export const fakeGeo: Geo = {
  lookup: (ip) => (ip.startsWith('203.0.113.') ? { country: 'Netherlands', countryCode: 'NL', region: 'North Holland', city: 'Amsterdam' } : null),
};

export const ipData = () => createIpData(AsnDb.fromText(ASN_TSV), fakeGeo);

export const CF_RANGES = new CidrList('173.245.48.0/20\n2400:cb00::/32');

export const zoneConfig = (): ZoneConfig => ({
  zone: ZONE,
  nsName: 'ns1.dnsleakscan.com',
  hostmaster: 'hostmaster.dnsleakscan.com',
  answerV4: ['127.0.0.1'],
  answerV6: ['::1'],
  serial: 1,
});

export const testConfig = (overrides: Partial<Config> = {}): Config => ({
  zone: ZONE,
  nsName: 'ns1.dnsleakscan.com',
  hostmaster: 'hostmaster.dnsleakscan.com',
  answerV4: ['127.0.0.1'],
  answerV6: [],
  dnsHosts: ['127.0.0.1'],
  dnsPort: 5300,
  apiHost: '127.0.0.1',
  apiPort: 8787,
  allowedOrigins: ['http://localhost:4321'],
  trustProxy: 'none',
  dataDir: '',
  ...overrides,
});

export const query = (name: string, type = 'A', extra: Partial<Packet> = {}): Buffer =>
  dnsPacket.encode({ type: 'query', id: 4242, flags: dnsPacket.RECURSION_DESIRED, questions: [{ name, type: type as 'A', class: 'IN' }], ...extra });

export const decode = (buf: Buffer) => dnsPacket.decode(buf) as unknown as Packet & { rcode: string; flag_aa: boolean; flag_ra: boolean; flag_rd: boolean };
