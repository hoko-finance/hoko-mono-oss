import { describe, expect, test } from 'bun:test';
import {
  BREAKEVEN_BACKSTOP_ROLE,
  breakevenBackstopArmed,
  breakevenBackstopKept,
  breakevenBackstopNeeded,
  breakevenBackstopRebased,
  breakevenBackstopSpec,
  breakevenOnBy,
  isBreakevenBackstop,
  withBreakevenBackstop,
} from './breakeven-backstop';
import type { ConditionalSpec } from './conditional-order';
import {
  type PerpLegsPlanInput,
  planOptionLegs,
  planPerpLegs,
} from './planners/legs-testkit';
import type { TpslRule } from './tpsl-template';
import { legEffectiveTriggerPrice } from './trailing-line';

/**
 * Breakeven backstop (#1488): with breakeven on and the user's stops
 * covering < 100%, every planner emits one extra stop leg — ratio 100, no
 * trigger price (dormant until the ratchet writes the floor), the same base
 * as the group's legs.
 */

const rule = (over: Partial<TpslRule>): TpslRule => ({
  triggerType: 'market_trigger',
  execution: 'market',
  ...over,
});

/** TP 50% / 50% at +5% / +10% */
const tp5050 = rule({
  execution: 'staged',
  stages: [
    { value: '5', ratio: '50' },
    { value: '10', ratio: '50' },
  ],
});
/** One stop stage: −5%, reduce 25% */
const sl25 = rule({
  execution: 'staged',
  stages: [{ value: '5', ratio: '25' }],
});

const perp = (
  over: Partial<PerpLegsPlanInput> & {
    rules: PerpLegsPlanInput['rules'];
  },
): PerpLegsPlanInput => ({
  side: 'buy',
  anchorPrice: '100',
  tickSize: 0.01,
  ...over,
});

const backstopsOf = (specs: ConditionalSpec[]) =>
  specs.filter((s) => isBreakevenBackstop(s));

