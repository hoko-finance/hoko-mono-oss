import { describe, expect, test } from 'bun:test';
import type { ConditionalSpec } from './conditional-order';
import { planOptionLegs, planPerpLegs } from './planners/legs-testkit';
import type { TpslRule } from './tpsl-template';
import {
  breakevenFloorHolds,
  breakevenTriggerPrice,
  type FavorableLeg,
  fixedTriggerLevel,
  legActivationPrice,
  legBreakevenFloor,
  legEffectiveTriggerPrice,
  legFavorableUp,
  optionAxisFavorableUp,
  trailingEffectiveFloor,
  trailingHit,
  trailingTriggerLevel,
} from './trailing-line';

/**
 * The line math engine, tpsl-domain and web share (#1484). The pure-function
 * cases below moved here from engine's monitor.test.ts with the functions.
 */

/**
 * Audit E5: a trailing TP/SL's effective trigger price = whichever of the
 * pullback line and the breakeven floor "exits earlier"
 */
describe('trailingTriggerLevel / trailingHit', () => {
  test('no breakeven floor: just the extreme-pullback line', () => {
    expect(
      trailingTriggerLevel({
        favorableUp: true,
        extreme: 100,
        callbackPct: 10,
      }),
    ).toBeCloseTo(90, 10);
    expect(
      trailingTriggerLevel({
        favorableUp: false,
        extreme: 100,
        callbackPct: 10,
      }),
    ).toBeCloseTo(110, 10);
  });

  test('favorable direction up: the breakeven floor wins when above the pullback line (exits earlier)', () => {
    expect(
      trailingTriggerLevel({
        favorableUp: true,
        extreme: 100,
        callbackPct: 10,
        breakevenFloor: 95,
      }),
    ).toBeCloseTo(95, 10);
  });

  test('pullback line already above the breakeven floor: does not fall back to the floor (ratchet semantics)', () => {
    expect(
      trailingTriggerLevel({
        favorableUp: true,
        extreme: 200,
        callbackPct: 10,
        breakevenFloor: 95,
      }),
    ).toBeCloseTo(180, 10);
  });

  test('favorable direction down: takes the lower side', () => {
    expect(
      trailingTriggerLevel({
        favorableUp: false,
        extreme: 100,
        callbackPct: 10,
        breakevenFloor: 105,
      }),
    ).toBeCloseTo(105, 10);
  });

  test('invalid floor (0/negative) is treated as no floor', () => {
    expect(
      trailingTriggerLevel({
        favorableUp: true,
        extreme: 100,
        callbackPct: 10,
        breakevenFloor: 0,
      }),
    ).toBeCloseTo(90, 10);
  });

  test('the crossing check flips with the favorable direction', () => {
    expect(trailingHit(true, 89, 90)).toBe(true);
    expect(trailingHit(true, 91, 90)).toBe(false);
    expect(trailingHit(false, 111, 110)).toBe(true);
    expect(trailingHit(false, 109, 110)).toBe(false);
  });
});

/**
 * Audit M5: breakeven price is adjusted for round-trip fees and only
 * ratchets in the favorable direction
 */
describe('breakevenTriggerPrice', () => {
  test('a bare anchor is raised to "anchor + round-trip fees"', () => {
    expect(breakevenTriggerPrice(0.05, 0.04, 4)).toBeCloseTo(0.052, 12);
  });

  test('current trigger price already higher: does not fall back', () => {
    expect(breakevenTriggerPrice(0.05, 0.06, 4)).toBe(0.06);
  });

  test('fee rate is injectable (for per-exchange differences)', () => {
    expect(breakevenTriggerPrice(100, 0, 1)).toBeCloseTo(101, 10);
  });
});

