import { describe, expect, test } from 'bun:test';
import {
  LIQUIDATION_PRICE_BAND_PCT,
  liquidationPriceBand,
  STOP_LOSS_FULL_COVERAGE_PCT,
  STOP_LOSS_SLIPPAGE_MARGIN_PCT,
  type StopLossLegInput,
  stopLossProtection,
  wrongSideStopLosses,
} from './stop-loss-protection';

/**
 * The check for "can the stop-loss save this position". **Whenever any
 * condition fails it must judge `effective: false`** — every false from this
 * function means "send liquidation alerts at all tiers as usual", every true
 * means sending fewer. A looser version raises no error; it just goes silent
 * at the moment the market is wildest.
 */

/**
 * Baseline long: entry 100000, liquidation 90000, current 95000 (half the
 * buffer consumed)
 */
const LONG = {
  side: 'long' as const,
  markPrice: '95000',
  liquidationPrice: '90000',
  quantity: '1',
};

/**
 * Full-size market stop, 4000 above liquidation price (enough slippage
 * margin, not yet crossed)
 */
const GOOD_LEG: StopLossLegInput = {
  leg: 'stopLoss',
  triggerPrice: '94000',
  execution: 'market',
};

describe('all five criteria met = can save the position', () => {
  test('full-size market stop-loss, correct side, enough margin, not paused → effective', () => {
    const r = stopLossProtection({ ...LONG, legs: [GOOD_LEG] });
    expect(r.effective).toBe(true);
    expect(r.triggerPrice).toBe(94000);
    expect(r.flaws).toEqual([]);
  });

  test('missing size = exchange expresses "entire position", counted as full size', () => {
    // This leg has no quantity; coverage must count as 100%, not 0
    expect(stopLossProtection({ ...LONG, legs: [GOOD_LEG] }).coveredPct).toBe(
      100,
    );
  });

  test('short mirror: stop price below liquidation price, above mark price', () => {
    const r = stopLossProtection({
      side: 'short',
      markPrice: '95000',
      liquidationPrice: '100000',
      quantity: '1',
      legs: [{ leg: 'stopLoss', triggerPrice: '96000', execution: 'market' }],
    });
    expect(r.effective).toBe(true);
    expect(r.triggerPrice).toBe(96000);
  });

  /**
   * Staged stops: the last stage is the price at which "the whole position
   * gets closed" holds, and the body must quote that one. Quoting the first
   * stage (nearest to mark, triggers first) overstates the protection — it
   * closes only part, and the rest keeps heading toward liquidation.
   */
  test('multiple usable legs → trigger price takes the worst one (lowest for a long)', () => {
    const r = stopLossProtection({
      ...LONG,
      quantity: '2',
      legs: [
        {
          leg: 'stopLoss',
          triggerPrice: '94500',
          execution: 'market',
          quantity: '1',
        },
        {
          leg: 'stopLoss',
          triggerPrice: '93000',
          execution: 'market',
          quantity: '1',
        },
      ],
    });
    expect(r.effective).toBe(true);
    expect(r.triggerPrice).toBe(93000);
  });

  test('TP legs are not protection: TP only → none', () => {
    const r = stopLossProtection({
      ...LONG,
      legs: [
        { leg: 'takeProfit', triggerPrice: '110000', execution: 'market' },
      ],
    });
    expect(r.effective).toBe(false);
    expect(r.flaws).toEqual(['none']);
  });
});

