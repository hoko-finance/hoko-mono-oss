import { describe, expect, test } from 'bun:test';
import type { PortfolioPositionRow } from '@hoko/schemas';
import {
  hasStopLoss,
  mostAtRisk,
  stopLossCoverage,
  summaryKeyOf,
} from './dashboard-risk';

type Row = Parameters<typeof hasStopLoss>[0];

function row(
  key: string,
  over: {
    marketType?: 'perp' | 'option' | 'spot';
    risk?: Partial<PortfolioPositionRow['risk']>;
    perpTpsl?: { leg: 'takeProfit' | 'stopLoss' }[];
    platformTpsl?: { leg: 'takeProfit' | 'stopLoss' }[];
    planTpsl?: { leg: 'takeProfit' | 'stopLoss' }[];
  } = {},
): Row {
  return {
    key,
    position: {
      ref: {
        exchange: 'okx',
        marketType: over.marketType ?? 'perp',
        symbol: 'BTC-USDT-PERP',
      },
      side: 'long',
    },
    risk: { usdMeasurable: true, ...over.risk },
    perpTpsl: over.perpTpsl,
    platformTpsl: over.platformTpsl,
    planTpsl: over.planTpsl,
  } as unknown as Row;
}

describe('hasStopLoss', () => {
  test('exchange legs read: stop present / absent', () => {
    expect(hasStopLoss(row('a', { perpTpsl: [{ leg: 'stopLoss' }] }))).toBe(
      true,
    );
    expect(hasStopLoss(row('a', { perpTpsl: [{ leg: 'takeProfit' }] }))).toBe(
      false,
    );
    expect(hasStopLoss(row('a', { perpTpsl: [] }))).toBe(false);
  });

  test('not read is unknown, not "no stop-loss"', () => {
    expect(hasStopLoss(row('a'))).toBeUndefined();
  });

  test('a platform or plan-order stop counts even when exchange legs are unread', () => {
    expect(hasStopLoss(row('a', { platformTpsl: [{ leg: 'stopLoss' }] }))).toBe(
      true,
    );
    expect(
      hasStopLoss(row('a', { perpTpsl: [], planTpsl: [{ leg: 'stopLoss' }] })),
    ).toBe(true);
  });

  test('options are never judged', () => {
    expect(
      hasStopLoss(row('a', { marketType: 'option', perpTpsl: [] })),
    ).toBeUndefined();
  });
});

test('stopLossCoverage splits missing / unknown and counts only perps', () => {
  const c = stopLossCoverage([
    row('sl', { perpTpsl: [{ leg: 'stopLoss' }] }),
    row('none', { perpTpsl: [] }),
    row('unread'),
    row('opt', { marketType: 'option' }),
  ]);
  expect(c.missing.map((r) => r.key)).toEqual(['none']);
  expect(c.unknown).toBe(1);
  expect(c.perps).toBe(3);
});

describe('mostAtRisk', () => {
  test('follows buffer consumption, not raw distance', () => {
    // 3x at 16% has consumed more buffer than 10x at 5% (position-sort.ts)
    const a = row('3x', {
      risk: { liquidationDistancePct: 16, liquidationBufferUsedPct: 51 },
    });
    const b = row('10x', {
      risk: { liquidationDistancePct: 5, liquidationBufferUsedPct: 47 },
    });
    expect(mostAtRisk([b, a])?.key).toBe('3x');
  });

  test('rows without any liquidation figure are left out', () => {
    expect(mostAtRisk([row('a'), row('b')])).toBeUndefined();
  });
});

test('summaryKeyOf mirrors the server key, margin mode only when present', () => {
  const p = {
    ref: {
      exchange: 'okx' as const,
      marketType: 'perp' as const,
      symbol: 'BTC-USDT-PERP',
    },
    side: 'long' as const,
  };
  expect(summaryKeyOf('acc', p)).toBe('acc:BTC-USDT-PERP:long');
  expect(summaryKeyOf('acc', { ...p, marginMode: 'cross' })).toBe(
    'acc:BTC-USDT-PERP:long:cross',
  );
});
