import { describe, expect, test } from 'bun:test';
import {
  type OptionLegsPlanInput,
  type PerpLegsPlanInput,
  planOptionLegs,
  planPerpLegs,
} from './planners/legs-testkit';
import { planRulesToSpecs } from './planners/rules';
import type { TpslRule } from './tpsl-template';

/**
 * Conversion of TP/SL strategies → engine conditional order specs, through
 * the one planner `planRulesToSpecs` (cases written in single-leg notation,
 * raised into rule lists by `planners/legs-testkit.ts`; the single-leg
 * planners were deleted in #1491 phase ④). Covers direction semantics
 * (premium always favors up; cross-contract sources favor up for call / down
 * for put), staged / trailing, the breakeven flag, and the various skip
 * reasons.
 */

const rule = (over: Partial<TpslRule>): TpslRule => ({
  triggerType: 'market_trigger',
  execution: 'market',
  ...over,
});

/**
 * Test helper: asserts a spec is a tp/sl leg and narrows the type
 * (entry/timed_close lack these fields)
 */
function leg(s: import('./conditional-order').ConditionalSpec | undefined) {
  if (!s || (s.kind !== 'tp' && s.kind !== 'sl')) {
    throw new Error(`expected tp/sl spec, got ${s?.kind}`);
  }
  return s;
}

const base = (over: Partial<OptionLegsPlanInput>): OptionLegsPlanInput => ({
  rules: { breakevenAfterTp: false },
  deferred: [],
  anchorPremium: '0.05',
  optionType: 'call',
  refPrices: {},
  ...over,
});

/**
 * `premium_last` (option last price, Discussion #294) and `premium` (option
 * mark price) are **on the same axis**: anchor, direction and trigger price
 * conversion are all identical; only which market data feed engine reads
 * differs. This group pins exactly the "same axis" property — once broken, a
 * leg judged by last trade price would be handled as a cross-contract leg:
 * the anchor taken from refPrices (unavailable → whole leg skipped with
 * `no_ref_price` = protection vanishes into thin air), and direction decided
 * by call/put (a put's TP would be placed below the anchor).
 */
describe('premium_last source shares the premium axis (anchor / direction / conversion identical)', () => {
  test('trigger price = anchorPremium × (1 ± pct), direction matches the premium leg (put too)', () => {
    for (const optionType of ['call', 'put'] as const) {
      const { specs, skipped } = planOptionLegs(
        base({
          optionType,
          // refPrices deliberately left empty: premium-axis legs shouldn't
          // look there for an anchor
          refPrices: {},
          rules: {
            takeProfit: rule({
              value: '30',
              triggerPriceSource: 'premium_last',
            }),
            stopLoss: rule({ value: '30', triggerPriceSource: 'premium_last' }),
            breakevenAfterTp: false,
          },
          deferred: [{ leg: 'takeProfit' }, { leg: 'stopLoss' }],
        }),
      );
      expect(skipped).toEqual([]);
      expect(specs).toHaveLength(2);
      expect(specs[0]).toMatchObject({
        kind: 'tp',
        trigger: {
          source: 'premium_last',
          direction: 'risesTo',
          price: '0.065',
          refPrice: '0.05',
        },
      });
      expect(specs[1]).toMatchObject({
        kind: 'sl',
        trigger: {
          source: 'premium_last',
          direction: 'fallsTo',
          price: '0.035',
          refPrice: '0.05',
        },
      });
      // The anchor is the premium, not some USD reference price
      expect(leg(specs[0]).anchorPremium).toBe('0.05');
    }
  });

  test('SL ≥100% is skipped as premium going to zero (same criterion as premium)', () => {
    const { specs, skipped } = planOptionLegs(
      base({
        rules: {
          stopLoss: rule({ value: '100', triggerPriceSource: 'premium_last' }),
          breakevenAfterTp: false,
        },
        deferred: [{ leg: 'stopLoss' }],
      }),
    );
    expect(specs).toEqual([]);
    expect(skipped).toEqual([
      { leg: 'stopLoss', reason: 'sl_beyond_max_loss' },
    ]);
  });

  test('staged and trailing legs also anchor on the premium (not refPrices)', () => {
    const { specs, skipped } = planOptionLegs(
      base({
        optionType: 'put',
        refPrices: {},
        rules: {
          takeProfit: rule({
            value: '20',
            execution: 'staged',
            triggerPriceSource: 'premium_last',
            stages: [
              { value: '20', ratio: '50' },
              { value: '40', ratio: '50' },
            ],
          }),
          stopLoss: rule({
            value: '10',
            execution: 'trailing',
            trailingOffset: '5',
            triggerPriceSource: 'premium_last',
          }),
          breakevenAfterTp: false,
        },
        deferred: [{ leg: 'takeProfit' }, { leg: 'stopLoss' }],
      }),
    );
    expect(skipped).toEqual([]);
    // Fixed tiers carry trigger.price; the trailing SL's activation price
    // lives only under trailing (#1487)
    expect(
      specs.map(
        (x) => leg(x).trailing?.activationPrice ?? leg(x).trigger?.price,
      ),
    ).toEqual([
      '0.06',
      '0.07',
      // SL trailing tracks from entry (#734): activation price = the anchor
      // itself, value isn't read
      '0.05',
    ]);
    expect(leg(specs[2]).trigger?.price).toBeUndefined();
    // The hard stop line is likewise anchored on premium: 0.05 × (1 − 5%), on
    // the unfavorable side (on the premium axis "down = unfavorable" always,
    // put included)
    expect(leg(specs[2]).trailing?.hardStopPrice).toBe('0.0475');
  });
});

