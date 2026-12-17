import { fmtDateMinute, fmtHourMinute } from './display-time';

/**
 * Both formats are written in the display time zone (#1872,
 * lib/display-time.ts), not the browser's.
 *
 * Shared time format for the orders / fills / conditional-orders tables — two
 * formats on one page get read as two meanings.
 */
export function fmtTime(ts: number): string {
  if (!ts) return '—';
  return fmtDateMinute(ts);
}

/**
 * Minute-precision clock time (`HH:mm`, display time zone): for cases like
 * "自 09:03 起" (since 09:03) where the date is always today and writing it out
 * is noise. Hand-built the same way as `fmtTime` rather than via
 * `toLocaleTimeString`: the latter's output varies with the runtime locale
 * (12/24-hour clock, separators), and two formats on one page get read as two
 * meanings (#787).
 */
export function fmtClock(ts: number): string {
  if (!ts) return '—';
  return fmtHourMinute(ts);
}
