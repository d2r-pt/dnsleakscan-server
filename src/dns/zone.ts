import { parseLabel, type TestStore } from '../store.ts';
import { FLAG, TYPE, addressRr, buildResponse, encodeName, parseQuery, qname, soaRdata, type Query, type Rr } from './wire.ts';

export interface ZoneConfig {
  /** Lowercase, no trailing dot, for example `t.dnsleakscan.com`. */
  zone: string;
  nsName: string;
  hostmaster: string;
  answerV4: string[];
  answerV6: string[];
  serial: number;
}

/** positive: a live test name. negative: in-zone NXDOMAIN, NODATA or apex. refused: everything we won't serve. */
export type ReplyKind = 'positive' | 'negative' | 'refused';

export interface Reply { buf: Buffer; kind: ReplyKind }

const RCODE = { NOERROR: 0, NXDOMAIN: 3, NOTIMP: 4, REFUSED: 5 } as const;
const CLASS_IN = 1;
const TTL = 0;

const reply = (msg: Buffer, q: Query, rcode: number, kind: ReplyKind, answers: Rr[] = []): Reply => {
  const aa = kind === 'refused' ? 0 : FLAG.AA;

  return { buf: buildResponse(msg, q, FLAG.QR | aa | (q.flags & FLAG.RD) | rcode, answers), kind };
};

/**
 * Decides the reply to one DNS message. Returns null when nothing should be sent at all.
 * There is no recursion anywhere: names outside the zone are refused and RA is never set.
 * Negative replies carry no SOA in authority. The test names are unique, so negative caching
 * buys nothing, and leaving the SOA out keeps replies the size of the query.
 */
export const answer = (msg: Buffer, source: string, cfg: ZoneConfig, store: TestStore): Reply | null => {
  const q = parseQuery(msg);

  if (!q) return null;
  if (q.opcode !== 0) return reply(msg, q, RCODE.NOTIMP, 'refused');

  const name = qname(q);

  if (q.qclass !== CLASS_IN) return reply(msg, q, RCODE.REFUSED, 'refused');
  if (name !== cfg.zone && !name.endsWith(`.${cfg.zone}`)) return reply(msg, q, RCODE.REFUSED, 'refused');

  if (name === cfg.zone) {
    if (q.qtype === TYPE.SOA) return reply(msg, q, RCODE.NOERROR, 'negative', [{ type: TYPE.SOA, ttl: TTL, rdata: soaRdata({ mname: cfg.nsName, rname: cfg.hostmaster, serial: cfg.serial, refresh: 3600, retry: 600, expire: 86400, minimum: 0 }, q) }]);
    if (q.qtype === TYPE.NS) return reply(msg, q, RCODE.NOERROR, 'negative', [{ type: TYPE.NS, ttl: 3600, rdata: encodeName(cfg.nsName, q) }]);

    return reply(msg, q, RCODE.NOERROR, 'negative');
  }

  const parsed = q.labels.length === cfg.zone.split('.').length + 1 ? parseLabel(q.labels[0]!) : null;

  if (!parsed || !store.record(parsed.id, parsed.n, source)) return reply(msg, q, RCODE.NXDOMAIN, 'negative');

  const v4 = q.qtype === TYPE.A || q.qtype === TYPE.ANY ? cfg.answerV4 : [];
  const v6 = q.qtype === TYPE.AAAA || q.qtype === TYPE.ANY ? cfg.answerV6 : [];

  return reply(msg, q, RCODE.NOERROR, 'positive', [...v4, ...v6].map((ip) => addressRr(ip, TTL)));
};