describe('premium source (long premium: rise = favorable, regardless of call/put)', () => {
  test('tp +30% triggers on rise, sl −30% triggers on fall; put in the same direction', () => {
    for (const optionType of ['call', 'put'] as const) {
      const { specs, skipped } = planOptionLegs(
        base({
          optionType,
          rules: {
            takeProfit: rule({ value: '30' }),
            stopLoss: rule({ value: '30', execution: 'limit' }),
            breakevenAfterTp: false,
          },
          deferred: [{ leg: 'takeProfit' }, { leg: 'stopLoss' }],
        }),
      );
      expect(skipped).toEqual([]);
      expect(specs).toHaveLength(2);
      const [tp, sl] = specs;
      expect(tp).toMatchObject({
        kind: 'tp',
        trigger: { source: 'premium', direction: 'risesTo', price: '0.065' },
        execution: { type: 'market' },
        ratioPct: '100',
      });
      expect(sl).toMatchObject({
        kind: 'sl',
        trigger: { source: 'premium', direction: 'fallsTo', price: '0.035' },
        execution: { type: 'limit' },
      });
    }
  });

  // The stored rule list carries the offset as the absolute concession
  // (audit H3, canonical on write), so a signed legacy `-1` plans as `1`
  test('limit execution carries the limit offset (absolute concession)', () => {
    const { specs } = planOptionLegs(
      base({
        rules: {
          takeProfit: rule({
            value: '50',
            execution: 'limit',
            limitOffset: '-1',
          }),
          breakevenAfterTp: false,
        },
        deferred: [{ leg: 'takeProfit' }],
      }),
    );
    expect(leg(specs[0]).execution).toEqual({
      type: 'limit',
      limitOffsetPct: '1',
    });
  });

  test('sl ≥100% (premium to zero = max loss) is skipped, no leg built', () => {
    const { specs, skipped } = planOptionLegs(
      base({
        rules: { stopLoss: rule({ value: '100' }), breakevenAfterTp: false },
        deferred: [{ leg: 'stopLoss' }],
      }),
    );
    expect(specs).toEqual([]);
    expect(skipped[0]?.reason).toBe('sl_beyond_max_loss');
  });

  // Audit L18: an out-of-range limitOffset (existing templates from before
  // the schema was tightened) doesn't enter spec, degrading to a limit at the
  // trigger price
  test('out-of-range limitOffset is not passed through (clamped to a limit at the trigger price)', () => {
    for (const limitOffset of ['-100', '-250', '1000']) {
      const { specs } = planOptionLegs(
        base({
          rules: {
            takeProfit: rule({ value: '50', execution: 'limit', limitOffset }),
            breakevenAfterTp: false,
          },
          deferred: [{ leg: 'takeProfit' }],
        }),
      );
      expect(leg(specs[0]).execution).toEqual({ type: 'limit' });
    }
  });
});

describe('cross-instrument source (call favors rise / put favors fall)', () => {
  test('put underlying TP triggers on fall, SL triggers on rise', () => {
    const { specs } = planOptionLegs(
      base({
        optionType: 'put',
        rules: {
          takeProfit: rule({ value: '5', triggerPriceSource: 'underlying' }),
          stopLoss: rule({ value: '5', triggerPriceSource: 'underlying' }),
          breakevenAfterTp: false,
        },
        deferred: [{ leg: 'takeProfit' }, { leg: 'stopLoss' }],
        refPrices: { underlying: '100000' },
      }),
    );
    const [tp, sl] = specs;
    expect(leg(tp).trigger).toMatchObject({
      source: 'underlying',
      direction: 'fallsTo',
      price: '95000',
      refPrice: '100000',
    });
    expect(leg(sl).trigger).toMatchObject({
      direction: 'risesTo',
      price: '105000',
    });
  });

  /**
   * The template-level perp_mark (underlying mark price, Discussion #260) is
   * perp source + basis:'mark' at the engine level — monitor's perp branch
   * takes markPrice by basis, and no value is added to the source enum. The
   * reference price is taken by the perp_mark key (perp mark price), not perp
   * (last price).
   */
  test('perp_mark → trigger.source=perp + basis=mark, reference price from the perp_mark key', () => {
    const { specs, skipped } = planOptionLegs(
      base({
        optionType: 'call',
        rules: {
          takeProfit: rule({ value: '10', triggerPriceSource: 'perp_mark' }),
          stopLoss: rule({ value: '5', triggerPriceSource: 'perp_mark' }),
          breakevenAfterTp: false,
        },
        deferred: [{ leg: 'takeProfit' }, { leg: 'stopLoss' }],
        refPrices: { perp: '99000', perp_mark: '100000' },
      }),
    );
    expect(skipped).toEqual([]);
    const [tp, sl] = specs;
    expect(leg(tp).trigger).toEqual({
      source: 'perp',
      basis: 'mark',
      direction: 'risesTo',
      price: '110000',
      refPrice: '100000',
    });
    expect(leg(sl).trigger).toMatchObject({
      source: 'perp',
      basis: 'mark',
      direction: 'fallsTo',
      price: '95000',
    });
    // Only the last price given, no mark price: the perp_mark leg is skipped
    // truthfully rather than substituting perp
    const miss = planOptionLegs(
      base({
        rules: {
          stopLoss: rule({ value: '5', triggerPriceSource: 'perp_mark' }),
          breakevenAfterTp: false,
        },
        deferred: [{ leg: 'stopLoss' }],
        refPrices: { perp: '99000' },
      }),
    );
    expect(miss.specs).toEqual([]);
    expect(miss.skipped[0]?.reason).toBe('no_ref_price:perp_mark');
  });

  test('legs missing a reference price are skipped as such', () => {
    const { specs, skipped } = planOptionLegs(
      base({
        rules: {
          stopLoss: rule({ value: '5', triggerPriceSource: 'perp' }),
          breakevenAfterTp: false,
        },
        deferred: [{ leg: 'stopLoss' }],
        refPrices: {},
      }),
    );
    expect(specs).toEqual([]);
    expect(skipped[0]?.reason).toBe('no_ref_price:perp');
  });
});

describe('staged', () => {
  test('one independent conditional order per stage: market execution, ratios passed through, increasing index', () => {
    const { specs } = planOptionLegs(
      base({
        rules: {
          takeProfit: rule({
            execution: 'staged',
            stages: [
              { value: '20', ratio: '50' },
              { value: '50', ratio: '30' },
              { value: '100', ratio: '20' },
            ],
          }),
          breakevenAfterTp: false,
        },
        deferred: [{ leg: 'takeProfit' }],
      }),
    );
    expect(specs).toHaveLength(3);
    expect(specs.map((s) => s.kind === 'tp' && s.trigger?.price)).toEqual([
      '0.06',
      '0.075',
      '0.1',
    ]);
    expect(
      specs.map((s) => (s.kind === 'tp' ? [s.ratioPct, s.stageIndex] : null)),
    ).toEqual([
      ['50', 0],
      ['30', 1],
      ['20', 2],
    ]);
    for (const s of specs) {
      expect(leg(s).execution).toEqual({ type: 'market' });
    }
  });
});

