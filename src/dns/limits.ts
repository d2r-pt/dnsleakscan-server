import { rateKey } from '../ip.ts';
import { Bucket, KeyedBuckets } from '../ratelimit.ts';
import type { ReplyKind } from './zone.ts';

export interface DnsLimitConfig {
  perSource: Record<ReplyKind, { rate: number; burst: number }>;
  /** Negative and refused replies, all sources together, per second. */
  globalNegative: number;
  /** Response bytes, all sources together, per second. */
  globalBytes: number;
  maxSources: number;
}

export const DEFAULT_DNS_LIMITS: DnsLimitConfig = {
  perSource: {
    positive: { rate: 100, burst: 300 },
    negative: { rate: 10, burst: 30 },
    refused: { rate: 5, burst: 20 },
  },
  globalNegative: 2_000,
  globalBytes: 1_000_000,
  maxSources: 50_000,
};

/** Whether a reply may be sent. Over any budget the reply is dropped, which is what stops reflection. */
export class DnsLimits {
  readonly #perSource: Record<ReplyKind, KeyedBuckets>;
  readonly #negative: Bucket;
  readonly #bytes: Bucket;
  readonly #now: () => number;

  constructor(cfg: DnsLimitConfig = DEFAULT_DNS_LIMITS, now: () => number = Date.now) {
    const keyed = ({ rate, burst }: { rate: number; burst: number }) => new KeyedBuckets(rate, burst, { max: cfg.maxSources, now });

    this.#now = now;
    this.#perSource = { positive: keyed(cfg.perSource.positive), negative: keyed(cfg.perSource.negative), refused: keyed(cfg.perSource.refused) };
    this.#negative = new Bucket(cfg.globalNegative, cfg.globalNegative, now());
    this.#bytes = new Bucket(cfg.globalBytes, cfg.globalBytes, now());
  }

  allow(kind: ReplyKind, source: string, bytes: number): boolean {
    const now = this.#now();

    if (!this.#perSource[kind].take(rateKey(source))) return false;
    if (kind !== 'positive' && !this.#negative.take(now)) return false;

    return this.#bytes.take(now, bytes);
  }

  sweep() {
    for (const buckets of Object.values(this.#perSource)) buckets.sweep();
  }
}
