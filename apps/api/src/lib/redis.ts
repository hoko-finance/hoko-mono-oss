import { Redis } from 'ioredis';
import { env } from './env';

/**
 * Regular command connection (idempotency locks, rate-limit counters, cache)
 */
export const redis = new Redis(env.REDIS_URL, { lazyConnect: true });

// Without a listener ioredis floods the log with "Unhandled error event" on
// every failed reconnect; Redis being unavailable is a degradable failure
// (rate limiting falls back to in-memory counters), so throttled logging is
// enough
let lastErrorLogAt = 0;
redis.on('error', (err: Error) => {
  const now = Date.now();
  if (now - lastErrorLogAt > 30_000) {
    lastErrorLogAt = now;
    console.error(`[redis] ${err.message}`);
  }
});

/**
 * Dedicated subscriber connection (a regular connection can't be reused in
 * ioredis subscriber mode)
 */
export function createSubscriber(): Redis {
  return new Redis(env.REDIS_URL, { lazyConnect: true });
}

/**
 * Subscription retry cadence: retry 5s after the first failure, doubling each
 * time, capped at 30s
 */
const SUBSCRIBE_RETRY_INITIAL_MS = 5_000;
const SUBSCRIBE_RETRY_MAX_MS = 30_000;

/** The parts of a connection subscribeWithRetry uses (tests can pass a fake) */
export type SubscribeConn = Pick<Redis, 'subscribe' | 'psubscribe' | 'status'>;

/**
 * Subscribe, retrying with backoff on failure, until it succeeds or the
 * connection is closed (`status === 'end'`).
 *
 * Why not "subscribe once, log on failure" (#1099): ioredis auto-resubscribe
 * only covers channels that **once got a success ack**. If Redis is
 * unreachable when api starts (down, or systemd started api first), the
 * subscription waits in the offline queue through 20 reconnects (~10.5s) and
 * is then rejected with `MaxRetriesPerRequestError` — as far as ioredis is
 * concerned it never happened, and it isn't restored when Redis comes back.
 * Result: all WS market data and account pushes are dead until api restarts,
 * while the process looks perfectly healthy.
 *
 * Not solved by setting `maxRetriesPerRequest: null` on the subscriber
 * connection (letting the subscription wait in the queue forever): then
 * `quit()` in the shutdown flow would also wait forever while Redis is down.
 */
export function subscribeWithRetry(
  conn: SubscribeConn,
  opts: {
    kind: 'subscribe' | 'psubscribe';
    channels: string[];
    /** Log prefix, e.g. `ws` / `positions-stream` */
    label: string;
    initialDelayMs?: number;
    maxDelayMs?: number;
  },
): void {
  const initial = opts.initialDelayMs ?? SUBSCRIBE_RETRY_INITIAL_MS;
  const max = opts.maxDelayMs ?? SUBSCRIBE_RETRY_MAX_MS;
  const what = opts.channels.join(' ');
  let attempt = 0;
  const run = (): void => {
    if (conn.status === 'end') return;
    attempt += 1;
    const p =
      opts.kind === 'psubscribe'
        ? conn.psubscribe(...opts.channels)
        : conn.subscribe(...opts.channels);
    p.then(
      () => {
        console.log(
          `[${opts.label}] redis subscribed ${what}${attempt > 1 ? ` (attempt ${attempt})` : ''}`,
        );
      },
      (e: unknown) => {
        if (conn.status === 'end') return;
        const delay = Math.min(initial * 2 ** (attempt - 1), max);
        // Each failure already sits ~10s in the offline queue, so logging every
        // one won't flood; while pushes are missing the frontend falls back to
        // REST polling. What matters here is that "never subscribed" is visible
        console.warn(
          `[${opts.label}] redis subscribe failed (attempt ${attempt}), retry in ${delay}ms: ${e instanceof Error ? e.message : e}`,
        );
        const t = setTimeout(run, delay);
        t.unref?.();
      },
    );
  };
  run();
}

/**
 * Close a connection gracefully: QUIT first (finish commands already sent,
 * then disconnect), force-disconnect on failure. Under lazyConnect, QUIT on a
 * never-connected connection throws directly; that's a normal path, not
 * logged.
 */
export async function closeRedisConnection(conn: Redis): Promise<void> {
  try {
    await conn.quit();
  } catch {
    conn.disconnect();
  }
}

/**
 * Close the regular command connection (called at the end of shutdown, when
 * no new commands are being issued)
 */
export function closeRedis(): Promise<void> {
  return closeRedisConnection(redis);
}
