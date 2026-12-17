import type { DisplayTimeZone } from '@hoko/schemas';
import { tzLabelOf } from './local-datetime';

/**
 * Display time zone (#1872, epic #1877): the single place on-screen
 * timestamps get their clock from.
 *
 * Why everything goes through here: the display zone is a user setting, and
 * the old hand-built formats (`d.getHours()`…) silently used the browser's
 * zone — one forgotten call site and two rows on one page disagree by hours.
 * A source scan (display-time.test.ts) keeps browser-zone getters out of
 * `src/`.
 *
 * Kept free of React / auth imports on purpose: `lib/` pure functions and
 * the root `tests/` import formatters from here. The account-synced choice
 * lives in stores/display-prefs.ts, which pushes it in with
 * `setDisplayTimeZone`.
 *
 * What this does **not** govern: where daily candles split (exchange day,
 * UTC+8, whatever the display zone) and any bucketing that must match the
 * exchanges — those keep their fixed offsets.
 */

/** IANA zone of the exchange day: UTC+8 with no DST */
export const EXCHANGE_TIME_ZONE = 'Asia/Shanghai';

let choice: DisplayTimeZone = 'browser';

/** Set by stores/display-prefs.ts whenever the account's choice changes */
export function setDisplayTimeZone(tz: DisplayTimeZone | undefined): void {
  choice = tz ?? 'browser';
}

/** The stored choice (`browser` when never set) */
export function displayTimeZoneChoice(): DisplayTimeZone {
  return choice;
}

/** The browser's own IANA zone; `UTC` if the runtime can't say */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** The IANA zone a choice means right now */
export function resolveTimeZone(tz: DisplayTimeZone = choice): string {
  if (tz === 'browser') return browserTimeZone();
  if (tz === 'exchange') return EXCHANGE_TIME_ZONE;
  return tz;
}

/** The zone timestamps are currently written in */
export function displayTimeZone(): string {
  return resolveTimeZone(choice);
}

export interface ZonedParts {
  year: number;
  /** 1–12 */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterOf(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      });
    } catch {
      // A zone the runtime's Intl data doesn't know: write UTC rather than
      // throwing out of a render
      f = formatterOf('UTC');
    }
    formatters.set(zone, f);
  }
  return f;
}

/** Wall-clock fields of `ts` in `zone` (the display zone by default) */
export function zonedParts(
  ts: number,
  zone: string = displayTimeZone(),
): ZonedParts {
  const out: ZonedParts = {
    year: 0,
    month: 0,
    day: 0,
    hour: 0,
    minute: 0,
    second: 0,
  };
  for (const p of formatterOf(zone).formatToParts(ts)) {
    if (p.type in out) out[p.type as keyof ZonedParts] = Number(p.value);
  }
  return out;
}

/**
 * Minutes east of UTC that `zone` is at, at the instant `ts` (UTC+8 = 480).
 * Read per instant so DST shows up
 */
export function zoneOffsetMin(
  ts: number,
  zone: string = displayTimeZone(),
): number {
  const p = zonedParts(ts, zone);
  const asUtc = Date.UTC(
    p.year,
    p.month - 1,
    p.day,
    p.hour,
    p.minute,
    p.second,
  );
  return Math.round((asUtc - Math.floor(ts / 1000) * 1000) / 60_000);
}

/** The display zone's label at `ts` (`UTC-4`) */
export function displayTzLabel(ts: number = Date.now()): string {
  return tzLabelOf(zoneOffsetMin(ts));
}

const p2 = (n: number) => String(n).padStart(2, '0');

/** `2026-12-01` */
export function fmtDate(ts: number, zone?: string): string {
  const d = zonedParts(ts, zone);
  return `${d.year}-${p2(d.month)}-${p2(d.day)}`;
}

/** `12-01` */
export function fmtMonthDay(ts: number, zone?: string): string {
  const d = zonedParts(ts, zone);
  return `${p2(d.month)}-${p2(d.day)}`;
}

/** `14:32` */
export function fmtHourMinute(ts: number, zone?: string): string {
  const d = zonedParts(ts, zone);
  return `${p2(d.hour)}:${p2(d.minute)}`;
}

/** `14:32:05` */
export function fmtHms(ts: number, zone?: string): string {
  const d = zonedParts(ts, zone);
  return `${p2(d.hour)}:${p2(d.minute)}:${p2(d.second)}`;
}

/** `2026-12-01 14:32` */
export function fmtDateMinute(ts: number, zone?: string): string {
  return `${fmtDate(ts, zone)} ${fmtHourMinute(ts, zone)}`;
}

/** `2026-12-01 14:32:05` */
export function fmtDateSecond(ts: number, zone?: string): string {
  return `${fmtDate(ts, zone)} ${fmtHms(ts, zone)}`;
}

/** Same calendar day in the display zone */
export function sameZonedDay(a: number, b: number, zone?: string): boolean {
  return fmtDate(a, zone) === fmtDate(b, zone);
}

/**
 * `ms` → a date-time input's `YYYY-MM-DDTHH:mm`, as wall time in `zone`
 * (pickers are zone-less strings; this decides which clock they mean)
 */
export function fmtInputValue(ms: number, zone?: string): string {
  const d = zonedParts(ms, zone);
  return `${d.year}-${p2(d.month)}-${p2(d.day)}T${p2(d.hour)}:${p2(d.minute)}`;
}

/**
 * A date-time input's `YYYY-MM-DDTHH:mm` read as wall time in `zone` → ms;
 * NaN when it doesn't parse. Two passes settle the zone's offset at that
 * wall time (a DST switch between the naive guess and the answer); a wall
 * time skipped by spring-forward lands an hour later, like browsers do
 */
export function parseInputValue(value: string, zone?: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!m) return Number.NaN;
  const [, y, mo, d, h, mi] = m.map(Number) as number[];
  const naive = Date.UTC(y!, mo! - 1, d!, h!, mi!);
  let ts = naive - zoneOffsetMin(naive, zone) * 60_000;
  ts = naive - zoneOffsetMin(ts, zone) * 60_000;
  return ts;
}
