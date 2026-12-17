import { describe, expect, test } from 'bun:test';
import type { PositionCloseRow } from '@hoko/schemas';
import {
  fmtClosePrice,
  fmtInstrumentPrice,
  settlementIndexPrice,
} from './position-price';

/**
 * Quote unit of prices on the position management page (#778). Production
 * sample: Deribit BTC-11SEP26-77000-C opened at 0.0215 and closed at 0.0205
 * BTC, previously shown as "$0.02 → $0.02".
 */

const coin = { marketType: 'option' as const, symbol: 'BTC-11SEP26-77000-C' };

describe('fmtInstrumentPrice', () => {
  test('coin-margined options shown in the underlying coin, without $', () => {
    expect(fmtInstrumentPrice(coin, '0.0215')).toBe('0.0215 BTC');
    expect(
      fmtInstrumentPrice(
        { marketType: 'option', symbol: 'ETH-22SEP26-2590-P' },
        '0.0041',
      ),
    ).toBe('0.0041 ETH');
  });

  test('USDT-margined options and perps are still USD', () => {
    const usd = fmtInstrumentPrice(
      { marketType: 'option', symbol: 'SOL_USDC-26DEC26-200-C' },
      '12.5',
    );
    expect(usd.startsWith('$')).toBe(true);
    expect(
      fmtInstrumentPrice(
        { marketType: 'perp', symbol: 'SOL-USDT-PERP' },
        '119.132',
      ).startsWith('$'),
    ).toBe(true);
  });

  test('absent (genesis lot without an open price) shows "—"', () => {
    expect(fmtInstrumentPrice(coin, undefined)).toBe('—');
  });
});

describe('close price on review rows', () => {
  const base: PositionCloseRow = {
    id: '00000000-0000-4000-8000-000000778001',
    exchange: 'okx',
    marketType: 'option',
    symbol: 'BTC-25SEP26-65000-C',
    side: 'long',
    simulated: false,
    qty: '0.01',
    parts: 1,
    entryPrice: '0.192',
    closePrice: '83933.3187',
    openedAt: 0,
    closedAt: 1,
    holdingMs: 1,
    pnlBasis: 'unknown',
    source: 'hoko',
    closeKind: 'settlement',
  };

  test('fill close: same unit as the open price', () => {
    expect(
      fmtClosePrice({ ...base, closeKind: 'fill', closePrice: '0.0205' }),
    ).toBe('0.0205 BTC');
  });

  test('settlement: prefers the settlement index recorded at conversion', () => {
    const r = { ...base, pnlUsdRate: '83933.3187' };
    expect(settlementIndexPrice(r)).toBe('83933.3187');
    expect(fmtClosePrice(r).startsWith('$')).toBe(true);
  });

  test('settlement without an FX rate: closePrice from OKX is the settlement index', () => {
    expect(settlementIndexPrice(base)).toBe('83933.3187');
  });

  test('settlement without an FX rate: closePrice from Deribit is a coin-denominated settlement value, not printed as an index', () => {
    const r = { ...base, exchange: 'deribit' as const, closePrice: '0' };
    expect(settlementIndexPrice(r)).toBeUndefined();
    expect(fmtClosePrice(r)).toBe('—');
  });
});
