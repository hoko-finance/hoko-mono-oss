import { describe, expect, test } from 'bun:test';
import type { Candle } from '@hoko/schemas';
import { fetchDailyForPeriods, periodChanges } from './perp-period-changes';

/**
 * Period changes on the small-screen chart page (#609). Locks down two things:
 * the definition (Today vs today's open, N days vs the close of the bar N days
 * ago, numerator uses the live price) and "not enough data → empty"; and that
 * 180D still fills up when Bitget's daily candles come 90 per page.
 */

const D = 86_400_000;
/** Bar i: open 100+i, close 101+i (up 1 a day); the last bar is "today" */
const daily = (n: number): Candle[] =>
  Array.from({ length: n }, (_, i) => ({
    ts: i * D,
    open: String(100 + i),
    high: String(102 + i),
    low: String(99 + i),
    close: String(101 + i),
    volume: '1',
  }));

describe('periodChanges', () => {
  test('Today is relative to the open today; N days relative to the close of the candle N days ago; numerator uses the live price passed in', () => {
    const bars = daily(200); // today is bar 199: open 299
    const c = periodChanges(bars, 330);
    expect(c.today).toBeCloseTo(330 / 299 - 1, 10);
    // The bar 7 days ago is bar 192, close 293
    expect(c['7d']).toBeCloseTo(330 / 293 - 1, 10);
    expect(c['30d']).toBeCloseTo(330 / (101 + 169) - 1, 10);
    expect(c['90d']).toBeCloseTo(330 / (101 + 109) - 1, 10);
    expect(c['180d']).toBeCloseTo(330 / (101 + 19) - 1, 10);
  });

  test('without a live price uses the close of the last candle', () => {
    const c = periodChanges(daily(10));
    expect(c.today).toBeCloseTo(110 / 109 - 1, 10);
  });

  test('listed less than N days: that cell is empty instead of using the earliest candle as "since listing"', () => {
    const c = periodChanges(daily(40), 150);
    expect(c['30d']).toBeDefined();
    expect(c['90d']).toBeUndefined();
    expect(c['180d']).toBeUndefined();
    expect(periodChanges([], 1).today).toBeUndefined();
  });
});

describe('fetchDailyForPeriods', () => {
  test('only 90 candles per page (Bitget daily): pages back from the earliest candle until there are 181', async () => {
    const all = daily(400);
    const calls: (number | undefined)[] = [];
    const rows = await fetchDailyForPeriods(async (before) => {
      calls.push(before);
      const pool =
        before === undefined ? all : all.filter((c) => c.ts < before);
      return pool.slice(-90);
    });
    expect(rows.length).toBeGreaterThanOrEqual(181);
    expect(calls).toHaveLength(3); // 90 + 90 + 90
    // Contiguous, no duplicates
    for (let i = 1; i < rows.length; i++) {
      expect((rows[i] as Candle).ts - (rows[i - 1] as Candle).ts).toBe(D);
    }
    expect(periodChanges(rows)['180d']).toBeDefined();
  });

  test('one page is enough (OKX 300 candles): no extra requests', async () => {
    const all = daily(400);
    let n = 0;
    await fetchDailyForPeriods(async () => {
      n++;
      return all.slice(-300);
    });
    expect(n).toBe(1);
  });

  test('stops at an empty page (new coins)', async () => {
    const all = daily(50);
    let n = 0;
    const rows = await fetchDailyForPeriods(async (before) => {
      n++;
      return before === undefined ? all : [];
    });
    expect(rows).toHaveLength(50);
    expect(n).toBe(2);
  });
});