describe('each of the five criteria failing', () => {
  test('① wrong side: long stop price below liquidation price → wrong_side (it can never trigger first)', () => {
    const r = stopLossProtection({
      ...LONG,
      legs: [{ leg: 'stopLoss', triggerPrice: '89000', execution: 'market' }],
    });
    expect(r.effective).toBe(false);
    expect(r.flaws).toContain('wrong_side');
  });

  test('① equal to the liquidation price is also wrong: at the same price we do not control which triggers first', () => {
    const r = stopLossProtection({
      ...LONG,
      legs: [{ leg: 'stopLoss', triggerPrice: '90000', execution: 'market' }],
    });
    expect(r.effective).toBe(false);
    expect(r.flaws).toContain('wrong_side');
  });

  test('② insufficient slippage margin → too_close', () => {
    // Margin is based on mark: 95000 × 0.5% = 475, so 90400 (400 away) is
    // not enough
    expect(STOP_LOSS_SLIPPAGE_MARGIN_PCT).toBe(0.5);
    const r = stopLossProtection({
      ...LONG,
      legs: [{ leg: 'stopLoss', triggerPrice: '90400', execution: 'market' }],
    });
    expect(r.effective).toBe(false);
    expect(r.flaws).toContain('too_close');
  });

  test('③ trigger price already crossed by the current price → already_passed (it did not fill as expected)', () => {
    const r = stopLossProtection({
      ...LONG,
      legs: [{ leg: 'stopLoss', triggerPrice: '96000', execution: 'market' }],
    });
    expect(r.effective).toBe(false);
    expect(r.flaws).toContain('already_passed');
  });

  test('④ limit execution → limit_execution (cannot be filled in a gapping market)', () => {
    const r = stopLossProtection({
      ...LONG,
      legs: [{ ...GOOD_LEG, execution: 'limit' }],
    });
    expect(r.effective).toBe(false);
    expect(r.flaws).toContain('limit_execution');
  });

  test('⑤ marked paused by the exchange → paused (will not trigger right now)', () => {
    const r = stopLossProtection({
      ...LONG,
      legs: [{ ...GOOD_LEG, paused: true }],
    });
    expect(r.effective).toBe(false);
    expect(r.flaws).toContain('paused');
  });

  /**
   * A stop-side total <100% is an explicitly allowed order shape (hint
   * only, not rejected), so "a 30% stop-loss" is a real position shape — the
   * remaining 70% still gets liquidated, so no downgrade.
   */
  test('partial coverage → partial_coverage, with the coverage reported as-is', () => {
    const r = stopLossProtection({
      ...LONG,
      quantity: '1',
      legs: [{ ...GOOD_LEG, quantity: '0.3' }],
    });
    expect(r.effective).toBe(false);
    expect(r.flaws).toContain('partial_coverage');
    expect(r.coveredPct).toBeCloseTo(30, 9);
  });

  test('coverage at the threshold: 99% counts as full size, 98% does not', () => {
    expect(STOP_LOSS_FULL_COVERAGE_PCT).toBe(99);
    expect(
      stopLossProtection({
        ...LONG,
        legs: [{ ...GOOD_LEG, quantity: '0.99' }],
      }).effective,
    ).toBe(true);
    expect(
      stopLossProtection({
        ...LONG,
        legs: [{ ...GOOD_LEG, quantity: '0.98' }],
      }).effective,
    ).toBe(false);
  });

  /**
   * Unusable legs **don't count toward coverage**: one paused full-size leg
   * + one usable 30% leg is 30% coverage, not 100. Computing it the other way
   * (sum first, then check leg defects) is the same "mute when a stop
   * exists" mistake, just hidden deeper.
   */
  test('paused legs do not count toward coverage: the remaining one covers only 30% → still no downgrade', () => {
    const r = stopLossProtection({
      ...LONG,
      legs: [
        { ...GOOD_LEG, paused: true },
        { ...GOOD_LEG, triggerPrice: '93500', quantity: '0.3' },
      ],
    });
    expect(r.effective).toBe(false);
    expect(r.coveredPct).toBeCloseTo(30, 9);
    expect(r.flaws).toEqual(['paused', 'partial_coverage']);
  });

  test('flaws sorted by severity descending: misconfiguration ranks before "covers only half"', () => {
    const r = stopLossProtection({
      ...LONG,
      legs: [
        { ...GOOD_LEG, triggerPrice: '89000' },
        { ...GOOD_LEG, quantity: '0.5' },
      ],
    });
    expect(r.flaws[0]).toBe('wrong_side');
  });

  /**
   * When `effective` is true, flaws may still be non-empty: one usable
   * full-size leg + one paused leg is valid protection. Consumers judge
   * "does it hold" only by `effective`.
   */
  test('with one usable full-size leg, flaws on another leg do not affect effective', () => {
    const r = stopLossProtection({
      ...LONG,
      legs: [GOOD_LEG, { ...GOOD_LEG, paused: true }],
    });
    expect(r.effective).toBe(true);
    expect(r.flaws).toEqual(['paused']);
  });
});

