/**
 * Locks down "the number in the input → the order size actually submitted"
 * (apps/web/src/lib/perp-order-qty.ts).
 *
 * Both checks in this layer belong to the "wrong without an error, just
 * quietly places a wrong order" kind, hence mechanized:
 *
 *  1. **The cost basis converts per side.** With isolated + hedge mode, long
 *     and short can each have their own leverage, and cost = notional ÷
 *     leverage + fees — leverage is part of its definition. With one shared
 *     multiplier, "spend 90 USDT" on the 10x side actually spends only 27,
 *     3.3x off from what the user entered.
 *  2. **The size after step snapping is the real size.** Estimate,
 *     validation and submission must all use it, or on coarse-step contracts
 *     the user is shown an order they can't place (OKX DOGE: one step ≈200
 *     USDT notional; entering cost 90 at 10x converts to 4.48 steps, actually
 *     places 4, margin 80 rather than 89.6).
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-perp-qty-unit).
 */
import { describe, expect, test } from 'bun:test';
import {
  type PerpOrderQtyParams,
  perpLeverageFor,
  perpOrderBaseQty,
  perpOrderQty,
  perpOrderQtyDiffersBySide,
  perpOrderQtyShared,
  perpOrderQtyTruncated,
  sharedPerpLeverage,
} from '../apps/web/src/lib/perp-order-qty';

/**
 * The order from the user's screenshot: BTC 74397, cost 90 USDT, long 10x /
 * short 3x, step 0.0001 BTC
 */
const btc: PerpOrderQtyParams = {
  value: 90,
  unit: 'cost',
  price: 74_397,
  contractMultiplier: 0.01,
  leverage: { long: 10, short: 3 },
  lotSize: 0.0001,
  qtyDp: 4,
};

/**
 * This side's cost-basis conversion (the same formula as
 * perpQuantityForCost, written independently in the test)
 */
const qtyForCost = (cost: number, price: number, lev: number) =>
  cost / (price / lev + price * 0.0005);

describe('cost basis converted per side (different long/short leverage means two positions)', () => {
  test('for the same "spend 90", the position opened at 10x is over three times that at 3x', () => {
    const long = perpOrderBaseQty(btc, 'buy');
    const short = perpOrderBaseQty(btc, 'sell');
    expect(long).toBeCloseTo(qtyForCost(90, 74_397, 10), 10);
    expect(short).toBeCloseTo(qtyForCost(90, 74_397, 3), 10);
    // The difference is exactly the leverage ratio (fees make it slightly
    // less than 10/3)
    expect(long / short).toBeCloseTo(3.32, 2);
  });

  test('the old bug: both sides shared the smaller leverage, so the long side could only spend a third', () => {
    // Old implementation = one number converted via sharedPerpLeverage,
    // shared by both sides
    const shared = qtyForCost(90, 74_397, sharedPerpLeverage(btc.leverage));
    // That size at the long side's 10x costs only 27 — not matching the 90
    // the user entered
    const costAtLongLeverage = shared * (74_397 / 10 + 74_397 * 0.0005);
    expect(costAtLongLeverage).toBeCloseTo(27.1, 1);
    // After the fix the long side uses its own size, and cost is back to 90
    const long = perpOrderBaseQty(btc, 'buy');
    expect(long * (74_397 / 10 + 74_397 * 0.0005)).toBeCloseTo(90, 6);
  });

  test('with equal long/short leverage this fork is the identity transform (the vast majority of accounts)', () => {
    const even = { ...btc, leverage: { long: 10, short: 10 } };
    expect(perpOrderQty(even, 'buy')).toBe(perpOrderQty(even, 'sell'));
    expect(perpOrderQtyDiffersBySide(even)).toBe(false);
  });
});

describe('the four size bases are independent of leverage; per side they are necessarily the same number', () => {
  test.each(['base', 'quote', 'cont', 'lot'] as const)(
    '%s: both sides equal under long 10x / short 3x',
    (unit) => {
      const p = { ...btc, unit, value: unit === 'quote' ? 1_000 : 2 };
      expect(perpOrderQty(p, 'buy')).toBe(perpOrderQty(p, 'sell'));
      expect(perpOrderQtyDiffersBySide(p)).toBe(false);
    },
  );

  test('only the "cost" basis differs per side', () => {
    expect(perpOrderQtyDiffersBySide(btc)).toBe(true);
  });
});