describe('perp planner', () => {
  test('long, SL 25% + breakeven → one dormant ratio-100 stop with the group basis', () => {
    const { specs, skipped } = planPerpLegs(
      perp({
        rules: { takeProfit: tp5050, stopLoss: sl25, breakevenAfterTp: true },
        baseQty: '1',
        baseManualClosed: '0',
        baseLotId: '00000000-0000-4000-8000-000000000001',
        marginMode: 'cross',
        triggerSource: 'mark',
      }),
    );
    expect(skipped).toEqual([]);
    const [b, ...more] = backstopsOf(specs);
    expect(more).toEqual([]);
    expect(b).toEqual({
      kind: 'sl',
      role: BREAKEVEN_BACKSTOP_ROLE,
      // No price: nothing to trigger on until the floor exists
      trigger: { source: 'mark', direction: 'fallsTo', refPrice: '100' },
      execution: { type: 'market' },
      ratioPct: '100',
      anchorPremium: '100',
      positionSide: 'long',
      marginMode: 'cross',
      baseQty: '1',
      baseManualClosed: '0',
      baseLotId: '00000000-0000-4000-8000-000000000001',
      breakevenAfterTp: true,
    });
    // The user's stop is untouched: still 25%, still a stage
    const user = specs.filter(
      (s) => s.kind === 'sl' && !isBreakevenBackstop(s),
    );
    expect(user).toHaveLength(1);
    expect(user[0]).toMatchObject({ ratioPct: '25', stageIndex: 0 });
    // No line before the ratchet
    expect(
      legEffectiveTriggerPrice(b as ConditionalSpec & { kind: 'sl' }, {}),
    ).toBeUndefined();
  });

  test('short: the backstop rises to its line (positionSide short)', () => {
    const { specs } = planPerpLegs(
      perp({
        side: 'sell',
        rules: { takeProfit: tp5050, stopLoss: sl25, breakevenAfterTp: true },
      }),
    );
    const [b] = backstopsOf(specs);
    expect(b).toMatchObject({
      positionSide: 'short',
      trigger: { direction: 'risesTo' },
      ratioPct: '100',
    });
  });

  test('stops already cover 100% → no backstop (the ratchet lifts them all)', () => {
    const { specs } = planPerpLegs(
      perp({
        rules: {
          takeProfit: tp5050,
          stopLoss: rule({ value: '5' }),
          breakevenAfterTp: true,
        },
      }),
    );
    expect(backstopsOf(specs)).toEqual([]);
  });

  test('no stop rule (#1645): the backstop is the whole breakeven stop, off the first TP', () => {
    const { specs, skipped } = planPerpLegs(
      perp({
        rules: { takeProfit: tp5050, breakevenAfterTp: true },
        baseQty: '1',
        baseManualClosed: '0',
        marginMode: 'isolated',
        triggerSource: 'last',
      }),
    );
    expect(skipped).toEqual([]);
    expect(specs.filter((s) => s.kind === 'tp')).toHaveLength(2);
    const [b, ...more] = backstopsOf(specs);
    expect(more).toEqual([]);
    expect(b).toEqual({
      kind: 'sl',
      role: BREAKEVEN_BACKSTOP_ROLE,
      trigger: { source: 'last', direction: 'fallsTo', refPrice: '100' },
      execution: { type: 'market' },
      ratioPct: '100',
      anchorPremium: '100',
      positionSide: 'long',
      marginMode: 'isolated',
      baseQty: '1',
      baseManualClosed: '0',
      breakevenAfterTp: true,
    });
    // Nothing guards the position until the first TP fills
    expect(
      legEffectiveTriggerPrice(b as ConditionalSpec & { kind: 'sl' }, {}),
    ).toBeUndefined();
    // A single TP closing half works the same; breakeven off plans none
    const half = planPerpLegs(
      perp({
        rules: {
          takeProfit: rule({
            execution: 'staged',
            stages: [{ value: '5', ratio: '50' }],
          }),
          breakevenAfterTp: true,
        },
      }),
    );
    expect(backstopsOf(half.specs)).toHaveLength(1);
    const off = planPerpLegs(
      perp({ rules: { takeProfit: tp5050, breakevenAfterTp: false } }),
    );
    expect(backstopsOf(off.specs)).toEqual([]);
  });
  test('breakeven off → no backstop', () => {
    const { specs } = planPerpLegs(
      perp({
        rules: { takeProfit: tp5050, stopLoss: sl25, breakevenAfterTp: false },
      }),
    );
    expect(backstopsOf(specs)).toEqual([]);
  });

  test('a partial trailing stop (#929) counts its trailingRatio', () => {
    const { specs } = planPerpLegs(
      perp({
        rules: {
          takeProfit: tp5050,
          stopLoss: {
            ...rule({ execution: 'trailing', trailingOffset: '3' }),
            trailingRatio: '40',
          },
          breakevenAfterTp: true,
        },
      }),
    );
    expect(backstopsOf(specs)).toHaveLength(1);
  });

  test('the backstop is one of the planned legs (it is a leg the list will show)', () => {
    const rules = {
      takeProfit: tp5050,
      stopLoss: sl25,
      breakevenAfterTp: true,
    };
    const { specs } = planPerpLegs(perp({ rules }));
    expect(specs).toHaveLength(4);
    expect(backstopsOf(specs)).toHaveLength(1);
  });
});

describe('option planner', () => {
  const base = {
    anchorPremium: '0.05',
    optionType: 'call' as const,
    refPrices: { underlying: '100000' },
    deferred: [{ leg: 'takeProfit' as const }, { leg: 'stopLoss' as const }],
  };

  test('premium-axis stop 25% + breakeven → backstop on the same source', () => {
    const { specs } = planOptionLegs({
      ...base,
      rules: { takeProfit: tp5050, stopLoss: sl25, breakevenAfterTp: true },
    });
    const [b] = backstopsOf(specs);
    expect(b).toMatchObject({
      kind: 'sl',
      role: BREAKEVEN_BACKSTOP_ROLE,
      trigger: { source: 'premium', direction: 'fallsTo', refPrice: '0.05' },
      ratioPct: '100',
      anchorPremium: '0.05',
      breakevenAfterTp: true,
    });
    expect((b as { positionSide?: string }).positionSide).toBeUndefined();
    expect(
      (b as { trigger: { price?: string } }).trigger.price,
    ).toBeUndefined();
  });

  // The ratchet only runs on the anchor (premium) axis, so breakeven on a
  // cross-contract stop is refused as a whole by the rule-list planner (and
  // by the save gate before it): no backstop on another axis is ever planned
  test('cross-contract stop (underlying, put) with breakeven → refused, nothing planned', () => {
    expect(() =>
      planOptionLegs({
        ...base,
        optionType: 'put',
        rules: {
          takeProfit: tp5050,
          stopLoss: { ...sl25, triggerPriceSource: 'underlying' },
          breakevenAfterTp: true,
        },
      }),
    ).toThrow('breakeven_requires_premium');
  });

  test('single 100% stop or breakeven off → none', () => {
    for (const rules of [
      {
        takeProfit: tp5050,
        stopLoss: rule({ value: '30' }),
        breakevenAfterTp: true,
      },
      { takeProfit: tp5050, stopLoss: sl25, breakevenAfterTp: false },
    ]) {
      expect(backstopsOf(planOptionLegs({ ...base, rules }).specs)).toEqual([]);
    }
  });

  test('no stop rule (#1645): a premium-axis backstop off the first TP', () => {
    const { specs } = planOptionLegs({
      ...base,
      rules: { takeProfit: tp5050, breakevenAfterTp: true },
    });
    const [b, ...more] = backstopsOf(specs);
    expect(more).toEqual([]);
    expect(b).toMatchObject({
      kind: 'sl',
      role: BREAKEVEN_BACKSTOP_ROLE,
      trigger: { source: 'premium', direction: 'fallsTo', refPrice: '0.05' },
      ratioPct: '100',
      anchorPremium: '0.05',
      breakevenAfterTp: true,
    });
    expect(
      (b as { trigger: { price?: string } }).trigger.price,
    ).toBeUndefined();
  });
  test('stop leg not planned (not deferred) → no backstop', () => {
    const { specs } = planOptionLegs({
      ...base,
      deferred: [{ leg: 'takeProfit' }],
      rules: { takeProfit: tp5050, stopLoss: sl25, breakevenAfterTp: true },
    });
    expect(backstopsOf(specs)).toEqual([]);
  });
});

