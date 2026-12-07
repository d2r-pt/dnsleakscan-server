import { describe, expect, test } from 'vitest';
import { DnsLimits } from '../src/dns/limits.ts';
import { rateKey } from '../src/ip.ts';
import { KeyedBuckets } from '../src/ratelimit.ts';

const clock = () => {
  let t = 0;

  return { now: () => t, advance: (ms: number) => { t += ms; } };
};

const takeAll = (fn: () => boolean, n: number) => Array.from({ length: n }, fn).filter(Boolean).length;

describe('keyed buckets', () => {
  test('allows the burst, then the rate', () => {
    const c = clock();
    const b = new KeyedBuckets(5, 20, { now: c.now });

    expect(takeAll(() => b.take('x'), 50)).toBe(20);
    c.advance(1000);
    expect(takeAll(() => b.take('x'), 50)).toBe(5);
  });

  test('when the map is full, new keys share one overflow bucket that starts empty', () => {
    const c = clock();
    const b = new KeyedBuckets(5, 20, { max: 2, now: c.now });

    b.take('a');
    b.take('b');
    expect(b.size).toBe(2);
    expect(b.take('spoofed-1')).toBe(false);
    expect(b.take('spoofed-2')).toBe(false);
    expect(b.size).toBe(2);
    c.advance(1000);
    expect(takeAll(() => b.take(`spoofed-${Math.random()}`), 50)).toBe(5);
  });

  test('idle keys are swept after 5 minutes', () => {
    const c = clock();
    const b = new KeyedBuckets(5, 20, { now: c.now });

    b.take('a');
    c.advance(5 * 60 * 1000 - 1);
    b.sweep();
    expect(b.size).toBe(1);
    c.advance(1);
    b.sweep();
    expect(b.size).toBe(0);
  });

  test('keys IPv6 by /64 and IPv4 by address', () => {
    expect(rateKey('2001:db8:1:2:aaaa::1')).toBe(rateKey('2001:db8:1:2:ffff::9'));
    expect(rateKey('2001:db8:1:2::1')).not.toBe(rateKey('2001:db8:1:3::1'));
    expect(rateKey('::ffff:198.51.100.7')).toBe('198.51.100.7');
  });
});

describe('DNS limits', () => {
  test('refused replies get the tightest per-source budget', () => {
    const c = clock();
    const l = new DnsLimits(undefined, c.now);

    expect(takeAll(() => l.allow('refused', '198.51.100.1', 40), 100)).toBe(20);
    expect(takeAll(() => l.allow('negative', '198.51.100.1', 40), 100)).toBe(30);
    expect(takeAll(() => l.allow('positive', '198.51.100.1', 40), 1000)).toBe(300);
  });

  test('negative replies are capped globally across many spoofed sources', () => {
    const c = clock();
    const l = new DnsLimits(undefined, c.now);
    let sent = 0;

    for (let i = 0; i < 10_000; i++) if (l.allow('refused', `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`, 40)) sent++;

    expect(sent).toBe(2_000);
  });

  test('a flood of negative replies leaves room for positive answers', () => {
    const c = clock();
    const l = new DnsLimits(undefined, c.now);

    for (let i = 0; i < 10_000; i++) l.allow('negative', `10.0.${(i >> 8) & 255}.${i & 255}`, 40);
    expect(l.allow('positive', '198.51.100.53', 60)).toBe(true);
  });

  test('response bytes are capped globally', () => {
    const c = clock();
    const l = new DnsLimits({ perSource: { positive: { rate: 1e9, burst: 1e9 }, negative: { rate: 1, burst: 1 }, refused: { rate: 1, burst: 1 } }, globalNegative: 1, globalBytes: 1000, maxSources: 10 }, c.now);

    expect(takeAll(() => l.allow('positive', '198.51.100.53', 100), 50)).toBe(10);
  });
});
