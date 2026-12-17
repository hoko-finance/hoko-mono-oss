/**
 * Locks down step-grid snapping (apps/web/src/lib/grid.ts).
 *
 * These three functions decide **the number sent to the exchange**: an
 * off-grid price is silently adjusted or the whole order rejected, and a price
 * that lands on 0 is illegal on both exchanges — on Deribit it's even taken
 * as "delete this leg".
 *
 * This file focuses on **the difference itself** between `snapToStep` and
 * `snapToStepAtLeastOne`. They used to be two copies with the same name and
 * signature but different behavior (one in `lib/perp-format`, one in
 * `components/option-order-form`, issue #179), with no hint to whoever read
 * the code. Now consolidated under two names, the check locks "the difference
 * exists only in this one interval, and neither side's behavior may be
 * casually flattened" — changing either copy into the other turns this red.
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-option-tick). Only after these functions moved into lib/*.ts
 * **could** they be imported directly like this — living in a .tsx they'd pull
 * in the `@/hooks/use-market-ws` alias, which bun test can't resolve, and the
 * check would degrade to scanning source.
 */
import { describe, expect, test } from 'bun:test';
import {
  ceilToStep,
  floorToStep,
  snapToStep,
  snapToStepAtLeastOne,
} from '../apps/web/src/lib/grid';

describe('floorToStep', () => {
  test('floors to the nearest step', () => {
    expect(floorToStep(0.157, 0.01, 2)).toBe(0.15);
    expect(floorToStep(7.9, 1, 0)).toBe(7);
  });

  /**
   * A hard floor would shave one step off a value already on the grid
   * (0.29/0.01 = 28.999999999999996). The close path judges "close all" by
   * `q >= held`, so shaving a step degrades it to a partial close that still
   * says closed.
   */
  test('values already on the grid must not lose a step to float jitter', () => {
    expect(0.29 / 0.01).not.toBe(29); // the premise itself is locked too
    expect(floorToStep(0.29, 0.01, 2)).toBe(0.29);
    expect(floorToStep(0.07, 0.01, 2)).toBe(0.07);
    expect(floorToStep(1.1, 0.1, 1)).toBe(1.1);
  });

  test('less than one step gives 0 — "size may be a step short, never a step over"', () => {
    expect(floorToStep(0.004, 0.01, 2)).toBe(0);
    expect(floorToStep(0.009, 0.01, 2)).toBe(0);
  });

  test('invalid step / non-finite input: returned as is, does not block submission', () => {
    expect(floorToStep(1.23, 0, 2)).toBe(1.23);
    expect(floorToStep(1.23, Number.NaN, 2)).toBe(1.23);
    expect(floorToStep(Number.NaN, 0.01, 2)).toBeNaN();
  });
});

/**
 * Issue #484: only for cases that "must cover some amount" (a 100% close
 * backfill must be ≥ the position size to pass the close-all check). Shares
 * floorToStep's float-noise rule of "take that step if already on the grid" —
 * otherwise 0.29 would be pushed to 0.30, overfilling an on-grid position by
 * one step.
 */
describe('ceilToStep', () => {
  test('ceils to the nearest step', () => {
    expect(ceilToStep(0.123, 0.01, 2)).toBe(0.13);
    expect(ceilToStep(7.1, 1, 0)).toBe(8);
    expect(ceilToStep(0.0031, 0.001, 3)).toBe(0.004);
  });

  test('values already on the grid are not pushed up a step by float jitter', () => {
    expect(ceilToStep(0.29, 0.01, 2)).toBe(0.29);
    expect(ceilToStep(0.58, 0.01, 2)).toBe(0.58);
    expect(ceilToStep(5, 1, 0)).toBe(5);
  });

  test('differs from floorToStep only between grid points, and is never smaller', () => {
    for (const v of [0.12, 0.123, 0.1299, 7, 7.5, 0.007]) {
      expect(ceilToStep(v, 0.01, 2)).toBeGreaterThanOrEqual(
        floorToStep(v, 0.01, 2),
      );
    }
    expect(ceilToStep(0.12, 0.01, 2)).toBe(floorToStep(0.12, 0.01, 2));
  });

  test('invalid step / non-finite input: returned as is', () => {
    expect(ceilToStep(0.123, 0, 2)).toBe(0.123);
    expect(ceilToStep(Number.NaN, 0.01, 2)).toBeNaN();
  });
});

