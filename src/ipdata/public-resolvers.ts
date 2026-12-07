/**
 * Well-known public DNS resolvers by ASN. Every entry was checked against the iptoasn.com data
 * on 2026-11-11, and the comment shows the description it carried. An ASN covers a whole network,
 * so anything else these operators run from it counts as their public resolver too.
 */
export const PUBLIC_RESOLVERS: ReadonlyMap<number, string> = new Map([
  [13335, 'Cloudflare'], // CLOUDFLARENET - Cloudflare, Inc.
  [15169, 'Google Public DNS'], // GOOGLE - Google LLC
  [19281, 'Quad9'], // QUAD9-AS-1 - Quad9
  [42, 'Quad9'], // WOODYNET-1 - WoodyNet, Inc. (Packet Clearing House, which hosts many Quad9 nodes)
  [36692, 'OpenDNS'], // CISCO-UMBRELLA - Cisco OpenDNS, LLC
  [212772, 'AdGuard DNS'], // ADGUARD AdGuard Software Limited
  [34939, 'NextDNS'], // nextdns NextDNS, Inc.
]);