describe('trailingTriggerLevel (absolute callback, the perp standalone trailing order form)', () => {
  test('favorable up: extreme − absolute offset; favorable down: extreme + absolute offset', () => {
    expect(
      trailingTriggerLevel({
        favorableUp: true,
        extreme: 100000,
        callbackAbs: 1500,
      }),
    ).toBe(98500);
    expect(
      trailingTriggerLevel({
        favorableUp: false,
        extreme: 100000,
        callbackAbs: 1500,
      }),
    ).toBe(101500);
  });

  test('the absolute offset and the breakeven floor likewise take the earlier-exit side', () => {
    expect(
      trailingTriggerLevel({
        favorableUp: true,
        extreme: 100000,
        callbackAbs: 5000,
        breakevenFloor: 97000,
      }),
    ).toBe(97000);
  });
});

describe('breakevenTriggerPrice (perp direction-aware)', () => {
  test('long/option (favorableUp): anchor ×(1+fee), ratchets up only', () => {
    expect(breakevenTriggerPrice(100, 0, 0.1)).toBeCloseTo(100.1, 9);
    expect(breakevenTriggerPrice(100, 101, 0.1)).toBe(101);
  });

  test('perp short (favorableUp=false): anchor ×(1−fee), ratchets down only', () => {
    expect(breakevenTriggerPrice(100000, 0, 0.12, false)).toBeCloseTo(99880, 6);
    // Current trigger already below breakeven (better for a short): don't
    // raise it back
    expect(breakevenTriggerPrice(100000, 99000, 0.12, false)).toBe(99000);
    // Current trigger above breakeven (initial stop-loss above entry): lower
    // it to breakeven
    expect(breakevenTriggerPrice(100000, 103000, 0.12, false)).toBeCloseTo(
      99880,
      6,
    );
  });
});

/**
 * Audit H4 (2026-09-02): breakeven ratchet × trailing SL leg.
 *
 * A trailing leg's `trigger.price` is the **activation price** (start
 * tracking once price gets here), not the current stop line. applyBreakeven
 * used to take it as `currentTrigger` for the max, pushing the breakeven
 * floor up to the activation price, so the remaining position was closed on
 * the spot the moment the first TP tier filled. The fix: trailing legs pass
 * `currentTrigger = 0` (no comparable existing trigger line), the floor is
 * anchor × (1 ± fee), then combined with the pullback line by
 * trailingTriggerLevel.
 */
describe('breakeven floor × trailing leg (audit H4)', () => {
  const anchor = 100;
  const activation = 108; // activation price = anchor +8%
  const fee = 0.12; // perp round-trip taker

  test('passing the activation price as the current trigger line → floor is pushed to 108 (this is the bug)', () => {
    expect(breakevenTriggerPrice(anchor, activation, fee)).toBe(activation);
  });

  test('trailing leg passes 0 → floor = anchor ×(1+fee), far below the activation price', () => {
    const floor = breakevenTriggerPrice(anchor, 0, fee);
    expect(floor).toBeCloseTo(100.12, 9);
    expect(floor).toBeLessThan(activation);
  });

  test('at the moment the first TP stage fills: the wrong floor closes immediately, the right floor stays put', () => {
    // Anchor 100, TP +5% filled at 105, trailing activation +8%, pullback 2%
    const priceAtTp1 = 105;
    const wrongFloor = breakevenTriggerPrice(anchor, activation, fee);
    const rightFloor = breakevenTriggerPrice(anchor, 0, fee);
    expect(trailingHit(true, priceAtTp1, wrongFloor)).toBe(true);
    expect(trailingHit(true, priceAtTp1, rightFloor)).toBe(false);
  });

  test('the floor is still combined with the pullback line, taking the earlier-exit side', () => {
    const floor = breakevenTriggerPrice(anchor, 0, fee);
    // Extreme 105, pullback 2% → pullback line 102.9, above the floor 100.12
    // → take the pullback line
    expect(
      trailingTriggerLevel({
        favorableUp: true,
        extreme: 105,
        callbackPct: 2,
        breakevenFloor: floor,
      }),
    ).toBeCloseTo(102.9, 9);
    // Extreme just past the anchor, pullback line below the floor → take the
    // floor (the breakeven promise still holds)
    expect(
      trailingTriggerLevel({
        favorableUp: true,
        extreme: 100.5,
        callbackPct: 2,
        breakevenFloor: floor,
      }),
    ).toBeCloseTo(floor, 9);
  });
});