describe('trailing TP/SL', () => {
  test('TP: trigger = activation condition (favorable direction), callbackPct passed through', () => {
    const { specs } = planOptionLegs(
      base({
        rules: {
          takeProfit: rule({
            execution: 'trailing',
            value: '20',
            trailingOffset: '10',
          }),
          breakevenAfterTp: false,
        },
        deferred: [{ leg: 'takeProfit' }],
      }),
    );
    const tp = leg(specs[0]);
    expect(tp.kind).toBe('tp');
    // Activation price on the favorable side: 0.05 × 1.2 = 0.06, activates on
    // the rise
    expect(tp.trigger).toMatchObject({ direction: 'risesTo' });
    // #1487: the activation price is stored once, under trailing
    expect(tp.trigger?.price).toBeUndefined();
    expect(tp.trailing).toEqual({ activationPrice: '0.06', callbackPct: '10' });
    expect(tp.execution).toEqual({ type: 'market' });
  });

  /**
   * #734 (following perp #698): SL trailing tracks from entry — activation
   * price = anchor, the derived hard stop line on the unfavorable side. An
   * existing template's value (activation size) is ignored under the new
   * semantics (the user's decision).
   */
  test('SL: activation price = anchor, hard stop line = anchor × (1 − drawdown); stored value ignored', () => {
    for (const value of [undefined, '20']) {
      const { specs, skipped } = planOptionLegs(
        base({
          rules: {
            stopLoss: rule({
              execution: 'trailing',
              ...(value ? { value } : {}),
              trailingOffset: '10',
            }),
            breakevenAfterTp: false,
          },
          deferred: [{ leg: 'stopLoss' }],
        }),
      );
      expect(skipped).toEqual([]);
      const sl = leg(specs[0]);
      expect(sl.trigger).toMatchObject({ direction: 'risesTo' });
      expect(sl.trigger?.price).toBeUndefined();
      expect(sl.trailing).toEqual({
        activationPrice: '0.05',
        callbackPct: '10',
        hardStopPrice: '0.045',
      });
    }
  });

  test('SL · underlying source put: favorable direction is down, hard stop line above the anchor (exit when the underlying rebounds X%)', () => {
    const { specs, skipped } = planOptionLegs(
      base({
        optionType: 'put',
        refPrices: { underlying: '100000' },
        rules: {
          stopLoss: rule({
            execution: 'trailing',
            trailingOffset: '2',
            triggerPriceSource: 'underlying',
          }),
          breakevenAfterTp: false,
        },
        deferred: [{ leg: 'stopLoss' }],
      }),
    );
    expect(skipped).toEqual([]);
    const sl = leg(specs[0]);
    // The anchor is the underlying price at planning time, not the premium
    expect(sl.trigger).toMatchObject({
      source: 'underlying',
      direction: 'fallsTo',
      refPrice: '100000',
    });
    expect(sl.trigger?.price).toBeUndefined();
    expect(sl.trailing?.activationPrice).toBe('100000');
    expect(sl.trailing?.hardStopPrice).toBe('102000');
  });

  test('SL drawdown not in (0, 100): skipped, no line that never triggers', () => {
    const { specs, skipped } = planOptionLegs(
      base({
        rules: {
          stopLoss: rule({ execution: 'trailing', trailingOffset: '100' }),
          breakevenAfterTp: false,
        },
        deferred: [{ leg: 'stopLoss' }],
      }),
    );
    expect(specs).toEqual([]);
    expect(skipped[0]?.reason).toBe('trailing_params_missing');
  });
});

describe('breakeven ratchet flag (breakevenAfterTp)', () => {
  test('set on the sl leg only when a TP also exists', () => {
    const withTp = planOptionLegs(
      base({
        rules: {
          takeProfit: rule({ value: '30' }),
          stopLoss: rule({ value: '30' }),
          breakevenAfterTp: true,
        },
        deferred: [{ leg: 'takeProfit' }, { leg: 'stopLoss' }],
      }),
    );
    const sl = withTp.specs.find((s) => s.kind === 'sl');
    expect(sl && 'breakevenAfterTp' in sl && sl.breakevenAfterTp).toBe(true);
    const tp = withTp.specs.find((s) => s.kind === 'tp');
    expect(tp && 'breakevenAfterTp' in tp).toBe(false);

    const noTp = planOptionLegs(
      base({
        rules: { stopLoss: rule({ value: '30' }), breakevenAfterTp: true },
        deferred: [{ leg: 'stopLoss' }],
      }),
    );
    const slOnly = noTp.specs[0];
    expect(
      slOnly && 'breakevenAfterTp' in slOnly && slOnly.breakevenAfterTp,
    ).toBeFalsy();
  });
});

// ---------- perp platform-side leg conversion ---

const perpBase = (over: Partial<PerpLegsPlanInput>): PerpLegsPlanInput => ({
  rules: { breakevenAfterTp: false },
  side: 'buy',
  anchorPrice: '100000',
  ...over,
});

describe('perp direction matrix (long TP up / SL down, short the opposite)', () => {
  test('long: tp +5% risesTo 105000, sl −5% fallsTo 95000; positionSide=long', () => {
    const { specs, skipped } = planPerpLegs(
      perpBase({
        rules: {
          takeProfit: rule({ value: '5' }),
          stopLoss: rule({ value: '5' }),
          breakevenAfterTp: false,
        },
      }),
    );
    expect(skipped).toEqual([]);
    const tp = leg(specs.find((s) => s.kind === 'tp'));
    const sl = leg(specs.find((s) => s.kind === 'sl'));
    expect(tp.trigger?.direction).toBe('risesTo');
    expect(Number(tp.trigger?.price)).toBe(105000);
    expect(sl.trigger?.direction).toBe('fallsTo');
    expect(Number(sl.trigger?.price)).toBe(95000);
    expect(tp.positionSide).toBe('long');
    expect(sl.positionSide).toBe('long');
    expect(tp.trigger?.source).toBe('mark');
  });

  test('short: tp triggers on fall, sl triggers on rise; positionSide=short', () => {
    const { specs } = planPerpLegs(
      perpBase({
        side: 'sell',
        rules: {
          takeProfit: rule({ value: '5' }),
          stopLoss: rule({ value: '5' }),
          breakevenAfterTp: false,
        },
      }),
    );
    const tp = leg(specs.find((s) => s.kind === 'tp'));
    const sl = leg(specs.find((s) => s.kind === 'sl'));
    expect(tp.trigger?.direction).toBe('fallsTo');
    expect(Number(tp.trigger?.price)).toBe(95000);
    expect(sl.trigger?.direction).toBe('risesTo');
    expect(Number(sl.trigger?.price)).toBe(105000);
    expect(tp.positionSide).toBe('short');
  });
});

describe('perp staged', () => {
  test('one independent spec per stage: trigger price by stage pct, ratio and stage index in the spec, market execution', () => {
    const { specs, skipped } = planPerpLegs(
      perpBase({
        rules: {
          takeProfit: rule({
            execution: 'staged',
            stages: [
              { value: '2', ratio: '40' },
              { value: '5', ratio: '60' },
            ],
          }),
          breakevenAfterTp: false,
        },
        baseQty: '0.5',
      }),
    );
    expect(skipped).toEqual([]);
    expect(specs).toHaveLength(2);
    const [s0, s1] = [leg(specs[0]), leg(specs[1])];
    expect(Number(s0.trigger?.price)).toBe(102000);
    expect(s0.ratioPct).toBe('40');
    expect(s0.stageIndex).toBe(0);
    expect(s0.execution.type).toBe('market');
    expect(s0.baseQty).toBe('0.5');
    expect(Number(s1.trigger?.price)).toBe(105000);
    expect(s1.ratioPct).toBe('60');
    expect(s1.stageIndex).toBe(1);
  });

  test('staged SL: stages ≥100% skipped; all out of range → whole leg sl_beyond_max_loss', () => {
    const { specs, skipped } = planPerpLegs(
      perpBase({
        rules: {
          stopLoss: rule({
            execution: 'staged',
            stages: [
              { value: '100', ratio: '50' },
              { value: '150', ratio: '50' },
            ],
          }),
          breakevenAfterTp: false,
        },
      }),
    );
    expect(specs).toHaveLength(0);
    expect(skipped).toEqual([
      { leg: 'stopLoss', reason: 'sl_beyond_max_loss' },
    ]);
  });
});

