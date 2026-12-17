import { afterEach, describe, expect, test } from 'bun:test';
import { marketCircuitOpen } from './option-order';
import { redis } from './redis';

/**
 * Reading the circuit-breaker flag must have a timeout (#1100): when Redis is
 * down, ioredis's offline queue takes ~10.5s to reject, stalling every single
 * request at the open-position entry. Here get never returns, simulating that
 * queueing.
 */
const originalGet = redis.get.bind(redis);

afterEach(() => {
  redis.get = originalGet;
});

describe('marketCircuitOpen', () => {
  test('fails open within ~2s when Redis reads do not come back (no circuit break)', async () => {
    redis.get = (() => new Promise(() => {})) as typeof redis.get;
    const t = Date.now();
    expect(await marketCircuitOpen('okx')).toBe(false);
    const took = Date.now() - t;
    expect(took).toBeGreaterThanOrEqual(1_900);
    expect(took).toBeLessThan(3_000);
  });

  test('breaks the circuit when marked disconnected', async () => {
    redis.get = (async () =>
      JSON.stringify({ state: 'disconnected' })) as typeof redis.get;
    expect(await marketCircuitOpen('okx')).toBe(true);
  });
});
