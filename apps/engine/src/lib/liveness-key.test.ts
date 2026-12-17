import { describe, expect, test } from 'bun:test';
import {
  ENGINE_MONITOR_ALIVE_KEY,
  ENGINE_MONITOR_ALIVE_TTL_MS,
} from '@hoko/schemas';
import { LivenessKey, type LivenessRedis } from './liveness-key';

/**
 * Pinned assertion on the key (#1856). api pins the same literal
 * (apps/api/src/routes/platform-status.test.ts): engine writes it, api reads
 * it, and a rename on one side alone would show every user "monitor down"
 * with no error anywhere. Change both sides together.
 */
describe('ENGINE_MONITOR_ALIVE_KEY (cross-process contract)', () => {
  test('is engine:alive:conditional', () => {
    expect(ENGINE_MONITOR_ALIVE_KEY).toBe('engine:alive:conditional');
  });
});

/** In-memory Redis with just SET PX and the delete-if-ours script */
function fakeRedis(opts: { failSet?: boolean } = {}) {
  const store = new Map<string, { value: string; px: number }>();
  const calls: string[] = [];
  let releaseSet: (() => void) | undefined;
  const client = {
    async set(key: string, value: string, _px: 'PX', ttl: number) {
      calls.push('set');
      if (opts.failSet) throw new Error('ECONNREFUSED');
      if (holdSets) await new Promise<void>((r) => (releaseSet = r));
      store.set(key, { value, px: ttl });
      return 'OK';
    },
    async eval(_script: string, _n: number, key: string, prefix: string) {
      calls.push('eval');
      const cur = store.get(key);
      if (cur?.value.startsWith(prefix)) {
        store.delete(key);
        return 1;
      }
      return 0;
    },
  };
  let holdSets = false;
  return {
    client: client as unknown as LivenessRedis,
    store,
    calls,
    hold: () => {
      holdSets = true;
    },
    release: () => releaseSet?.(),
  };
}

describe('LivenessKey', () => {
  test('a beat writes the key with the TTL and a timestamp', async () => {
    const r = fakeRedis();
    const k = new LivenessKey(r.client, 'k', ENGINE_MONITOR_ALIVE_TTL_MS);
    const before = Date.now();
    await k.beat();
    const v = r.store.get('k');
    expect(v?.px).toBe(ENGINE_MONITOR_ALIVE_TTL_MS);
    const ts = Number(v?.value.split('|')[1]);
    expect(ts).toBeGreaterThanOrEqual(before);
  });

  test('stop deletes our own key, then no further beats', async () => {
    const r = fakeRedis();
    const k = new LivenessKey(r.client, 'k', 30_000);
    await k.beat();
    await k.stop();
    expect(r.store.has('k')).toBe(false);
    await k.beat();
    expect(r.store.has('k')).toBe(false);
  });

  test("stop leaves a successor's key alone (rolling deploy)", async () => {
    const r = fakeRedis();
    const old = new LivenessKey(r.client, 'k', 30_000);
    const next = new LivenessKey(r.client, 'k', 30_000);
    await old.beat();
    await next.beat();
    await old.stop();
    expect(r.store.has('k')).toBe(true);
  });

  test('stop waits for a beat in flight, so the key is not resurrected', async () => {
    const r = fakeRedis();
    r.hold();
    const k = new LivenessKey(r.client, 'k', 30_000);
    void k.beat();
    const stopped = k.stop();
    r.release();
    await stopped;
    expect(r.store.has('k')).toBe(false);
  });

  test('a beat still pending is not stacked', async () => {
    const r = fakeRedis();
    r.hold();
    const k = new LivenessKey(r.client, 'k', 30_000);
    void k.beat();
    void k.beat();
    void k.beat();
    expect(r.calls.filter((c) => c === 'set')).toHaveLength(1);
    r.release();
  });

  test('a Redis error never throws to the loop', async () => {
    const r = fakeRedis({ failSet: true });
    let t = 0;
    const k = new LivenessKey(r.client, 'k', 30_000, 5_000, () => t);
    await expect(k.beat()).resolves.toBeUndefined();
    // and tries again after the interval (not on every row meanwhile)
    t = 1_000;
    await k.beat();
    expect(r.calls.filter((c) => c === 'set')).toHaveLength(1);
    t = 5_000;
    await k.beat();
    expect(r.calls.filter((c) => c === 'set')).toHaveLength(2);
    await expect(k.stop()).resolves.toBeUndefined();
  });
});

/**
 * Redis with real expiry on a fake clock, for the "progress" contract: the
 * monitor beats after its scan and after every row, LivenessKey throttles
 */
function expiringRedis(clock: () => number) {
  const store = new Map<string, { value: string; expiresAt: number }>();
  let sets = 0;
  const client = {
    async set(key: string, value: string, _px: 'PX', ttl: number) {
      sets += 1;
      store.set(key, { value, expiresAt: clock() + ttl });
      return 'OK';
    },
    async eval() {
      return 0;
    },
  };
  return {
    client: client as unknown as LivenessRedis,
    alive: (key: string) => {
      const v = store.get(key);
      return v !== undefined && clock() < v.expiresAt;
    },
    sets: () => sets,
  };
}

describe('LivenessKey driven by progress (scan + every row)', () => {
  const TTL = ENGINE_MONITOR_ALIVE_TTL_MS;

  test('beats closer together than the interval are one write', async () => {
    let t = 0;
    const r = expiringRedis(() => t);
    const k = new LivenessKey(r.client, 'k', TTL, 5_000, () => t);
    for (let i = 0; i < 100; i++) {
      t = i * 10; // a hundred fast rows within one second
      await k.beat();
    }
    expect(r.sets()).toBe(1);
  });

  test('a slow round that keeps moving never lapses', async () => {
    let t = 0;
    const r = expiringRedis(() => t);
    const k = new LivenessKey(r.client, 'k', TTL, 5_000, () => t);
    await k.beat(); // scan done
    // 40 rows at 4s each: the round takes 160s, far past the TTL
    for (let row = 0; row < 40; row++) {
      for (let s = 0; s < 4; s++) {
        t += 1_000;
        expect(r.alive('k')).toBe(true);
      }
      await k.beat(); // row done
    }
    expect(r.alive('k')).toBe(true);
    // Throttled: about one write per 5s, not one per row
    expect(r.sets()).toBeLessThanOrEqual(Math.ceil(160_000 / 5_000) + 1);
  });

  test('stuck on one row: the key expires one TTL after the last progress', async () => {
    let t = 0;
    const r = expiringRedis(() => t);
    const k = new LivenessKey(r.client, 'k', TTL, 5_000, () => t);
    await k.beat(); // scan done
    t = 6_000;
    await k.beat(); // row 1 done — last progress, written at 6s
    // row 2 never returns: no more beats
    t = 6_000 + TTL - 1;
    expect(r.alive('k')).toBe(true);
    t = 6_000 + TTL;
    expect(r.alive('k')).toBe(false);
  });

  test('a throttled beat does not extend the key (it was never written)', async () => {
    let t = 0;
    const r = expiringRedis(() => t);
    const k = new LivenessKey(r.client, 'k', TTL, 5_000, () => t);
    await k.beat(); // written at 0
    t = 4_000;
    await k.beat(); // throttled
    t = TTL;
    expect(r.alive('k')).toBe(false);
  });
});