describe('trailingEffectiveFloor (#225: combines the hard stop-loss line with the breakeven floor)', () => {
  test('long takes the higher, short the lower (the earlier-exit side)', () => {
    expect(
      trailingEffectiveFloor({
        favorableUp: true,
        hardStop: 95,
        breakevenFloor: 100.12,
      }),
    ).toBe(100.12);
    // The user's floor is above breakeven: breakeven must not pull it down
    // (why the ratchet field isn't reused)
    expect(
      trailingEffectiveFloor({
        favorableUp: true,
        hardStop: 103,
        breakevenFloor: 100.12,
      }),
    ).toBe(103);
    expect(
      trailingEffectiveFloor({
        favorableUp: false,
        hardStop: 105,
        breakevenFloor: 99.88,
      }),
    ).toBe(99.88);
  });

  test('only one present means that one; none / invalid (0, negative, NaN) counts as unset', () => {
    expect(trailingEffectiveFloor({ favorableUp: true, hardStop: 95 })).toBe(
      95,
    );
    expect(trailingEffectiveFloor({ favorableUp: true })).toBeUndefined();
    expect(
      trailingEffectiveFloor({
        favorableUp: true,
        hardStop: 0,
        breakevenFloor: Number.NaN,
      }),
    ).toBeUndefined();
    expect(
      trailingEffectiveFloor({ favorableUp: false, hardStop: -1 }),
    ).toBeUndefined();
  });
});

/**
 * #1484: the favorable direction used to be derived five ways. These pin
 * that the single `legFavorableUp` gives what each old rule gave on every
 * shape a planner can produce, and record the one legacy input where the
 * old rules disagreed with each other.
 */
