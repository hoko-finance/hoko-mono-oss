/**
 * "Taking over again after stepping down" for the Telegram polling leader
 * (#1098; needs a reachable Redis, the whole group skips otherwise).
 *
 * Production Redis has no persistence: a restart = the lock key is wiped →
 * the lock holder's next renewal fails the token check → it steps down (stops
 * ingestion). After stepping down someone must grab the lock again, or nobody
 * in the whole deployment consumes updates, with no error at all — a process
 * elected at startup used to set no retry timer, which is exactly how it
 * silently stopped until the api restarted. Reading the code alone can't
 * reveal it (the comment says "重试定时器还在跑" (the retry timer is still
 * running)), so this runs against a real Redis.
 *
 * Ingestion itself is replaced with a fake via `telegramLeaderDeps` (the real
 * one would connect to Telegram), and the timing is shrunk to hundreds of
 * milliseconds.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { TelegramInbound } from '@hoko/notifications';
import { redis } from '../apps/api/src/lib/redis';
import {
  startTelegramBot,
  stopTelegramBot,
  telegramLeaderDeps,
} from '../apps/api/src/lib/telegram-link';
import { infraUp } from './infra';

const LOCK_KEY = 'lock:telegram-poll:leader';

const REDIS_UP = await infraUp({
  tag: 'telegram-leader',
  probe: () => redis.ping(),
  what: 'Redis',
  group: 'Telegram 主位接管测试',
});

/**
 * Don't touch the lock while another local instance is polling (shared dev
 * Redis)
 */
const LOCK_FREE = REDIS_UP && (await redis.exists(LOCK_KEY)) === 0;

async function waitFor(cond: () => boolean, ms = 3_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

afterAll(async () => {
  if (REDIS_UP) await stopTelegramBot();
});

describe.skipIf(!LOCK_FREE)('Telegram polling leader', () => {
  test('becomes leader at startup, yields after the lock key is cleared, and can take over again later', async () => {
    let starts = 0;
    let stops = 0;
    Object.assign(telegramLeaderDeps, {
      configured: () => true,
      inboundMode: () => 'polling' as const,
      startInbound: async () => {
        starts += 1;
        return {
          mode: 'polling',
          handleWebhook: async () => new Response(null),
          stop: async () => {
            stops += 1;
          },
        } satisfies TelegramInbound;
      },
      lockTtlMs: 2_000,
      renewMs: 100,
      retryMs: 200,
    });

    await startTelegramBot();
    expect(starts).toBe(1);
    expect(await redis.exists(LOCK_KEY)).toBe(1);

    // Simulate a Redis restart: the lock key is gone → the next renewal fails
    // the token check → step down
    await redis.del(LOCK_KEY);
    await waitFor(() => stops === 1);

    // After stepping down, the retry timer grabs the lock again and restarts
    // ingestion
    await waitFor(() => starts === 2);
    expect(await redis.exists(LOCK_KEY)).toBe(1);

    await stopTelegramBot();
    expect(stops).toBe(2);
    expect(await redis.exists(LOCK_KEY)).toBe(0);
  });
});
