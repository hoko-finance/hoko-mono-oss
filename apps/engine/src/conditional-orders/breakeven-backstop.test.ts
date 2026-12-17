import { describe, expect, test } from 'bun:test';
import {
  breakevenBackstopArmed,
  breakevenTriggerPrice,
  type ConditionalSpec,
  type ConditionalState,
  isBreakevenBackstop,
  type TpslRule,
} from '@hoko/schemas';
import { planPerpLegs } from '../../../../packages/schemas/src/planners/legs-testkit';
import { notifyKindOf } from '../lib/notify-events';
import { ratchetPreviousFloor, roleTag } from './breakeven';
import { closeTargetShape, computeCloseTarget } from './close-sizing';
import {
  backstopOrphaned,
  breakevenStateAfterRescale,
  ConditionalOrderMonitor,
} from './monitor';

/**
 * Engine side of the breakeven backstop (#1488): dormant (no line) until
 * the ratchet writes its floor, then a whole-leg stop for whatever the group
 * hasn't closed; reaped when it can never be armed.
 */

const rule = (over: Partial<TpslRule>): TpslRule => ({
  triggerType: 'market_trigger',
  execution: 'market',
  ...over,
});

/** The planner's real output: long 1 @ 100, TP 50/50 (+5/+10%), SL 25% (−5%) */
function plannedGroup(side: 'buy' | 'sell' = 'buy') {
  const { specs, skipped } = planPerpLegs({
    rules: {
      takeProfit: rule({
        execution: 'staged',
        stages: [
          { value: '5', ratio: '50' },
          { value: '10', ratio: '50' },
        ],
      }),
      stopLoss: rule({
        execution: 'staged',
        stages: [{ value: '5', ratio: '25' }],
      }),
      breakevenAfterTp: true,
    },
    side,
    anchorPrice: '100',
    tickSize: 0.01,
    baseQty: '1',
    triggerSource: 'mark',
  });
  expect(skipped).toEqual([]);
  const backstop = specs.find((s) => isBreakevenBackstop(s));
  if (!backstop) throw new Error('backstop expected');
  return { specs, backstop };
}

type Fired = { triggerPrice: number; observed: number };

/** Drive the monitor's real evaluateFixed over a price path */
function drive(
  spec: ConditionalSpec,
  state: ConditionalState,
  prices: number[],
): Fired[] {
  const t = { row: { id: 'leg-1', spec }, state: { ...state } };
  const fired: Fired[] = [];
  let price = 0;
  const m = Object.create(ConditionalOrderMonitor.prototype) as Record<
    string,
    unknown
  >;
  m.specTrigger = () => (spec as { trigger?: unknown }).trigger;
  m.currentPrice = () => price;
  m.fire = (_t: unknown, _a: unknown, ctx: Fired) => {
    fired.push(ctx);
  };
  const run = (m.evaluateFixed as (t: unknown, a: unknown) => void).bind(m);
  for (const p of prices) {
    price = p;
    run(t, {});
    if (fired.length) break;
  }
  return fired;
}

describe('dormant until armed', () => {
  test('before TP1 it never fires, however far the price falls (no line, no NaN)', () => {
    const { backstop } = plannedGroup();
    expect(drive(backstop, {}, [99, 100.1, 95, 50, 1, 0.01])).toEqual([]);
  });

  test('armed (floor = breakeven) → fires at the floor, long', () => {
    const { backstop } = plannedGroup();
    expect(
      drive(
        backstop,
        { breakevenApplied: true, breakevenFloor: '100.1' },
        [104, 100.2, 100.1],
      ),
    ).toEqual([{ triggerPrice: 100.1, observed: 100.1 }]);
  });

  test('armed short → fires when the price rises to the floor', () => {
    const { backstop } = plannedGroup('sell');
    expect(
      drive(
        backstop,
        { breakevenApplied: true, breakevenFloor: '99.9' },
        [96, 99.8, 99.9],
      ),
    ).toEqual([{ triggerPrice: 99.9, observed: 99.9 }]);
  });

  test('no floor (never armed) stays dormant after re-anchoring', () => {
    const { backstop } = plannedGroup();
    expect(drive(backstop, { lastRescaledAvgPrice: '100' }, [90])).toEqual([]);
  });
});