describe('legFavorableUp', () => {
  // The old per-site rules, verbatim, as the oracle
  const old = {
    // engine monitor evaluateTrailing, web perp-trailing-line,
    // web option-activity-panel, tpsl-domain trailingHardStopCrossed and
    // option trailingHardStopLine (trailing legs only)
    byDirection: (l: FavorableLeg) => l.trigger?.direction === 'risesTo',
    // engine breakeven ratchet (sl legs on the fill axis only)
    ratchet: (l: FavorableLeg, perp: boolean) =>
      perp ? l.positionSide !== 'short' : true,
    // tpsl-domain amend hard-stop crossed check (trailing legs only)
    amend: (l: FavorableLeg) =>
      l.positionSide
        ? l.positionSide !== 'short'
        : l.trigger?.direction === 'risesTo',
  };
  const tpsl = (s: ConditionalSpec | undefined) => {
    if (!s || (s.kind !== 'tp' && s.kind !== 'sl')) {
      throw new Error(`expected tp/sl spec, got ${s?.kind}`);
    }
    return s;
  };
  const optionRule = (
    execution: 'market' | 'trailing',
    source: NonNullable<TpslRule['triggerPriceSource']>,
  ): TpslRule => ({
    triggerType: 'market_trigger',
    execution,
    value: '20',
    triggerPriceSource: source,
    ...(execution === 'trailing' ? { trailingOffset: '5' } : {}),
  });

  test.each([
    ['premium', 'call'],
    ['premium', 'put'],
    ['premium_last', 'put'],
    ['underlying', 'call'],
    ['underlying', 'put'],
    ['perp_mark', 'put'],
  ] as const)(
    'option legs (%s, %s): agrees with the planner and every old rule',
    (source, optionType) => {
      const want = optionAxisFavorableUp(source, optionType);
      for (const execution of ['market', 'trailing'] as const) {
        const { specs, skipped } = planOptionLegs({
          rules: {
            takeProfit: optionRule(execution, source),
            stopLoss: optionRule(execution, source),
            breakevenAfterTp: false,
          },
          deferred: [{ leg: 'takeProfit' }, { leg: 'stopLoss' }],
          anchorPremium: '0.05',
          optionType,
          refPrices: {
            underlying: '100000',
            spot: '100000',
            perp: '100000',
            perp_mark: '100000',
          },
        });
        expect(skipped).toEqual([]);
        expect(specs).toHaveLength(2);
        for (const s of specs.map(tpsl)) {
          // The trailing round must really produce trailing legs, or the
          // direction comparisons below are vacuous
          expect(s.trailing !== undefined).toBe(execution === 'trailing');
          expect(legFavorableUp(s)).toBe(want);
          if (s.trailing) {
            expect(legFavorableUp(s)).toBe(old.byDirection(s));
            expect(legFavorableUp(s)).toBe(old.amend(s));
          }
          // The ratchet only runs on the premium axis
          if (source === 'premium' || source === 'premium_last') {
            expect(legFavorableUp(s)).toBe(old.ratchet(s, false));
          }
        }
      }
    },
  );

  test.each(['buy', 'sell'] as const)(
    'perp legs (%s): long up / short down, agreeing with every old rule',
    (side) => {
      for (const execution of ['market', 'trailing'] as const) {
        const r = {
          triggerType: 'market_trigger',
          execution,
          value: '5',
          ...(execution === 'trailing' ? { trailingOffset: '1' } : {}),
        } as const;
        const { specs, skipped } = planPerpLegs({
          side,
          anchorPrice: '1000',
          tickSize: 0.1,
          rules: { takeProfit: r, stopLoss: r, breakevenAfterTp: false },
        });
        expect(skipped).toEqual([]);
        expect(specs).toHaveLength(2);
        for (const s of specs.map(tpsl)) {
          // The trailing round must really produce trailing legs, or the
          // direction comparisons below are vacuous
          expect(s.trailing !== undefined).toBe(execution === 'trailing');
          expect(legFavorableUp(s)).toBe(side === 'buy');
          expect(legFavorableUp(s)).toBe(old.ratchet(s, true));
          expect(legFavorableUp(s)).toBe(old.amend(s));
          if (s.trailing) expect(legFavorableUp(s)).toBe(old.byDirection(s));
        }
      }
    },
  );

  test('positionSide wins; a fixed SL reads its direction inverted; no evidence = up', () => {
    const sl = { kind: 'sl', trigger: { direction: 'fallsTo' } } as const;
    expect(legFavorableUp(sl)).toBe(true);
    expect(legFavorableUp({ ...sl, positionSide: 'short' })).toBe(false);
    expect(legFavorableUp({ ...sl, trailing: {} })).toBe(false);
    expect(
      legFavorableUp({ kind: 'tp', trigger: { direction: 'fallsTo' } }),
    ).toBe(false);
    expect(legFavorableUp({ kind: 'sl' })).toBe(true);
  });

  /**
   * The only input where the old rules disagreed: a perp leg with no
   * positionSide (pre-#64 rows; no creation path omits it since). The
   * ratchet read it as long whatever its direction, the trailing evaluator
   * read the direction. legFavorableUp reads the direction — right for a
   * short, where the ratchet's reading put "breakeven" on the losing side.
   */
  test('legacy perp leg without positionSide: follows the trigger direction', () => {
    const shortTrail = {
      kind: 'sl',
      trigger: { direction: 'fallsTo' },
      trailing: {},
    } as const;
    expect(old.ratchet(shortTrail, true)).toBe(true);
    expect(old.byDirection(shortTrail)).toBe(false);
    expect(legFavorableUp(shortTrail)).toBe(false);
  });
});

/**
 * #1487: the split of the overloaded fields. One reader per line, used by
 * engine (evaluation, limit base, ratchet), api (views, editor seeding) and
 * web (through the views). New rows: `trailing.activationPrice` only,
 * `state.breakevenFloor` only. Legacy rows (before #1487): the activation
 * copy in `trigger.price`, the ratchet's line in `state.effectiveTriggerPrice`
 * (on fixed legs possibly overwritten by a user amend).
 */