/**
 * The most important group in this file. **Unread ≠ no risk**: NULL in
 * `perp_positions.tpsl` means "not read" (exchange doesn't implement
 * getPositionTpsl, read failed, or an old snapshot from before this column
 * shipped). Treating it as "protected" and muting would make the whole alert
 * vanish when the market is wildest and sync is most likely to break — the
 * very moment the user needs it.
 */
describe('fail-open: anything unread counts as unprotected', () => {
  test('tpsl is null (not read) → effective is always false', () => {
    const r = stopLossProtection({ ...LONG, legs: null });
    expect(r.effective).toBe(false);
    expect(r.flaws).toEqual(['unknown']);
    // Coverage must not be made up: with nothing read, no percentage can be
    // stated
    expect(r.coveredPct).toBeUndefined();
  });

  test('tpsl is undefined (column never synced) → same as above', () => {
    expect(stopLossProtection({ ...LONG, legs: undefined }).effective).toBe(
      false,
    );
  });

  test('empty array (really no protection) → none, likewise no downgrade', () => {
    const r = stopLossProtection({ ...LONG, legs: [] });
    expect(r.effective).toBe(false);
    expect(r.flaws).toEqual(['none']);
  });

  test.each([
    ['缺仓位数量', { quantity: undefined }],
    ['仓位数量为 0', { quantity: '0' }],
    ['缺标记价', { markPrice: undefined }],
    ['缺爆仓价', { liquidationPrice: undefined }],
    ['价格脏成非数字', { markPrice: 'NaN' }],
  ])('%s → unknown, no downgrade', (_label, patch) => {
    const r = stopLossProtection({ ...LONG, ...patch, legs: [GOOD_LEG] });
    expect(r.effective).toBe(false);
    expect(r.flaws).toEqual(['unknown']);
  });

  test('leg trigger price not computable → that leg does not count toward coverage', () => {
    const r = stopLossProtection({
      ...LONG,
      legs: [{ leg: 'stopLoss', triggerPrice: '', execution: 'market' }],
    });
    expect(r.effective).toBe(false);
    expect(r.flaws).toContain('unknown');
  });

  /**
   * Moving away from danger (a long's liquidation price above mark): the
   * geometry itself doesn't hold, so "the stop triggers before liquidation"
   * can't be judged. Callers stop alerting before this point; this only
   * ensures no spurious true shows up elsewhere (the page) as "protected".
   */
  test('moving away from danger → unknown rather than true', () => {
    const r = stopLossProtection({
      ...LONG,
      markPrice: '95000',
      liquidationPrice: '100000',
      legs: [GOOD_LEG],
    });
    expect(r.effective).toBe(false);
    expect(r.flaws).toEqual(['unknown']);
  });
});

/**
 * The **separate alert** for wrong-side stops (Issue #281). It differs from
 * the group above only in purpose: there, a wrong-side leg counts as "not
 * protection"; here it is singled out for its own notification — orthogonal
 * to "danger went up a tier", and it holds even when no tier is hit.
 *
 * The check itself is the same function as ① of `stopLossProtection`; what
 * this locks is **this notification's own boundaries**: which legs are
 * skipped and when nothing at all is said.
 */
