/**
 * Cross-implementation regression test for the close lock (needs a reachable
 * Redis; the whole group skips automatically when unreachable).
 *
 * Why in the repo-root tests/ rather than inside an app: by design this file
 * imports the real lock modules of **both** api and engine. Putting it in
 * apps/api would make api import engine in reverse, violating the layering
 * rule "engine doesn't import apps/api; sharing goes only through packages";
 * the root is a neutral spot and honestly says "this tests a contract
 * between two apps".
 *
 * It covers **silent failure** risks — both copies run on their own and their
 * unit tests pass on their own, but once the key format or release semantics
 * drift on one side, mutual exclusion is gone with no error at all. Only
 * running both real modules together can catch it. Each app's lock.test.ts
 * pins only the key format (pure function, no Redis); this file adds the
 * behavior against real Redis.
 *
 * Not covered: the real timing of TTL expiry and failover after the lock
 * holder crashes (would need killing a process). The exchange-side
 * end-to-end concurrent close (real critical section + no oversell in the
 * end state) is in `tests/e2e/close-race.e2e.ts` — it places real orders, so
 * it's an explicit opt-in script rather than a test case, and `bun test`
 * won't pick it up.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
  closeLockKey as apiCloseLockKey,
  withLock as apiWithLock,
} from '../apps/api/src/lib/lock';
import { redis as apiRedis } from '../apps/api/src/lib/redis';
import {
  closeLockKey as engineCloseLockKey,
  withLock as engineWithLock,
} from '../apps/engine/src/lib/lock';
import { redis as engineRedis } from '../apps/engine/src/lib/redis';
import { infraUp } from './infra';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Redis liveness probe: skip the whole group when local/CI has no Redis,
 * rather than crashing the test suite
 */

const REDIS_UP = await infraUp({
  tag: 'lock-cross-impl',
  probe: () => apiRedis.ping(),
  what: 'Redis',
  group: '跨实现互斥测试',
});

// Test-only account/contract identifiers: can never collide with real keys
const ACCT = 'test-cross-impl-account';
const SYM = 'BTC-01JAN99-99999-P';
const OTHER_SYM = 'BTC-01JAN99-88888-P';

afterAll(() => {
  // Don't disconnect explicitly; the process exits when bun test ends. An
  // active disconnect would hand other test files running in parallel (if
  // they use redis too) a closed connection
  if (REDIS_UP) {
    void apiRedis.del(apiCloseLockKey(ACCT, SYM));
    void apiRedis.del(apiCloseLockKey(ACCT, OTHER_SYM));
  }
});