describe('breakevenBackstopSpec / withBreakevenBackstop', () => {
  const sl = (ratioPct: string, extra: object = {}): ConditionalSpec => ({
    kind: 'sl',
    trigger: { source: 'mark', direction: 'fallsTo', price: '95' },
    execution: { type: 'market' },
    ratioPct,
    anchorPremium: '100',
    positionSide: 'long',
    breakevenAfterTp: true,
    ...extra,
  });
  const tp: ConditionalSpec = {
    kind: 'tp',
    trigger: { source: 'mark', direction: 'risesTo', price: '105' },
    execution: { type: 'market' },
    ratioPct: '50',
    stageIndex: 0,
    anchorPremium: '100',
    positionSide: 'long',
  };

  test('three thirds at 12 decimals are full coverage, not a 1e-12 gap', () => {
    const third = '33.333333333333';
    expect(
      breakevenBackstopSpec([tp, sl(third), sl(third), sl(third)]),
    ).toBeUndefined();
  });

  test('no TP in the group → no first fill → no backstop', () => {
    expect(breakevenBackstopSpec([sl('25')])).toBeUndefined();
  });

  test('backstops in the input are ignored (never counted as coverage)', () => {
    const once = withBreakevenBackstop([tp, sl('25')]);
    expect(backstopsOf(once)).toHaveLength(1);
    // Idempotent: reconciling again keeps exactly one
    expect(withBreakevenBackstop(once)).toEqual(once);
    // The user stop goes → the backstop goes with it
    expect(withBreakevenBackstop(once.filter((s) => s.kind !== 'sl'))).toEqual([
      tp,
    ]);
  });

  test('no user stop (#1645): templated off the first TP only when told breakeven is on', () => {
    expect(breakevenBackstopSpec([tp])).toBeUndefined();
    expect(breakevenBackstopSpec([tp], { breakeven: false })).toBeUndefined();
    const b = breakevenBackstopSpec([tp], { breakeven: true });
    expect(b).toEqual({
      kind: 'sl',
      role: BREAKEVEN_BACKSTOP_ROLE,
      trigger: { source: 'mark', direction: 'fallsTo', refPrice: '100' },
      execution: { type: 'market' },
      ratioPct: '100',
      anchorPremium: '100',
      positionSide: 'long',
      breakevenAfterTp: true,
    });
    // With user stops, their own flag decides and `breakeven` is ignored
    expect(
      breakevenBackstopSpec([tp, sl('25', { breakevenAfterTp: false })], {
        breakeven: true,
      }),
    ).toBeUndefined();
  });

  test("no user stop: the stop side's source wins over the TP's; refPrice only on the same track", () => {
    const own = { ...tp, trigger: { ...tp.trigger, refPrice: '99' } };
    expect(
      breakevenBackstopSpec([own as ConditionalSpec], { breakeven: true })
        ?.trigger,
    ).toEqual({ source: 'mark', direction: 'fallsTo', refPrice: '99' });
    expect(
      breakevenBackstopSpec([own as ConditionalSpec], {
        breakeven: true,
        source: 'index',
      })?.trigger,
    ).toEqual({ source: 'index', direction: 'fallsTo', refPrice: '100' });
  });

  test('no user stop: reconciling again keeps the backstop and its source', () => {
    const once = withBreakevenBackstop([tp], {
      breakeven: true,
      source: 'index',
    });
    expect(backstopsOf(once)).toHaveLength(1);
    expect(withBreakevenBackstop(once)).toEqual(once);
    expect(withBreakevenBackstop(once, { breakeven: false })).toEqual([tp]);
  });

  test('armed only once the ratchet wrote a floor; the line is the floor', () => {
    const b = breakevenBackstopSpec([tp, sl('25')]);
    if (!b) throw new Error('backstop expected');
    expect(breakevenBackstopArmed(b, {})).toBe(false);
    expect(breakevenBackstopArmed(b, null)).toBe(false);
    expect(breakevenBackstopArmed(b, { breakevenFloor: '100.1' })).toBe(true);
    expect(legEffectiveTriggerPrice(b, { breakevenFloor: '100.1' })).toBe(
      '100.1',
    );
  });
});