describe('independent wrong-side check', () => {
  test('long: stop price below liquidation price → reported', () => {
    expect(
      wrongSideStopLosses({
        ...LONG,
        legs: [{ leg: 'stopLoss', triggerPrice: '89000', execution: 'market' }],
      }),
    ).toEqual([89000]);
  });

  test('long: stop price above liquidation price (correct side) → empty', () => {
    expect(wrongSideStopLosses({ ...LONG, legs: [GOOD_LEG] })).toEqual([]);
  });

  /**
   * Shorts are the mirror: liquidation price is above, so the stop must be
   * **below** it
   */
  test('short: stop price above liquidation price → reported; below → empty', () => {
    const SHORT = {
      side: 'short' as const,
      markPrice: '95000',
      liquidationPrice: '100000',
      quantity: '1',
    };
    expect(
      wrongSideStopLosses({
        ...SHORT,
        legs: [
          { leg: 'stopLoss', triggerPrice: '101000', execution: 'market' },
        ],
      }),
    ).toEqual([101000]);
    expect(
      wrongSideStopLosses({
        ...SHORT,
        legs: [{ leg: 'stopLoss', triggerPrice: '96000', execution: 'market' }],
      }),
    ).toEqual([]);
  });

  test('equal to the liquidation price is also wrong (at the same price we do not control which triggers first)', () => {
    expect(
      wrongSideStopLosses({
        ...LONG,
        legs: [{ leg: 'stopLoss', triggerPrice: '90000', execution: 'market' }],
      }),
    ).toEqual([90000]);
  });

  test('multiple wrong-side legs → sorted ascending and deduplicated so the message is complete', () => {
    expect(
      wrongSideStopLosses({
        ...LONG,
        legs: [
          { leg: 'stopLoss', triggerPrice: '88000', execution: 'market' },
          { leg: 'stopLoss', triggerPrice: '89000', execution: 'market' },
          // Two legs at the same price are reported once
          { leg: 'stopLoss', triggerPrice: '89000', execution: 'market' },
          GOOD_LEG,
        ],
      }),
    ).toEqual([88000, 89000]);
  });

  /**
   * `paused` legs are **not judged**: a paused leg won't trigger now, so
   * which side it sits on doesn't change the conclusion. That is a different
   * reason protection fails (#280 already names it in the liquidation alert
   * body); sending "you placed it on the wrong side" for it would steer the
   * user to the wrong fix — changing the price can't save a paused leg.
   */
  test('paused legs are not checked, even when really on the wrong side', () => {
    expect(
      wrongSideStopLosses({
        ...LONG,
        legs: [
          {
            leg: 'stopLoss',
            triggerPrice: '89000',
            execution: 'market',
            paused: true,
          },
        ],
      }),
    ).toEqual([]);
  });

  test('TP legs are not checked: they belong on the other side anyway', () => {
    expect(
      wrongSideStopLosses({
        ...LONG,
        legs: [
          { leg: 'takeProfit', triggerPrice: '89000', execution: 'market' },
        ],
      }),
    ).toEqual([]);
  });

  /**
   * Limit execution, covering only 30% — these legs are still judged. Those
   * are **other** defects and don't prevent "this price is on the wrong
   * side" from also holding, which the user can fix by changing the price.
   */
  test('limit / partial-coverage legs are still checked: flaws do not mask each other', () => {
    expect(
      wrongSideStopLosses({
        ...LONG,
        legs: [
          {
            leg: 'stopLoss',
            triggerPrice: '89000',
            execution: 'limit',
            quantity: '0.3',
          },
        ],
      }),
    ).toEqual([89000]);
  });

  /**
   * **Opposite direction** from the liquidation alert's fail-open, on
   * purpose: fail-open errs toward more liquidation alerts, not toward more
   * notifications asserting "the user misconfigured". When unread, say
   * nothing at all.
   */
  test.each([
    ['tpsl 没读到（null）', { legs: null }],
    ['tpsl 还没同步过（undefined）', { legs: undefined }],
    ['缺爆仓价', { liquidationPrice: undefined }],
    ['爆仓价脏成非数字', { liquidationPrice: 'NaN' }],
    ['缺标记价', { markPrice: undefined }],
  ])('%s → reports nothing', (_label, patch) => {
    expect(
      wrongSideStopLosses({
        ...LONG,
        legs: [{ leg: 'stopLoss', triggerPrice: '89000', execution: 'market' }],
        ...patch,
      }),
    ).toEqual([]);
  });

  test('leg trigger price not computable → skips that leg instead of reporting blindly', () => {
    expect(
      wrongSideStopLosses({
        ...LONG,
        legs: [{ leg: 'stopLoss', triggerPrice: '', execution: 'market' }],
      }),
    ).toEqual([]);
  });

  /**
   * Moving away from danger (a long's liquidation price above mark): the
   * geometry itself doesn't hold, so "which side" can't be judged. Shares
   * this gate with `stopLossProtection`.
   */
  test('moving away from danger → not checked', () => {
    expect(
      wrongSideStopLosses({
        ...LONG,
        markPrice: '95000',
        liquidationPrice: '100000',
        legs: [
          { leg: 'stopLoss', triggerPrice: '101000', execution: 'market' },
        ],
      }),
    ).toEqual([]);
  });

  test('coverage is unrelated to wrong side: checked even when the position size is missing', () => {
    expect(
      wrongSideStopLosses({
        ...LONG,
        quantity: undefined,
        legs: [{ leg: 'stopLoss', triggerPrice: '89000', execution: 'market' }],
      }),
    ).toEqual([89000]);
  });
});