describe('trigger-line readers (#1487)', () => {
  const longSl = (price = '95') => ({
    kind: 'sl',
    positionSide: 'long' as const,
    trigger: { direction: 'fallsTo' as const, price },
  });
  const shortSl = (price = '105') => ({
    kind: 'sl',
    positionSide: 'short' as const,
    trigger: { direction: 'risesTo' as const, price },
  });
  // Option buyer's SL on the premium axis: no positionSide, rests below
  const optionSl = (price = '0.04') => ({
    kind: 'sl',
    trigger: { direction: 'fallsTo' as const, price },
  });
  const trailLong = () => ({
    kind: 'sl',
    positionSide: 'long' as const,
    trigger: { direction: 'risesTo' as const },
    trailing: { activationPrice: '110' },
  });

  test('fixedTriggerLevel: the line that exits earlier; non-positive lines count as unset', () => {
    expect(
      fixedTriggerLevel({
        favorableUp: true,
        userPrice: 95,
        breakevenFloor: 100.1,
      }),
    ).toBe(100.1);
    expect(
      fixedTriggerLevel({
        favorableUp: true,
        userPrice: 101,
        breakevenFloor: 100.1,
      }),
    ).toBe(101);
    expect(
      fixedTriggerLevel({
        favorableUp: false,
        userPrice: 105,
        breakevenFloor: 99.9,
      }),
    ).toBe(99.9);
    expect(
      fixedTriggerLevel({
        favorableUp: true,
        userPrice: 95,
        breakevenFloor: 0,
      }),
    ).toBe(95);
    expect(
      fixedTriggerLevel({
        favorableUp: true,
        userPrice: undefined,
        breakevenFloor: undefined,
      }),
    ).toBeUndefined();
  });

  describe('legEffectiveTriggerPrice (fixed legs)', () => {
    test('no breakeven: the user price', () => {
      expect(legEffectiveTriggerPrice(longSl(), {})).toBe('95');
      expect(legEffectiveTriggerPrice(longSl(), null)).toBe('95');
    });

    test('new shape, perp long: user below the floor -> floor; user above -> user (stored text verbatim)', () => {
      expect(
        legEffectiveTriggerPrice(longSl('95'), { breakevenFloor: '100.12' }),
      ).toBe('100.12');
      expect(
        legEffectiveTriggerPrice(longSl('101.5'), { breakevenFloor: '100.12' }),
      ).toBe('101.5');
    });

    test('new shape, perp short: the lower line wins', () => {
      expect(
        legEffectiveTriggerPrice(shortSl('105'), { breakevenFloor: '99.88' }),
      ).toBe('99.88');
      expect(
        legEffectiveTriggerPrice(shortSl('99'), { breakevenFloor: '99.88' }),
      ).toBe('99');
    });

    test('new shape, option premium axis (no positionSide): favorable up, the higher line wins', () => {
      expect(
        legEffectiveTriggerPrice(optionSl('0.04'), { breakevenFloor: '0.055' }),
      ).toBe('0.055');
      expect(
        legEffectiveTriggerPrice(optionSl('0.06'), { breakevenFloor: '0.055' }),
      ).toBe('0.06');
    });

    test("no floor: the user's price, verbatim", () => {
      expect(legEffectiveTriggerPrice(longSl('95'), {})).toBe('95');
      expect(legEffectiveTriggerPrice(longSl('95'), null)).toBe('95');
    });

    test('trailing legs have no fixed effective line', () => {
      expect(
        legEffectiveTriggerPrice(trailLong(), { breakevenFloor: '100' }),
      ).toBeUndefined();
    });
  });

  describe('legBreakevenFloor', () => {
    test('the stored floor (one field for fixed and trailing legs)', () => {
      expect(legBreakevenFloor({ breakevenFloor: '100.1' })).toBe('100.1');
    });

    test('no ratchet: undefined', () => {
      expect(legBreakevenFloor({})).toBeUndefined();
      expect(legBreakevenFloor(null)).toBeUndefined();
    });
  });

  describe('legActivationPrice', () => {
    test('new shape: trailing.activationPrice, and no trigger.price exists', () => {
      expect(legActivationPrice(trailLong())).toBe('110');
    });

    test('a row missing trailing.activationPrice has none: trigger.price is no fallback (#1510)', () => {
      expect(
        legActivationPrice({
          kind: 'sl',
          trigger: { price: '108' },
          trailing: {},
        }),
      ).toBeUndefined();
    });

    test('fixed legs: undefined (their trigger.price is a stop line, not an activation)', () => {
      expect(legActivationPrice(longSl())).toBeUndefined();
    });
  });
});

