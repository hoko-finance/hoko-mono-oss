/**
 * Source-text guards for engine's conditional-order paths.
 *
 * Moved here from apps/engine/src/lib/lock.test.ts and
 * apps/engine/src/conditional-orders/monitor.generation.test.ts (#1475):
 * they scan apps/engine/src/conditional-orders/ as a directory via
 * tests/helpers/source-scan, and an app test importing from the tests
 * workspace would make ci-affected treat engine as depending on it. Comments
 * and intent are unchanged.
 */
import { describe, expect, test } from 'bun:test';
import {
  countIn,
  dirSource,
  ENGINE_CONDITIONAL_DIR,
  functionBody,
  maskNonCode,
} from './helpers/source-scan';

/**
 * Cross-process consistency of the close-lock TTL.
 * `lock:close:{accountId}:{symbol}` is one lock contended by api and engine,
 * so its TTL must be sized to **the longest critical section of any holder**;
 * three independent values lead to "enough by api's path, but expires halfway
 * through engine's" — letting a second closer through is exactly the
 * oversell this lock exists to block. Pin all three to the same value
 * statically, so changing one and missing two makes some noise.
 */
describe('close lock TTL (three places must use the same value)', () => {
  const ttlOf = (src: string) =>
    src.match(/const CLOSE_LOCK_TTL_MS = ([\d_]+);/)?.[1];

  test('engine executor / api option-order / api perp-order use the same value', async () => {
    const read = (rel: string) =>
      Bun.file(new URL(`../${rel}`, import.meta.url)).text();
    // engine side: anywhere under conditional-orders/ (#1475) — the close
    // path is being split out of executor.ts
    const executor = dirSource(ENGINE_CONDITIONAL_DIR);
    const [optionOrder, perpOrder] = await Promise.all([
      read('apps/api/src/lib/option-order.ts'),
      read('apps/api/src/lib/perp-order.ts'),
    ]);
    const ttl = ttlOf(executor);
    // 60s was the old budget, estimated on "cancel only one conflicting
    // order, re-check IOC only once"; it doesn't cover the three stages
    // scanForeignSellReserved + closeQtyGrid + confirmFinal
    expect(Number(ttl?.replace(/_/g, ''))).toBeGreaterThanOrEqual(120_000);
    expect(ttlOf(optionOrder)).toBe(ttl);
    expect(ttlOf(perpOrder)).toBe(ttl);
  });

  /**
   * The critical section must be **bounded**, or no TTL is large enough: all
   * three lock-holding close paths cancel conflicting orders on the same
   * instrument one by one (10s timeout each); with no cap on the count, the
   * critical section grows linearly with resting orders (grid strategies
   * routinely rest dozens of limit orders on one instrument) — the lock
   * expiring mid-order lets a second closer through, exactly the oversell
   * this lock exists to block. All three share one value, and each actually
   * uses it to truncate.
   */
  test('the cancel-conflicting-orders loops on all three close paths are bounded with the same limit', async () => {
    const read = (rel: string) =>
      Bun.file(new URL(`../${rel}`, import.meta.url)).text();
    // engine side: anywhere under conditional-orders/ (#1475) — the close
    // path is being split out of executor.ts
    const executor = dirSource(ENGINE_CONDITIONAL_DIR);
    const [optionOrder, perpOrder] = await Promise.all([
      read('apps/api/src/lib/option-order.ts'),
      read('apps/api/src/lib/perp-order.ts'),
    ]);
    const capOf = (src: string) =>
      src.match(/const CONFLICT_CANCEL_MAX = (\d+);/)?.[1];
    const cap = capOf(executor);
    expect(Number(cap)).toBeGreaterThan(0);
    expect(capOf(optionOrder)).toBe(cap);
    expect(capOf(perpOrder)).toBe(cap);
    // Declared but unused is the same as no cap
    expect(executor).toContain('slice(0, CONFLICT_CANCEL_MAX)');
    expect(perpOrder).toContain('slice(0, CONFLICT_CANCEL_MAX)');
    // The option side passes the cap down via opts (the open-position STP
    // path holds no lock and deliberately doesn't truncate)
    expect(optionOrder).toContain('max: CONFLICT_CANCEL_MAX');
  });
});

/**
 * Executor side: reconciling this generation's child order must come before
 * the position check / reservation. That unknown-outcome pending row counts
 * as reserved in reservedCloseQty — if reconciliation came later, this leg
 * would be squeezed into nothing_closable by its own in-flight row and never
 * reach reconciliation (step 4 of the Issue's live test).
 *
 * The execution body inside the close lock decrypts real credentials to
 * build a private client, out of reach for unit tests; here we pin the
 * ordering in the source + "exactly one copy", and the behavior is verified
 * end to end on demo trading by stage 2I of smoke-perp-staged-trailing.
 */
