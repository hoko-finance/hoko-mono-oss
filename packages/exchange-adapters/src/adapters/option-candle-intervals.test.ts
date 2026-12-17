import { describe, expect, test } from 'bun:test';
import { optionCandleIntervals } from '@hoko/schemas';
import { deribitChartResolution, deribitChartWindow } from './deribit/map';
import { candleIntervalToOkxBar } from './okx/map';

/**
 * The option chart asks each exchange for the intervals schemas'
 * `optionCandleIntervals` lists (taken from the documented `bar` /
 * `resolution` sets, 2026-11-05). Every listed interval must map to a real
 * upstream parameter, or the chart offers a button that 502s.
 */
describe('option candle intervals ↔ adapter mappings', () => {
  test('every OKX interval (trade and mark) has a bar', () => {
    for (const basis of ['last', 'mark'] as const)
      for (const i of optionCandleIntervals('okx', basis))
        expect(candleIntervalToOkxBar(i)).toBe(i);
  });

  test('OKX mark-price candles have no 2D / 3D (docs)', () => {
    const mark = optionCandleIntervals('okx', 'mark');
    expect(mark).not.toContain('2D');
    expect(mark).not.toContain('3D');
    expect(optionCandleIntervals('okx', 'last')).toContain('2D');
  });

  /**
   * The chart pages left with `before`, which the adapter sends to
   * `history-mark-price-candles` (getReferenceCandles). That endpoint's
   * documented `bar` set (okx-api skill, public-data-rest.md,
   * mark-price-candlesticks-history, UTC+8 tier) is narrower than the
   * recent-candles one: no 3M. Every mark interval offered must page.
   */
  test('every OKX mark interval is one the mark history endpoint documents', () => {
    const HISTORY_MARK_BARS: (string | undefined)[] = [
      '1m',
      '3m',
      '5m',
      '15m',
      '30m',
      '1H',
      '2H',
      '4H',
      '6H',
      '12H',
      '1D',
      '1W',
      '1M',
    ];
    for (const i of optionCandleIntervals('okx', 'mark'))
      expect(HISTORY_MARK_BARS).toContain(candleIntervalToOkxBar(i));
    expect(optionCandleIntervals('okx', 'mark')).not.toContain('3M');
    expect(optionCandleIntervals('okx', 'last')).toContain('3M');
  });

  test('OKX has no bar for the Deribit-only 10m / 3H', () => {
    expect(candleIntervalToOkxBar('10m')).toBeUndefined();
    expect(candleIntervalToOkxBar('3H')).toBeUndefined();
  });

  test('every Deribit interval has a resolution; nothing above a day', () => {
    const list = optionCandleIntervals('deribit', 'last');
    for (const i of list) expect(() => deribitChartResolution(i)).not.toThrow();
    expect(list).not.toContain('1W');
    expect(() => deribitChartResolution('1W')).toThrow();
  });

  test('Deribit native resolutions, and 4H still merged from 1H', () => {
    expect(deribitChartResolution('2H')).toEqual({
      resolution: '120',
      stepMs: 7_200_000,
      group: 1,
    });
    expect(deribitChartResolution('12H').resolution).toBe('720');
    expect(deribitChartResolution('4H')).toEqual({
      resolution: '60',
      stepMs: 3_600_000,
      group: 4,
    });
  });

  test('Deribit window for a native 3H spans limit × 3h', () => {
    const now = Date.UTC(2026, 10, 5, 12);
    const { start, end } = deribitChartWindow('3H', 10, undefined, now);
    expect(end).toBe(now);
    expect(end - start).toBe(10 * 3 * 3_600_000);
  });
});
