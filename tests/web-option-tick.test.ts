/**
 * Locks down tiered tick steps for option order prices
 * (apps/web/src/lib/option-tick.ts).
 *
 * Why it's worth mechanizing: this number decides the "此数值将自动调整为 X"
 * (this value will be adjusted to X) the user **sees** in the amend/close
 * dialogs, and the order price actually submitted afterwards. Using the finer
 * tick isn't a precision issue: the dialog says 0.0263 while the exchange
 * books 0.026 — one tick apart, and the user also runs into a "nothing
 * changed" (the server snaps to the coarse tick first, which equals the
 * original price → 422 no_changes).
 *
 * The definition matches the api's optionPriceTick
 * (apps/api/src/lib/option-order.ts) line for line, which has its own
 * same-named check; this one locks the frontend against growing a separate
 * set in the browser.
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-perp-bbo).
 */
import { describe, expect, test } from 'bun:test';
import {
  optionPriceStep,
  optionPriceStepBelow,
} from '../apps/web/src/lib/option-tick';

/**
 * OKX BTC-USD options as measured (2026-09-16): the contract table reports
 * 0.0001, and the tier table switches to 0.0005 above 0.005
 */
const okxBtc = {
  tickSize: '0.0001',
  tickSizeSteps: [{ abovePrice: '0.005', tickSize: '0.0005' }],
};

describe('optionPriceStep', () => {
  test('below the band threshold uses the base tick, at the threshold switches to the coarser band (boundary belongs to the coarse band)', () => {
    expect(optionPriceStep(okxBtc, 0.0049, 0.1)).toBe(0.0001);
    // abovePrice is an inclusive lower bound: 0.005 itself is already in the
    // coarse tier
    expect(optionPriceStep(okxBtc, 0.005, 0.1)).toBe(0.0005);
    expect(optionPriceStep(okxBtc, 0.0263, 0.1)).toBe(0.0005);
  });

  test('when several bands match, takes the coarsest (taking the finer one yields invalid prices)', () => {
    const meta = {
      tickSize: '0.0001',
      tickSizeSteps: [
        { abovePrice: '0.005', tickSize: '0.0005' },
        { abovePrice: '0.1', tickSize: '0.005' },
      ],
    };
    expect(optionPriceStep(meta, 0.05, 0.1)).toBe(0.0005);
    expect(optionPriceStep(meta, 0.2, 0.1)).toBe(0.005);
  });

  test('band order is irrelevant: ascending and shuffled give the same result', () => {
    const shuffled = {
      tickSize: '0.0001',
      tickSizeSteps: [
        { abovePrice: '0.1', tickSize: '0.005' },
        { abovePrice: '0.005', tickSize: '0.0005' },
      ],
    };
    expect(optionPriceStep(shuffled, 0.2, 0.1)).toBe(0.005);
    expect(optionPriceStep(shuffled, 0.05, 0.1)).toBe(0.0005);
  });

  test('bands finer than the base tick are not trusted: only coarsen, never refine', () => {
    const meta = {
      tickSize: '0.001',
      tickSizeSteps: [{ abovePrice: '0.005', tickSize: '0.0001' }],
    };
    expect(optionPriceStep(meta, 0.01, 0.1)).toBe(0.001);
  });

  test('no band table = base tick (upstreams like Bitget give no ladder)', () => {
    expect(optionPriceStep({ tickSize: '0.0001' }, 0.5, 0.1)).toBe(0.0001);
    expect(
      optionPriceStep({ tickSize: '0.0001', tickSizeSteps: [] }, 0.5, 0.1),
    ).toBe(0.0001);
  });

  test('contract rules unavailable entirely = fallback step (the dialog does not block submission over an auxiliary table)', () => {
    expect(optionPriceStep(undefined, 0.5, 0.1)).toBe(0.1);
    expect(optionPriceStep({ tickSize: '0' }, 0.5, 0.0001)).toBe(0.0001);
  });

  test('price not entered yet (NaN) or negative: no band to judge, gives the base band rather than NaN', () => {
    expect(optionPriceStep(okxBtc, Number.NaN, 0.1)).toBe(0.0001);
    expect(optionPriceStep(okxBtc, -1, 0.1)).toBe(0.0001);
    // 0 works too (there's no tier with abovePrice <= 0)
    expect(optionPriceStep(okxBtc, 0, 0.1)).toBe(0.0001);
  });

  /**
   * Deliberately no "dirty value defense": one more check than the api's copy
   * means two places growing their own rules, exactly what this file locks
   * against. Both exchanges provide real-number ranges; if dirty values ever
   * show up, both sides should fail and be discovered together, rather than
   * the frontend quietly papering over it while the backend still snaps to the
   * dirty value.
   */
  test('does not return NaN when neither the bands nor the base tick parse', () => {
    const meta = {
      tickSize: 'n/a',
      tickSizeSteps: [{ abovePrice: '0.005', tickSize: 'n/a' }],
    };
    expect(optionPriceStep(meta, 0.01, 0.1)).toBe(0.1);
  });
});