describe('the size really submitted is the one after step alignment', () => {
  /**
   * OKX DOGE-USDT-SWAP scale: 1 contract = 1000 DOGE, step 1000 DOGE (≈200
   * USDT notional)
   */
  const doge: PerpOrderQtyParams = {
    value: 90,
    unit: 'cost',
    price: 0.2,
    contractMultiplier: 1_000,
    leverage: { long: 10, short: 10 },
    lotSize: 1_000,
    qtyDp: 0,
  };

  test('the part trimmed on coarse-step contracts is not small: 4.48 steps → 4 steps', () => {
    expect(perpOrderBaseQty(doge, 'buy')).toBeCloseTo(
      qtyForCost(90, 0.2, 10),
      6,
    );
    expect(perpOrderBaseQty(doge, 'buy') / 1_000).toBeCloseTo(4.478, 3);
    expect(perpOrderQty(doge, 'buy')).toBe(4_000);
  });

  test('if the estimate used the unaligned size, margin would be 10% higher than actual', () => {
    const rawMargin = (perpOrderBaseQty(doge, 'buy') * 0.2) / 10;
    const realMargin = (perpOrderQty(doge, 'buy') * 0.2) / 10;
    expect(rawMargin).toBeCloseTo(89.55, 1);
    expect(realMargin).toBeCloseTo(80, 6);
    // The difference is the gap between "the number the user sees" and "the
    // money they'll actually spend"
    expect(rawMargin - realMargin).toBeGreaterThan(9);
  });

  test('not counted as trimmed when already on the grid (float tails must not cause a false report)', () => {
    const onGrid = { ...doge, unit: 'base' as const, value: 3_000 };
    expect(perpOrderQty(onGrid, 'buy')).toBe(3_000);
    expect(perpOrderQtyTruncated(onGrid, 'buy')).toBe(false);
    // A classic tail like 0.29 / 0.01 = 28.999999999999996 mustn't shave off a
    // step either
    const btcOnGrid = {
      ...btc,
      unit: 'base' as const,
      value: 0.29,
      lotSize: 0.01,
      qtyDp: 2,
    };
    expect(perpOrderQty(btcOnGrid, 'buy')).toBe(0.29);
    expect(perpOrderQtyTruncated(btcOnGrid, 'buy')).toBe(false);
  });

  test('reports true when really trimmed (the line under the size box must switch to "actual order")', () => {
    expect(perpOrderQtyTruncated(doge, 'buy')).toBe(true);
    const base = { ...doge, unit: 'base' as const, value: 3_500 };
    expect(perpOrderQtyTruncated(base, 'buy')).toBe(true);
    expect(perpOrderQty(base, 'buy')).toBe(3_000);
  });

  test('no alignment and not counted as trimmed while contract rules are unread (lotSize=0)', () => {
    const noLot = { ...doge, lotSize: 0, qtyDp: 0 };
    expect(perpOrderQty(noLot, 'buy')).toBe(perpOrderBaseQty(noLot, 'buy'));
    expect(perpOrderQtyTruncated(noLot, 'buy')).toBe(false);
  });

  test('0 when the conversion does not hold (price unread), no fallback to 1', () => {
    const noPrice = { ...btc, price: 0 };
    expect(perpOrderQty(noPrice, 'buy')).toBe(0);
    expect(perpOrderQtyShared(noPrice)).toBe(0);
    expect(perpOrderQtyTruncated(noPrice, 'buy')).toBe(false);
  });
});

describe('the shared size takes the smaller (percentage buttons, unit switching, leverage dialog preview)', () => {
  test('sharedPerpLeverage takes the smaller leverage', () => {
    expect(sharedPerpLeverage({ long: 10, short: 3 })).toBe(3);
    expect(perpLeverageFor({ long: 10, short: 3 }, 'buy')).toBe(10);
    expect(perpLeverageFor({ long: 10, short: 3 }, 'sell')).toBe(3);
  });

  test('shared size = the smaller of the two sides: filling it places on both sides', () => {
    const shared = perpOrderQtyShared(btc);
    expect(shared).toBe(perpOrderQty(btc, 'sell'));
    expect(shared).toBeLessThan(perpOrderQty(btc, 'buy'));
  });
});
