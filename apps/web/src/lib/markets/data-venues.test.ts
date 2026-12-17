import { describe, expect, test } from 'bun:test';
import { NYSE_SESSION } from '@hoko/market-hours';
import { MARKET_DATA_FINEST } from '@hoko/schemas';
import {
  type Candle,
  classOfDataVenue,
  DATA_VENUES,
  dailyAtSessionOpen,
  dataVenuePollMs,
  dataVenueServes,
  dataVenueSession,
  dataVenueTick,
  isDataVenue,
} from './data-venues';

describe('market-data venues (#2285)', () => {
  test('one venue per class; ids are valid Vela provider names, never exchange ids', () => {
    expect(DATA_VENUES).toEqual([
      'md_stock',
      'md_etf',
      'md_forex',
      'md_futures',
      'md_index',
    ]);
    for (const v of DATA_VENUES) {
      expect(v).toMatch(/^[A-Za-z0-9_]+$/);
      expect(isDataVenue(v)).toBe(true);
    }
    expect(isDataVenue('okx')).toBe(false);
    expect(classOfDataVenue('md_futures')).toBe('futures');
  });

  test('default ticks: cents, pips (yen three places), futures by product', () => {
    expect(dataVenueTick('md_stock', 'AAPL')).toBe('0.01');
    expect(dataVenueTick('md_forex', 'EURUSD')).toBe('0.00001');
    expect(dataVenueTick('md_forex', 'USDJPY')).toBe('0.001');
    expect(dataVenueTick('md_futures', 'ES1!')).toBe('0.25');
    expect(dataVenueTick('md_futures', 'ZZ1!')).toBe('0.01');
  });

  test('polls Alpaca-class windows faster than Massive-only ones', () => {
    expect(dataVenuePollMs('md_stock')).toBeLessThan(
      dataVenuePollMs('md_forex'),
    );
  });

  test('finest bar: one minute today; a coarser source refuses finer bars', () => {
    expect(dataVenueServes('md_stock', '1m')).toBe(true);
    const saved = MARKET_DATA_FINEST.massive.forex;
    (MARKET_DATA_FINEST.massive as Record<string, string>).forex = '1D';
    try {
      expect(dataVenueServes('md_forex', '4H')).toBe(false);
      expect(dataVenueServes('md_forex', '1D')).toBe(true);
    } finally {
      (MARKET_DATA_FINEST.massive as Record<string, string | undefined>).forex =
        saved;
    }
  });
});

describe('stock / ETF market hours (#2298)', () => {
  test('stocks and ETFs follow NYSE; forex, futures, indices have no switch', () => {
    expect(dataVenueSession('md_stock')).toBe(NYSE_SESSION);
    expect(dataVenueSession('md_etf')).toBe(NYSE_SESSION);
    expect(dataVenueSession('md_forex')).toBeNull();
    expect(dataVenueSession('md_futures')).toBeNull();
    expect(dataVenueSession('md_index')).toBeNull();
  });

  const day = (iso: string, close = '1'): Candle => ({
    ts: Date.parse(iso),
    open: '1',
    high: '1',
    low: '1',
    close,
    volume: '1',
  });
  const at = (bars: Candle[]) =>
    dailyAtSessionOpen(bars, NYSE_SESSION).map((b) =>
      new Date(b.ts).toISOString(),
    );

  test("the vendor's day moves onto its 09:30 New York open (Alpaca's midnight, Massive's 02:00Z)", () => {
    // Alpaca stamps 00:00 New York; Massive's free aggregates came back at
    // 02:00Z (2026-12-15, AAPL 12-10 / 12-11)
    expect(
      at([day('2026-12-10T05:00:00Z'), day('2026-12-11T05:00:00Z')]),
    ).toEqual(['2026-12-10T14:30:00.000Z', '2026-12-11T14:30:00.000Z']);
    expect(
      at([day('2026-12-10T02:00:00Z'), day('2026-12-11T02:00:00Z')]),
    ).toEqual(['2026-12-10T14:30:00.000Z', '2026-12-11T14:30:00.000Z']);
  });

  test('summer time: midnight is 04:00Z and the open 13:30Z', () => {
    expect(at([day('2026-07-02T04:00:00Z')])).toEqual([
      '2026-07-02T13:30:00.000Z',
    ]);
  });

  test("a day the calendar doesn't trade is dropped, not moved to the next session", () => {
    // Christmas 2026 is a Friday; a weekend row likewise
    expect(
      at([
        day('2026-12-24T05:00:00Z'),
        day('2026-12-25T05:00:00Z'),
        day('2026-12-26T05:00:00Z'),
        day('2026-12-28T05:00:00Z'),
      ]),
    ).toEqual(['2026-12-24T14:30:00.000Z', '2026-12-28T14:30:00.000Z']);
  });

  test('prices and volume pass through untouched', () => {
    const [b] = dailyAtSessionOpen(
      [{ ...day('2026-12-10T05:00:00Z', '341.43'), volume: '40363651' }],
      NYSE_SESSION,
    );
    expect(b).toEqual({
      ts: Date.parse('2026-12-10T14:30:00Z'),
      open: '1',
      high: '1',
      low: '1',
      close: '341.43',
      volume: '40363651',
    });
  });

  test('nothing in, nothing out', () => {
    expect(dailyAtSessionOpen([], NYSE_SESSION)).toEqual([]);
  });
});
