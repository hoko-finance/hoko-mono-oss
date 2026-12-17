/**
 * Engine monitor liveness key, both ends against a real Redis (#1856): the
 * engine writer (`LivenessKey`) and api's reader (`readMonitorKey`). Skips
 * when Redis is unreachable, red under `REQUIRE_TEST_INFRA=1`.
 *
 * The unit tests on each side use fakes; this pins what only a real Redis
 * can: the TTL really expires the key, and the delete-if-ours Lua script
 * really matches our value and leaves a successor's alone. Uses a test key,
 * not `ENGINE_MONITOR_ALIVE_KEY`, so a dev api on the same Redis never sees
 * a fake "ok".
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { redis as apiRedis } from '../apps/api/src/lib/redis';
import { readMonitorKey } from '../apps/api/src/routes/platform-status';
import { LivenessKey } from '../apps/engine/src/lib/liveness-key';
import { redis } from '../apps/engine/src/lib/redis';
import { infraUp } from './infra';

const REDIS_UP = await infraUp({
  tag: 'engine-monitor-liveness',
  probe: () => Promise.all([redis.ping(), apiRedis.ping()]),
  what: 'Redis',
  group: '平台监控存活键',
});

const KEY = 'test:1856:engine-alive';

afterAll(() => {
  if (REDIS_UP) void redis.del(KEY);
});

describe.skipIf(!REDIS_UP)('engine monitor liveness key (#1856)', () => {
  test('beat → ok; TTL lapses → down', async () => {
    await redis.del(KEY);
    expect(await readMonitorKey(KEY)).toBe('down');
    const k = new LivenessKey(redis, KEY, 300);
    await k.beat();
    expect(await readMonitorKey(KEY)).toBe('ok');
    const pttl = await redis.pttl(KEY);
    expect(pttl).toBeGreaterThan(0);
    expect(pttl).toBeLessThanOrEqual(300);
    await Bun.sleep(400);
    expect(await readMonitorKey(KEY)).toBe('down');
  });

  test('stop deletes our key at once', async () => {
    const k = new LivenessKey(redis, KEY, 30_000);
    await k.beat();
    await k.stop();
    expect(await readMonitorKey(KEY)).toBe('down');
  });

  test("stop leaves a successor's key alone", async () => {
    const old = new LivenessKey(redis, KEY, 30_000);
    const next = new LivenessKey(redis, KEY, 30_000);
    await old.beat();
    await next.beat();
    await old.stop();
    expect(await readMonitorKey(KEY)).toBe('ok');
    await next.stop();
    expect(await readMonitorKey(KEY)).toBe('down');
  });
});
