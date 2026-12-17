import { describe, expect, test } from 'bun:test';
import { API_POSITIONS_LANE_MAX, API_READ_SYNC_MAX } from '@hoko/db';
import {
  admitPositionsFastLane,
  admitReadTriggeredSync,
  admitStaleReadSync,
  createTriggerGate,
  type ReadSyncThrottle,
  readTriggerWouldStart,
  runIfAdmitted,
  triggeredSyncSkipCounts,
  triggerGateUsage,
} from './sync-trigger-gate';

/**
 * Checks for the concurrency gate on panel-read-triggered syncs (#835).
 *
 * Both failure directions are silent:
 * - degrading to "queueing" → read triggers pile up behind the gate; by the
 *   time one runs its read has long returned, stale data is pushed even
 *   later, and in-flight Promises keep accumulating;
 * - leaking slots → the gate narrows permanently one slot at a time until all
 *   read triggers are skipped and panel data stops updating, while the
 *   endpoints look fine with no errors at all.
 */

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('runIfAdmitted (in-house gate)', () => {
  test('once full, new triggers return undefined without calling or queuing; triggering works again after release', async () => {
    const gate = createTriggerGate(2);
    const a = deferred<string>();
    const b = deferred<string>();
    let skips = 0;
    const onSkip = () => {
      skips++;
    };

    const pa = runIfAdmitted(gate, () => a.promise, onSkip);
    const pb = runIfAdmitted(gate, () => b.promise, onSkip);
    expect(pa).toBeDefined();
    expect(pb).toBeDefined();
    expect(gate.active).toBe(2);

    let thirdRan = false;
    const third = runIfAdmitted(
      gate,
      async () => {
        thirdRan = true;
        return 'third';
      },
      onSkip,
    );
    expect(third).toBeUndefined();
    expect(skips).toBe(1);

    a.resolve('a');
    expect(await pa).toBe('a');
    expect(gate.active).toBe(1);
    // The skipped call is **never** rerun — no queueing; a freed slot doesn't
    // go back and execute it
    await Promise.resolve();
    expect(thirdRan).toBe(false);

    // After release the next trigger gets in as usual
    const again = runIfAdmitted(gate, async () => 'again', onSkip);
    expect(again).toBeDefined();
    expect(await again).toBe('again');
    expect(skips).toBe(1);

    b.resolve('b');
    await pb;
    expect(gate.active).toBe(0);
  });

  test('a failing task also returns its slot, rethrowing the failure to the caller as-is', async () => {
    const gate = createTriggerGate(1);
    const p = runIfAdmitted(
      gate,
      async () => {
        throw new Error('boom');
      },
      () => {},
    );
    expect(p).toBeDefined();
    await expect(p as Promise<unknown>).rejects.toThrow('boom');
    expect(gate.active).toBe(0);
  });

  test('a task throwing synchronously also returns its slot (no slot leaks)', async () => {
    const gate = createTriggerGate(1);
    const p = runIfAdmitted(
      gate,
      () => {
        throw new Error('sync boom');
      },
      () => {},
    );
    await expect(p as Promise<unknown>).rejects.toThrow('sync boom');
    expect(gate.active).toBe(0);
  });

  test('the release function is idempotent: repeated calls never drive the count negative and create phantom slots', () => {
    const gate = createTriggerGate(1);
    const release = gate.tryEnter();
    expect(release).not.toBeNull();
    release?.();
    release?.();
    expect(gate.active).toBe(0);
    expect(gate.tryEnter()).not.toBeNull();
    expect(gate.tryEnter()).toBeNull();
  });
});

describe('two in-process gates (read-triggered full sync / position fast path)', () => {
  test('once full sync is saturated, new option and perp triggers are skipped and counted separately; the fast path is unaffected', async () => {
    const before = triggeredSyncSkipCounts();
    // Take only the remaining slots: bun test runs all files in one process,
    // so background syncs started by other tests may still be in flight
    const usageBefore = triggerGateUsage();
    const holds = Array.from(
      { length: API_READ_SYNC_MAX - usageBefore.readSync },
      () => deferred(),
    );
    // Options and perps share one full-round quota: fill it with a mix
    const running = holds.map((h, i) =>
      admitReadTriggeredSync(i % 2 === 0 ? 'option' : 'perp', () => h.promise),
    );
    expect(running.every((p) => p !== undefined)).toBe(true);
    expect(triggerGateUsage().readSync).toBe(API_READ_SYNC_MAX);

    let ran = 0;
    const bump = async () => {
      ran++;
    };
    expect(admitReadTriggeredSync('option', bump)).toBeUndefined();
    expect(admitReadTriggeredSync('perp', bump)).toBeUndefined();
    expect(admitReadTriggeredSync('perp', bump)).toBeUndefined();
    expect(ran).toBe(0);

    // The fast lane is a separate gate: it gets in even while the full-round
    // gate is full
    const lane = admitPositionsFastLane(async () => 'lane');
    expect(lane).toBeDefined();
    expect(await lane).toBe('lane');

    const mid = triggeredSyncSkipCounts();
    expect(mid.option - before.option).toBe(1);
    expect(mid.perp - before.perp).toBe(2);
    expect(mid.perpPositions - before.perpPositions).toBe(0);

    // Release one slot and the next read trigger can get in again
    holds[0]?.resolve();
    await running[0];
    const next = admitReadTriggeredSync('perp', bump);
    expect(next).toBeDefined();
    await next;
    expect(ran).toBe(1);

    for (const h of holds) h.resolve();
    await Promise.all(running);
    expect(triggerGateUsage().readSync).toBeLessThanOrEqual(
      usageBefore.readSync,
    );
  });

  test('the fast path skips and counts on its own when full, without taking full-sync slots', async () => {
    const before = triggeredSyncSkipCounts();
    const usageBefore = triggerGateUsage();
    const holds = Array.from(
      { length: API_POSITIONS_LANE_MAX - usageBefore.positionsLane },
      () => deferred(),
    );
    const running = holds.map((h) => admitPositionsFastLane(() => h.promise));
    expect(running.every((p) => p !== undefined)).toBe(true);
    expect(triggerGateUsage().positionsLane).toBe(API_POSITIONS_LANE_MAX);

    expect(admitPositionsFastLane(async () => 'x')).toBeUndefined();
    const whole = admitReadTriggeredSync('perp', async () => 'whole');
    expect(whole).toBeDefined();
    expect(await whole).toBe('whole');

    const after = triggeredSyncSkipCounts();
    expect(after.perpPositions - before.perpPositions).toBe(1);
    expect(after.perp - before.perp).toBe(0);
    expect(after.option - before.option).toBe(0);

    for (const h of holds) h.resolve();
    await Promise.all(running);
    expect(triggerGateUsage().positionsLane).toBeLessThanOrEqual(
      usageBefore.positionsLane,
    );
  });

  test('counts are snapshots: a stored copy does not change with later skips (#834 diffs two readings)', () => {
    const snap = triggeredSyncSkipCounts();
    const copy = { ...snap };
    const holds = Array.from(
      { length: API_POSITIONS_LANE_MAX - triggerGateUsage().positionsLane },
      () => deferred(),
    );
    const running = holds.map((h) => admitPositionsFastLane(() => h.promise));
    expect(admitPositionsFastLane(async () => {})).toBeUndefined();
    expect(snap).toEqual(copy);
    expect(triggeredSyncSkipCounts().perpPositions).toBe(
      copy.perpPositions + 1,
    );
    for (const h of holds) h.resolve();
    return Promise.all(running);
  });
});

