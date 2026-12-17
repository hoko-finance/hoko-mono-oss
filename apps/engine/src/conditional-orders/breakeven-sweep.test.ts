import { afterEach, describe, expect, test } from 'bun:test';
import { db } from '../lib/db';
import { stubMethod } from '../test-support/account-context';
import {
  BREAKEVEN_SWEEP_BATCH,
  nextSweepCursor,
  type SweepCandidate,
} from './breakeven';
import { ConditionalOrderMonitor } from './monitor';

/**
 * #1552: the catch-up sweep read the first `BREAKEVEN_SWEEP_BATCH` candidates
 * with no order and no cursor. Stops whose group's TP hasn't filled stay
 * candidates for good, so past 500 of them the same rows filled every page
 * and a group already due could wait forever.
 */

let restore: (() => void)[] = [];
afterEach(() => {
  for (const fn of restore.reverse()) fn();
  restore = [];
});

const id = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

describe('nextSweepCursor', () => {
  test('a full page continues after its last id; a short one starts over', () => {
    const page = [{ id: id(1) }, { id: id(2) }];
    expect(nextSweepCursor(page, 2)).toBe(id(2));
    expect(nextSweepCursor(page, 3)).toBeUndefined();
    expect(nextSweepCursor([], 3)).toBeUndefined();
  });
});

describe('breakevenSweep reaches every candidate', () => {
  test(`${BREAKEVEN_SWEEP_BATCH + 100} stops that never come due in front of a group that is due: the group is ratcheted on round 2, each round reads one bounded page`, async () => {
    const stuck: SweepCandidate[] = Array.from(
      { length: BREAKEVEN_SWEEP_BATCH + 100 },
      (_, i) => ({ id: id(i + 1), groupId: id(10_000 + i), state: {} }),
    );
    // Due without a TP read: the regroup marker (#1474), carried
    const due: SweepCandidate = {
      id: id(BREAKEVEN_SWEEP_BATCH + 101),
      groupId: id(99_999),
      state: { breakevenTpFilled: true },
    };
    const all = [...stuck, due];
    const m = new ConditionalOrderMonitor(
      {} as never,
      {} as never,
    ) as never as {
      breakeven: {
        sweepCandidates(a: string | undefined, l: number): Promise<unknown>;
        applyBreakeven(g: string, by: string): Promise<void>;
        breakevenSweep(): Promise<void>;
      };
    };
    const reads: { after: string | undefined; got: number }[] = [];
    const applied: [string, string][] = [];
    restore.push(
      // The candidate page as the query reads it: id order, after the cursor
      stubMethod(
        m.breakeven,
        'sweepCandidates',
        async (after: string | undefined, limit: number) => {
          const page = all
            .filter((c) => after === undefined || c.id > after)
            .slice(0, limit);
          reads.push({ after, got: page.length });
          return page;
        },
      ),
      // No TP has fills anywhere
      stubMethod(db.query.conditionalOrders, 'findMany', async () => []),
      stubMethod(
        m.breakeven,
        'applyBreakeven',
        async (g: string, by: string) => {
          applied.push([g, by]);
        },
      ),
    );

    await m.breakeven.breakevenSweep();
    expect(applied).toEqual([]);
    await m.breakeven.breakevenSweep();
    expect(applied).toEqual([[id(99_999), 'carried']]);
    // Then it starts over from the beginning
    await m.breakeven.breakevenSweep();
    expect(reads).toEqual([
      { after: undefined, got: BREAKEVEN_SWEEP_BATCH },
      { after: id(BREAKEVEN_SWEEP_BATCH), got: 101 },
      { after: undefined, got: BREAKEVEN_SWEEP_BATCH },
    ]);
  });
});
