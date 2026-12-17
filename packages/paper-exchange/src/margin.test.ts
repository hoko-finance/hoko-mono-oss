import { describe, expect, test } from 'bun:test';
import { estimatePerpRisk } from '@hoko/schemas';
import {
  accountState,
  applyFill,
  checkIsolatedMarginAdjust,
  checkOpen,
  crossLiquidationPrice,
  isolatedLiquidatable,
  isolatedLiquidationPrice,
  maxOpenQty,
  type PaperPosition,
  settleCrossLiquidation,
  settleIsolatedLiquidation,
  unrealizedPnl,
} from './margin';
import { maintenanceMargin } from './rules';

function pos(over: Partial<PaperPosition> = {}): PaperPosition {
  return {
    side: 'long',
    qty: 1,
    entryPrice: 100,
    marginMode: 'cross',
    leverage: 10,
    isolatedMargin: 0,
    ...over,
  };
}

describe('applyFill (one-way)', () => {
  const opts = { marginMode: 'isolated' as const, leverage: 10 };

  test('open + add: weighted entry, isolated margin locked', () => {
    const a = applyFill(null, { side: 'buy', qty: 1, price: 100 }, opts);
    expect(a.position).toEqual({
      side: 'long',
      qty: 1,
      entryPrice: 100,
      marginMode: 'isolated',
      leverage: 10,
      isolatedMargin: 10,
    });
    expect(a.isolatedMarginDelta).toBe(10);
    const b = applyFill(a.position, { side: 'buy', qty: 1, price: 110 }, opts);
    expect(b.position?.qty).toBe(2);
    expect(b.position?.entryPrice).toBe(105);
    expect(b.position?.isolatedMargin).toBe(21);
  });

  test('partial close realizes PnL and releases margin pro rata', () => {
    const p = pos({ qty: 2, marginMode: 'isolated', isolatedMargin: 20 });
    const r = applyFill(p, { side: 'sell', qty: 0.5, price: 120 }, opts);
    expect(r.realizedPnl).toBe(10);
    expect(r.closedQty).toBe(0.5);
    expect(r.position?.qty).toBe(1.5);
    expect(r.position?.entryPrice).toBe(100);
    expect(r.position?.isolatedMargin).toBe(15);
    expect(r.isolatedMarginDelta).toBe(-5);
  });

  test('short realizes the mirrored PnL', () => {
    const r = applyFill(
      pos({ side: 'short' }),
      { side: 'buy', qty: 1, price: 90 },
      opts,
    );
    expect(r.realizedPnl).toBe(10);
    expect(r.position).toBeNull();
  });

  test('flip: closes, then opens the rest with inherited mode/leverage', () => {
    const p = pos({
      qty: 1,
      marginMode: 'isolated',
      isolatedMargin: 10,
      leverage: 5,
    });
    const r = applyFill(p, { side: 'sell', qty: 3, price: 90 }, opts);
    expect(r.realizedPnl).toBe(-10);
    expect(r.closedQty).toBe(1);
    expect(r.openedQty).toBe(2);
    expect(r.position).toEqual({
      side: 'short',
      qty: 2,
      entryPrice: 90,
      marginMode: 'isolated',
      leverage: 5,
      isolatedMargin: 36,
    });
    expect(r.isolatedMarginDelta).toBe(26);
  });

  test('cross never touches isolated margin', () => {
    const r = applyFill(
      null,
      { side: 'buy', qty: 1, price: 100 },
      {
        marginMode: 'cross',
        leverage: 10,
      },
    );
    expect(r.isolatedMarginDelta).toBe(0);
    expect(r.position?.isolatedMargin).toBe(0);
  });

  test('float noise does not leave dust positions', () => {
    const a = applyFill(
      pos({ qty: 0.3 }),
      { side: 'sell', qty: 0.1, price: 100 },
      opts,
    );
    const b = applyFill(
      a.position,
      { side: 'sell', qty: 0.2, price: 100 },
      opts,
    );
    expect(b.position).toBeNull();
  });
});

