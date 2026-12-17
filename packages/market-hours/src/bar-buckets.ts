/**
 * Which chart bar a moment falls in (#2051): the single implementation of
 * the perp chart's bucketing, shared so a price alert's "once per bar"
 * (`@hoko/price-alerts`, in the browser now and on the server in #2025)
 * counts the same bars the chart draws. The web chart's `bucketStart`
 * (apps/web lib/vela/timeframes.ts) calls this too.
 *
 * Both exchanges open their `1D` at UTC+8 midnight (16:00 UTC), so:
 * - minutes / hours: every N from that day boundary, restarting each day —
 *   an interval that doesn't divide a day (22m) gets a short last bar, as
 *   TradingView draws it. One that does (1m … 4H) lands on the same
 *   boundaries as plain UTC alignment, since 8h is a multiple of each;
 * - days: every N days from the epoch, on that boundary;
 * - weeks: from Monday (UTC+8); months: UTC+8 calendar months.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** UTC+8 midnight is 16:00 UTC the day before */
const DAY_OFFSET = 8 * HOUR;
/** 1970-01-05 (a Monday) at UTC+8 midnight: the weekly anchor */
const WEEK_ANCHOR = 4 * DAY - DAY_OFFSET;

export type BarUnit = 'm' | 'H' | 'D' | 'W' | 'M';

/** A canonical interval (`22m`, `1H`, `2D`, `1W`, `1M`), or undefined */
export function parseBarTimeframe(
  tf: string,
): { unit: BarUnit; count: number } | undefined {
  const m = /^([1-9]\d{0,3})([mHDWM])$/.exec(tf);
  if (!m) return undefined;
  return { unit: m[2] as BarUnit, count: Number(m[1]) };
}

/** The open time of the bar of `count` × `unit` that `ts` falls in */
export function barBucketStart(
  ts: number,
  unit: BarUnit,
  count: number,
): number {
  switch (unit) {
    case 'm':
    case 'H': {
      const step = count * (unit === 'm' ? MIN : HOUR);
      const day = Math.floor((ts + DAY_OFFSET) / DAY) * DAY - DAY_OFFSET;
      return day + Math.floor((ts - day) / step) * step;
    }
    case 'D': {
      const step = count * DAY;
      return Math.floor((ts + DAY_OFFSET) / step) * step - DAY_OFFSET;
    }
    case 'W': {
      const step = count * 7 * DAY;
      return Math.floor((ts - WEEK_ANCHOR) / step) * step + WEEK_ANCHOR;
    }
    case 'M': {
      const d = new Date(ts + DAY_OFFSET);
      const idx = d.getUTCFullYear() * 12 + d.getUTCMonth();
      const start = idx - (idx % count);
      return Date.UTC(Math.floor(start / 12), start % 12, 1) - DAY_OFFSET;
    }
  }
}
