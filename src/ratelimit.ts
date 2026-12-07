export class Bucket {
  #tokens: number;
  #at: number;
  readonly #rate: number;
  readonly #burst: number;

  /** `rate` tokens per second, up to `burst`. `full` false starts the bucket empty. */
  constructor(rate: number, burst: number, now: number, full = true) {
    this.#rate = rate;
    this.#burst = burst;
    this.#tokens = full ? burst : 0;
    this.#at = now;
  }

  get lastUsed() { return this.#at; }

  take(now: number, cost = 1): boolean {
    this.#tokens = Math.min(this.#burst, this.#tokens + ((now - this.#at) / 1000) * this.#rate);
    this.#at = now;
    if (this.#tokens < cost) return false;
    this.#tokens -= cost;

    return true;
  }

  /** Seconds until `cost` tokens are available. */
  wait(cost = 1): number {
    return Math.max(0, Math.ceil((cost - this.#tokens) / this.#rate));
  }
}

/**
 * One bucket per key, in a capped map. When the map is full, new keys share one overflow bucket
 * that starts empty, so spoofing fresh addresses neither grows memory nor refills a burst.
 */
export class KeyedBuckets {
  readonly #map = new Map<string, Bucket>();
  readonly #rate: number;
  readonly #burst: number;
  readonly #max: number;
  readonly #idleMs: number;
  readonly #now: () => number;
  #overflow: Bucket;

  constructor(rate: number, burst: number, opts: { max?: number; idleMs?: number; now?: () => number } = {}) {
    this.#rate = rate;
    this.#burst = burst;
    this.#max = opts.max ?? 50_000;
    this.#idleMs = opts.idleMs ?? 5 * 60 * 1000;
    this.#now = opts.now ?? Date.now;
    this.#overflow = new Bucket(rate, burst, this.#now(), false);
  }

  get size() { return this.#map.size; }

  #bucket(key: string, now: number): Bucket {
    const known = this.#map.get(key);

    if (known) return known;
    if (this.#map.size >= this.#max) return this.#overflow;

    const fresh = new Bucket(this.#rate, this.#burst, now);

    this.#map.set(key, fresh);

    return fresh;
  }

  take(key: string, cost = 1): boolean {
    const now = this.#now();

    return this.#bucket(key, now).take(now, cost);
  }

  retryAfter = (key: string): number => (this.#map.get(key) ?? this.#overflow).wait();

  sweep() {
    const now = this.#now();

    for (const [key, bucket] of this.#map) if (now - bucket.lastUsed >= this.#idleMs) this.#map.delete(key);
  }
}
