/**
 * Locks down the definitions of the two estimates in the "增加/减少保证金"
 * (add/reduce margin) dialog (apps/web/src/lib/perp-margin.ts).
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-pnl-ratio-fallback).
 */
import { describe, expect, test } from 'bun:test';
import {
  liquidationAfterMarginChange,
  maxReducibleMargin,
  orderMarginEstimate,
} from '../apps/web/src/lib/perp-margin';

describe('maxReducibleMargin (estimate of the maximum reducible amount)', () => {
  test('margin − initial margin requirement (notional ÷ leverage)', () => {
    // Notional 30000 at 3x → initial margin 10000; the position holds 12000
    // → 2000 can be reduced
    expect(
      maxReducibleMargin({
        marginUsed: '12000',
        leverage: 3,
        notionalUsd: '30000',
        markPrice: '60000',
        quantity: '0.5',
        unrealizedPnl: '0',
      }),
    ).toBeCloseTo(2000, 8);
  });

  test('unrealized loss is deducted from margin first; unrealized profit is not counted (exchanges do not allow transferring out unrealized profit)', () => {
    const base = {
      marginUsed: '12000',
      leverage: 3,
      notionalUsd: '30000',
      markPrice: '60000',
      quantity: '0.5',
    };
    expect(maxReducibleMargin({ ...base, unrealizedPnl: '-500' })).toBeCloseTo(
      1500,
      8,
    );
    expect(maxReducibleMargin({ ...base, unrealizedPnl: '800' })).toBeCloseTo(
      2000,
      8,
    );
  });

  test('already below the initial margin requirement: clamped to 0, never negative', () => {
    expect(
      maxReducibleMargin({
        marginUsed: '9000',
        leverage: 3,
        notionalUsd: '30000',
        markPrice: '60000',
        quantity: '0.5',
        unrealizedPnl: '0',
      }),
    ).toBe(0);
  });

  test('without an exchange-converted notional, uses mark price × size', () => {
    expect(
      maxReducibleMargin({
        marginUsed: '12000',
        leverage: 3,
        markPrice: '60000',
        quantity: '0.5',
        unrealizedPnl: '0',
      }),
    ).toBeCloseTo(2000, 8);
  });

  test('margin or leverage missing → not computable (undefined), not 0', () => {
    expect(
      maxReducibleMargin({
        leverage: 3,
        notionalUsd: '30000',
        markPrice: '60000',
        quantity: '0.5',
        unrealizedPnl: '0',
      }),
    ).toBeUndefined();
    expect(
      maxReducibleMargin({
        marginUsed: '12000',
        notionalUsd: '30000',
        markPrice: '60000',
        quantity: '0.5',
        unrealizedPnl: '0',
      }),
    ).toBeUndefined();
  });
});

describe('liquidationAfterMarginChange (estimated liquidation price after adjustment)', () => {
  test('long adds margin: liquidation price moves down by Δ ÷ size', () => {
    expect(
      liquidationAfterMarginChange({
        side: 'long',
        liquidationPrice: '51756',
        quantity: '0.5',
        delta: 1000,
      }),
    ).toBeCloseTo(49756, 8);
  });

  test('long reduces margin: moves up; short is the opposite', () => {
    expect(
      liquidationAfterMarginChange({
        side: 'long',
        liquidationPrice: '51756',
        quantity: '0.5',
        delta: -500,
      }),
    ).toBeCloseTo(52756, 8);
    expect(
      liquidationAfterMarginChange({
        side: 'short',
        liquidationPrice: '70000',
        quantity: '0.5',
        delta: 1000,
      }),
    ).toBeCloseTo(72000, 8);
  });

  test('long liquidation price never moves below 0', () => {
    expect(
      liquidationAfterMarginChange({
        side: 'long',
        liquidationPrice: '100',
        quantity: '1',
        delta: 500,
      }),
    ).toBe(0);
  });

  test('current liquidation price or size missing → not computable', () => {
    expect(
      liquidationAfterMarginChange({
        side: 'long',
        liquidationPrice: undefined,
        quantity: '1',
        delta: 1,
      }),
    ).toBeUndefined();
    expect(
      liquidationAfterMarginChange({
        side: 'long',
        liquidationPrice: '100',
        quantity: '0',
        delta: 1,
      }),
    ).toBeUndefined();
  });
});

describe('orderMarginEstimate (estimate of margin held by open orders)', () => {
  test('order value ÷ leverage', () => {
    // 60000 × 0.5 = 30000 notional, 10x → 3000
    expect(
      orderMarginEstimate({
        price: '60000',
        quantity: '0.5',
        leverage: 10,
        reduceOnly: false,
      }),
    ).toBeCloseTo(3000, 8);
  });

  test('reduce-only → not computable (close orders take no new margin; must not report 0)', () => {
    expect(
      orderMarginEstimate({
        price: '60000',
        quantity: '0.5',
        leverage: 10,
        reduceOnly: true,
      }),
    ).toBeUndefined();
  });

  test('leverage missing or ≤ 0 → not computable (open Bitget plan orders do not read back leverage)', () => {
    const base = { price: '60000', quantity: '0.5', reduceOnly: false };
    expect(
      orderMarginEstimate({ ...base, leverage: undefined }),
    ).toBeUndefined();
    expect(orderMarginEstimate({ ...base, leverage: 0 })).toBeUndefined();
  });

  test('price or size missing / non-positive → not computable (market orders have no notional before an average fill price)', () => {
    expect(
      orderMarginEstimate({
        price: undefined,
        quantity: '0.5',
        leverage: 10,
        reduceOnly: false,
      }),
    ).toBeUndefined();
    expect(
      orderMarginEstimate({
        price: '60000',
        quantity: '0',
        leverage: 10,
        reduceOnly: false,
      }),
    ).toBeUndefined();
  });
});