/**
 * #1549: fill re-anchoring (the opening order keeps filling after TP1) used
 * to clear every ratcheted floor in the group; the backstop has no price of
 * its own, so it was left with no line until the next sweep.
 */
describe('fill re-anchoring: an armed backstop keeps its line', () => {
  const armed: ConditionalState = {
    breakevenApplied: true,
    breakevenFloor: '100.1',
    lastRescaledAvgPrice: '100',
  };

  test('armed backstop: floor kept (still armed, still fires), breakevenApplied cleared so the sweep re-ratchets it', () => {
    const { backstop } = plannedGroup();
    const next = breakevenStateAfterRescale(backstop, armed, new Set());
    expect(next.breakevenFloor).toBe('100.1');
    expect(next.breakevenApplied).toBeUndefined();
    expect(breakevenBackstopArmed(backstop, next)).toBe(true);
    expect(drive(backstop, next, [103, 100.1])).toEqual([
      { triggerPrice: 100.1, observed: 100.1 },
    ]);
    // The sweep re-ratchets from the kept floor, only toward the position's
    // better side: a lower new anchor keeps 100.1, a higher one raises it
    const from = ratchetPreviousFloor(backstop, next);
    expect(from).toBe(100.1);
    const fee = 0.1;
    expect(breakevenTriggerPrice(99.5, from, fee, true)).toBe(100.1);
    expect(breakevenTriggerPrice(100.5, from, fee, true)).toBeCloseTo(
      100.6005,
      9,
    );
  });

  test('a user stop resets as before: floor cleared, it falls back to its own price', () => {
    const { specs } = plannedGroup();
    const user = specs.find(
      (s) => s.kind === 'sl' && !isBreakevenBackstop(s),
    ) as ConditionalSpec;
    const next = breakevenStateAfterRescale(user, armed, new Set());
    expect(next.breakevenFloor).toBeUndefined();
    expect(next.breakevenApplied).toBeUndefined();
  });

  test('untouched: a dormant backstop, a leg the user priced by hand, a TP', () => {
    const { backstop, specs } = plannedGroup();
    const dormant = breakevenStateAfterRescale(
      backstop,
      { lastRescaledAvgPrice: '100' },
      new Set(),
    );
    expect(dormant).toEqual({ lastRescaledAvgPrice: '100' });
    expect(
      breakevenStateAfterRescale(backstop, armed, new Set(['trigger.price'])),
    ).toBe(armed);
    const tp = specs.find((s) => s.kind === 'tp') as ConditionalSpec;
    expect(breakevenStateAfterRescale(tp, armed, new Set())).toBe(armed);
  });
});