/**
 * Step size of the "step up / step down" buttons. Up uses the starting
 * price's tier, down uses the **landing** price's tier; they differ only at
 * the tier threshold price, yet a single click can hit it: the threshold
 * price itself belongs to the coarse tier, and the tick just below it to the
 * fine tier. With the coarse tier on both sides, stepping `0.005` down jumps
 * straight to `0.0045`, skipping the four valid prices in between
 * (0.0049…0.0046), and stepping back up doesn't return to the start.
 */
describe('optionPriceStepBelow: step size for decrementing one tick', () => {
  test('at the threshold price it belongs to the finer band (optionPriceStep picks the coarser), their only divergence', () => {
    expect(optionPriceStep(okxBtc, 0.005, 0.1)).toBe(0.0005);
    expect(optionPriceStepBelow(okxBtc, 0.005, 0.1)).toBe(0.0001);
  });

  test('agrees with optionPriceStep above and below the threshold', () => {
    for (const px of [0.0001, 0.0045, 0.0049, 0.0055, 0.03]) {
      expect(optionPriceStepBelow(okxBtc, px, 0.1)).toBe(
        optionPriceStep(okxBtc, px, 0.1),
      );
    }
  });

  test('without a band table the two are always equal (degenerating to a plain uniform grid)', () => {
    const flat = { tickSize: '0.0001' };
    for (const px of [0.0001, 0.005, 0.03]) {
      expect(optionPriceStepBelow(flat, px, 0.1)).toBe(
        optionPriceStep(flat, px, 0.1),
      );
    }
  });
});

/**
 * End-to-end reproduction of the two buttons: the component's three lines
 * (snap first, take one step by direction's tier, snap the landing price
 * again) copied verbatim. What's locked is **round-tripping** — one step down
 * then one up must return to the start, or every misclick pushes the user
 * several prices away. web has no test setup, so this is the only mechanized
 * check of this behavior.
 */
describe('increment/decrement one tick: still one tick per step across band thresholds', () => {
  const DP = 4;
  const BASE = 0.0001;
  /** Same implementation as snapToStep in components/option-order-form.tsx */
  const snap = (v: number, step: number) => {
    const x = Math.round(v / step) * step;
    return Number((x < step ? step : x).toFixed(DP));
  };
  const bump = (v: number, dir: 1 | -1) => {
    const from = snap(v, optionPriceStep(okxBtc, v, BASE));
    const to =
      from +
      dir *
        (dir > 0
          ? optionPriceStep(okxBtc, from, BASE)
          : optionPriceStepBelow(okxBtc, from, BASE));
    return snap(to, optionPriceStep(okxBtc, to, BASE));
  };

  test('one step each way from the threshold price lands on the adjacent valid price', () => {
    // The adjacent tick on the fine side, not 0.0045
    expect(bump(0.005, -1)).toBe(0.0049);
    expect(bump(0.0049, 1)).toBe(0.005); // back up to the threshold
    expect(bump(0.005, 1)).toBe(0.0055); // coarse tier above the threshold
    expect(bump(0.0055, -1)).toBe(0.005);
  });

  test('far from the threshold each uses its own band', () => {
    expect(bump(0.0045, -1)).toBe(0.0044);
    expect(bump(0.0045, 1)).toBe(0.0046);
    expect(bump(0.03, 1)).toBe(0.0305);
    expect(bump(0.03, -1)).toBe(0.0295);
  });

  test('round trip: decrement then increment returns to the start (including across the threshold)', () => {
    for (const px of [0.005, 0.0055, 0.0045, 0.0049, 0.03]) {
      expect(bump(bump(px, -1), 1)).toBe(px);
      expect(bump(bump(px, 1), -1)).toBe(px);
    }
  });
});