describe('isolated liquidation', () => {
  test('margin + uPnL ≤ MM triggers', () => {
    const p = pos({ marginMode: 'isolated', isolatedMargin: 10 });
    const liq = isolatedLiquidationPrice(p);
    expect(liq).not.toBeNull();
    if (liq === null) return;
    expect(isolatedLiquidatable(p, liq + 0.01)).toBe(false);
    // At the exact solution money rounding decides; a hair past it must fire
    expect(isolatedLiquidatable(p, liq - 1e-6)).toBe(true);
    expect(isolatedLiquidatable(p, liq - 0.01)).toBe(true);
  });

  test('long and short liquidation prices solve equity = MM', () => {
    for (const side of ['long', 'short'] as const) {
      const p = pos({
        side,
        qty: 2,
        entryPrice: 50_000,
        marginMode: 'isolated',
        isolatedMargin: 2_000,
        leverage: 50,
      });
      const liq = isolatedLiquidationPrice(p);
      expect(liq).not.toBeNull();
      if (liq === null) continue;
      const equity = p.isolatedMargin + unrealizedPnl(p, liq);
      expect(equity).toBeCloseTo(maintenanceMargin(p.qty * liq), 3);
      expect(side === 'long' ? liq < 50_000 : liq > 50_000).toBe(true);
    }
  });

  test('agrees with estimatePerpRisk (fees excluded) within 0.1%', () => {
    for (const leverage of [5, 10, 20, 50]) {
      for (const side of ['long', 'short'] as const) {
        const p = pos({
          side,
          marginMode: 'isolated',
          leverage,
          isolatedMargin: 100 / leverage,
        });
        const ours = isolatedLiquidationPrice(p) as number;
        const est = estimatePerpRisk({
          price: 100,
          quantity: 1,
          leverage,
          side: side === 'long' ? 'buy' : 'sell',
          takerFeeRate: 0,
          maintenanceMarginRate: 0.004,
        });
        expect(
          Math.abs(ours - (est?.liquidationPrice ?? 0)) / 100,
        ).toBeLessThan(0.001);
      }
    }
  });

  test('tier is chosen at the liquidation notional', () => {
    // 2 BTC @ 60k = 120k notional → second tier (0.5%) at liquidation
    const p = pos({
      qty: 2,
      entryPrice: 60_000,
      marginMode: 'isolated',
      isolatedMargin: 6_000,
      leverage: 20,
    });
    const liq = isolatedLiquidationPrice(p) as number;
    expect(liq).toBeCloseTo((120_000 - 6_000 - 50) / (2 * 0.995), 6);
  });

  test('long over-collateralized beyond notional has no liquidation price', () => {
    const p = pos({ marginMode: 'isolated', isolatedMargin: 200 });
    expect(isolatedLiquidationPrice(p)).toBeNull();
  });

  test('settlement caps the loss at the margin; excess is absorbed', () => {
    const p = pos({ marginMode: 'isolated', isolatedMargin: 10 });
    // gap to 85: loss 15 > margin 10
    const s = settleIsolatedLiquidation(p, 85);
    expect(s.realizedPnl).toBe(-10);
    expect(s.fee).toBe(0);
    expect(s.absorbed).toBeCloseTo(5 + 0.0425, 8);
    // liquidated with margin to spare for the fee
    const s2 = settleIsolatedLiquidation(p, 91);
    expect(s2.realizedPnl).toBe(-9);
    expect(s2.fee).toBe(0.0455);
    expect(s2.absorbed).toBe(0);
  });
});

