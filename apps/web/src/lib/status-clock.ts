import { zoneOffsetMin } from './display-time';
import { tzLabelOf } from './local-datetime';

/**
 * Status bar clock (#1853, Discussion #1773; display zone #1872, Discussion
 * #1871).
 *
 * The bar shows the **display time zone** (lib/display-time.ts) — by default
 * the viewer's own, like every other time on screen. #1853 first pinned it
 * to exchange-day time (UTC+8) so a viewer in New York could tell the daily
 * candle had rolled over; #1871 made the zone a user setting defaulting to
 * the browser, and a clock disagreeing with every table on the page was the
 * odd one out. The exchange day is still one hover away (tooltip row +
 * "daily candles open at 00:00 UTC+8"), and a user who wants it in the bar
 * picks "exchange" as their display zone.
 *
 * The exchange row uses a fixed offset rather than a zone name: Asia/Shanghai
 * has no DST, and the fixed offset needs no Intl time zone data (same choice
 * as DAY_OFFSET in lib/vela/timeframes.ts).
 */
export const EXCHANGE_DAY_OFFSET_MIN = 8 * 60;

const pad = (n: number) => String(n).padStart(2, '0');

/** `14:32:05` at a fixed UTC offset (minutes east of UTC) */
export function clockText(ms: number, offsetMin: number): string {
  const d = new Date(ms + offsetMin * 60_000);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** `2026-12-01 14:32:05` at a fixed UTC offset */
export function dateTimeText(ms: number, offsetMin: number): string {
  const d = new Date(ms + offsetMin * 60_000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${clockText(ms, offsetMin)}`;
}

/**
 * The viewer's offset **at that instant** (minutes east of UTC): read per
 * instant, not once, so a DST switch while the page is open shows up
 */
export function localOffsetMin(ms: number): number {
  return -new Date(ms).getTimezoneOffset();
}

export interface StatusClockView {
  /** Bar text: `14:32:05 UTC+8`, in the display zone */
  text: string;
  /** Tooltip: exchange-day date and time, label `UTC+8` */
  exchange: { at: string; tz: string };
  /** Tooltip: the viewer's local date and time and zone label */
  local: { at: string; tz: string };
}

/**
 * Offsets are minutes east of UTC at that instant; both default to the live
 * values (display zone, browser) and are passed in by tests
 */
export function statusClockView(
  ms: number,
  offsets: { display?: number; local?: number } = {},
): StatusClockView {
  const display = offsets.display ?? zoneOffsetMin(ms);
  const local = offsets.local ?? localOffsetMin(ms);
  return {
    text: `${clockText(ms, display)} ${tzLabelOf(display)}`,
    exchange: {
      at: dateTimeText(ms, EXCHANGE_DAY_OFFSET_MIN),
      tz: tzLabelOf(EXCHANGE_DAY_OFFSET_MIN),
    },
    local: { at: dateTimeText(ms, local), tz: tzLabelOf(local) },
  };
}

/**
 * Delay until just past the next whole second of `now`: a free-running
 * 1000ms interval starts at an arbitrary phase and shows each second up to
 * a second late (and slides as timers drift), which a clock with seconds
 * makes visible. Same idea as Vela's SecondClock; the few ms of slack keep
 * a timer that fires a hair early from landing on the same second again.
 */
export function delayToNextSecond(now: number): number {
  return 1000 - (((now % 1000) + 1000) % 1000) + 5;
}
