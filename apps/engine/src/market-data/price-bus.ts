import type { IndexPrice, Subscription } from '@hoko/exchange-adapters';
import type { InstrumentRef, OptionUnderlying, Ticker } from '@hoko/schemas';
import { getPublicClient, type MarketEnv } from '../lib/clients';
import { errMsg, sleep } from '../lib/util';

/**
 * In-process market-data bus: price input for conditional-order monitoring
 * and chase orders.
 * Dedupes and shares the adapters' watch* subscriptions per (exchange × env ×
 * topic) (refcounted), caches the latest value for polling-style evaluation;
 * listener callbacks serve the event-driven fast path.
 *
 * Trigger source → topic mapping (same reference price source as the creating
 * side's lib/conditional-orders.ts):
 *   premium → the option's own ticker (audit H9: mark price first, last only
 *     as fallback)
 *   underlying / spot → the underlying's USD index (watchIndexPrices)
 *   perp → the matching perp ticker (basis=mark uses markPrice, else last)
 */

type Listener<T> = (value: T) => void;

/**
 * Audit E11: default freshness cap for cached values. A cached value not
 * updated for longer than this is stale; polling reads (lastTicker /
 * lastIndex) return undefined and callers naturally skip this round's
 * evaluation — better to miss one fallback poll (the event-driven fast path
 * is unaffected: callbacks fire only on ticks, so values are always fresh)
 * than to trigger TP/SL on a frozen price.
 */
export const DEFAULT_MAX_AGE_MS = 30_000;

/**
 * Audit E11: rebuild backoff after a feed drops (with ±20% jitter, so we
 * don't busy-wait while the exchange is down for long)
 */
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 5_000, 15_000, 30_000, 60_000];

/**
 * Audit E11: backoff base for rebuild number `attempt` (0-based) (pure, for
 * unit tests)
 */
export function reconnectDelayMs(attempt: number): number {
  const i = Math.min(Math.max(attempt, 0), RECONNECT_BACKOFF_MS.length - 1);
  return RECONNECT_BACKOFF_MS[i] ?? 60_000;
}

/**
 * Audit E11: freshness check (pure) — never received or too old both count
 * as unavailable
 */
export function isFresh(
  lastAt: number,
  now: number,
  maxAgeMs: number,
): boolean {
  return lastAt > 0 && now - lastAt <= maxAgeMs;
}

class Feed<T> {
  last?: T;
  /** Audit E11: time the last value was received (0 = never) */
  lastAt = 0;
  readonly listeners = new Set<Listener<T>>();
  private sub: Subscription<T>;
  private closed = false;

  constructor(
    /**
     * Audit E11: the subscription factory stays on the Feed — used to rebuild
     * after a drop, instead of reusing a dead feed forever
     */
    private readonly create: () => Subscription<T>,
    private readonly label: string,
  ) {
    this.sub = create();
    void this.pump();
  }

  /**
   * Audit E11: whether the upstream iterator ends with an error or **ends
   * normally** (peer closed), the feed has stopped producing — we must alert
   * and rebuild the subscription with backoff, or last freezes forever, later
   * acquires reuse the same dead feed, and the polling path evaluates
   * triggers on stale prices.
   */
  private async pump(): Promise<void> {
    let attempt = 0;
    while (!this.closed) {
      try {
        for await (const value of this.sub) {
          if (this.closed) return;
          this.last = value;
          this.lastAt = Date.now();
          attempt = 0; // a received value means the link has recovered
          for (const listener of this.listeners) {
            try {
              listener(value);
            } catch (e) {
              console.warn(
                `[price-bus] listener failed ${this.label}: ${errMsg(e)}`,
              );
            }
          }
        }
        if (this.closed) return;
        console.error(
          `[ALERT][price-bus] feed ended ${this.label}, resubscribe`,
        );
      } catch (e) {
        if (this.closed) return;
        console.error(
          `[ALERT][price-bus] feed died ${this.label}: ${errMsg(e)}, resubscribe`,
        );
      }
      const base = reconnectDelayMs(attempt);
      attempt += 1;
      await sleep(Math.round(base * (0.8 + Math.random() * 0.4)));
      if (this.closed) return;
      try {
        this.sub.unsubscribe();
      } catch {
        // The old subscription is dead; a failed unsubscribe doesn't matter
      }
      try {
        this.sub = this.create();
      } catch (e) {
        console.error(
          `[ALERT][price-bus] resubscribe failed ${this.label}: ${errMsg(e)}`,
        );
        // The next for-await throws immediately and backs off again (attempt
        // was already incremented, so no busy-wait)
        this.sub = emptySubscription<T>();
      }
    }
  }

