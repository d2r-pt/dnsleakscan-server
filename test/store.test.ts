import { describe, expect, test } from 'vitest';
import { MAX_RESOLVERS, TTL_MS, TestStore, parseLabel } from '../src/store.ts';

const clock = (start = 1_000_000) => {
  let t = start;

  return { now: () => t, advance: (ms: number) => { t += ms; } };
};

describe('test expiry', () => {
  test('a test is readable until 10 minutes after creation and gone at 10 minutes', () => {
    const c = clock();
    const store = new TestStore(c.now);
    const t = store.create('standard', '203.0.113.45')!;

    c.advance(TTL_MS - 1);
    expect(store.get(t.id)).not.toBeNull();
    expect(store.record(t.id, 1, '198.51.100.53')).toBe(true);

    c.advance(1);
    expect(store.get(t.id)).toBeNull();
    expect(store.record(t.id, 2, '198.51.100.53')).toBe(false);
    expect(store.size).toBe(0);
  });

  test('the sweep frees expired tests that nobody reads', () => {
    const c = clock();
    const store = new TestStore(c.now);

    store.create('standard', '203.0.113.45');
    c.advance(TTL_MS / 2);

    const young = store.create('extended', '203.0.113.46')!;

    c.advance(TTL_MS / 2);
    store.sweep();
    expect(store.size).toBe(1);
    expect(store.get(young.id)).not.toBeNull();
  });

  test('delete removes a test at once', () => {
    const store = new TestStore();
    const t = store.create('standard', '203.0.113.45')!;

    expect(store.delete(t.id)).toBe(true);
    expect(store.get(t.id)).toBeNull();
  });

  test('refuses new tests at the live cap, until old ones expire', () => {
    const c = clock();
    const store = new TestStore(c.now, 2);

    store.create('standard', 'a');
    store.create('standard', 'b');
    expect(store.create('standard', 'c')).toBeNull();
    c.advance(TTL_MS);
    expect(store.create('standard', 'c')).not.toBeNull();
  });
});

describe('recording', () => {
  test('counts distinct names per resolver and in total', () => {
    const store = new TestStore();
    const t = store.create('standard', '203.0.113.45')!;

    store.record(t.id, 1, 'r1');
    store.record(t.id, 1, 'r1');
    store.record(t.id, 2, 'r1');
    store.record(t.id, 2, 'r2');

    expect(t.resolvers.get('r1')!.size).toBe(2);
    expect(t.resolvers.get('r2')!.size).toBe(1);
    expect(t.seen.size).toBe(2);
    expect(t.truncated).toBe(false);
  });

  test('ignores numbers beyond the test size', () => {
    const store = new TestStore();
    const t = store.create('standard', '203.0.113.45')!;

    expect(store.record(t.id, 7, 'r1')).toBe(false);
    expect(t.seen.size).toBe(0);
  });

  test('marks the test truncated past the resolver cap, so a later leak cannot hide', () => {
    const store = new TestStore();
    const t = store.create('extended', '203.0.113.45')!;

    for (let i = 0; i < MAX_RESOLVERS; i++) store.record(t.id, 1, `r${i}`);
    expect(t.truncated).toBe(false);
    store.record(t.id, 2, 'one-too-many');
    expect(t.truncated).toBe(true);
    expect(t.resolvers.size).toBe(MAX_RESOLVERS);
  });

  test('marks the test truncated past 4 x N recorded lookups', () => {
    const store = new TestStore();
    const t = store.create('standard', '203.0.113.45')!;

    for (let i = 0; i < 24; i++) store.record(t.id, 1, 'r1');
    expect(t.truncated).toBe(false);
    store.record(t.id, 1, 'r1');
    expect(t.truncated).toBe(true);
  });
});

describe('labels', () => {
  test('parses ids case-insensitively and rejects anything else', () => {
    const id = 'abcdefghijklmnopqrst';

    expect(parseLabel(`${id}-1`)).toEqual({ id, n: 1 });
    expect(parseLabel(`${id.toUpperCase()}-36`)).toEqual({ id, n: 36 });
    for (const bad of [`${id}-0`, `${id}-01`, `${id}-100`, `${id}1-1`, `${id.slice(1)}-1`, `${id}`, `abcdefghijklmnopqrs0-1`]) expect(parseLabel(bad), bad).toBeNull();
  });
});
