import {
  ENGINE_MONITOR_ALIVE_KEY,
  type MonitorStatus,
  platformStatus,
} from '@hoko/schemas';
import { createRoute, OpenAPIHono } from '@hono/zod-openapi';
import { redis } from '../lib/redis';
import { publicRateLimit } from '../middleware/rate-limit';

/**
 * Platform status (#1856): is engine's conditional-order monitor running?
 * Hoko-monitored TP/SL only fire while it is, and before this nothing told
 * the user it wasn't. engine refreshes `ENGINE_MONITOR_ALIVE_KEY`
 * as its poll loop makes progress (see that constant in @hoko/schemas).
 *
 * - Public and account-free: the answer is the same for everyone, and a
 *   future public status page reads the same endpoint.
 * - Per-IP rate limit, and the answer is cached in process for a few
 *   seconds: every open terminal polls this, and N tabs must not become N
 *   Redis reads.
 * - Redis unreadable → `unknown`, never `down`: it says nothing about
 *   engine, and a red "monitor down" over a Redis blip would scare users
 *   into acting on their positions for no reason.
 */

/** In-process cache; short against the engine TTL (30s) and web poll (30s) */
const CACHE_MS = 5_000;
/**
 * A read that takes longer is treated as Redis unavailable: ioredis queues
 * commands while reconnecting for ~10s, and this endpoint should answer
 * `unknown` promptly rather than hang the status bar
 */
const READ_TIMEOUT_MS = 1_500;

/** The Redis read this needs; tests pass a fake */
export type MonitorKeyReader = () => Promise<MonitorStatus>;

/** `key` is a parameter only so the real-Redis test needn't touch the live key */
export async function readMonitorKey(
  key: string = ENGINE_MONITOR_ALIVE_KEY,
): Promise<MonitorStatus> {
  // lazyConnect: until something else has used the connection it isn't open;
  // kick it and report unknown this time rather than wait
  if (redis.status === 'wait' || redis.status === 'end') {
    void redis.connect().catch(() => {});
    return 'unknown';
  }
  if (redis.status !== 'ready') return 'unknown';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const exists = await Promise.race([
      redis.exists(key),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), READ_TIMEOUT_MS);
      }),
    ]);
    return exists > 0 ? 'ok' : 'down';
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 60/min/IP: the web polls every 30s per tab, and a status page would poll
 * similarly. Above that it's a script
 */
const statusRateLimit = publicRateLimit({ windowMs: 60_000, max: 60 });

const statusRoute = createRoute({
  method: 'get',
  path: '/status',
  middleware: [statusRateLimit] as const,
  responses: {
    200: {
      description:
        '平台状态：条件单监控是否在跑（ok 在跑 / down 停了 / unknown 读不到）',
      content: { 'application/json': { schema: platformStatus } },
    },
    429: { description: '按 IP 限速' },
  },
});

export function createPlatformStatusRoutes(
  read: MonitorKeyReader = () => readMonitorKey(),
  now: () => number = Date.now,
) {
  let cached: { monitor: MonitorStatus; at: number } | undefined;
  // Single flight: concurrent requests on an expired cache share one read
  let inflight: Promise<MonitorStatus> | undefined;
  const current = async (): Promise<MonitorStatus> => {
    if (cached && now() - cached.at < CACHE_MS) return cached.monitor;
    inflight ??= read()
      .catch((): MonitorStatus => 'unknown')
      .then((monitor) => {
        cached = { monitor, at: now() };
        return monitor;
      })
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  };
  return new OpenAPIHono().openapi(statusRoute, async (c) => {
    // Shared caches (CDN, service worker) mustn't hold a stale "ok"
    c.header('Cache-Control', 'no-store');
    return c.json({ monitor: await current() }, 200);
  });
}

export const platformStatusRoutes = createPlatformStatusRoutes();