  close(): void {
    this.closed = true;
    this.sub.unsubscribe();
  }
}

/**
 * Placeholder subscription when a rebuild fails: ends immediately, leaving
 * pump's backoff loop to retry next round
 */
function emptySubscription<T>(): Subscription<T> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      return {
        next: () => Promise.resolve({ done: true, value: undefined }),
      };
    },
    unsubscribe() {},
  };
}

interface Entry {
  feed: Feed<unknown>;
  refs: number;
}

export class PriceBus {
  private entries = new Map<string, Entry>();

  /** Option/perp ticker subscription; returns an unsubscribe function */
  subscribeTicker(
    marketEnv: MarketEnv,
    ref: InstrumentRef,
    listener?: Listener<Ticker>,
  ): () => void {
    const key = `tkr:${ref.exchange}:${marketEnv}:${ref.marketType}:${ref.symbol}`;
    return this.acquire(
      key,
      () => getPublicClient(ref.exchange, marketEnv).watchTickers([ref]),
      listener as Listener<unknown> | undefined,
    );
  }

  /**
   * Audit E11: a cached value not updated within maxAgeMs counts as
   * unavailable and returns undefined (prevents false triggers on stale
   * prices)
   */
  lastTicker(
    marketEnv: MarketEnv,
    ref: InstrumentRef,
    maxAgeMs = DEFAULT_MAX_AGE_MS,
  ): Ticker | undefined {
    const key = `tkr:${ref.exchange}:${marketEnv}:${ref.marketType}:${ref.symbol}`;
    return this.fresh(key, maxAgeMs) as Ticker | undefined;
  }

  /** Underlying USD index subscription */
  subscribeIndex(
    exchange: InstrumentRef['exchange'],
    marketEnv: MarketEnv,
    underlying: OptionUnderlying,
    listener?: Listener<IndexPrice>,
  ): () => void {
    const key = `idx:${exchange}:${marketEnv}:${underlying}`;
    return this.acquire(
      key,
      () => getPublicClient(exchange, marketEnv).watchIndexPrices([underlying]),
      listener as Listener<unknown> | undefined,
    );
  }

  /** Audit E11: same as lastTicker; too old counts as unavailable */
  lastIndex(
    exchange: InstrumentRef['exchange'],
    marketEnv: MarketEnv,
    underlying: OptionUnderlying,
    maxAgeMs = DEFAULT_MAX_AGE_MS,
  ): IndexPrice | undefined {
    const key = `idx:${exchange}:${marketEnv}:${underlying}`;
    return this.fresh(key, maxAgeMs) as IndexPrice | undefined;
  }

  /** Audit E11: cache read with a freshness gate */
  private fresh(key: string, maxAgeMs: number): unknown {
    const feed = this.entries.get(key)?.feed;
    if (!feed) return undefined;
    return isFresh(feed.lastAt, Date.now(), maxAgeMs) ? feed.last : undefined;
  }

  private acquire(
    key: string,
    create: () => Subscription<unknown>,
    listener?: Listener<unknown>,
  ): () => void {
    let entry = this.entries.get(key);
    if (!entry) {
      // Audit E11: hand the subscription factory to the Feed, which backs off
      // and rebuilds by itself after a drop
      entry = { feed: new Feed(create, key), refs: 0 };
      this.entries.set(key, entry);
    }
    entry.refs += 1;
    if (listener) entry.feed.listeners.add(listener);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.entries.get(key);
      if (!current) return;
      if (listener) current.feed.listeners.delete(listener);
      current.refs -= 1;
      if (current.refs <= 0) {
        current.feed.close();
        this.entries.delete(key);
      }
    };
  }

  close(): void {
    for (const entry of this.entries.values()) entry.feed.close();
    this.entries.clear();
  }
}