describe('cross account', () => {
  test('equity sums across source venues; isolated margin sits outside', () => {
    const s = accountState({
      balance: 10_000,
      positions: [
        // OKX BTC long, -500 uPnL
        {
          position: pos({ qty: 1, entryPrice: 50_000, leverage: 20 }),
          markPrice: 49_500,
        },
        // Bitget ETH short, +100 uPnL
        {
          position: pos({
            side: 'short',
            qty: 10,
            entryPrice: 3_000,
            leverage: 10,
          }),
          markPrice: 2_990,
        },
        // isolated SOL
        {
          position: pos({
            qty: 10,
            entryPrice: 100,
            marginMode: 'isolated',
            isolatedMargin: 200,
            leverage: 5,
          }),
          markPrice: 90,
        },
      ],
    });
    expect(s.isolatedMargin).toBe(200);
    expect(s.crossWallet).toBe(9_800);
    expect(s.crossUnrealizedPnl).toBe(-400);
    expect(s.crossEquity).toBe(9_400);
    expect(s.totalEquity).toBe(10_000 - 400 - 100);
    expect(s.crossInitialMargin).toBe(49_500 / 20 + 29_900 / 10);
    expect(s.available).toBe(9_400 - s.crossInitialMargin);
    expect(s.crossLiquidatable).toBe(false);
  });

  test('a loss on one venue can liquidate the whole cross account', () => {
    const s = accountState({
      balance: 1_000,
      positions: [
        {
          position: pos({ qty: 1, entryPrice: 50_000, leverage: 50 }),
          markPrice: 49_100,
        },
        {
          position: pos({
            side: 'short',
            qty: 1,
            entryPrice: 3_000,
            leverage: 50,
          }),
          markPrice: 3_000,
        },
      ],
    });
    // equity 100 ≤ MM 196.4 + 12
    expect(s.crossEquity).toBe(100);
    expect(s.crossLiquidatable).toBe(true);
    expect(s.available).toBe(0);
  });

  test('unrealized profit is not spendable', () => {
    const s = accountState({
      balance: 1_000,
      positions: [
        {
          position: pos({ qty: 1, entryPrice: 100, leverage: 10 }),
          markPrice: 200,
        },
      ],
      openOrderMargin: 50,
    });
    expect(s.crossEquity).toBe(1_100);
    expect(s.available).toBe(1_000 - 20 - 50);
  });

  test('no cross position is never cross-liquidatable', () => {
    expect(accountState({ balance: 0, positions: [] }).crossLiquidatable).toBe(
      false,
    );
  });

  test('cross liquidation price accounts for the other positions', () => {
    const target = pos({ qty: 1, entryPrice: 50_000, leverage: 50 });
    const other = {
      position: pos({ side: 'short', qty: 1, entryPrice: 3_000, leverage: 50 }),
      markPrice: 3_100,
    };
    const alone = crossLiquidationPrice({
      position: target,
      crossWallet: 2_000,
      others: [],
    }) as number;
    const withLoser = crossLiquidationPrice({
      position: target,
      crossWallet: 2_000,
      others: [other],
    }) as number;
    expect(withLoser).toBeGreaterThan(alone);
    // At the solved price the account is exactly at maintenance.
    const s = accountState({
      balance: 2_000,
      positions: [{ position: target, markPrice: withLoser }, other],
    });
    expect(s.crossEquity).toBeCloseTo(s.crossMaintenanceMargin, 2);
  });

  test('cross settlement floors the wallet at 0', () => {
    const r = settleCrossLiquidation({
      crossWallet: 100,
      positions: [
        { position: pos({ qty: 1, entryPrice: 1_000 }), markPrice: 850 },
        {
          position: pos({ side: 'short', qty: 1, entryPrice: 100 }),
          markPrice: 90,
        },
      ],
    });
    const net = r.perPosition.reduce((s, p) => s + p.realizedPnl - p.fee, 0);
    expect(100 + net).toBeCloseTo(0, 8);
    expect(r.absorbed).toBeCloseTo(40 + 0.425 + 0.045, 8);
    expect(r.perPosition.every((p) => p.fee === 0)).toBe(true);
  });

  test('cross settlement with equity left keeps PnL and fees intact', () => {
    const r = settleCrossLiquidation({
      crossWallet: 1_000,
      positions: [
        { position: pos({ qty: 1, entryPrice: 1_000 }), markPrice: 900 },
      ],
    });
    expect(r.absorbed).toBe(0);
    expect(r.perPosition[0]).toEqual({
      realizedPnl: -100,
      fee: 0.45,
      absorbed: 0,
    });
  });
});