describe('perp trailing', () => {
  test('long: activation price above, direction=risesTo, callback pct copied into the spec', () => {
    const { specs, skipped } = planPerpLegs(
      perpBase({
        rules: {
          takeProfit: rule({
            execution: 'trailing',
            value: '3',
            trailingOffset: '1.5',
          }),
          breakevenAfterTp: false,
        },
      }),
    );
    expect(skipped).toEqual([]);
    const tp = leg(specs[0]);
    expect(tp.trailing?.activationPrice).toBe('103000');
    expect(tp.trailing?.callbackPct).toBe('1.5');
    expect(tp.trailing?.hardStopPrice).toBeUndefined();
    expect(tp.trigger?.direction).toBe('risesTo');
    expect(tp.ratioPct).toBe('100');
    expect(tp.execution.type).toBe('market');
  });

  /**
   * #698: SL legs track from entry — activation price = anchor, hard stop
   * line = anchor × (1 ∓ retracement). Before activation engine guards the
   * hard stop line; after crossing the anchor it retraces from the extreme;
   * together, "the extreme starts from the entry price".
   */
  test('SL leg (long): activation price = anchor, hard stop line = anchor × (1 − drawdown), activation pct not read', () => {
    const { specs, skipped } = planPerpLegs(
      perpBase({
        rules: {
          // A 3% activation size left over in an existing template: ignored
          // under the new semantics (the user's decision)
          stopLoss: rule({
            execution: 'trailing',
            value: '3',
            trailingOffset: '1.5',
          }),
          breakevenAfterTp: false,
        },
      }),
    );
    expect(skipped).toEqual([]);
    const sl = leg(specs[0]);
    expect(sl.kind).toBe('sl');
    expect(sl.trailing?.activationPrice).toBe('100000');
    // #1487: no activation copy in trigger.price
    expect(sl.trigger?.price).toBeUndefined();
    expect(sl.trailing?.hardStopPrice).toBe('98500');
    expect(sl.trailing?.callbackPct).toBe('1.5');
    expect(sl.trigger?.direction).toBe('risesTo');
  });

  test('SL leg (short): hard stop line above, activation direction fallsTo', () => {
    const { specs } = planPerpLegs(
      perpBase({
        side: 'sell',
        rules: {
          stopLoss: rule({ execution: 'trailing', trailingOffset: '2' }),
          breakevenAfterTp: false,
        },
      }),
    );
    const sl = leg(specs[0]);
    expect(sl.trailing?.activationPrice).toBe('100000');
    expect(sl.trailing?.hardStopPrice).toBe('102000');
    expect(sl.trigger?.direction).toBe('fallsTo');
  });

  test('SL leg tick-aligned: both lines move farther from the anchor (long hard stop rounds down)', () => {
    const { specs } = planPerpLegs(
      perpBase({
        anchorPrice: '100000.3',
        tickSize: 0.5,
        rules: {
          stopLoss: rule({ execution: 'trailing', trailingOffset: '1' }),
          breakevenAfterTp: false,
        },
      }),
    );
    const sl = leg(specs[0]);
    // The activation price is the anchor itself (pinned to the grid's
    // decimals), not extrapolated; hard stop 99000.297 → floored to 99000
    expect(sl.trailing?.activationPrice).toBe('100000.3');
    expect(sl.trailing?.hardStopPrice).toBe('99000');
  });

  test('short: activation price below (favorable direction is down), direction=fallsTo', () => {
    const { specs } = planPerpLegs(
      perpBase({
        side: 'sell',
        rules: {
          takeProfit: rule({
            execution: 'trailing',
            value: '3',
            trailingOffset: '1',
          }),
          breakevenAfterTp: false,
        },
      }),
    );
    const tp = leg(specs[0]);
    expect(tp.trailing?.activationPrice).toBe('97000');
    expect(tp.trigger?.direction).toBe('fallsTo');
  });
});

describe('perp single stage', () => {
  test('single-stage SL ≥100% → whole leg sl_beyond_max_loss (caller should reject the whole order)', () => {
    const { specs, skipped } = planPerpLegs(
      perpBase({
        rules: { stopLoss: rule({ value: '100' }), breakevenAfterTp: false },
      }),
    );
    expect(specs).toHaveLength(0);
    expect(skipped[0]?.reason).toBe('sl_beyond_max_loss');
  });

  test('directional tick alignment: trigger price only moves farther from the anchor', () => {
    const { specs } = planPerpLegs(
      perpBase({
        anchorPrice: '100',
        tickSize: 0.7,
        rules: {
          takeProfit: rule({ value: '1' }), // 101 → ceil to 0.7 grid = 101.5
          stopLoss: rule({ value: '1' }), // 99 → floor to 0.7 grid = 98.7
          breakevenAfterTp: false,
        },
      }),
    );
    const tp = leg(specs.find((s) => s.kind === 'tp'));
    const sl = leg(specs.find((s) => s.kind === 'sl'));
    expect(Number(tp.trigger?.price)).toBeCloseTo(101.5, 8);
    expect(Number(sl.trigger?.price)).toBeCloseTo(98.7, 8);
  });

  /**
   * Audit W-L6: for low-priced coins with a 1e-9 tick, an 8-decimal decStr
   * squashed a 3e-9 trigger price to '0' — rejected by positiveDecimal before
   * persisting (whole order template_invalid), and refPrice was even silently
   * written as '0'.
   */
  test('with a 1e-9 tick, trigger price and refPrice no longer collapse to 0 and are clean fixed-point strings', () => {
    const { specs, skipped } = planPerpLegs(
      perpBase({
        anchorPrice: '0.000000004',
        tickSize: 1e-9,
        rules: {
          takeProfit: rule({ value: '25' }), // 5e-9
          stopLoss: rule({ value: '25' }), // 3e-9
          breakevenAfterTp: false,
        },
      }),
    );
    expect(skipped).toEqual([]);
    const tp = leg(specs.find((s) => s.kind === 'tp'));
    const sl = leg(specs.find((s) => s.kind === 'sl'));
    expect(tp.trigger?.price).toBe('0.000000005');
    expect(sl.trigger?.price).toBe('0.000000003');
    expect(sl.trigger?.refPrice).toBe('0.000000004');
    for (const s of [tp.trigger?.price, sl.trigger?.refPrice]) {
      expect(s).toMatch(/^\d+(\.\d*[1-9])?$/); // no exponent, no trailing zeros
    }
  });

  test('with wider decimals, large prices carry no binary noise (110250 never becomes 110250.000000000015)', () => {
    const { specs } = planPerpLegs(
      perpBase({
        anchorPrice: '105000',
        rules: { takeProfit: rule({ value: '5' }), breakevenAfterTp: false },
      }),
    );
    expect(leg(specs[0]).trigger?.price).toBe('110250');
  });
});

