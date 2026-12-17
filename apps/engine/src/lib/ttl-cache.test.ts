import { describe, expect, test } from 'bun:test';
import { TtlCache } from './ttl-cache';

describe('TtlCache (#745)', () => {
  const clock = () => {
    let t = 1_000;
    return { now: () => t, advance: (ms: number) => (t += ms) };
  };

  test('same key loads once within the TTL; reloads after expiry', async () => {
    const c = clock();
    const cache = new TtlCache<number>(3_000, 10, c.now);
    let loads = 0;
    const load = async () => ++loads;
    expect(await cache.get('okx|live|BTC-C', load)).toBe(1);
    c.advance(2_999);
    expect(await cache.get('okx|live|BTC-C', load)).toBe(1);
    c.advance(1);
    expect(await cache.get('okx|live|BTC-C', load)).toBe(2);
    expect(loads).toBe(2);
  });

  test('different keys load independently', async () => {
    const cache = new TtlCache<string>(3_000);
    expect(await cache.get('a', async () => 'A')).toBe('A');
    expect(await cache.get('b', async () => 'B')).toBe('B');
  });

  test('a load failure is rethrown as is, not cached, and retried next time', async () => {
    const cache = new TtlCache<number>(3_000);
    await expect(
      cache.get('k', async () => {
        throw new Error('timed out');
      }),
    ).rejects.toThrow('timed out');
    expect(await cache.get('k', async () => 7)).toBe(7);
  });

  test('over the entry limit: expired entries are swept first, then the oldest is dropped if still over', async () => {
    const c = clock();
    const cache = new TtlCache<number>(1_000, 2, c.now);
    await cache.get('old', async () => 1);
    c.advance(1_000); // old expires
    await cache.get('a', async () => 2);
    await cache.get('b', async () => 3); // write sweeps out old
    let reloaded = 0;
    await cache.get('a', async () => ++reloaded);
    expect(reloaded).toBe(0); // a still present
    // Full and none expired → drop the oldest, a
    await cache.get('c', async () => 4);
    await cache.get('a', async () => ++reloaded);
    expect(reloaded).toBe(1);
  });
});
