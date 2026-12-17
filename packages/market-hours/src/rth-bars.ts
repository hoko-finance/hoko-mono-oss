import {
  hasDistinctRth,
  parseTvHours,
  sessionDays,
  type TradFiSession,
} from './trading-sessions';
import { civilDay, sessionsIn, type Zone } from './zones';

/**
 * The part of a chart interval the bucketing reads: web's `RthTimeframe`
 * fits it as is (`22m` = 22 × m, `1W` = 1 × W)
 */
export interface RthTimeframe {
  readonly unit: 'm' | 'H' | 'D' | 'W' | 'M';
  readonly count: number;
}

/**
 * RTH candles for TradFi perps (#1918, epic #1921, Discussion #1915).
 *
 * The perps trade around the clock, so the exchange only has 24 / 7 candles
 * on the UTC grid. TradingView's RTH view of the market a perp follows
 * keeps only what traded in that market's regular session and buckets it
 * from each session's open: a US stock's 1H bars are 9:30, 10:30 … 15:30
 * (the last one half an hour), CME futures run 09:30–16:15, the Osaka day
 * session 08:45–15:45, KRX 09:00–15:30. Vela only hands the data source
 * `range.session` / `subscribe(…, { session })`; the filtering and
 * re-bucketing are ours, and they live here as pure functions. Web's Vela
 * provider (`fillRth` / `subscribeRth`) fetches intraday RTH itself; daily
 * and above come from the api (#1927, apps/api/src/lib/rth-daily.ts), which
 * builds and stores closed 1D bars with these same functions.
 *
 * **Pure on purpose**: no Vela, no network, no database — the package is
 * shared by web and api (#1927) so a bar the api stored and a bar the chart
 * aggregated are the same bar. Host-side budgets (depth per load) live in
 * web's lib/vela/session-depth.ts.
 *
 * **Every bar is exact**: built from candles on a grid every session
 * boundary sits on, never from a coarser candle that straddles the open or
 * the close (a 1D bar built from 1H candles would open at 9:00 or 10:00, not
 * 9:30 — a wrong chart, the same rule as derived intervals in timeframes.ts).
 *
 * **Why one base and no 1H + 15m mix** (the issue's first plan): candles can
 * only be fetched as a contiguous run back from a cursor (`before` + `limit`).
 * The 15m candles a 1D bar needs (9:30, 9:45) sit one per day, so fetching
 * them is a page per day whether the run is 15m-only or interleaved — and a
 * 1H run on top only adds pages. Fetching the one finest grid the bar needs
 * is the cheapest exact plan. The cost this leaves (a 1D RTH bar is ~96 15m
 * rows a calendar day) is why daily bars are built once on the api and
 * stored (#1927) instead of per chart load.
 */

const MIN = 60_000;
const DAY = 86_400_000;

/**
 * The grid every RTH boundary is put on. The perps only have 1m / 5m / 15m /
 * 1H candles below a day, and only 15m and finer reach a 9:30 open; making
 * a daily bar from 5m or 1m rows would cost 3× / 15× the pages. So session
 * ends off the 15m grid are floored onto it: the Osaka day session's
 * TradingView close `1546` (the closing auction's print) becomes 15:45, KRX's
 * `1535` becomes 15:30. On a perp those minutes are not an auction, just more
 * continuous trading, so dropping them loses nothing TradingView's chart
 * would show as special. Starts are raised onto the grid the same way (none
 * in the table today is off it).
 */
export const RTH_GRID_MS = 15 * MIN;

const CANDLE_MS: Record<RthCandleInterval, number> = {
  '1m': MIN,
  '5m': 5 * MIN,
  '15m': 15 * MIN,
};

/** A bucket: one output bar's span, [start, end) */
export interface RthBucket {
  readonly start: number;
  readonly end: number;
}

/** One session day's regular trading, on the grid */
export interface RthSession {
  /** Civil day (days since 1970-01-01, market zone) the session ends on */
  readonly day: number;
  /** [start, end) each, oldest first */
  readonly spans: ReadonlyArray<readonly [number, number]>;
}

/**
 * The extended session taken as the one regular session (#1950): what
 * TradingView's ETH view of a stock draws on an intraday chart — only the
 * candles that traded in the extended hours (04:00–20:00 for US stocks),
 * bucketed from each session day's extended open, nights and weekends left
 * out. Built this way so every RTH function here (sessions, buckets, budget,
 * the fetch plan) serves ETH unchanged instead of growing a second path.
 * Memoized: hosts key caches and effects on the spec object
 */