/**
 * The bare condition, shared by the spec builder, the planner's leg count and
 * every web preview / warning (#1488 web): one place for the tolerance.
 */
describe('breakevenBackstopNeeded', () => {
  const need = (
    breakevenAfterTp: boolean,
    hasTakeProfit: boolean,
    pct: number,
  ) =>
    breakevenBackstopNeeded({
      breakevenAfterTp,
      hasTakeProfit,
      stopCoverPct: pct,
    });

  test('breakeven + TP + stops under 100 → needed', () => {
    expect(need(true, true, 25)).toBe(true);
    expect(need(true, true, 99.99)).toBe(true);
    // No stop at all (#1645): the backstop is the whole breakeven stop
    expect(need(true, true, 0)).toBe(true);
  });

  test('full cover (within 1e-6), no TP or breakeven off → not needed', () => {
    expect(need(true, true, 100)).toBe(false);
    expect(need(true, true, 99.999999999999)).toBe(false);
    expect(need(true, false, 25)).toBe(false);
    expect(need(false, true, 25)).toBe(false);
  });
});

describe('breakevenBackstopKept: the group builds none, does an existing one stay (#1544)', () => {
  const backstop = {
    spec: {
      kind: 'sl',
      role: BREAKEVEN_BACKSTOP_ROLE,
      trigger: { source: 'mark', direction: 'fallsTo' },
      execution: { type: 'market' },
      ratioPct: '100',
      anchorPremium: '100',
      breakevenAfterTp: true,
    } as ConditionalSpec,
    state: null,
  };
  const tp = { kind: 'tp', ratioPct: '50' } as unknown as ConditionalSpec;
  const sl = (ratioPct: string, breakevenAfterTp: boolean) =>
    ({ kind: 'sl', ratioPct, breakevenAfterTp }) as unknown as ConditionalSpec;
  const facts = { tpLive: true, tpChildInFlight: false, tpClosed: 0 };

  test('the user stop it copied from is gone (it filled) and a TP is live: kept', () => {
    expect(
      breakevenBackstopKept({ userSpecs: [tp, tp], backstop, ...facts }),
    ).toBe(true);
  });

  test('armed: kept even with nothing else left in the group', () => {
    expect(
      breakevenBackstopKept({
        userSpecs: [],
        backstop: { ...backstop, state: { breakevenFloor: '100.1' } },
        tpLive: false,
        tpChildInFlight: false,
        tpClosed: 0,
      }),
    ).toBe(true);
  });

  test('dormant with no TP live, resting or filled: retired (engine sweeps the same leg)', () => {
    expect(
      breakevenBackstopKept({
        userSpecs: [],
        backstop,
        tpLive: false,
        tpChildInFlight: false,
        tpClosed: 0,
      }),
    ).toBe(false);
  });

  test('breakeven switched off on live stops, or stops at 100%: not kept, armed or not', () => {
    const armed = { ...backstop, state: { breakevenFloor: '100.1' } };
    expect(
      breakevenBackstopKept({
        userSpecs: [tp, sl('25', false)],
        backstop: armed,
        ...facts,
      }),
    ).toBe(false);
    expect(
      breakevenBackstopKept({
        userSpecs: [tp, sl('60', true), sl('40', true)],
        backstop: armed,
        ...facts,
      }),
    ).toBe(false);
  });

  test('no stop left because this submit removed it: not kept, armed or not (#1548); a filled stop still keeps it', () => {
    const armed = { ...backstop, state: { breakevenFloor: '100.1' } };
    for (const b of [backstop, armed]) {
      expect(
        breakevenBackstopKept({
          userSpecs: [tp, tp],
          backstop: b,
          stopRemoved: true,
          ...facts,
        }),
      ).toBe(false);
      expect(
        breakevenBackstopKept({ userSpecs: [tp, tp], backstop: b, ...facts }),
      ).toBe(true);
    }
  });

  test('no stop and the submit switches breakeven off (#1645): not kept, armed or not', () => {
    const armed = { ...backstop, state: { breakevenFloor: '100.1' } };
    for (const b of [backstop, armed]) {
      expect(
        breakevenBackstopKept({
          userSpecs: [tp, tp],
          backstop: b,
          breakevenOff: true,
          ...facts,
        }),
      ).toBe(false);
    }
    // With stops of its own the flag on the stops decides, as before
    expect(
      breakevenBackstopKept({
        userSpecs: [tp, sl('25', true)],
        backstop,
        breakevenOff: true,
        ...facts,
      }),
    ).toBe(true);
  });
});