// ---------- Per-stage silent drops (audit R14) and execution exclusivity ---

import { conditionalExecution } from './conditional-order';

describe('perp staged per-stage failures must be recorded in skipped (partially dropped stages must not bypass fail-closed)', () => {
  test('under a coarse tick, unconvertible stages record stage_i_beyond_zero; convertible stages are produced as usual', () => {
    // anchor=100, tick=60: SL stage 1 −50% (raw 50 → floor to the 60 grid =
    // 0 → undefined) is dropped; stage 0 −99% (raw 1 → 0) is dropped too. Use
    // a shape where one is dropped and one kept:
    // stage 0 −40% → raw 60 → floor = 60 ✓; stage 1 −99% → raw 1 → floor 0 →
    // dropped
    const { specs, skipped } = planPerpLegs(
      perpBase({
        anchorPrice: '100',
        tickSize: 60,
        rules: {
          stopLoss: rule({
            execution: 'staged',
            stages: [
              { value: '40', ratio: '50' },
              { value: '99', ratio: '50' },
            ],
          }),
          breakevenAfterTp: false,
        },
      }),
    );
    expect(specs).toHaveLength(1);
    // Key assertion: the dropped stage **must** appear in skipped — callers
    // reject the whole order when skipped is non-empty. It used to be a
    // silent continue: the order still placed, the SL covered only half, with
    // no hint at all
    expect(skipped).toEqual([
      { leg: 'stopLoss', reason: 'stage_1_beyond_zero' },
    ]);
  });

  test('same-cause stages deduplicated: all ≥100% still reports a single sl_beyond_max_loss', () => {
    const { specs, skipped } = planPerpLegs(
      perpBase({
        rules: {
          stopLoss: rule({
            execution: 'staged',
            stages: [
              { value: '100', ratio: '50' },
              { value: '150', ratio: '50' },
            ],
          }),
          breakevenAfterTp: false,
        },
      }),
    );
    expect(specs).toHaveLength(0);
    expect(skipped).toEqual([
      { leg: 'stopLoss', reason: 'sl_beyond_max_loss' },
    ]);
  });
});

describe('conditionalExecution itself is the gate (amend reuses it; per-entry checks would leak)', () => {
  test('pct and abs are mutually exclusive: both present fails to parse', () => {
    const r = conditionalExecution.safeParse({
      type: 'limit',
      limitOffsetPct: '-3',
      limitOffsetAbs: '5',
    });
    expect(r.success).toBe(false);
  });

  test('out-of-range pct (≤−100 or >100) fails to parse; valid values pass', () => {
    expect(
      conditionalExecution.safeParse({ type: 'limit', limitOffsetPct: '-250' })
        .success,
    ).toBe(false);
    expect(
      conditionalExecution.safeParse({ type: 'limit', limitOffsetPct: '101' })
        .success,
    ).toBe(false);
    expect(
      conditionalExecution.safeParse({ type: 'limit', limitOffsetPct: '-3' })
        .success,
    ).toBe(true);
    expect(
      conditionalExecution.safeParse({ type: 'limit', limitOffsetAbs: '5' })
        .success,
    ).toBe(true);
  });

  test('abs must be positive (a negative offset would reverse the concession direction)', () => {
    expect(
      conditionalExecution.safeParse({ type: 'limit', limitOffsetAbs: '-5' })
        .success,
    ).toBe(false);
  });
});

describe('marginMode dimension of the perp spec (the executor picks the position by it when both modes coexist)', () => {
  test('input with marginMode bakes it into every leg', () => {
    const { specs } = planPerpLegs(
      perpBase({
        marginMode: 'isolated',
        rules: {
          takeProfit: rule({ value: '5' }),
          stopLoss: rule({ value: '5' }),
          breakevenAfterTp: false,
        },
      }),
    );
    expect(specs).toHaveLength(2);
    for (const s of specs) expect(leg(s).marginMode).toBe('isolated');
  });

  test('not written when absent (legacy behavior: executor takes the first matching position)', () => {
    const { specs } = planPerpLegs(
      perpBase({
        rules: { takeProfit: rule({ value: '5' }), breakevenAfterTp: false },
      }),
    );
    expect(leg(specs[0]).marginMode).toBeUndefined();
  });
});

// ---------- perp staged + trailing tail (trailingTail) ----------

/**
 * "Bank a small part first, trail the rest with a trailing TP" (internal plan
 * "Perp Tpsl Fixed + Trailing Tail Plan"): when a staged leg carries
 * trailingTail, one more trailing leg follows the fixed stages, with
 * ratioPct the remaining ratio rather than the whole leg's 100 and
 * stageIndex continuing; conversion failures are recorded in skipped one by
 * one (whole order rejected).
 */
