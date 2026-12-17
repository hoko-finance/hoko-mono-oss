import { afterEach, describe, expect, test } from 'bun:test';
import { stubMethod } from '../test-support/account-context';
import { ConditionalExecutor } from './executor';
import { ConditionalOrderMonitor } from './monitor';

/**
 * #530: when a soft failure follows an unknown outcome (ack_unknown), the
 * generation number (state.attempts = clientOrderId's rN suffix) must not be
 * advanced — after a generation change, the unknown-outcome order would never
 * again be looked up by this leg under its original clientOrderId.
 *
 * On the monitor side a scripted executor drives the real executeInner →
 * settle → failOrRetry → reactivate, with only persistence / timers /
 * notifications stubbed (no DB, no timers). The assertion is on the `attempt`
 * handed to the executor each round — the generation number the executor
 * uses to build clientOrderId.
 */

type Outcome = Record<string, unknown>;

const ACK_UNKNOWN: Outcome = {
  ok: false,
  retriable: true,
  error: 'ack_unknown: okx request failed: /api/v5/trade/order',
  keepGeneration: true,
};
const soft = (reason: string): Outcome => ({ ok: true, placed: false, reason });
const hard = (error: string): Outcome => ({
  ok: false,
  retriable: true,
  error,
});

const account = { id: 'acct-1', exchange: 'okx', status: 'active' } as any;

function tracked(attempts = 0) {
  return {
    row: {
      id: 'leg-1',
      kind: 'tp',
      status: 'triggered',
      marketType: 'option',
      symbol: 'BTC-USD-260925-60000-C',
      clientOrderId: 'hkleg1',
      revision: 1,
      groupId: 'g-1',
      expiresAt: null,
      spec: {
        kind: 'tp',
        ratioPct: '50',
        execution: { type: 'market' },
        trigger: { source: 'premium', price: '0.05' },
      },
    },
    state: { attempts } as { attempts?: number },
    unsubs: [],
    executing: true,
    lastStatePersist: 0,
    cycleAttempts: 0,
    rearms: 0,
    rearmUntil: 0,
    entryWaits: 0,
  };
}

let restore: (() => void)[] = [];
afterEach(() => {
  for (const fn of restore.reverse()) fn();
  restore = [];
});

/**
 * Run the script round by round; return the attempt the executor received
 * each round and the in-memory row at the end
 */
async function run(script: Outcome[], t = tracked()) {
  const seen: number[] = [];
  let i = 0;
  const executor = {
    executeClose: async (args: { attempt: number }) => {
      seen.push(args.attempt);
      const next = script[i++];
      if (!next) throw new Error('script exhausted');
      return next;
    },
  };
  const m = new ConditionalOrderMonitor({} as any, executor as any);
  const events: string[] = [];
  restore.push(
    stubMethod(m, 'persistState', async () => {}),
    stubMethod(m, 'scheduleRetry', () => events.push('retry')),
    stubMethod(m, 'notifyFailed', () => {}),
    stubMethod(m, 'subscribeFeeds', () => {}),
    stubMethod(m, 'casUpdate', async (_t: unknown, patch: any) => {
      events.push(`cas:${patch.status}`);
      return true;
    }),
  );
  for (let n = 0; n < script.length; n++) {
    await (m as any).executeInner(t, account);
  }
  return { seen, t, events };
}

describe('soft failures do not bump the generation (#530)', () => {
  test('Issue timeline: ack_unknown → close_locked → nothing_closable, all three rounds use gen=0', async () => {
    const { seen, t } = await run([
      ACK_UNKNOWN,
      soft('close_locked'),
      soft('nothing_closable'),
    ]);
    // Before the fix it was [0, 0, 1] with attempts=2 at the end: nobody ever
    // looked up the gen=0 order again
    expect(seen).toEqual([0, 0, 0]);
    expect(t.state.attempts).toBe(0);
  });

  test('no soft-failure reason bumps the generation', async () => {
    for (const reason of [
      'no_position',
      'nothing_closable',
      'close_locked',
      'meta_unavailable',
      'price_band_blocked',
    ]) {
      const { seen, t } = await run([soft(reason), soft(reason)], tracked(3));
      expect({ reason, seen, gen: t.state.attempts }).toEqual({
        reason,
        seen: [3, 3],
        gen: 3,
      });
    }
  });

  test('bumps the generation only when reconciliation says "the exchange has no such order" (attempt_id_burnt), and only once', async () => {
    const { seen, t } = await run([
      ACK_UNKNOWN,
      soft('close_locked'),
      hard('attempt_id_burnt'),
      soft('nothing_closable'),
    ]);
    expect(seen).toEqual([0, 0, 0, 1]);
    expect(t.state.attempts).toBe(1);
  });

  test('control: hard failures that never placed an order (position query timeout etc.) still bump the generation — this change only touches soft failures and unknown outcomes', async () => {
    const { seen } = await run([
      hard('getPositions: timeout'),
      soft('close_locked'),
    ]);
    expect(seen[1]).toBe(1);
  });
});

