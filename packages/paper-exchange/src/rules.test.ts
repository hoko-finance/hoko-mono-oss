import { describe, expect, test } from 'bun:test';
import type { InstrumentMeta } from '@hoko/schemas';
import {
  floorToLot,
  isOnLot,
  isOnTick,
  MAINTENANCE_TIERS,
  maintenanceMargin,
  maintenanceTier,
  maxNotionalForLeverage,
  PAPER_INITIAL_BALANCE,
  paperFee,
  paperMaxLeverage,
  roundMoney,
  tickAt,
  toPaperInstrument,
} from './rules';

function instrument(over: Partial<InstrumentMeta> = {}): InstrumentMeta {
  return {
    ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
    rawSymbol: 'BTC-USDT-SWAP',
    base: 'BTC',
    quote: 'USDT',
    settle: 'USDT',
    status: 'live',
    tickSize: '0.1',
    lotSize: '0.0001',
    minTradeSize: '0.0001',
    contractMultiplier: '0.01',
    perp: {
      inverse: false,
      maxLeverage: 125,
      priceBand: { buy: 0.05, sell: 0.05 },
    },
    ...over,
  };
}

describe('constants', () => {
  test('initial balance is 10,000 USDT', () => {
    expect(PAPER_INITIAL_BALANCE).toBe(10_000);
  });
  test('maker 0.02% / taker 0.05%', () => {
    expect(paperFee(100_000, 'maker')).toBe(20);
    expect(paperFee(100_000, 'taker')).toBe(50);
    expect(paperFee(-100_000, 'taker')).toBe(50);
  });
});

describe('paperMaxLeverage', () => {
  test('BTC / ETH 100x, others 50x', () => {
    expect(paperMaxLeverage('BTC')).toBe(100);
    expect(paperMaxLeverage('eth')).toBe(100);
    expect(paperMaxLeverage('SOL')).toBe(50);
  });
  test('never above the source cap', () => {
    expect(paperMaxLeverage('BTC', 125)).toBe(100);
    expect(paperMaxLeverage('BTC', 75)).toBe(75);
    expect(paperMaxLeverage('DOGE', 20)).toBe(20);
    expect(paperMaxLeverage('DOGE', 20.5)).toBe(20);
  });
  test('missing / bogus source cap is ignored', () => {
    expect(paperMaxLeverage('SOL', 0)).toBe(50);
    expect(paperMaxLeverage('SOL', Number.NaN)).toBe(50);
  });
});

describe('toPaperInstrument', () => {
  test('coin quantities, Hoko leverage cap, no price band', () => {
    const p = toPaperInstrument(instrument());
    expect(p).not.toBeNull();
    expect(p?.contractMultiplier).toBe('1');
    expect(p?.lotSize).toBe('0.0001');
    expect(p?.minTradeSize).toBe('0.0001');
    expect(p?.tickSize).toBe('0.1');
    expect(p?.perp?.maxLeverage).toBe(100);
    expect(p?.perp?.priceBand).toBeUndefined();
  });
  test('rejects what paper does not support', () => {
    expect(
      toPaperInstrument(
        instrument({ perp: { inverse: true, maxLeverage: 100 } }),
      ),
    ).toBeNull();
    expect(toPaperInstrument(instrument({ settle: 'USDC' }))).toBeNull();
    expect(toPaperInstrument(instrument({ status: 'suspended' }))).toBeNull();
    expect(
      toPaperInstrument(
        instrument({
          ref: { exchange: 'okx', marketType: 'option', symbol: 'X' },
          perp: undefined,
        }),
      ),
    ).toBeNull();
  });
});

describe('maintenance tiers', () => {
  test('MM is continuous at every tier boundary', () => {
    for (const tier of MAINTENANCE_TIERS) {
      if (!Number.isFinite(tier.maxNotional)) continue;
      const at = maintenanceMargin(tier.maxNotional);
      const above = maintenanceMargin(tier.maxNotional + 0.01);
      expect(Math.abs(above - at)).toBeLessThan(0.01);
    }
  });
  test('lowest tier is 0.4%', () => {
    expect(maintenanceTier(10_000).mmr).toBe(0.004);
    expect(maintenanceMargin(10_000)).toBe(40);
    expect(maintenanceMargin(-10_000)).toBe(40);
    expect(maintenanceMargin(0)).toBe(0);
  });
  test('higher tier uses its rate minus deduction', () => {
    // 100k: 0.5% × 100k − 50 = 450
    expect(maintenanceMargin(100_000)).toBe(450);
  });
  test('leverage → notional ceiling', () => {
    expect(maxNotionalForLeverage(100)).toBe(50_000);
    expect(maxNotionalForLeverage(50)).toBe(1_000_000);
    expect(maxNotionalForLeverage(10)).toBe(20_000_000);
    expect(maxNotionalForLeverage(5)).toBe(Number.POSITIVE_INFINITY);
    expect(maxNotionalForLeverage(200)).toBe(0);
  });
  test('every tier allows a leverage whose IM covers its MM', () => {
    for (const tier of MAINTENANCE_TIERS) {
      expect(1 / tier.maxLeverage).toBeGreaterThan(tier.mmr);
    }
  });
});

describe('grids', () => {
  test('floorToLot survives float division', () => {
    expect(floorToLot(0.3, '0.1')).toBe(0.3);
    expect(floorToLot(0.35, '0.1')).toBe(0.3);
    expect(floorToLot(1.23456, '0.0001')).toBe(1.2345);
    expect(floorToLot(0, '0.1')).toBe(0);
    expect(floorToLot(1, '0')).toBe(0);
  });
  test('isOnLot', () => {
    expect(isOnLot(0.3, '0.1')).toBe(true);
    expect(isOnLot(0.35, '0.1')).toBe(false);
  });
  test('tick tiers: highest matching tier applies', () => {
    const inst = {
      tickSize: '0.0001',
      tickSizeSteps: [
        { abovePrice: '0.005', tickSize: '0.0005' },
        { abovePrice: '1', tickSize: '0.01' },
      ],
    };
    expect(tickAt(inst, 0.001)).toBe('0.0001');
    expect(tickAt(inst, 0.1)).toBe('0.0005');
    expect(tickAt(inst, 5)).toBe('0.01');
    expect(isOnTick(inst, 0.1501)).toBe(false);
    expect(isOnTick(inst, 0.15)).toBe(true);
  });
  test('roundMoney strips -0 and noise', () => {
    expect(Object.is(roundMoney(-0.000000001), 0)).toBe(true);
    expect(roundMoney(0.1 + 0.2)).toBe(0.3);
  });
});