describe('opening and max size', () => {
  const base = { openQty: 1, price: 10_000, leverage: 10, maxLeverage: 100 };

  test('checkOpen: initial margin + opening taker fee', () => {
    expect(checkOpen({ ...base, available: 1_004.99 })).toEqual({
      ok: false,
      reason: 'insufficient_margin',
    });
    expect(checkOpen({ ...base, available: 1_005 })).toEqual({
      ok: true,
      required: 1_005,
    });
    expect(
      checkOpen({ ...base, available: 1_004, liquidity: 'maker' }),
    ).toEqual({
      ok: true,
      required: 1_002,
    });
  });

  test('checkOpen: leverage bounds and tier ceiling', () => {
    expect(checkOpen({ ...base, available: 1e9, leverage: 101 }).ok).toBe(
      false,
    );
    expect(checkOpen({ ...base, available: 1e9, leverage: 0.5 }).ok).toBe(
      false,
    );
    // 100x allows up to 50k notional, existing 4 BTC @10k pushes past it
    expect(
      checkOpen({ ...base, available: 1e9, leverage: 100, existingQty: 4.5 }),
    ).toEqual({ ok: false, reason: 'leverage_exceeds_tier' });
    expect(checkOpen({ ...base, available: 0, openQty: 0 })).toEqual({
      ok: true,
      required: 0,
    });
  });

  test('maxOpenQty reserves open + close fees and never fails checkOpen', () => {
    const q = maxOpenQty({
      side: 'buy',
      available: 1_000,
      price: 10_000,
      leverage: 10,
      lotSize: '0.0001',
      position: null,
    });
    // 1000 / (1000 + 10) = 0.990099 → floored to lot
    expect(q).toBe(0.99);
    expect(checkOpen({ ...base, openQty: q, available: 1_000 }).ok).toBe(true);
  });

  test('maxOpenQty adds the closable opposite position', () => {
    const q = maxOpenQty({
      side: 'sell',
      available: 1_000,
      price: 10_000,
      leverage: 10,
      lotSize: '0.0001',
      position: { side: 'long', qty: 2 },
    });
    expect(q).toBe(2.99);
  });

  test('maxOpenQty respects the tier ceiling for the leverage', () => {
    const q = maxOpenQty({
      side: 'buy',
      available: 1_000_000,
      price: 10_000,
      leverage: 100,
      lotSize: '0.0001',
      position: { side: 'long', qty: 1 },
    });
    // 50k ceiling at 100x minus the 1 BTC already held
    expect(q).toBe(4);
  });

  test('maxOpenQty is 0 for bad input', () => {
    expect(
      maxOpenQty({
        side: 'buy',
        available: 1_000,
        price: 0,
        leverage: 10,
        lotSize: '0.1',
        position: null,
      }),
    ).toBe(0);
  });
});

describe('isolated margin adjustment', () => {
  const p = pos({
    qty: 1,
    entryPrice: 100,
    marginMode: 'isolated',
    isolatedMargin: 30,
    leverage: 10,
  });

  test('add is bounded by available', () => {
    expect(
      checkIsolatedMarginAdjust({
        position: p,
        markPrice: 100,
        type: 'add',
        amount: 50,
        available: 40,
      }),
    ).toEqual({ ok: false, reason: 'insufficient_available', maxAmount: 40 });
    expect(
      checkIsolatedMarginAdjust({
        position: p,
        markPrice: 100,
        type: 'add',
        amount: 40,
        available: 40,
      }),
    ).toEqual({ ok: true, newMargin: 70, maxAmount: 40 });
  });

  test('reduce keeps initial margin and never withdraws profit', () => {
    // IM at mark 100 = 10 → 20 reducible
    expect(
      checkIsolatedMarginAdjust({
        position: p,
        markPrice: 100,
        type: 'reduce',
        amount: 20,
        available: 0,
      }),
    ).toEqual({ ok: true, newMargin: 10, maxAmount: 20 });
    // in profit at 150: IM 15, profit not counted → 15
    expect(
      checkIsolatedMarginAdjust({
        position: p,
        markPrice: 150,
        type: 'reduce',
        amount: 16,
        available: 0,
      }),
    ).toEqual({ ok: false, reason: 'exceeds_reducible', maxAmount: 15 });
    // in loss at 90: 30 − 10 − 9 = 11
    expect(
      checkIsolatedMarginAdjust({
        position: p,
        markPrice: 90,
        type: 'reduce',
        amount: 11,
        available: 0,
      }).ok,
    ).toBe(true);
  });

  test('cross positions and bad amounts are rejected', () => {
    expect(
      checkIsolatedMarginAdjust({
        position: pos(),
        markPrice: 100,
        type: 'add',
        amount: 1,
        available: 10,
      }).ok,
    ).toBe(false);
    expect(
      checkIsolatedMarginAdjust({
        position: p,
        markPrice: 100,
        type: 'add',
        amount: 0,
        available: 10,
      }),
    ).toEqual({ ok: false, reason: 'invalid_amount', maxAmount: 10 });
  });
});