describe('perp staged + trailing tail (trailingTail)', () => {
  const tailed = rule({
    execution: 'staged',
    stages: [{ value: '1.5', ratio: '5' }],
    trailingTail: { value: '2', trailingOffset: '1.5', ratio: '95' },
  });

  test('long: one fixed stage + one tail leg; tail ratioPct=95, stageIndex=1, activation price above', () => {
    const { specs, skipped } = planPerpLegs(
      perpBase({
        rules: { takeProfit: tailed, breakevenAfterTp: false },
        tickSize: 0.1,
      }),
    );
    expect(skipped).toEqual([]);
    expect(specs).toHaveLength(2);
    const fixedLeg = leg(specs[0]);
    expect(fixedLeg.trailing).toBeUndefined();
    expect(fixedLeg.ratioPct).toBe('5');
    expect(fixedLeg.stageIndex).toBe(0);
    expect(fixedLeg.trigger?.price).toBe('101500');
    const tail = leg(specs[1]);
    expect(tail.kind).toBe('tp');
    expect(tail.ratioPct).toBe('95');
    expect(tail.stageIndex).toBe(1);
    expect(tail.trailing?.activationPrice).toBe('102000');
    expect(tail.trailing?.callbackPct).toBe('1.5');
    expect(tail.trigger?.direction).toBe('risesTo');
    expect(tail.execution.type).toBe('market');
    expect(tail.positionSide).toBe('long');
  });

  test('short: tail leg activation price below (favorable direction is down), direction=fallsTo', () => {
    const { specs, skipped } = planPerpLegs(
      perpBase({
        side: 'sell',
        rules: { takeProfit: tailed, breakevenAfterTp: false },
      }),
    );
    expect(skipped).toEqual([]);
    const tail = leg(specs[1]);
    expect(tail.trailing?.activationPrice).toBe('98000');
    expect(tail.trigger?.direction).toBe('fallsTo');
    expect(tail.positionSide).toBe('short');
  });

  test('baseQty / marginMode also baked into the tail leg (attach fan-out uses the per-batch base)', () => {
    const { specs } = planPerpLegs(
      perpBase({
        rules: { takeProfit: tailed, breakevenAfterTp: false },
        baseQty: '0.5',
        marginMode: 'isolated',
      }),
    );
    const tail = leg(specs[1]);
    expect(tail.baseQty).toBe('0.5');
    expect(tail.marginMode).toBe('isolated');
  });

  test('tail leg activation price out of range → skipped records takeProfit (rejects the whole order, never drops just the tail and lets it through)', () => {
    const { specs, skipped } = planPerpLegs(
      perpBase({
        side: 'sell',
        rules: {
          takeProfit: rule({
            execution: 'staged',
            stages: [{ value: '3', ratio: '50' }],
            trailingTail: { value: '100', trailingOffset: '1', ratio: '50' },
          }),
          breakevenAfterTp: false,
        },
      }),
    );
    // The fixed stages themselves compute, but the whole leg carries skipped
    // due to the tail failing — callers reject the whole order on it
    expect(specs).toHaveLength(1);
    expect(skipped).toEqual([
      { leg: 'takeProfit', reason: 'activation_beyond_zero' },
    ]);
  });

  test('breakeven flag only on the SL leg: the tail leg (tp) carries no breakevenAfterTp', () => {
    const { specs } = planPerpLegs(
      perpBase({
        rules: {
          takeProfit: tailed,
          stopLoss: rule({ value: '1' }),
          breakevenAfterTp: true,
        },
      }),
    );
    const sl = leg(specs[0]);
    expect(sl.kind === 'sl' && sl.breakevenAfterTp).toBe(true);
    const tail = leg(specs[2]);
    expect(tail.trailing).toBeDefined();
    // The breakeven flag exists only on sl specs; the tp spec's type doesn't
    // even have this key
    expect('breakevenAfterTp' in tail).toBe(false);
  });

  test('stage count + 1 specs', () => {
    const rules = {
      takeProfit: tailed,
      stopLoss: rule({ value: '3' }),
      breakevenAfterTp: false,
    };
    const { specs, skipped } = planPerpLegs(perpBase({ rules, tickSize: 0.1 }));
    expect(skipped).toEqual([]);
    expect(specs.length).toBe(3);
  });
});

/**
 * #399: platform-side leg prices are stringified to the tick's decimals.
 * decStr used to be "toPrecision(15) then toFixed(12)", so BTC-scale grid
 * values were persisted as `84471.130000000005` (carried through
 * conditional order specs, acks and notifications), and reference prices,
 * though the exchange's original strings, were reprinted with tails too.
 */
describe('perp platform leg prices carry no floating-point tail (#399)', () => {
  test('a batch of BTC-scale anchors: trigger/activation prices have only the tick decimals, reference price unchanged', () => {
    for (let i = 0; i < 300; i++) {
      const anchor = (60000 + i * 137.3).toFixed(1);
      const { specs } = planPerpLegs(
        perpBase({
          anchorPrice: anchor,
          tickSize: 0.1,
          rules: {
            takeProfit: rule({ value: '1.7' }),
            stopLoss: rule({ value: '1.5' }),
            breakevenAfterTp: false,
          },
        }),
      );
      for (const s of specs) {
        const l = leg(s);
        expect(l.trigger?.price).toMatch(/^\d+(\.\d)?$/);
        expect(Number(l.trigger?.refPrice)).toBe(Number(anchor));
        expect(l.trigger?.refPrice).toMatch(/^\d+(\.\d)?$/);
      }
    }
  });
});

/**
 * Trigger prices entered by price (`tpslRule.triggerPrice`, Issue #492): go
 * into `trigger.price` as is with `absolute` set, no anchor conversion; but
 * the side is checked against the anchor — a leg entered on the side that
 * would trigger immediately is skipped whole, rather than placing a leg that
 * closes the position on the next frame.
 */
describe('trigger price entered as a price (triggerPrice)', () => {
  test('call TP 82000 (index 80000): price kept as-is, marked absolute, direction risesTo', () => {
    const { specs, skipped } = planOptionLegs(
      base({
        refPrices: { underlying: '80000' },
        rules: {
          takeProfit: rule({
            execution: 'limit',
            triggerPriceSource: 'underlying',
            triggerPrice: '82000',
            limitOffset: '1',
          }),
          breakevenAfterTp: false,
        },
        deferred: [{ leg: 'takeProfit' }],
      }),
    );
    expect(skipped).toEqual([]);
    expect(specs).toHaveLength(1);
    expect(specs[0]).toMatchObject({
      kind: 'tp',
      trigger: {
        source: 'underlying',
        direction: 'risesTo',
        price: '82000',
        refPrice: '80000',
        absolute: true,
      },
      execution: { type: 'limit', limitOffsetPct: '1' },
    });
  });

  test('put TP only valid below the anchor: 78000 passes, 82000 crosses and is skipped', () => {
    const plan = (triggerPrice: string) =>
      planOptionLegs(
        base({
          optionType: 'put',
          refPrices: { underlying: '80000' },
          rules: {
            takeProfit: rule({
              triggerPriceSource: 'underlying',
              triggerPrice,
            }),
            breakevenAfterTp: false,
          },
          deferred: [{ leg: 'takeProfit' }],
        }),
      );
    expect(plan('78000').specs[0]).toMatchObject({
      trigger: { direction: 'fallsTo', price: '78000', absolute: true },
    });
    expect(plan('82000').specs).toEqual([]);
    expect(plan('82000').skipped).toEqual([
      { leg: 'takeProfit', reason: 'trigger_price_crossed' },
    ]);
  });

  test('premium axis by price: anchor is the fill average price; touching the anchor (equal) also counts as crossing', () => {
    const plan = (triggerPrice: string) =>
      planOptionLegs(
        base({
          anchorPremium: '0.05',
          rules: {
            stopLoss: rule({ triggerPrice }),
            breakevenAfterTp: false,
          },
          deferred: [{ leg: 'stopLoss' }],
        }),
      );
    expect(plan('0.03').specs[0]).toMatchObject({
      kind: 'sl',
      trigger: {
        source: 'premium',
        direction: 'fallsTo',
        price: '0.03',
        refPrice: '0.05',
        absolute: true,
      },
      anchorPremium: '0.05',
    });
    expect(plan('0.05').skipped).toEqual([
      { leg: 'stopLoss', reason: 'trigger_price_crossed' },
    ]);
    expect(plan('0.06').skipped).toEqual([
      { leg: 'stopLoss', reason: 'trigger_price_crossed' },
    ]);
  });

  test('staged mixing pct stages and price stages: converts to prices first, then orders stageIndex by distance from the anchor', () => {
    const { specs, skipped } = planOptionLegs(
      base({
        refPrices: { underlying: '80000' },
        rules: {
          takeProfit: rule({
            execution: 'staged',
            triggerPriceSource: 'underlying',
            stages: [
              { triggerPrice: '90000', ratio: '50' },
              { value: '5', ratio: '30' },
              { triggerPrice: '79000', ratio: '20' },
            ],
          }),
          breakevenAfterTp: false,
        },
        deferred: [{ leg: 'takeProfit' }],
      }),
    );
    // 79000 is on the wrong side for a call TP: skipped; the rest ordered by
    // distance: +5% = 84000 first, 90000 after
    expect(skipped).toEqual([
      { leg: 'takeProfit', reason: 'stage_2_price_crossed' },
    ]);
    expect(specs.map((s) => leg(s))).toMatchObject([
      {
        stageIndex: 0,
        ratioPct: '30',
        trigger: { price: '84000', refPrice: '80000' },
      },
      {
        stageIndex: 1,
        ratioPct: '50',
        trigger: { price: '90000', absolute: true },
      },
    ]);
    expect('absolute' in leg(specs[0]).trigger!).toBe(false);
  });
});

