/**
 * Wall-clock time in a market's zone (#1916, moved out of web's
 * lib/vela/session-breaks in #1927 so the api buckets RTH bars with the very
 * same arithmetic as the chart).
 *
 * Exchange hours are wall-clock times in the exchange's own zone, so they
 * move against UTC with daylight saving time (New York opens 13:30Z in
 * summer, 14:30Z in winter). Converted through `Intl` per civil day, never
 * with a fixed offset.
 *
 * Only fixed offsets and IANA zones here: web's "the chart axis's own zone"
 * (`local`) depends on a display setting and stays in web, which resolves it
 * to an IANA zone before calling in.
 */

const hm = (h: number, m = 0) => h * 60 + m;

/** Minutes after local midnight `[start, end)`; a lunch break splits a day */
export type Segment = readonly [start: number, end: number];

/** Where wall-clock times are read */
export type Zone =
  | { kind: 'offset'; minutes: number }
  | { kind: 'iana'; name: string };

export const DAY_MS = 86_400_000;
const MIN_MS = 60_000;

/** `true` when this runtime knows the IANA zone */
export function knownZone(name: string): boolean {
  try {
    formatOf(name);
    return true;
  } catch {
    return false;
  }
}

const formats = new Map<string, Intl.DateTimeFormat>();

function formatOf(name: string): Intl.DateTimeFormat {
  let f = formats.get(name);
  if (!f) {
    // h23: midnight is 0, not 24 (some engines print 24 under hour12: false)
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: name,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formats.set(name, f);
  }
  return f;
}

/** How far `name`'s wall clock is ahead of UTC at instant `t` */
function ianaOffsetMs(name: string, t: number): number {
  const parts: Record<string, number> = {};
  for (const p of formatOf(name).formatToParts(t)) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  const wall = Date.UTC(
    parts.year ?? 1970,
    (parts.month ?? 1) - 1,
    parts.day ?? 1,
    parts.hour ?? 0,
    parts.minute ?? 0,
    parts.second ?? 0,
  );
  return wall - Math.floor(t / 1000) * 1000;
}

/**
 * `Intl` is the slow part (a few µs a call) and a chart recomputes on every
 * new bar, so conversions are kept: the same (zone, day, minute) always
 * answers the same. Cleared wholesale past a size no chart reaches in a day.
 */
const wallCache = new Map<string, number>();
const WALL_CACHE_MAX = 50_000;

/**
 * The instant `minutes` after local midnight of civil day `day` (days since
 * 1970-01-01) in `zone`. `minutes` may pass 1440 (a session past midnight).
 */
export function wallTime(zone: Zone, day: number, minutes: number): number {
  const naive = day * DAY_MS + minutes * MIN_MS;
  if (zone.kind === 'offset') return naive - zone.minutes * MIN_MS;
  const key = `${zone.name}|${day}|${minutes}`;
  const hit = wallCache.get(key);
  if (hit !== undefined) return hit;
  // Guess with the offset at the naive instant, then correct once if the
  // offset there differs (the day DST starts or ends)
  const first = ianaOffsetMs(zone.name, naive);
  let t = naive - first;
  const second = ianaOffsetMs(zone.name, t);
  if (second !== first) t = naive - second;
  if (wallCache.size >= WALL_CACHE_MAX) wallCache.clear();
  wallCache.set(key, t);
  return t;
}

/** The civil day (days since 1970-01-01) instant `t` falls on in `zone` */
export function civilDay(zone: Zone, t: number): number {
  if (zone.kind === 'offset') {
    return Math.floor((t + zone.minutes * MIN_MS) / DAY_MS);
  }
  return Math.floor((t + ianaOffsetMs(zone.name, t)) / DAY_MS);
}

/** Saturday or Sunday (1970-01-01 was a Thursday) */
export function isWeekend(day: number): boolean {
  const wd = (((day + 4) % 7) + 7) % 7;
  return wd === 0 || wd === 6;
}

/** Every local midnight in `zone` within [from, to] */
export function dayStarts(zone: Zone, from: number, to: number): number[] {
  const out: number[] = [];
  const last = civilDay(zone, to) + 1;
  for (let day = civilDay(zone, from); day <= last; day++) {
    const t = wallTime(zone, day, 0);
    if (t >= from && t <= to) out.push(t);
  }
  return out;
}

export interface Session {
  /** First instant of trading */
  open: number;
  /** End of trading (exclusive) */
  close: number;
  /** The trading spans, [start, end) each, oldest first */
  spans: Array<readonly [number, number]>;
}

/**
 * Per-day hours for a market with a calendar (trading-sessions.ts):
 * `segmentsOf(day)` replaces `segments` for that civil day (a holiday is
 * `null`, an early close shorter segments). Segments may start before the
 * day's midnight (negative minutes: a futures session that opens the evening
 * before, or a holiday's trading carried into the next session day), so the
 * scan starts `lookbackDays` early.
 */
export interface SessionDays {
  segmentsOf: (day: number) => readonly Segment[] | null;
  lookbackDays: number;
}

/** The sessions that overlap [from, to], oldest first */
export function sessionsIn(
  zone: Zone,
  segments: readonly Segment[],
  weekdaysOnly: boolean,
  from: number,
  to: number,
  days?: SessionDays,
): Session[] {
  const out: Session[] = [];
  if (!days && segments.length === 0) return out;
  // Start a day early: a session past midnight began on the day before.
  // With a calendar a session belongs to the day it ends on and may open
  // days earlier (Monday's Nikkei night session opens on Friday), so the
  // scan also runs `lookbackDays` past `to`
  const first = civilDay(zone, from) - 1;
  const last = civilDay(zone, to) + (days ? days.lookbackDays : 0);
  for (let day = first; day <= last; day++) {
    if (weekdaysOnly && isWeekend(day)) continue;
    const segs = days ? days.segmentsOf(day) : segments;
    if (!segs || segs.length === 0) continue;
    const spans = segs.map(
      ([a, b]) => [wallTime(zone, day, a), wallTime(zone, day, b)] as const,
    );
    const open = (spans[0] as readonly [number, number])[0];
    const close = (spans[spans.length - 1] as readonly [number, number])[1];
    if (close <= from || open > to) continue;
    out.push({ open, close, spans });
  }
  return out;
}

/**
 * Pine's `input.session` string ("0930-1600") as minutes after midnight; an
 * end at or before the start runs past midnight ("2200-0500"). `null` when
 * it does not parse.
 */
export function parseSession(value: string): Segment | null {
  const m = /^(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const [, h1, m1, h2, m2] = m.map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  if (h1 > 23 || h2 > 24 || m1 > 59 || m2 > 59) return null;
  const start = hm(h1, m1);
  let end = hm(h2, m2);
  if (end <= start) end += 1440;
  return [start, end];
}