describe('quantity: whole leg = group base − group closed', () => {
  const backstopRow = {
    id: 'b',
    kind: 'sl',
    groupId: 'g',
    spec: plannedGroup().backstop,
  } as const;

  test('shape is whole_leg (no stage index, ratio 100)', () => {
    expect(closeTargetShape(backstopRow as never, 100)).toEqual({
      shape: 'whole_leg',
      groupId: 'g',
    });
  });

  test.each([
    // [closed by the group so far, expected target]
    // TP1 filled 0.5; TP2 resting unfilled is NOT deducted (TP and SL
    // protection are counted apart) → the whole remaining 0.5
    [0.5, 0.5],
    // + the user's 25% stop closed at breakeven → the rest
    [0.75, 0.25],
    // + TP2 filled the rest → nothing left
    [1, 0],
  ])('group closed %p → target %p', (groupClosed, want) => {
    expect(
      computeCloseTarget({
        row: backstopRow as never,
        ratioPct: 100,
        baseFilled: 1,
        reads: { shape: 'whole_leg', groupClosed },
      }),
    ).toBeCloseTo(want, 12);
  });

  test('never more than the base (an over-closed group gives ≤ 0 → already_done)', () => {
    expect(
      computeCloseTarget({
        row: backstopRow as never,
        ratioPct: 100,
        baseFilled: 1,
        reads: { shape: 'whole_leg', groupClosed: 1.2 },
      }),
    ).toBeLessThanOrEqual(0);
  });

  test("the user's stop stage isn't held back by a live backstop (it isn't a stage)", () => {
    // Staged reads for the user's SL stage 0 with a live backstop in the
    // group: the stage still gets its own 25% — the backstop has no
    // stageIndex, so it neither counts as a live sibling stage nor absorbs
    const userSl = plannedGroup().specs.find(
      (s) => s.kind === 'sl' && !isBreakevenBackstop(s),
    ) as ConditionalSpec;
    const target = computeCloseTarget({
      row: { id: 'sl', kind: 'sl' },
      ratioPct: 25,
      baseFilled: 1,
      reads: {
        shape: 'staged',
        stageIndex: 0,
        groupLegs: [
          { id: 'sl', kind: 'sl', status: 'triggered', spec: userSl },
          {
            id: 'b',
            kind: 'sl',
            status: 'active',
            spec: plannedGroup().backstop,
          },
        ],
        closed: new Map([['tp1', 0.5]]),
        children: [],
        ownAttempts: ['x'],
      },
    });
    expect(target).toBeCloseTo(0.25, 12);
  });
});

describe('backstopOrphaned', () => {
  const spec = plannedGroup().backstop;
  const dormant = { spec, state: null };
  const base = {
    backstop: dormant,
    tpLegs: [{ status: 'canceled' }, { status: 'canceled' }],
    tpChildInFlight: false,
    tpClosed: 0,
  };

  test('TPs all terminal, nothing resting, nothing filled → orphaned', () => {
    expect(backstopOrphaned(base)).toBe(true);
  });

  test.each([
    ['a TP still live', { tpLegs: [{ status: 'active' }] }],
    ['a TP mid-trigger', { tpLegs: [{ status: 'triggered' }] }],
    ['a TP child still resting', { tpChildInFlight: true }],
    ['a TP filled (the sweep arms it)', { tpClosed: 0.5 }],
    [
      'regroup marker (TP1 filled in an earlier group)',
      { backstop: { spec, state: { breakevenTpFilled: true } } },
    ],
    [
      'already armed: the stop of the remaining position',
      { backstop: { spec, state: { breakevenFloor: '100.1' } } },
    ],
  ])('kept: %s', (_name, over) => {
    expect(backstopOrphaned({ ...base, ...over })).toBe(false);
  });

  test('never applies to a user stop', () => {
    const user = plannedGroup().specs.find(
      (s) => s.kind === 'sl' && !isBreakevenBackstop(s),
    ) as ConditionalSpec;
    expect(
      backstopOrphaned({ ...base, backstop: { spec: user, state: null } }),
    ).toBe(false);
  });
});

describe('notifications and audit name the backstop', () => {
  const { backstop, specs } = plannedGroup();
  const user = specs.find(
    (s) => s.kind === 'sl' && !isBreakevenBackstop(s),
  ) as ConditionalSpec;

  test('notification kind', () => {
    expect(notifyKindOf({ kind: 'sl', spec: backstop })).toBe(
      'breakeven_backstop',
    );
    expect(notifyKindOf({ kind: 'sl', spec: user })).toBe('sl');
  });

  test('audit tag', () => {
    expect(roleTag({ spec: backstop })).toBe(' role=backstop');
    expect(roleTag({ spec: user })).toBe('');
  });
});