const ethSpecs = new WeakMap<TradFiSession, TradFiSession>();
export function ethAsRegular(spec: TradFiSession): TradFiSession {
  let out = ethSpecs.get(spec);
  if (!out) {
    out = {
      ...spec,
      regular: spec.extended,
      calendar: { ...spec.calendar, regular: spec.calendar.extended },
    };
    ethSpecs.set(spec, out);
  }
  return out;
}

/**
 * The spec a request's bars are built from, or `null` = serve it as is
 * (24 / 7 candles): no spec registered (crypto, TradFi without one, and
 * every NONE cell, whose provider registers none — #1950), or a market
 * without a separate RTH.
 *
 * - `regular`, or absent (Vela's "provider default", which on a session
 *   market is `regular`; its `seriesKey` files the two under one key): RTH.
 * - `extended`: ETH (#1950), the extended hours as the session
 *   (`ethAsRegular`) — intraday only. Daily and above are RTH's daily bars,
 *   as on TradingView, whose extended hours only apply to intraday charts.
 */
export function rthSpecFor(
  spec: TradFiSession | null | undefined,
  session: string | undefined,
  tf: RthTimeframe,
): TradFiSession | null {
  if (!spec || !hasDistinctRth(spec)) return null;
  if (session !== 'extended' || isRthDaily(tf)) return spec;
  return ethAsRegular(spec);
}

/** The base candles an RTH bar of `tf` is built from */
export function rthBase(tf: RthTimeframe): RthCandleInterval {
  // Minute intervals bucket by their own step from the open, so their grid
  // is the step's: 22m needs 1m, 25m 5m. Everything at or above 15 minutes
  // that is a multiple of it (30m, 1H, 4H, days) sits on the 15m grid
  if (tf.unit === 'm') {
    return tf.count % 15 === 0 ? '15m' : tf.count % 5 === 0 ? '5m' : '1m';
  }
  return '15m';
}

export function baseMs(base: RthCandleInterval): number {
  return CANDLE_MS[base];
}

export function isRthDaily(tf: RthTimeframe): boolean {
  return tf.unit === 'D' || tf.unit === 'W' || tf.unit === 'M';
}

const floorGrid = (t: number) => Math.floor(t / RTH_GRID_MS) * RTH_GRID_MS;
const ceilGrid = (t: number) => Math.ceil(t / RTH_GRID_MS) * RTH_GRID_MS;

/**
 * Regular sessions that end within [from, to) or overlap it, whole (not
 * clipped: a bucket is anchored on its session's open), spans on the grid.
 * Computed once per request and filtered against, never per bar.
 */
export function rthSessions(
  spec: TradFiSession,
  from: number,
  to: number,
): RthSession[] {
  const zone: Zone = { kind: 'iana', name: spec.zone };
  const out: RthSession[] = [];
  for (const s of sessionsIn(
    zone,
    [],
    true,
    from,
    to,
    sessionDays(spec, 'regular'),
  )) {
    const spans: Array<readonly [number, number]> = [];
    for (const [a, b] of s.spans) {
      const lo = ceilGrid(a);
      const hi = floorGrid(b);
      if (hi > lo) spans.push([lo, hi]);
    }
    if (spans.length === 0) continue;
    out.push({ day: civilDay(zone, s.close - 1), spans });
  }
  out.sort((a, b) => (a.spans[0]?.[0] ?? 0) - (b.spans[0]?.[0] ?? 0));
  return out;
}

/** Monday-based week number of a civil day (1970-01-05 was a Monday) */
const weekOf = (day: number) => Math.floor((day + 3) / 7);
function monthOf(day: number): number {
  const d = new Date(day * DAY);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
}

/**
 * Buckets over the given sessions, oldest first.
 *
 * - Minutes / hours: every N from each span's start, the last one cut at the
 *   span's end (a 1H US bar at 15:30 is half an hour; TradingView);
 * - Days: N session days a bar, counted on the session's civil day from the
 *   epoch (stable when paging; an Osaka holiday week folded into one session
 *   day stays one bar, as TradingView shows it);
 * - Weeks: Monday-based weeks of the session day; months: its calendar month.
 *
 * A multi-day bucket runs from its first session's open to its last
 * session's close; the nights in between are not in any span, so rows there
 * are dropped before bucketing (`aggregateRth`).
 */