describe('snapToStep', () => {
  test('rounds to the nearest step', () => {
    expect(snapToStep(0.157, 0.01, 2)).toBe(0.16);
    expect(snapToStep(0.154, 0.01, 2)).toBe(0.15);
    expect(snapToStep(79858.2, 0.1, 1)).toBe(79858.2);
  });

  /**
   * The amend dialog's "changed or not" check depends on exactly this landing
   * point (perp-positions-panel): on a tick=0.1 contract, changing 79858.1 to
   * 79858.15 snaps back to 79858.1, which the exchange would reject as "no
   * change in the amendment" (Bitget 25571), so it must be blocked locally.
   * Which side a half-step value lands on is decided by floating point
   * (79858.15/0.1 = 798581.4999…); locked so it doesn't quietly flip someday.
   */
  test('where half-step values land (the amend no_changes check depends on it)', () => {
    expect(snapToStep(79858.15, 0.1, 1)).toBe(79858.1);
  });

  /**
   * The trailing `toFixed(dp)` absorbs the float tail of
   * `Math.round(v/step)*step` (0.0115 computes as 0.011499999999999999), a
   * tail that would otherwise flow into order params and ack comparisons.
   */
  test('long float tails are absorbed by dp', () => {
    // The premise itself is locked too: the api-side comment records exactly
    // this value (0.006500000000000001)
    expect(Math.round(0.0065 / 0.0005) * 0.0005).not.toBe(0.0065);
    expect(snapToStep(0.0065, 0.0005, 4)).toBe(0.0065);
    expect(snapToStep(0.0045, 0.0005, 4)).toBe(0.0045);
    expect(snapToStepAtLeastOne(0.0065, 0.0005, 4)).toBe(0.0065);
  });

  /**
   * **Returning 0 is intentional**: perp prices sit five or six orders of
   * magnitude above the tick (BTC quoted at 60k, tick 0.1), so inputs in this
   * interval can only be typos. Flooring to one step would be more dangerous —
   * a limit **sell** at 0.1 would sweep the whole bid side at market, far
   * worse than sending 0 and getting a clear rejection.
   * If this goes red, someone copied `snapToStepAtLeastOne`'s floor back in.
   */
  test('positives under half a step round to 0 (intentional on the perp side)', () => {
    expect(snapToStep(0.04, 0.1, 1)).toBe(0);
    expect(snapToStep(0.4, 1, 0)).toBe(0);
  });

  test('invalid step / non-finite input: returned as is', () => {
    expect(snapToStep(1.23, 0, 2)).toBe(1.23);
    expect(snapToStep(1.23, -0.1, 2)).toBe(1.23);
    expect(snapToStep(Number.NaN, 0.01, 2)).toBeNaN();
  });
});

describe('snapToStepAtLeastOne', () => {
  test('gives one step when the result is under one step, never returns 0', () => {
    expect(snapToStepAtLeastOne(0.00004, 0.0001, 4)).toBe(0.0001);
    expect(snapToStepAtLeastOne(0.4, 1, 0)).toBe(1);
  });

  /**
   * Lifting 0 and negatives too isn't incidental: the "step down" buttons of
   * both option dialogs rely on it as a floor — pressing ▼ with the order
   * price at one step computes exactly 0, and without the floor the button
   * would drive the order price to 0 (which Deribit takes as "delete this
   * leg").
   */
  test('0 and negatives are also raised to one step — the floor of the ▼ button', () => {
    expect(snapToStepAtLeastOne(0, 0.0001, 4)).toBe(0.0001);
    expect(snapToStepAtLeastOne(-0.0001, 0.0001, 4)).toBe(0.0001);
    expect(snapToStepAtLeastOne(-5, 0.1, 1)).toBe(0.1);
  });

  test('invalid step / non-finite input: returned as is (the floor does not get past this gate)', () => {
    expect(snapToStepAtLeastOne(1.23, 0, 2)).toBe(1.23);
    expect(snapToStepAtLeastOne(Number.NaN, 0.01, 2)).toBeNaN();
  });
});

/**
 * The two are **deliberately** separate, not a missed sync: different names,
 * different function objects, and the difference is strictly confined to the
 * "lands below one step" interval. Changing either into the other turns this
 * red.
 */
describe('snapToStep vs snapToStepAtLeastOne', () => {
  test('they are two different implementations', () => {
    expect(snapToStepAtLeastOne).not.toBe(snapToStep);
  });

  test('identical value by value when the result is at least one step', () => {
    const step = 0.0005;
    let compared = 0;
    for (let i = 1; i <= 400; i++) {
      const v = i * 0.0001;
      // The diverging interval: covered by the next test
      if (snapToStep(v, step, 4) < step) continue;
      compared++;
      expect(snapToStepAtLeastOne(v, step, 4)).toBe(snapToStep(v, step, 4));
    }
    // Without this line, if continue someday swallowed the whole range, this
    // test would quietly run empty and always pass
    expect(compared).toBe(398);
  });

  test('in the differing range one gives 0 and the other gives one step', () => {
    const step = 0.0005;
    // Positive numbers below half a step are the only diverging interval
    // (0/negatives are covered by their own tests above)
    for (const v of [0.0001, 0.0002, 0.00024]) {
      expect(snapToStep(v, step, 4)).toBe(0);
      expect(snapToStepAtLeastOne(v, step, 4)).toBe(step);
    }
  });
});
