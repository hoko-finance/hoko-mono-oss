import { describe, expect, test } from 'bun:test';
import { setDisplayTimeZone } from './display-time';
import {
  formatDays,
  type HistoryDays,
  presetDays,
  presetOf,
  rangeKey,
  rangeOfDays,
  rangeQuery,
} from './history-range';

/** Local wall-clock date (the picker's frame), whatever zone the run is in */
const day = (y: number, m: number, d: number, h = 0) =>
  new Date(y, m - 1, d, h);

describe('history range (asset page picker → list endpoints)', () => {
  test('picked days become a half-open range from the first local midnight to the one after the last day', () => {
    const r = rangeOfDays({
      from: day(2026, 11, 1, 15),
      to: day(2026, 11, 30),
    });
    expect(r.fromTs).toBe(day(2026, 11, 1).getTime());
    // The whole of Nov 30 is inside; Dec 1 00:00 is not
    expect(r.toTs).toBe(day(2026, 12, 1).getTime());
  });

  test('a single day spans that one day; reversed ends are put in order', () => {
    expect(
      rangeOfDays({ from: day(2026, 11, 5), to: day(2026, 11, 5) }),
    ).toEqual({
      fromTs: day(2026, 11, 5).getTime(),
      toTs: day(2026, 11, 6).getTime(),
    });
    expect(
      rangeOfDays({ from: day(2026, 11, 30), to: day(2026, 11, 1) }),
    ).toEqual(rangeOfDays({ from: day(2026, 11, 1), to: day(2026, 11, 30) }));
  });

  test('no days = no range: unranged lists keep their old query keys and params', () => {
    const r = rangeOfDays(null);
    expect(r).toEqual({});
    expect(rangeKey(r)).toBeUndefined();
    expect(rangeQuery(r)).toEqual({});
  });

  test('"last N days" ends today and counts today', () => {
    const now = day(2026, 12, 1, 9);
    const week = presetDays('7d', now);
    expect(week.to).toEqual(day(2026, 12, 1));
    expect(week.from).toEqual(day(2026, 11, 25));
    expect(presetDays('today', now)).toEqual({
      from: day(2026, 12, 1),
      to: day(2026, 12, 1),
    });
  });

  test('a preset is recognised back from its days (menu highlight), a custom span is not', () => {
    const now = day(2026, 12, 1, 9);
    expect(presetOf(presetDays('30d', now), now)).toBe('30d');
    const custom: HistoryDays = {
      from: day(2026, 11, 3),
      to: day(2026, 11, 9),
    };
    expect(presetOf(custom, now)).toBeUndefined();
    expect(presetOf(null, now)).toBeUndefined();
  });

  test('query fields are strings; the key names both ends', () => {
    const r = { fromTs: 10, toTs: 20 };
    expect(rangeQuery(r)).toEqual({ fromTs: '10', toTs: '20' });
    expect(rangeKey(r)).toBe('range:10-20');
    expect(rangeKey({ toTs: 20 })).toBe('range:-20');
  });

  test('trigger text: one day once, a span with both ends', () => {
    expect(formatDays({ from: day(2026, 11, 5), to: day(2026, 11, 5) })).toBe(
      '2026-11-05',
    );
    expect(formatDays({ from: day(2026, 11, 9), to: day(2026, 11, 1) })).toBe(
      '2026-11-01 ~ 2026-11-09',
    );
  });
});

describe('day boundaries follow the display time zone (#1875)', () => {
  test('a picked day starts at that zone\'s midnight; "today" is that zone\'s today', () => {
    try {
      setDisplayTimeZone('America/New_York');
      // The picked calendar day only carries y / m / d
      expect(
        rangeOfDays({ from: day(2026, 11, 30), to: day(2026, 11, 30) }),
      ).toEqual({
        fromTs: Date.parse('2026-11-30T05:00:00Z'),
        toTs: Date.parse('2026-12-01T05:00:00Z'),
      });
      // 2026-12-01 03:00 UTC is still 11-30 in New York
      const now = new Date(Date.parse('2026-12-01T03:00:00Z'));
      expect(presetDays('today', now).to).toEqual(day(2026, 11, 30));
      setDisplayTimeZone('Asia/Shanghai');
      expect(presetDays('today', now).to).toEqual(day(2026, 12, 1));
    } finally {
      setDisplayTimeZone(undefined);
    }
  });

  test('a DST day is a whole calendar day (23 h in spring)', () => {
    try {
      setDisplayTimeZone('America/New_York');
      const r = rangeOfDays({ from: day(2026, 3, 8), to: day(2026, 3, 8) });
      expect((r.toTs ?? 0) - (r.fromTs ?? 0)).toBe(23 * 3_600_000);
    } finally {
      setDisplayTimeZone(undefined);
    }
  });
});