export function rthBuckets(
  tf: RthTimeframe,
  sessions: readonly RthSession[],
): RthBucket[] {
  const out: RthBucket[] = [];
  if (tf.unit === 'm' || tf.unit === 'H') {
    const step = tf.count * (tf.unit === 'm' ? MIN : 60 * MIN);
    for (const s of sessions) {
      for (const [a, b] of s.spans) {
        for (let t = a; t < b; t += step) {
          out.push({ start: t, end: Math.min(t + step, b) });
        }
      }
    }
    return out;
  }
  const keyOf = (day: number) =>
    Math.floor(
      (tf.unit === 'D' ? day : tf.unit === 'W' ? weekOf(day) : monthOf(day)) /
        tf.count,
    );
  let key: number | undefined;
  let cur: { start: number; end: number } | undefined;
  for (const s of sessions) {
    const first = s.spans[0];
    const last = s.spans[s.spans.length - 1];
    if (!first || !last) continue;
    const k = keyOf(s.day);
    if (cur && k === key) {
      cur.end = last[1];
      continue;
    }
    cur = { start: first[0], end: last[1] };
    key = k;
    out.push(cur);
  }
  return out;
}

/** The RTH spans of a list of sessions, flattened and ascending */
export function spansOf(
  sessions: readonly RthSession[],
): ReadonlyArray<readonly [number, number]> {
  return sessions.flatMap((s) => s.spans);
}

interface Bar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number | undefined;
}

/**
 * Ascending base rows → RTH bars. A row counts only when it opens inside a
 * regular span (on the grid, a base row inside a span lies wholly inside it),
 * so nights and pre / after-market add neither price nor volume. Each bar is
 * stamped with its bucket's start, not its first row's (a quiet first 15
 * minutes must not move the bar's time). Buckets without a single row give
 * no bar.
 */
export function aggregateRth<T extends Bar>(
  rows: readonly T[],
  spans: ReadonlyArray<readonly [number, number]>,
  buckets: readonly RthBucket[],
): T[] {
  const out: T[] = [];
  let si = 0;
  let bi = 0;
  let cur: T | undefined;
  let curStart = Number.NaN;
  for (const r of rows) {
    while (
      si < spans.length &&
      (spans[si] as readonly [number, number])[1] <= r.time
    )
      si++;
    const span = spans[si];
    if (!span || r.time < span[0]) continue;
    while (bi < buckets.length && (buckets[bi] as RthBucket).end <= r.time)
      bi++;
    const b = buckets[bi];
    if (!b || r.time < b.start) continue;
    if (cur && curStart === b.start) {
      if (r.high > cur.high) cur.high = r.high;
      if (r.low < cur.low) cur.low = r.low;
      cur.close = r.close;
      cur.volume = (cur.volume ?? 0) + (r.volume ?? 0);
      continue;
    }
    cur = { ...r, time: b.start };
    curStart = b.start;
    out.push(cur);
  }
  return out;
}

/**
 * Calendar span of one bar, roughly (weekends and holidays included): what
 * turns a bar count into a row count for the budget, and a bar count into a
 * span of time for the replay's random start / left fill (#1920)
 */
export function calendarMsPerBar(
  tf: RthTimeframe,
  spec: TradFiSession,
): number {
  switch (tf.unit) {
    case 'm':
    case 'H': {
      const step = tf.count * (tf.unit === 'm' ? MIN : 60 * MIN);
      const minutes = rthMinutesPerDay(spec);
      const perDay = Math.max(1, Math.ceil((minutes * MIN) / step));
      return (DAY * 7) / 5 / perDay;
    }
    case 'D':
      return ((DAY * 7) / 5) * tf.count;
    case 'W':
      return 7 * DAY * tf.count;
    case 'M':
      return 31 * DAY * tf.count;
  }
}

function rthMinutesPerDay(spec: TradFiSession): number {
  const era = spec.regular[spec.regular.length - 1];
  if (!era) return 390;
  let m = 0;
  for (const [a, b] of parseTvHours(era.hours)) m += b - a;
  return m;
}

/** How far back to look for `n` buckets before `end`, with slack */
export function rthLookbackMs(
  tf: RthTimeframe,
  spec: TradFiSession,
  n: number,
): number {
  return Math.ceil(calendarMsPerBar(tf, spec) * (n + 1) * 1.5) + 7 * DAY;
}

export type RthCandleInterval = '1m' | '5m' | '15m';