/**
 * #696: perp TP-side staged stages may be limit (platform-side GTC limit
 * close orders), with concession semantics identical to single-stage legs;
 * SL stages are always market — blocked by the lowering gate, and gated by
 * kind once more in the planner.
 */
describe('perp staged stage execution mode (#696)', () => {
  test('limit TP stage → limit spec + concession; market stages unchanged', () => {
    const { specs, skipped } = planPerpLegs(
      perpBase({
        rules: {
          takeProfit: {
            triggerType: 'market_trigger',
            execution: 'staged',
            stages: [
              {
                value: '1',
                ratio: '50',
                execution: 'limit',
                limitOffset: '0.2',
              },
              { value: '2', ratio: '50' },
            ],
          },
          breakevenAfterTp: false,
        },
      }),
    );
    expect(skipped).toEqual([]);
    expect(specs.map((s) => leg(s).execution)).toEqual([
      { type: 'limit', limitOffsetPct: '0.2' },
      { type: 'market' },
    ]);
  });
  test('an out-of-range concession stays out of the spec', () => {
    const { specs } = planPerpLegs(
      perpBase({
        rules: {
          takeProfit: {
            triggerType: 'market_trigger',
            execution: 'staged',
            stages: [
              {
                value: '1',
                ratio: '100',
                execution: 'limit',
                limitOffset: '150',
              },
            ],
          },
          breakevenAfterTp: false,
        },
      }),
    );
    expect(leg(specs.find((s) => s.kind === 'tp')).execution).toEqual({
      type: 'limit',
    });
  });

  // A limit SL stage can't be planned at all: a stop must fill. The rule
  // list refuses the whole set (the same verdict the save gate gives), so it
  // never reaches the exchange as a resting limit stop
  test('SL stages with a limit: the whole set is refused, never a limit stop', () => {
    const planned = planRulesToSpecs(
      [
        {
          kind: 'fixed',
          side: 'sl',
          basis: 'change',
          value: '3',
          ratio: '50',
          exec: 'limit',
        },
        {
          kind: 'fixed',
          side: 'sl',
          basis: 'change',
          value: '5',
          ratio: '50',
          exec: 'market',
        },
      ],
      {
        market: 'perp',
        side: 'buy',
        anchorPrice: '100000',
        source: 'mark',
      },
    );
    expect(planned).toEqual({ ok: false, reason: 'staged_limit_unsupported' });
  });
});

/**
 * #730: option staged TP stages may be limit (following perp #696). The
 * planner passes it through per stage, with concession semantics identical
 * to single-stage legs; SL stages land as market even if the input carries
 * limit (existing or hand-assembled; the schema already rejects it).
 */
describe('option staged: limit TP stages (#730)', () => {
  const plan = (
    tp: TpslRule['stages'],
    sl?: TpslRule['stages'],
  ): ReturnType<typeof planOptionLegs> =>
    planOptionLegs(
      base({
        rules: {
          takeProfit: rule({ execution: 'staged', stages: tp }),
          ...(sl
            ? { stopLoss: rule({ execution: 'staged', stages: sl }) }
            : {}),
          breakevenAfterTp: false,
        },
        deferred: [
          { leg: 'takeProfit' },
          ...(sl ? [{ leg: 'stopLoss' as const }] : []),
        ],
      }),
    );

  test('limit stage → execution.limit + concession; market stages unchanged', () => {
    const { specs, skipped } = plan([
      { value: '20', ratio: '50', execution: 'limit', limitOffset: '1.5' },
      { value: '50', ratio: '50' },
    ]);
    expect(skipped).toEqual([]);
    const tps = specs.map(leg);
    expect(tps.map((s) => s.execution)).toEqual([
      { type: 'limit', limitOffsetPct: '1.5' },
      { type: 'market' },
    ]);
    expect(tps.map((s) => s.stageIndex)).toEqual([0, 1]);
  });

  test('limit stage without concession → placed at the trigger price (spec has no limitOffsetPct)', () => {
    const { specs } = plan([{ value: '20', ratio: '100', execution: 'limit' }]);
    expect(leg(specs[0]).execution).toEqual({ type: 'limit' });
  });

  test('out-of-range concession stays out of the spec (same as audit L18), degrading to placing at the trigger price', () => {
    const { specs } = plan([
      { value: '20', ratio: '100', execution: 'limit', limitOffset: '100' },
    ]);
    expect(leg(specs[0]).execution).toEqual({ type: 'limit' });
  });

  test('SL stages with a limit: the whole set is refused, never a limit stop', () => {
    const planned = planRulesToSpecs(
      [
        {
          kind: 'fixed',
          side: 'sl',
          basis: 'change',
          value: '30',
          ratio: '50',
          exec: 'limit',
          offsetPct: '1',
        },
        {
          kind: 'fixed',
          side: 'sl',
          basis: 'change',
          value: '50',
          ratio: '50',
          exec: 'market',
        },
      ],
      {
        market: 'option',
        optionType: 'call',
        anchorPremium: '0.05',
        refPrices: {},
        source: 'premium',
      },
    );
    expect(planned).toEqual({ ok: false, reason: 'staged_limit_unsupported' });
  });
});

