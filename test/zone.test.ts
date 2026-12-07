import * as dnsPacket from 'dns-packet';
import { describe, expect, test } from 'vitest';
import { answer } from '../src/dns/zone.ts';
import { TestStore } from '../src/store.ts';
import { ZONE, decode, query, zoneConfig } from './fixtures.ts';

const setup = () => {
  const store = new TestStore();
  const test = store.create('standard', '203.0.113.45')!;

  return { store, test, ask: (msg: Buffer, src = '198.51.100.53') => answer(msg, src, zoneConfig(), store) };
};

describe('zone guard', () => {
  test.each(['example.com', 'dnsleakscan.com', 'xt.dnsleakscan.com', 'com', '.'])('refuses out-of-zone %s without an answer', (name) => {
    const { ask } = setup();
    const reply = ask(query(name))!;
    const res = decode(reply.buf);

    expect(reply.kind).toBe('refused');
    expect(res.rcode).toBe('REFUSED');
    expect(res.answers).toHaveLength(0);
    expect(res.flag_aa).toBe(false);
  });

  test('never offers recursion, even when the query asks for it', () => {
    const { ask, test: t } = setup();

    for (const name of ['example.com', ZONE, `${t.id}-1.${ZONE}`, `nope.${ZONE}`]) {
      const res = decode(ask(query(name))!.buf);

      expect(res.flag_rd).toBe(true);
      expect(res.flag_ra).toBe(false);
    }
  });

  test('answers a live test name with the server address, authoritatively, and records it', () => {
    const { ask, store, test: t } = setup();
    const res = decode(ask(query(`${t.id}-3.${ZONE}`))!.buf);

    expect(res.rcode).toBe('NOERROR');
    expect(res.flag_aa).toBe(true);
    expect(res.answers).toEqual([expect.objectContaining({ type: 'A', data: '127.0.0.1', ttl: 0 })]);
    expect(store.get(t.id)!.resolvers.get('198.51.100.53')).toEqual(new Set([3]));
  });

  test('matches the label case-insensitively but echoes the question as asked (DNS 0x20)', () => {
    const { ask, store, test: t } = setup();
    const mixed = `${t.id.toUpperCase()}-2.T.DnsLeakScan.Com`;
    const res = decode(ask(query(mixed))!.buf);

    expect(res.questions?.[0]?.name).toBe(mixed);
    expect(res.answers?.[0]?.name).toBe(mixed);
    expect(store.get(t.id)!.seen.has(2)).toBe(true);
  });

  test('AAAA, ANY and other types', () => {
    const { ask, test: t } = setup();

    expect(decode(ask(query(`${t.id}-1.${ZONE}`, 'AAAA'))!.buf).answers).toEqual([expect.objectContaining({ type: 'AAAA', data: '::1' })]);
    expect(decode(ask(query(`${t.id}-1.${ZONE}`, 'ANY'))!.buf).answers?.map((a) => a.type)).toEqual(['A', 'AAAA']);

    const txt = decode(ask(query(`${t.id}-1.${ZONE}`, 'TXT'))!.buf);

    expect(txt.rcode).toBe('NOERROR');
    expect(txt.answers).toHaveLength(0);
  });

  test('unknown, expired-looking and out-of-range names get NXDOMAIN and are not recorded', () => {
    const { ask, store, test: t } = setup();

    for (const name of [`nope.${ZONE}`, `${'a'.repeat(20)}-1.${ZONE}`, `${t.id}-7.${ZONE}`, `x.${t.id}-1.${ZONE}`]) {
      const reply = ask(query(name))!;
      const res = decode(reply.buf);

      expect(reply.kind, name).toBe('negative');
      expect(res.rcode, name).toBe('NXDOMAIN');
      expect(res.flag_aa, name).toBe(true);
    }
    expect(store.get(t.id)!.resolvers.size).toBe(0);
  });

  test('apex answers SOA and NS, and NODATA for other types', () => {
    const { ask } = setup();
    const soa = decode(ask(query(ZONE, 'SOA'))!.buf);
    const ns = decode(ask(query(ZONE, 'NS'))!.buf);
    const a = decode(ask(query(ZONE, 'A'))!.buf);

    expect(soa.answers?.[0]).toMatchObject({ type: 'SOA', data: { mname: 'ns1.dnsleakscan.com' } });
    expect(ns.answers?.[0]).toMatchObject({ type: 'NS', data: 'ns1.dnsleakscan.com' });
    expect(a.rcode).toBe('NOERROR');
    expect(a.answers).toHaveLength(0);
    expect(a.flag_aa).toBe(true);
  });

  test('refuses class CH, so version.bind-style probes get nothing', () => {
    const { ask } = setup();
    const msg = dnsPacket.encode({ type: 'query', id: 1, questions: [{ name: ZONE, type: 'TXT', class: 'CH' }] });

    expect(decode(ask(msg)!.buf).rcode).toBe('REFUSED');
  });

  test('drops responses, garbage and truncated packets without throwing', () => {
    const { ask } = setup();
    const good = query('example.com');
    const response = dnsPacket.encode({ type: 'response', id: 1, questions: [{ name: ZONE, type: 'A', class: 'IN' }] });

    expect(ask(response)).toBeNull();
    expect(ask(Buffer.from('not dns at all'))).toBeNull();
    expect(ask(good.subarray(0, 7))).toBeNull();
    expect(ask(Buffer.alloc(0))).toBeNull();
  });

  test('drops anything but one plain question, and answers other opcodes with NOTIMP', () => {
    const { ask } = setup();
    const two = dnsPacket.encode({ type: 'query', id: 1, questions: [{ name: ZONE, type: 'A' }, { name: ZONE, type: 'NS' }] });
    const withAnswer = dnsPacket.encode({ type: 'query', id: 1, questions: [{ name: ZONE, type: 'A' }], answers: [{ name: ZONE, type: 'A', data: '1.2.3.4' }] });
    const status = Buffer.from(query(ZONE));

    status.writeUInt16BE((2 << 11) | 0x0100, 2);
    expect(ask(two)).toBeNull();
    expect(ask(withAnswer)).toBeNull();
    expect(ask(Buffer.alloc(600, 1))).toBeNull();
    expect(decode(ask(status)!.buf).rcode).toBe('NOTIMP');
  });

  test('a label holding dots is not mistaken for the zone, so no compression pointer can land mid-label', () => {
    const { ask } = setup();
    const label = Buffer.from('t.dnsleakscan.com');
    const msg = Buffer.concat([Buffer.from([0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]), Buffer.from([label.length]), label, Buffer.from([0, 0, 6, 0, 1])]);

    expect(ask(msg)).toBeNull();
  });

  test('every reply decodes cleanly, including compressed SOA and NS with a randomised-case question', () => {
    const { ask, test: t } = setup();

    for (const [name, type] of [['T.DnsLeakScan.COM', 'SOA'], ['t.DNSLEAKSCAN.com', 'NS'], [`${t.id}-1.${ZONE}`, 'ANY'], ['example.com', 'A']] as const) {
      const res = decode(ask(query(name, type))!.buf);

      expect(res.questions?.[0]?.name).toBe(name);
    }
    // The names point into the question, so they carry its letter case. DNS compares names case-insensitively.
    const soa = decode(ask(query('T.DnsLeakScan.COM', 'SOA'))!.buf).answers?.[0] as { data: { mname: string; rname: string } };

    expect(soa.data.mname.toLowerCase()).toBe('ns1.dnsleakscan.com');
    expect(soa.data.rname.toLowerCase()).toBe('hostmaster.dnsleakscan.com');
  });

  test('malformed packets cost almost nothing, so spoofed garbage can not burn CPU before the limits', () => {
    const { ask } = setup();
    const evil = Buffer.alloc(12, 0xff);

    evil.writeUInt16BE(0, 2);

    const start = performance.now();

    for (let i = 0; i < 10_000; i++) ask(evil);
    expect(performance.now() - start).toBeLessThan(100);
  });
});

describe('amplification', () => {
  test('no reply is more than 3x the size of its query, on the worst cases', () => {
    const { ask, test: t } = setup();
    const cases = [
      query('a', 'A'),
      query('example.com', 'ANY'),
      query(ZONE, 'SOA'),
      query(ZONE, 'NS'),
      query(ZONE, 'ANY'),
      query(`a.${ZONE}`, 'A'),
      query(`${t.id}-1.${ZONE}`, 'ANY'),
      query(`${t.id}-1.${ZONE}`, 'TXT'),
    ];
    const ratios = cases.map((q) => {
      const reply = ask(q)!;
      const name = decode(q).questions?.[0];

      return { q: `${name?.name} ${name?.type}`, query: q.length, reply: reply.buf.length, ratio: reply.buf.length / q.length };
    });

    console.log(ratios.map((r) => `${r.q}: ${r.query} -> ${r.reply} bytes (${r.ratio.toFixed(2)}x)`).join('\n'));
    for (const r of ratios) expect(r.ratio, r.q).toBeLessThanOrEqual(3);
  });
});
