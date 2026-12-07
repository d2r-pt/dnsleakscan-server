import { randomBytes } from 'node:crypto';

export type TestType = 'standard' | 'extended';

export const TOTAL: Record<TestType, number> = { standard: 6, extended: 36 };
export const TTL_MS = 10 * 60 * 1000;
export const MAX_RESOLVERS = 32;
/** 5,000 tests living 10 minutes each allows 500 new tests a minute. Memory was measured at this cap. */
export const MAX_LIVE = 5_000;

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
export const ID_LENGTH = 20;
const LABEL = new RegExp(`^([a-z2-7]{${ID_LENGTH}})-([1-9][0-9]?)$`);

/** 100 random bits as lowercase base32. Lowercase because resolvers may randomise letter case. */
export const newId = (): string => [...randomBytes(ID_LENGTH)].map((b) => ALPHABET[b & 31]).join('');

export const parseLabel = (label: string): { id: string; n: number } | null => {
  const m = LABEL.exec(label.toLowerCase());

  return m?.[1] && m[2] ? { id: m[1], n: Number(m[2]) } : null;
};

export interface TestRecord {
  id: string;
  type: TestType;
  total: number;
  createdAt: number;
  expiresAt: number;
  visitorIp: string;
  /** Resolver IP to the set of test-name numbers it asked for. */
  resolvers: Map<string, Set<number>>;
  seen: Set<number>;
  recorded: number;
  truncated: boolean;
}

export class TestStore {
  readonly #tests = new Map<string, TestRecord>();
  readonly #now: () => number;
  readonly #maxLive: number;

  constructor(now: () => number = Date.now, maxLive = MAX_LIVE) {
    this.#now = now;
    this.#maxLive = maxLive;
  }

  get size() { return this.#tests.size; }

  /** Whether create() would succeed now. Expired tests don't count. */
  hasCapacity(): boolean {
    if (this.#tests.size >= this.#maxLive) this.sweep();

    return this.#tests.size < this.#maxLive;
  }

  create(type: TestType, visitorIp: string): TestRecord | null {
    if (!this.hasCapacity()) return null;

    const createdAt = this.#now();
    const test: TestRecord = {
      id: newId(),
      type,
      total: TOTAL[type],
      createdAt,
      expiresAt: createdAt + TTL_MS,
      visitorIp,
      resolvers: new Map(),
      seen: new Set(),
      recorded: 0,
      truncated: false,
    };

    this.#tests.set(test.id, test);

    return test;
  }

  get(id: string): TestRecord | null {
    const test = this.#tests.get(id);

    if (!test) return null;
    if (this.#now() >= test.expiresAt) {
      this.#tests.delete(id);
      return null;
    }

    return test;
  }

  delete = (id: string): boolean => this.#tests.delete(id);

  /** True when `n` belongs to a live test, whether or not the lookup could still be recorded. */
  record(id: string, n: number, resolverIp: string): boolean {
    const test = this.get(id);

    if (!test || n > test.total) return false;

    const known = test.resolvers.get(resolverIp);

    if (test.recorded >= test.total * 4 || (!known && test.resolvers.size >= MAX_RESOLVERS)) {
      test.truncated = true;
      return true;
    }

    const names = known ?? new Set<number>();

    names.add(n);
    test.resolvers.set(resolverIp, names);
    test.seen.add(n);
    test.recorded++;

    return true;
  }

  sweep() {
    const now = this.#now();

    for (const [id, test] of this.#tests) if (now >= test.expiresAt) this.#tests.delete(id);
  }
}