/**
 * #1511: the editors' "held at the breakeven floor" hint must say exactly
 * what engine does — moving a breakeven stop to the worse side of the floor
 * leaves the floor in charge. Long / short × perp / option, each checked
 * against the effective line the shared reader computes.
 */
describe('breakevenFloorHolds (#1511)', () => {
  const cases: {
    name: string;
    leg: FavorableLeg & { trigger: { price: string } };
    floor: string;
    looser: string;
    tighter: string;
  }[] = [
    {
      name: 'perp long (positionSide)',
      leg: {
        kind: 'sl',
        positionSide: 'long',
        trigger: { direction: 'fallsTo', price: '95' },
      },
      floor: '100.12',
      looser: '99',
      tighter: '101',
    },
    {
      name: 'perp short (positionSide)',
      leg: {
        kind: 'sl',
        positionSide: 'short',
        trigger: { direction: 'risesTo', price: '105' },
      },
      floor: '99.88',
      looser: '101',
      tighter: '99',
    },
    {
      name: 'option buyer (premium axis, no positionSide: SL falls to)',
      leg: { kind: 'sl', trigger: { direction: 'fallsTo', price: '0.04' } },
      floor: '0.055',
      looser: '0.05',
      tighter: '0.06',
    },
    {
      name: 'option seller (no positionSide: SL rises to)',
      leg: { kind: 'sl', trigger: { direction: 'risesTo', price: '0.07' } },
      floor: '0.045',
      looser: '0.05',
      tighter: '0.04',
    },
  ];
  for (const c of cases) {
    describe(c.name, () => {
      const up = legFavorableUp(c.leg);
      const holds = (target: string) =>
        breakevenFloorHolds({
          favorableUp: up,
          target: Number(target),
          floor: Number(c.floor),
        });
      const effectiveAt = (target: string) =>
        legEffectiveTriggerPrice(
          { ...c.leg, trigger: { ...c.leg.trigger, price: target } },
          { breakevenFloor: c.floor },
        );

      test('a target on the worse side of the floor is held at the floor', () => {
        expect(holds(c.looser)).toBe(true);
        expect(effectiveAt(c.looser)).toBe(c.floor);
      });

      test('a tighter target wins, so no hint', () => {
        expect(holds(c.tighter)).toBe(false);
        expect(effectiveAt(c.tighter)).toBe(c.tighter);
      });

      test('exactly the floor is not "held" (same line either way)', () => {
        expect(holds(c.floor)).toBe(false);
      });
    });
  }

  test('no floor / unreadable inputs: never held', () => {
    expect(
      breakevenFloorHolds({ favorableUp: true, target: 90, floor: undefined }),
    ).toBe(false);
    expect(
      breakevenFloorHolds({ favorableUp: true, target: 90, floor: 0 }),
    ).toBe(false);
    expect(
      breakevenFloorHolds({
        favorableUp: true,
        target: Number.NaN,
        floor: 100,
      }),
    ).toBe(false);
    expect(
      breakevenFloorHolds({ favorableUp: true, target: 0, floor: 100 }),
    ).toBe(false);
  });
});
