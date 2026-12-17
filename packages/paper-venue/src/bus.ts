/**
 * The paper venue's push channel and small key-value settings (#1898),
 * both on the paper deployment's own Redis.
 *
 * ## Why Redis pub/sub for the private streams
 * A real venue pushes order / fill / position frames over its private WS;
 * the api and engine consume them through `watchOrders` & co. The paper
 * venue's writes happen in **two processes** (the api fills market orders
 * inline, the engine matcher #1900 fills resting ones and fires triggers),
 * so the push has to cross processes: whoever wrote the change publishes it,
 * every subscriber sees it. Frames are hints, like the venues' — the
 * snapshot reads (`getPositions` …) stay the authority; a lost frame only
 * delays a refresh, it never loses state.
 *
 * Every channel and key carries the `paper:` prefix. The paper deployment
 * has its own Redis already; the prefix is defense in depth so that a
 * misconfigured shared Redis still could not cross paper frames into a
 * live consumer's channel names (the api's are `ws:*`, `perp-sync:*` …).
 *
 * The interfaces are structural so this package needs no ioredis
 * dependency: `redisPaperBus` / `redisPaperKv` adapt any ioredis-shaped
 * client, tests use `memoryPaperBus` / `memoryPaperKv`.
 */

import type { PaperSource } from './store';

export interface PaperBus {
  publish(channel: string, message: string): Promise<void>;
  /** Returns the unsubscribe function */
  subscribe(
    channel: string,
    onMessage: (message: string) => void,
  ): Promise<() => void>;
}

export interface PaperKv {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

/** The subset of ioredis this package uses. */
export interface RedisLike {
  publish(channel: string, message: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  duplicate(): RedisSubscriberLike;
}

export interface RedisSubscriberLike {
  subscribe(channel: string): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  on(
    event: 'message',
    listener: (channel: string, message: string) => void,
  ): unknown;
}

export const PAPER_PREFIX = 'paper:';

/** Channel of one account's private frames: one wallet × one price source. */
export function paperAccountChannel(
  userId: string,
  source: PaperSource,
): string {
  return `${PAPER_PREFIX}acct:${userId}:${source}`;
}

/** Per-instrument leverage setting (setLeverage / getLeverage). */
export function paperLeverageKey(
  userId: string,
  source: PaperSource,
  symbol: string,
  marginMode: 'cross' | 'isolated',
): string {
  return `${PAPER_PREFIX}lev:${userId}:${source}:${symbol}:${marginMode}`;
}

/**
 * ioredis-backed bus. One dedicated subscriber connection per bus (a
 * subscribed ioredis connection cannot run other commands), shared by every
 * channel; the channel is unsubscribed when its last listener leaves.
 */
export function redisPaperBus(redis: RedisLike): PaperBus {
  let sub: RedisSubscriberLike | undefined;
  const listeners = new Map<string, Set<(m: string) => void>>();
  const subscriber = (): RedisSubscriberLike => {
    if (!sub) {
      sub = redis.duplicate();
      sub.on('message', (channel, message) => {
        for (const fn of listeners.get(channel) ?? []) fn(message);
      });
    }
    return sub;
  };
  return {
    async publish(channel, message) {
      await redis.publish(channel, message);
    },
    async subscribe(channel, onMessage) {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
        await subscriber().subscribe(channel);
      }
      set.add(onMessage);
      return () => {
        const current = listeners.get(channel);
        if (!current) return;
        current.delete(onMessage);
        if (current.size === 0) {
          listeners.delete(channel);
          void subscriber()
            .unsubscribe(channel)
            .catch(() => {});
        }
      };
    },
  };
}

export function redisPaperKv(redis: RedisLike): PaperKv {
  return {
    get: (key) => redis.get(key),
    async set(key, value) {
      await redis.set(key, value);
    },
  };
}

/** In-process bus (tests, single-process tools). */
export function memoryPaperBus(): PaperBus {
  const listeners = new Map<string, Set<(m: string) => void>>();
  return {
    async publish(channel, message) {
      for (const fn of listeners.get(channel) ?? []) fn(message);
    },
    async subscribe(channel, onMessage) {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(onMessage);
      return () => {
        set.delete(onMessage);
      };
    },
  };
}

export function memoryPaperKv(): PaperKv {
  const map = new Map<string, string>();
  return {
    get: async (key) => map.get(key) ?? null,
    set: async (key, value) => {
      map.set(key, value);
    },
  };
}