/**
 * Liquidation price **bands** — half of that notification's dedupe key. One
 * case locked for each failure mode: bands too fine turn one
 * misconfiguration into a stream; too coarse, and the flip back is never
 * notified.
 */
describe('liquidation price fingerprint buckets', () => {
  /** How many distinct bands a price sweep produces */
  function bandsOver(from: number, to: number, steps: number): number {
    const seen = new Set<number | undefined>();
    for (let i = 0; i <= steps; i++) {
      seen.add(liquidationPriceBand(from + ((to - from) * i) / steps));
    }
    return seen.size;
  }

  /**
   * The no-spam-on-jitter criterion is **"at most two keys within one
   * band's width"**, not "any two nearby prices always share a key":
   * `Math.round` bands have boundaries, and a liquidation price straddling
   * one still changes key. What actually prevents spam is engine's 6-hour
   * window (see WRONG_SIDE_COOLDOWN_MS in notify-events); bands only reduce
   * "every tiny move is a new event" to "only a full band's move can be".
   */
  test('one-bucket-wide jitter: at most two keys (raw values would give dozens)', () => {
    expect(LIQUIDATION_PRICE_BAND_PCT).toBe(1);
    expect(bandsOver(50000, 50500, 50)).toBeLessThanOrEqual(2);
  });

  test('moving several buckets: always changes key, so it can alert again', () => {
    expect(liquidationPriceBand(50000)).not.toBe(liquidationPriceBand(55000));
  });

  /**
   * Relative granularity: one constant must handle BTC's 100000 and some
   * coins' 0.0001
   */
  test('small prices also use 1% buckets, not an absolute step', () => {
    // An absolute step at this magnitude would collapse the whole range
    // into one band (or give every value its own band)
    expect(bandsOver(0.0001, 0.000101, 50)).toBeLessThanOrEqual(2);
    expect(liquidationPriceBand(0.0001)).not.toBe(
      liquidationPriceBand(0.00011),
    );
  });

  test('dirty data builds no key: non-positive / not computable is always undefined', () => {
    for (const v of [0, -1, Number.NaN, undefined, null, '']) {
      expect(liquidationPriceBand(v)).toBeUndefined();
    }
  });
});
