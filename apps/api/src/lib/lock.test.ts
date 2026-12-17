import { afterEach, describe, expect, test } from 'bun:test';
import {
  closeLockKey,
  LockUnavailableError,
  tpslOrderLockKey,
  tpslPropagateLockKey,
  withRequiredLock,
} from './lock';
import { redis } from './redis';

/**
 * Pinned assertion for the key format. engine has a verbatim identical test
 * (apps/engine/src/lib/lock.test.ts) — both sides lock the same resource
 * (closing the same contract on the same account); if the key drifts on one
 * side they lock different things, mutual exclusion silently fails, and that
 * kind of failure produces no runtime error at all. Changing the key format
 * must happen on both sides, or these two tests fail.
 */
describe('closeLockKey (cross-process contract)', () => {
  test('format is fixed as lock:close:{accountId}:{symbol}', () => {
    expect(closeLockKey('acct-1', 'BTC-USD-250101-100000-C')).toBe(
      'lock:close:acct-1:BTC-USD-250101-100000-C',
    );
  });

  test('both account and contract are part of the key (different accounts/contracts do not block each other)', () => {
    expect(closeLockKey('a', 'SYM')).not.toBe(closeLockKey('b', 'SYM'));
    expect(closeLockKey('a', 'SYM1')).not.toBe(closeLockKey('a', 'SYM2'));
  });
});

/**
 * The tpsl orchestration lock's key format is also a cross-process contract:
 * api routes and engine's propagation worker may change the same order's leg
 * set concurrently. Lock order is fixed: `lock:close` → `lock:tpsl-order`.
 */
describe('tpslOrderLockKey / tpslPropagateLockKey (cross-process contract)', () => {
  test('order level: lock:tpsl-order:{localOrderId}', () => {
    expect(tpslOrderLockKey('ord-1')).toBe('lock:tpsl-order:ord-1');
  });

  test('template level: lock:tpsl-propagate:{templateId}', () => {
    expect(tpslPropagateLockKey('tpl-1')).toBe('lock:tpsl-propagate:tpl-1');
  });

  test('prefix differs from the close lock (the two locks are held stacked in order and must not displace each other)', () => {
    expect(tpslOrderLockKey('x')).not.toBe(closeLockKey('x', 'x'));
  });
});

/**
 * Pinned assertion for the division of labor (**don't swap them**): the exit
 * channel is fail-open, tpsl orchestration is fail-closed. This split exists
 * only in comments and call sites; pin it statically so that someone at
 * least shouts when the wrong side is used.
 */
describe('division of labor between lock primitives', () => {
  test('withLock stays fail-open, withRequiredLock is not fail-open', async () => {
    const src = await Bun.file(new URL('./lock.ts', import.meta.url)).text();
    // withLock's fail-open warning
    expect(src).toContain('proceeding unlocked');
    // withRequiredLock's hard failure
    expect(src).toContain('LockUnavailableError');
    // withRequiredLock must never contain a fail-open pass-through
    // comment/implementation
    const required = src.slice(
      src.indexOf('export async function withRequiredLock'),
    );
    expect(required).not.toContain('proceeding unlocked');
  });
});

/**
 * An abandoned lock attempt leaves no residue (#1101): after a lock timeout,
 * SET NX may still land when Redis recovers, so it must be followed by a
 * RELEASE with the **same token**. Here SET replies OK only after 2.5s
 * (simulating landing after offline queueing) to see whether
 * withRequiredLock sends the release when it gives up on timeout.
 */
describe('withRequiredLock acquire timeout', () => {
  const originalSet = redis.set.bind(redis);
  const originalEval = redis.eval.bind(redis);
  afterEach(() => {
    redis.set = originalSet;
    redis.eval = originalEval;
  });

  test('throws LockUnavailableError and sends a follow-up RELEASE with the same token', async () => {
    const order: string[] = [];
    let setToken: unknown;
    let evalArgs: unknown[] = [];
    redis.set = ((_key: string, token: string) => {
      order.push('set');
      setToken = token;
      return new Promise((r) => setTimeout(() => r('OK'), 2_500));
    }) as unknown as typeof redis.set;
    redis.eval = (async (...args: unknown[]) => {
      order.push('eval');
      evalArgs = args;
      return 1;
    }) as unknown as typeof redis.eval;

    let ran = false;
    const p = withRequiredLock('lock:close:t:SYM', 30_000, async () => {
      ran = true;
    });
    await expect(p).rejects.toBeInstanceOf(LockUnavailableError);
    expect(ran).toBe(false);
    expect(order).toEqual(['set', 'eval']);
    expect(String(evalArgs[0])).toContain("redis.call('del', KEYS[1])");
    expect(evalArgs.slice(1)).toEqual([1, 'lock:close:t:SYM', setToken]);
  });
});
