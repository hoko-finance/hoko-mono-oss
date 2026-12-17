import { describe, expect, test } from 'bun:test';
import type { Position } from '@hoko/schemas';
import { type PortfolioPositionInput, portfolioRisk } from './portfolio';

function row(
  over: Partial<Position> & { simulated?: boolean } = {},
): PortfolioPositionInput {
  const { simulated = false, ...p } = over;
  return {
    simulated,
    position: {
      ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
      side: 'long',
      quantity: '0.5',
      entryPrice: '100000',
      markPrice: '100000',
      unrealizedPnl: '100',
      unrealizedPnlUsd: '100',
      ts: 1,
      ...p,
    },
  };
}

const coinOptionRow = (over: Partial<Position> = {}): PortfolioPositionInput =>
  row({
    ref: {
      exchange: 'deribit',
      marketType: 'option',
      symbol: 'BTC-26DEC25-100000-C',
    },
    quantity: '2',
    entryPrice: '0.031',
    markPrice: '0.042',
    unrealizedPnl: '0.022',
    unrealizedPnlUsd: undefined,
    ...over,
  });

describe('definition rule 1: sums only unrealizedPnlUsd; missing means not included', () => {
  test('0.022 BTC from a coin-margined option is not added to the total as $0.022', () => {
    const r = portfolioRisk([
      row({ unrealizedPnlUsd: '250' }),
      coinOptionRow(),
    ]);
    expect(r.unrealizedPnlUsd).toBe(250);
    expect(r.countedPositions).toBe(1);
    expect(r.uncountedPositions).toBe(1);
  });

  test('missing rows are not treated as 0: one -300 plus one unknown ≠ an "all" of -300', () => {
    const r = portfolioRisk([
      row({ unrealizedPnl: '-300', unrealizedPnlUsd: '-300' }),
      coinOptionRow(),
    ]);
    expect(r.unrealizedPnlUsd).toBe(-300);
    // The page shows "另有 1 笔未计入" (1 more not included) from this — the
    // visible form of "not treated as 0"
    expect(r.uncountedPositions).toBe(1);
  });

  test('uncountedPositions is 0 when everything converts', () => {
    const r = portfolioRisk([
      row({ unrealizedPnlUsd: '10' }),
      row({ unrealizedPnlUsd: '-4' }),
    ]);
    expect(r.unrealizedPnlUsd).toBeCloseTo(6, 9);
    expect(r.uncountedPositions).toBe(0);
  });
});

describe('definition rule 2: stats count live only', () => {
  test('demo rows enter no total, but their count is returned to the caller as-is', () => {
    const r = portfolioRisk([
      row({ unrealizedPnlUsd: '100', notionalUsd: '50000' }),
      row({ unrealizedPnlUsd: '9999', notionalUsd: '999999', simulated: true }),
    ]);
    expect(r.unrealizedPnlUsd).toBe(100);
    expect(r.notionalUsd).toBe(50000);
    expect(r.simulatedPositions).toBe(1);
    expect(r.countedPositions).toBe(1);
    // Demo is neither "included" nor "not convertible to USD" — it is
    // filtered out by environment
    expect(r.uncountedPositions).toBe(0);
  });

  test('all-demo user: totals are 0, but simulatedPositions explains why', () => {
    const r = portfolioRisk([
      row({ simulated: true }),
      row({ simulated: true }),
    ]);
    expect(r.unrealizedPnlUsd).toBe(0);
    expect(r.countedPositions).toBe(0);
    expect(r.simulatedPositions).toBe(2);
    expect(r.concentration).toEqual([]);
  });

  test('per-row derived metrics are still computed for demo (rows map one-to-one to inputs)', () => {
    const r = portfolioRisk([
      row({ simulated: true, notionalUsd: '1234' }),
      row({ notionalUsd: '10' }),
    ]);
    expect(r.rows).toHaveLength(2);
    expect(r.rows[0]?.notionalUsd).toBe(1234);
  });
});