describe('retries exhausted back to active: the generation basis follows the last failure (#530)', () => {
  // MAX_ATTEMPTS = 5: the 5th failure exhausts it; tp/sl returns to active
  // (reactivate)
  test('unknown outcome exhausted → back to active without bumping, the next trigger still reconciles by the original clientOrderId', async () => {
    const { seen, t, events } = await run([
      ACK_UNKNOWN,
      { ...ACK_UNKNOWN, error: 'ack_unknown: reconcile uncertain' },
      { ...ACK_UNKNOWN, error: 'ack_unknown: reconcile uncertain' },
      { ...ACK_UNKNOWN, error: 'ack_unknown: reconcile uncertain' },
      { ...ACK_UNKNOWN, error: 'ack_unknown: reconcile uncertain' },
    ]);
    expect(seen).toEqual([0, 0, 0, 0, 0]);
    expect(events.at(-1)).toBe('cas:active');
    expect(t.state.attempts).toBe(0);
  });

  test('soft failures exhausted (close_locked between ack_unknown) → back to active, also without bumping', async () => {
    const { seen, t, events } = await run([
      ACK_UNKNOWN,
      soft('close_locked'),
      soft('close_locked'),
      soft('close_locked'),
      soft('close_locked'),
    ]);
    expect(seen).toEqual([0, 0, 0, 0, 0]);
    expect(events.at(-1)).toBe('cas:active');
    expect(t.state.attempts).toBe(0);
  });

  test('control: hard failures that definitely never placed, exhausted → back to active with a bump (old basis unchanged)', async () => {
    const { t, events } = await run([
      hard('no_liquidity'),
      hard('no_liquidity'),
      hard('no_liquidity'),
      hard('no_liquidity'),
      hard('no_liquidity'),
    ]);
    expect(events.at(-1)).toBe('cas:active');
    // +1 for each of the 5 failures, +1 more for reactivate
    expect(t.state.attempts).toBe(6);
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
  // The source-order / "exactly one copy" checks of this group live in
  // tests/engine-source-guards.test.ts (#1475); the behavior check stays here
  test('the three states of recoverAttempt: unknown stays in the generation, only not_placed bumps it, no child order proceeds', async () => {
    const { db } = await import('../lib/db');
    const ex = new ConditionalExecutor();
    const args = { row: { id: 'leg-1', clientOrderId: 'hkleg1' }, attempt: 2 };
    let queried: unknown;
    let existing: object | undefined = { id: 'o-1', clientOrderId: 'hkleg1r2' };
    restore.push(
      stubMethod(db.query.orders, 'findFirst', async (q: unknown) => {
        queried = q;
        return existing;
      }),
    );
    const recover = () =>
      (ex as any).recoverAttempt({} as never, {} as never, args);

    restore.push(
      stubMethod(ex, 'reconcile', async () => ({ state: 'unknown' })),
    );
    expect(await recover()).toMatchObject({
      ok: false,
      retriable: true,
      keepGeneration: true,
    });
    expect(queried).toBeDefined();

    restore.push(
      stubMethod(ex, 'reconcile', async () => ({ state: 'not_placed' })),
    );
    const burnt = await recover();
    expect(burnt).toEqual({
      ok: false,
      retriable: true,
      error: 'attempt_id_burnt',
    });

    restore.push(
      stubMethod(ex, 'reconcile', async () => ({ state: 'placed' })),
      stubMethod(ex, 'closeFromReconciled', async () => ({
        ok: true,
        placed: true,
        localOrderId: 'o-1',
      })),
    );
    expect(await recover()).toMatchObject({ ok: true, placed: true });

    existing = undefined;
    expect(await recover()).toBeUndefined();
  });
});

/**
 * #547 item 5: after unknown outcomes are exhausted it returns to active
 * without a generation change (#530), and this generation must be carried to
 * **the next trigger** for reconciliation. The monitor records
 * `state.carriedAttempt`; the next trigger hands `carried` to the executor,
 * which, after claiming back the old order, judges whether it's enough
 * against this trigger's base (the executor half lives in
 * tests/carried-attempt-recover.test.ts, real DB).
 */
describe('generation carried across triggers (#547)', () => {
  async function drive(script: Outcome[], t = tracked()) {
    const seen: { attempt: number; carried: boolean | undefined }[] = [];
    let i = 0;
    const executor = {
      executeClose: async (args: { attempt: number; carried?: boolean }) => {
        seen.push({ attempt: args.attempt, carried: args.carried });
        const next = script[i++];
        if (!next) throw new Error('script exhausted');
        return next;
      },
    };
    const m = new ConditionalOrderMonitor({} as any, executor as any);
    restore.push(
      stubMethod(m, 'persistState', async () => {}),
      stubMethod(m, 'scheduleRetry', () => {}),
      stubMethod(m, 'notifyFailed', () => {}),
      stubMethod(m, 'subscribeFeeds', () => {}),
      stubMethod(m, 'casUpdate', async () => true),
    );
    for (let n = 0; n < script.length; n++) {
      await (m as any).executeInner(t, account);
    }
    return { seen, t };
  }
  const exhaust = Array.from({ length: 5 }, () => ({
    ...ACK_UNKNOWN,
    error: 'ack_unknown: reconcile uncertain',
  }));

  test('unknown outcome exhausted back to active → records carriedAttempt, the next trigger carries carried=true in the same generation', async () => {
    const { seen, t } = await drive([
      ...exhaust,
      // Next trigger: the executor claims back the old order, but it doesn't
      // cover this trigger's target → new generation tops up the close
      hard('carried_short:0.5/0.5'),
      soft('nothing_closable'),
    ]);
    expect(seen.slice(0, 5).every((s) => s.carried === false)).toBe(true);
    expect(seen[5]).toEqual({ attempt: 0, carried: true });
    // After the generation change it's no longer "the carried generation"
    expect(seen[6]).toEqual({ attempt: 1, carried: false });
    expect((t.state as { carriedAttempt?: number }).carriedAttempt).toBe(0);
  });

  test('control: hard failure that definitely never placed, exhausted (bumped) does not record carriedAttempt', async () => {
    const { seen, t } = await drive([
      ...Array.from({ length: 5 }, () => hard('no_liquidity')),
      soft('nothing_closable'),
    ]);
    expect((t.state as { carriedAttempt?: number }).carriedAttempt).toBe(
      undefined,
    );
    expect(seen.at(-1)?.carried).toBe(false);
  });
});