/**
 * #736: option staged TP + trailing tail. The tail leg follows the stages
 * (stageIndex = stage count), with its own ratio; when it can't be
 * converted, it **fails closed** — this leg's stages are removed together
 * and the whole TP is recorded in skipped, so callers judge unusable by
 * "not a single spec landed on this side", rather than placing only the
 * stages and leaving the remaining position naked.
 */
describe('option staged + trailing tail (#736)', () => {
  const plan = (tail: TpslRule['trailingTail'], optionType?: 'call' | 'put') =>
    planOptionLegs(
      base({
        ...(optionType ? { optionType } : {}),
        rules: {
          takeProfit: rule({
            execution: 'staged',
            stages: [
              { value: '20', ratio: '30' },
              { value: '50', ratio: '30' },
            ],
            trailingTail: tail,
          }),
          breakevenAfterTp: false,
        },
        deferred: [{ leg: 'takeProfit' }],
      }),
    );

  test('tail leg: activation price on the favorable side, ratio unchanged, stageIndex continues', () => {
    const { specs, skipped } = plan({
      value: '80',
      trailingOffset: '10',
      ratio: '40',
    });
    expect(skipped).toEqual([]);
    const legs = specs.map(leg);
    expect(legs.map((s) => s.stageIndex)).toEqual([0, 1, 2]);
    expect(legs.map((s) => s.ratioPct)).toEqual(['30', '30', '40']);
    const tail = legs[2];
    // Premium axis: 0.05 × 1.8 = 0.09, activates on the rise
    expect(tail?.trigger).toMatchObject({ direction: 'risesTo' });
    expect(tail?.trigger?.price).toBeUndefined();
    expect(tail?.trailing).toEqual({
      activationPrice: '0.09',
      callbackPct: '10',
    });
    expect(tail?.execution).toEqual({ type: 'market' });
  });

  test('tail conversion fails: all stages withdrawn together, the whole TP recorded in skipped (fail-closed)', () => {
    const { specs, skipped } = plan({
      value: '80',
      trailingOffset: '100',
      ratio: '40',
    });
    expect(specs).toEqual([]);
    expect(skipped).toEqual([
      { leg: 'takeProfit', reason: 'trailing_tail_params_missing' },
    ]);
  });

  // An option stop can't mix a fixed stage and a trailing rule: refused as a
  // whole (fail-closed), never planned as stages with the tail dropped
  test('SL with a stage and a trailing rule: refused as a whole, never silently trimmed', () => {
    const planned = planRulesToSpecs(
      [
        {
          kind: 'fixed',
          side: 'sl',
          basis: 'change',
          value: '20',
          ratio: '50',
          exec: 'market',
        },
        {
          kind: 'trailing',
          side: 'sl',
          actBasis: 'change',
          cbMode: 'ratio',
          cb: '5',
          ratio: '50',
        },
      ],
      {
        market: 'option',
        optionType: 'call',
        anchorPremium: '0.05',
        refPrices: {},
        source: 'premium',
      },
    );
    expect(planned).toEqual({ ok: false, reason: 'mixed_kinds' });
  });
});

describe('perp single trailing leg not closing the full size (#929)', () => {
  test('trailingRatio goes into ratioPct; default is still 100', () => {
    const plan = (trailingRatio?: string) =>
      planPerpLegs(
        perpBase({
          rules: {
            takeProfit: {
              triggerType: 'market_trigger',
              execution: 'trailing',
              value: '3',
              trailingOffset: '1',
              ...(trailingRatio ? { trailingRatio } : {}),
            },
            stopLoss: {
              triggerType: 'market_trigger',
              execution: 'trailing',
              trailingOffset: '2',
              ...(trailingRatio ? { trailingRatio } : {}),
            },
            breakevenAfterTp: false,
          },
        }),
      );
    const partial = plan('50');
    expect(partial.skipped).toEqual([]);
    // Encoded as stage 0: the executor's group-remainder cap only applies to
    // staged legs (see the planner comment)
    expect(
      partial.specs.map((s) => [s.kind, leg(s).ratioPct, leg(s).stageIndex]),
    ).toEqual([
      ['sl', '50', 0],
      ['tp', '50', 0],
    ]);
    expect(
      plan().specs.map((s) => [leg(s).ratioPct, leg(s).stageIndex]),
    ).toEqual([
      ['100', undefined],
      ['100', undefined],
    ]);
  });
});

describe('perp price-distance callback (#928)', () => {
  const trail = (
    leg: 'takeProfit' | 'stopLoss',
    abs: string,
    side: 'buy' | 'sell' = 'buy',
  ) =>
    planPerpLegs(
      perpBase({
        side,
        anchorPrice: '1000',
        tickSize: 0.1,
        rules: {
          [leg]: {
            triggerType: 'market_trigger',
            execution: 'trailing',
            ...(leg === 'takeProfit' ? { value: '5' } : {}),
            trailingCallbackAbs: abs,
          },
          breakevenAfterTp: false,
        },
      }),
    );

  test('trailing TP: spec carries callbackAbs, not callbackPct', () => {
    const { specs, skipped } = trail('takeProfit', '30');
    expect(skipped).toEqual([]);
    const t = leg(specs[0]).trailing;
    expect(t?.callbackAbs).toBe('30');
    expect(t?.callbackPct).toBeUndefined();
    expect(Number(t?.activationPrice)).toBe(1050);
  });

  test('SL trailing from entry: hard stop line = anchor ∓ distance (below for long, above for short)', () => {
    const long = leg(trail('stopLoss', '30').specs[0]).trailing;
    expect(Number(long?.hardStopPrice)).toBe(970);
    expect(long?.callbackAbs).toBe('30');
    const short = leg(trail('stopLoss', '30', 'sell').specs[0]).trailing;
    expect(Number(short?.hardStopPrice)).toBe(1030);
  });

  test('long distance ≥ activation price: callback line always ≤ 0, rejects this one', () => {
    expect(trail('takeProfit', '1050').skipped).toEqual([
      { leg: 'takeProfit', reason: 'callback_beyond_zero' },
    ]);
    expect(trail('stopLoss', '1000').skipped.map((s) => s.reason)).toEqual([
      'callback_beyond_zero',
    ]);
    // For shorts, extreme + distance is always positive: the same distance
    // places as usual
    expect(trail('takeProfit', '1050', 'sell').skipped).toEqual([]);
  });

  test('trailing tail can use a price distance too', () => {
    const { specs, skipped } = planPerpLegs(
      perpBase({
        anchorPrice: '1000',
        rules: {
          takeProfit: {
            triggerType: 'market_trigger',
            execution: 'staged',
            stages: [{ value: '3', ratio: '50' }],
            trailingTail: { value: '5', callbackAbs: '20', ratio: '50' },
          },
          breakevenAfterTp: false,
        },
      }),
    );
    expect(skipped).toEqual([]);
    expect(leg(specs[1]).trailing?.callbackAbs).toBe('20');
  });
});