describe('definition rule 3: the two "not included" counts are kept separate', () => {
  test('exchange gave uplUsd but not notionalUsd: PnL included, exposure not', () => {
    const r = portfolioRisk([coinOptionRow({ unrealizedPnlUsd: '2300' })]);
    expect(r.countedPositions).toBe(1);
    expect(r.uncountedPositions).toBe(0);
    expect(r.notionalUsd).toBe(0);
    expect(r.notionalUncounted).toBe(1);
  });

  test('the reverse: notionalUsd given, uplUsd missing', () => {
    const r = portfolioRisk([coinOptionRow({ notionalUsd: '8400' })]);
    expect(r.uncountedPositions).toBe(1);
    expect(r.notionalUsd).toBe(8400);
    expect(r.notionalUncounted).toBe(0);
  });
});

describe('exposure, total leverage and concentration', () => {
  test('total notional exposure sums only the computable part', () => {
    const r = portfolioRisk([
      row({ notionalUsd: '30000' }),
      row({ notionalUsd: '20000' }),
      coinOptionRow(),
    ]);
    expect(r.notionalUsd).toBe(50000);
    expect(r.notionalUncounted).toBe(1);
  });

  test('total leverage = total exposure / equity', () => {
    const r = portfolioRisk([row({ notionalUsd: '30000' })], {
      equityUsd: 10000,
    });
    expect(r.grossLeverage).toBeCloseTo(3, 9);
  });

  test.each([
    ['权益缺省', undefined],
    ['权益为 0', 0],
    ['权益为负', -5],
  ])(
    '%s → total leverage omitted (does not divide by a guessed denominator)',
    (_l, equityUsd) => {
      const r = portfolioRisk([row({ notionalUsd: '30000' })], {
        ...(equityUsd !== undefined ? { equityUsd: equityUsd as number } : {}),
      });
      expect(r.grossLeverage).toBeUndefined();
    },
  );

  test('concentration merges by underlying: a perp and an option on the same underlying count as one cell', () => {
    const r = portfolioRisk([
      row({ notionalUsd: '60000' }), // BTC perp
      coinOptionRow({ notionalUsd: '20000' }), // BTC option
      row({
        ref: { exchange: 'okx', marketType: 'perp', symbol: 'ETH-USDT-PERP' },
        notionalUsd: '20000',
      }),
    ]);
    expect(r.concentration).toEqual([
      { asset: 'BTC', notionalUsd: 80000, sharePct: 80, positions: 2 },
      { asset: 'ETH', notionalUsd: 20000, sharePct: 20, positions: 1 },
    ]);
    expect(r.topAssetSharePct).toBe(80);
  });

  test('concentration sorted descending, shares sum to 100%', () => {
    const r = portfolioRisk([
      row({ notionalUsd: '10' }),
      row({
        ref: { exchange: 'okx', marketType: 'perp', symbol: 'SOL-USDT-PERP' },
        notionalUsd: '90',
      }),
    ]);
    expect(r.concentration.map((c) => c.asset)).toEqual(['SOL', 'BTC']);
    expect(r.concentration.reduce((n, c) => n + c.sharePct, 0)).toBeCloseTo(
      100,
      9,
    );
  });

  test('when nothing converts to USD, concentration is empty and topAssetSharePct is omitted (not 0%)', () => {
    const r = portfolioRisk([coinOptionRow()]);
    expect(r.concentration).toEqual([]);
    expect(r.topAssetSharePct).toBeUndefined();
  });

  test('an empty portfolio does not blow up', () => {
    const r = portfolioRisk([], { equityUsd: 100 });
    expect(r.unrealizedPnlUsd).toBe(0);
    expect(r.notionalUsd).toBe(0);
    expect(r.grossLeverage).toBe(0);
    expect(r.concentration).toEqual([]);
  });

  test('total margin used sums only USD-quoted instruments', () => {
    const r = portfolioRisk([
      row({ marginUsed: '5000', notionalUsd: '50000' }),
      coinOptionRow({ marginUsed: '0.42' }),
    ]);
    expect(r.marginUsedUsd).toBe(5000);
  });
});