describe('breakevenBackstopRebased (#1570)', () => {
  const backstop = {
    kind: 'sl',
    role: BREAKEVEN_BACKSTOP_ROLE,
    trigger: { source: 'mark', direction: 'fallsTo', refPrice: '100' },
    execution: { type: 'market' },
    ratioPct: '100',
    anchorPremium: '100',
    positionSide: 'long',
    baseQty: '1',
    baseManualClosed: '0',
    baseLotId: 'lot-old',
    breakevenAfterTp: true,
  } as unknown as ConditionalSpec;
  const tp = (over: Record<string, unknown>) =>
    ({
      kind: 'tp',
      trigger: { source: 'mark', direction: 'risesTo', price: '110' },
      execution: { type: 'market' },
      ratioPct: '100',
      anchorPremium: '100',
      ...over,
    }) as unknown as ConditionalSpec;
  test("takes the new group's base fields from its user legs, nothing else", () => {
    const out = breakevenBackstopRebased(backstop, [
      tp({ baseQty: '0.25', baseManualClosed: '0.1' }),
    ]) as Record<string, unknown>;
    expect(out.baseQty).toBe('0.25');
    expect(out.baseManualClosed).toBe('0.1');
    // The template has no lot: the old one is dropped, not kept
    expect(out.baseLotId).toBeUndefined();
    const { baseQty, baseManualClosed, baseLotId, ...rest } = out;
    const {
      baseQty: _q,
      baseManualClosed: _m,
      baseLotId: _l,
      ...restBefore
    } = backstop as unknown as Record<string, unknown>;
    expect(rest).toEqual(restBefore);
  });
  test('no user leg with a base, or another backstop only: unchanged', () => {
    expect(breakevenBackstopRebased(backstop, [tp({})])).toBe(backstop);
    expect(breakevenBackstopRebased(backstop, [backstop])).toBe(backstop);
  });
});

describe('breakevenBackstopSpec after a TP filled (#1579)', () => {
  const stop = {
    kind: 'sl',
    trigger: { source: 'mark', direction: 'fallsTo', price: '95' },
    execution: { type: 'market' },
    ratioPct: '50',
    anchorPremium: '100',
    positionSide: 'long',
    baseQty: '0.5',
    breakevenAfterTp: true,
  } as unknown as ConditionalSpec;
  test('stops only: none before a TP filled, one after', () => {
    expect(breakevenBackstopSpec([stop])).toBeUndefined();
    expect(breakevenBackstopSpec([stop], { tpFilled: false })).toBeUndefined();
    expect(breakevenBackstopSpec([stop], { tpFilled: true })).toMatchObject({
      role: BREAKEVEN_BACKSTOP_ROLE,
      ratioPct: '100',
      baseQty: '0.5',
    });
  });
  test('still none when the stops cover everything or breakeven is off', () => {
    const full = { ...stop, ratioPct: '100' } as ConditionalSpec;
    expect(breakevenBackstopSpec([full], { tpFilled: true })).toBeUndefined();
    const off = { ...stop, breakevenAfterTp: false } as ConditionalSpec;
    expect(breakevenBackstopSpec([off], { tpFilled: true })).toBeUndefined();
  });
});

describe('breakevenOnBy: only a platform stop can switch breakeven off (#1539 third review 3)', () => {
  test('a platform stop decides; with none, a live backstop means on', () => {
    expect(
      breakevenOnBy({
        platformStops: [
          { breakevenAfterTp: false },
          { breakevenAfterTp: true },
        ],
        backstopLive: false,
      }),
    ).toBe(true);
    expect(
      breakevenOnBy({
        platformStops: [{ breakevenAfterTp: undefined }],
        backstopLive: true,
      }),
    ).toBe(false);
    expect(breakevenOnBy({ platformStops: [], backstopLive: true })).toBe(true);
    expect(breakevenOnBy({ platformStops: [], backstopLive: false })).toBe(
      false,
    );
  });
});