/**
 * Pre-check before entering the gate (review #887 item 2): read triggers
 * while in flight / within the throttle window take no slot and count no
 * skip.
 *
 * Breaking this is also silent: without the pre-check everything still
 * works, but piggybacking calls hold slots for those few seconds of the
 * scheduled fallback, crowding out new syncs that should start, and the skip
 * count is inflated — while #834 uses that count to calibrate the cap. Both
 * option and perp syncIfStale enter via admitStaleReadSync, so testing here
 * covers both.
 */
describe('precheck before a read trigger enters the gate', () => {
  const MIN = 10_000;
  function throttle(
    inflight: string[] = [],
    attempts: Record<string, number> = {},
  ): ReadSyncThrottle {
    return {
      inflight: new Map(inflight.map((id) => [id, Promise.resolve()])),
      lastAttemptAt: new Map(Object.entries(attempts)),
      minIntervalMs: MIN,
    };
  }

  test('readTriggerWouldStart: false when in flight or within throttle; true once the throttle passes or when never tried', () => {
    const now = 1_000_000;
    expect(readTriggerWouldStart('a', throttle(['a']), now)).toBe(false);
    expect(
      readTriggerWouldStart('a', throttle([], { a: now - MIN + 1 }), now),
    ).toBe(false);
    expect(
      readTriggerWouldStart('a', throttle([], { a: now - MIN }), now),
    ).toBe(true);
    expect(readTriggerWouldStart('a', throttle(['b'], { b: now }), now)).toBe(
      true,
    );
  });

  test('in flight / within throttle: no call, no slot taken, no skip counted, even with the gate full', async () => {
    const before = triggeredSyncSkipCounts();
    const usageBefore = triggerGateUsage().readSync;
    let ran = 0;
    const bump = async () => {
      ran++;
    };

    // Gate empty: calls stopped by the pre-check take no slot
    const one = deferred();
    const held = admitReadTriggeredSync('perp', () => one.promise);
    expect(held).toBeDefined();
    const usageHeld = triggerGateUsage().readSync;
    expect(
      admitStaleReadSync('perp', 'acc-1', throttle(['acc-1']), bump),
    ).toBeUndefined();
    expect(
      admitStaleReadSync(
        'option',
        'acc-1',
        throttle([], { 'acc-1': Date.now() }),
        bump,
      ),
    ).toBeUndefined();
    expect(triggerGateUsage().readSync).toBe(usageHeld);

    // Gate full: calls stopped by the pre-check don't count as "skipped by the
    // gate"
    const holds = Array.from(
      { length: API_READ_SYNC_MAX - triggerGateUsage().readSync },
      () => deferred(),
    );
    const running = holds.map((h) =>
      admitReadTriggeredSync('option', () => h.promise),
    );
    expect(
      admitStaleReadSync('perp', 'acc-1', throttle(['acc-1']), bump),
    ).toBeUndefined();
    expect(
      admitStaleReadSync(
        'option',
        'acc-1',
        throttle([], { 'acc-1': Date.now() }),
        bump,
      ),
    ).toBeUndefined();
    const mid = triggeredSyncSkipCounts();
    expect(mid.perp - before.perp).toBe(0);
    expect(mid.option - before.option).toBe(0);

    // Control: only a call that really needs a new sync is skipped by the gate
    // and counted
    expect(
      admitStaleReadSync('perp', 'acc-2', throttle(), bump),
    ).toBeUndefined();
    expect(triggeredSyncSkipCounts().perp - before.perp).toBe(1);
    expect(ran).toBe(0);

    for (const h of holds) h.resolve();
    one.resolve();
    await Promise.all([held, ...running]);

    // Admit path: the call that really needs to start gets in and runs
    const go = admitStaleReadSync('perp', 'acc-2', throttle(), bump);
    expect(go).toBeDefined();
    await go;
    expect(ran).toBe(1);
    expect(triggerGateUsage().readSync).toBeLessThanOrEqual(usageBefore);
  });
});