describe.skipIf(!REDIS_UP)(
  'close lock · api ↔ engine cross-implementation',
  () => {
    test('both sides compute the same key for the same (account, contract)', () => {
      expect(apiCloseLockKey(ACCT, SYM)).toBe(engineCloseLockKey(ACCT, SYM));
    });

    test('engine cannot take the lock while api holds it (engine conditional orders and a manual user close never sell independently)', async () => {
      const key = apiCloseLockKey(ACCT, SYM);
      await apiRedis.del(key);

      const held = apiWithLock(key, 10_000, async () => {
        await sleep(400);
        return 'api';
      });
      await sleep(100); // let api take the lock first
      const e = await engineWithLock(
        engineCloseLockKey(ACCT, SYM),
        10_000,
        async () => 'engine-body-ran',
      );
      const engineAcquired = e.acquired;
      const a = await held;

      expect(a.acquired).toBe(true);
      expect(engineAcquired).toBe(false);
    });

    test('api cannot take the lock while engine holds it (the reverse holds too)', async () => {
      const key = engineCloseLockKey(ACCT, SYM);
      await engineRedis.del(key);

      const held = engineWithLock(key, 10_000, async () => {
        await sleep(400);
        return 'engine';
      });
      await sleep(100);
      const a = await apiWithLock(
        apiCloseLockKey(ACCT, SYM),
        10_000,
        async () => 'api-body-ran',
      );
      const e = await held;

      expect(e.acquired).toBe(true);
      expect(a.acquired).toBe(false);
    });

    test('the side that fails to take the lock does not run fn (not "run later" but not at all)', async () => {
      const key = apiCloseLockKey(ACCT, SYM);
      await apiRedis.del(key);

      let bodyRuns = 0;
      const held = apiWithLock(key, 10_000, async () => {
        bodyRuns += 1;
        await sleep(300);
        return 1;
      });
      await sleep(100);
      await engineWithLock(engineCloseLockKey(ACCT, SYM), 10_000, async () => {
        bodyRuns += 1;
        return 2;
      });
      await held;

      expect(bodyRuns).toBe(1);
    });

    test('lock granularity is account × contract: different contracts never block each other', async () => {
      await apiRedis.del(apiCloseLockKey(ACCT, SYM));
      await apiRedis.del(apiCloseLockKey(ACCT, OTHER_SYM));

      const held = apiWithLock(apiCloseLockKey(ACCT, SYM), 5_000, async () => {
        await sleep(300);
        return 1;
      });
      await sleep(80);
      const other = await engineWithLock(
        engineCloseLockKey(ACCT, OTHER_SYM),
        5_000,
        async () => 2,
      );
      await held;

      expect(other.acquired).toBe(true);
    });

    test('released on normal completion (finally works), the next caller gets it immediately', async () => {
      const key = apiCloseLockKey(ACCT, SYM);
      await apiRedis.del(key);

      await apiWithLock(key, 10_000, async () => 'first');
      const leftover = await apiRedis.get(key);
      const second = await engineWithLock(
        engineCloseLockKey(ACCT, SYM),
        10_000,
        async () => 'second',
      );

      expect(leftover).toBeNull();
      expect(second.acquired).toBe(true);
    });

    test('token-compare release: after TTL expiry it never deletes a lock now owned by someone else', async () => {
      const key = apiCloseLockKey(ACCT, SYM);
      await apiRedis.del(key);
      // Simulate "A's lock expired and the key was taken by someone else",
      // with A reaching release only afterwards
      await apiRedis.set(key, 'someone-elses-token', 'PX', 5_000);

      // A acquiring with a tiny TTL is bound to fail (key taken), but even if
      // it reached release it must not delete by mistake. Construct the
      // stricter scenario directly: A gets the lock → waits until its own TTL
      // expires → someone else writes → A releases
      await apiRedis.del(key);
      await apiWithLock(key, 200, async () => {
        await sleep(350); // own TTL has expired
        await apiRedis.set(key, 'someone-elses-token', 'PX', 5_000);
      });

      expect(await apiRedis.get(key)).toBe('someone-elses-token');
      await apiRedis.del(key);
    });
  },
);

/**
 * fail-open is an explicit design trade-off, not an implementation detail:
 * when Redis is unavailable, execution is **allowed through**. If someone
 * changed the catch in lock.ts to rethrow, stop-losses/closes would be
 * blocked wholesale during Redis jitter — far worse than "no lock". Hence a
 * dedicated regression.
 *
 * Placed last in its own describe: it disconnects and reconnects the shared
 * redis connection, isolated from the connection-dependent cases above.
 */
describe.skipIf(!REDIS_UP)(
  'close lock · fail-open when Redis is unavailable',
  () => {
    test('runs fn even when taking the lock fails, and returns acquired=true', async () => {
      apiRedis.disconnect();
      try {
        let ran = false;
        const r = await apiWithLock(
          apiCloseLockKey(ACCT, 'FAILOPEN-SYM'),
          10_000,
          async () => {
            ran = true;
            return 'executed';
          },
        );
        expect(ran).toBe(true);
        expect(r.acquired).toBe(true);
      } finally {
        await apiRedis.connect().catch(() => {});
      }
    }, 15_000);
  },
);