describe('executor: reconciles the child order of this generation before querying positions and computing reservations (#530)', () => {
  /*
   * Each method is located by its definition anywhere under
   * apps/engine/src/conditional-orders/
   * (#1475), not sliced out of executor.ts "up to the next `private async`":
   * the close paths are being split into sibling files, and a path-pinned
   * slice would turn the `not.toContain` check below vacuously green. The
   * helper throws if the definition is missing or ambiguous.
   */
  const body = (name: string) => {
    const b = functionBody(ENGINE_CONDITIONAL_DIR, name);
    expect(b.length).toBeGreaterThan(0);
    return b;
  };

  /**
   * Since #1490 there is **one** close skeleton (`placeClose`) for both
   * markets; the per-market steps are profile hooks. The guard is therefore
   * stricter than the old per-body "recoverAttempt before X if X appears":
   * every step must appear **exactly once**, in exactly this order, so a
   * step can neither be dropped, duplicated nor moved — and since the I/O
   * the old guard named (reservedCloseQty / cancelSellConflicts /
   * cancelSiblingCloseOrders) now runs inside the hooks, the next tests pin
   * that those primitives are reached **only** through the hooks.
   */
  const SKELETON_STEPS = [
    // in-lock re-read of the leg (3B)
    'db.query.conditionalOrders.findFirst(',
    'profile.resolveSides(',
    'this.closeClientFor(',
    // #530: reconcile this generation's child order first …
    'this.recoverAttempt(',
    // … then the live position, clearing, the in-lock target recompute
    // (after clearing: it must see what clearing read back), reservations
    'client.getPositions(',
    'profile.pickPosition(',
    'profile.clearConflicts(',
    'this.closeTarget(',
    'profile.reservedQty(',
    'profile.qtyGrid(',
    'alignCloseQty(',
    // #1546: the lock is confirmed right before the order goes out
    'lease.confirm(',
    'profile.priceAndPlace(',
  ];

  test('placeClose (the one close skeleton) runs its steps once each, in the #530 order', () => {
    const b = maskNonCode(body('placeClose'), { keepStrings: true });
    const at = SKELETON_STEPS.map((step) => ({
      step,
      count: countIn(b, step),
      idx: b.indexOf(step),
    }));
    for (const s of at) {
      expect({ step: s.step, count: s.count }).toEqual({
        step: s.step,
        count: 1,
      });
    }
    for (let i = 1; i < at.length; i++) {
      const prev = at[i - 1] as (typeof at)[number];
      const cur = at[i] as (typeof at)[number];
      expect({
        after: prev.step,
        step: cur.step,
        ordered: prev.idx < cur.idx,
      }).toEqual({ after: prev.step, step: cur.step, ordered: true });
    }
  });

  test('both markets go through the one skeleton under the close lock; no per-market close body is left', () => {
    const exec = maskNonCode(body('executeCloseIn'), { keepStrings: true });
    // closeTarget outside the lock (fast exit) comes before taking the lock,
    // and the lock callback is the skeleton, with the profile picked by row
    const outside = exec.indexOf('this.closeTarget(');
    const lock = exec.indexOf('withLock(');
    expect(outside).toBeGreaterThan(-1);
    expect(lock).toBeGreaterThan(outside);
    expect(exec).toContain('closeLockKey(account.id, row.symbol)');
    expect(countIn(exec, 'this.placeClose(')).toBe(1);
    expect(exec.indexOf('this.placeClose(')).toBeGreaterThan(lock);
    expect(exec).toContain('marketProfileOf(row)');
    expect(() =>
      functionBody(ENGINE_CONDITIONAL_DIR, 'placeClosePerp'),
    ).toThrow(/expected exactly one definition of placeClosePerp/);
  });

  test('clearing / reservation primitives are reached only through the profile hooks (never ahead of recoverAttempt)', () => {
    const all = dirSource(ENGINE_CONDITIONAL_DIR, { stripComments: true });
    // The executor binds each primitive once in closeOps; every other call
    // must sit in the hook that owns that step
    const from = all.indexOf('private readonly closeOps: CloseOps = {');
    expect(from).toBeGreaterThan(-1);
    const opsBlock = all.slice(from, all.indexOf('\n  };', from) + 5);
    const hook = (name: string) =>
      maskNonCode(body(name), { keepStrings: true });
    const owners: Record<string, string[]> = {
      '.cancelSellConflicts(': ['optionClearConflicts'],
      '.cancelSiblingCloseOrders(': ['perpClearConflicts'],
      '.scanForeignSellReserved(': ['optionReservedQty'],
      '.reservedCloseQty(': ['optionReservedQty', 'perpReservedQty'],
    };
    for (const [call, hooks] of Object.entries(owners)) {
      const perHook = hooks.map((h) => countIn(hook(h), call));
      expect({ call, perHook }).toEqual({ call, perHook: hooks.map(() => 1) });
      expect({ call, binding: countIn(opsBlock, call) }).toEqual({
        call,
        binding: 1,
      });
      expect({ call, total: countIn(all, call) }).toEqual({
        call,
        total: hooks.length + 1,
      });
    }
    // The hooks themselves never reconcile or read positions
    for (const h of [
      'optionClearConflicts',
      'perpClearConflicts',
      'optionReservedQty',
      'perpReservedQty',
    ]) {
      expect(hook(h)).not.toContain('recoverAttempt(');
      expect(hook(h)).not.toContain('getPositions(');
    }
  });

  test('recoverAttempt is the only lookup of the child order of this generation by clientOrderId (close side)', () => {
    for (const name of ['placeSell', 'placePerpCloseOrder']) {
      expect(body(name)).not.toContain('this.reconcile(client, ref, existing)');
    }
  });
});
