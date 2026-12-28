/**
 * Trading sessions of the instruments behind the TradFi perps (#1916, epic
 * #1921, Discussion #1915): the groundwork for TradingView's RTH / ETH
 * switch on the perps chart.
 *
 * The perps themselves trade around the clock (CEX and on-chain alike), so
 * nights, weekends and holidays all have candles. What a session spec gives
 * is the clock of the market each perp follows, exactly as TradingView
 * draws that market: for a stock, NYSE's regular hours (RTH) and its pre- /
 * after-market (ETH); for a commodity or index, its benchmark future's
 * regular session and the whole electronic day. Everything is in the
 * market's own zone and converted per civil day through `Intl`
 * (zones.ts), so daylight saving lands where it should.
 *
 * **Which instruments**: only the ones in the table below, keyed by base.
 * Web's `tradFiSessionOf` (apps/web/src/lib/trading-sessions.ts) is `null`
 * for crypto and for a TradFi underlying we have no spec for (OKX lists 245 stock perps; an unknown one stays a 24 / 7
 * market with no session option rather than borrowing NYSE's hours). The
 * asset class only decides "is this TradFi" (OKX `instCategory`; Bitget's
 * contracts carry none, so the hand table in lib/coin-names fills in) —
 * never which spec: OKX files JP225 under equities.
 *
 * **Where the hours come from**: TradingView's own symbol info, read with
 * `bun apps/web/scripts/probe-tv-sessions.ts` on 2026-12-02. For futures
 * TradingView's ETH is the subsession it calls `regular` (the whole Globex /
 * OSE day) and its RTH is `us_regular` / `jp_regular`; for stocks ETH is
 * `extended` and RTH `regular`. The TradingView symbol each spec follows is
 * in `tv`. Holidays and odd days live in trading-calendars.ts.
 */

import {
  CME_CALENDAR,
  ICE_BRENT_CALENDAR,
  KRX_CALENDAR,
  NYSE_CALENDAR,
  OSE_CALENDAR,
  type TradingCalendar,
} from './trading-calendars';
import {
  DAY_MS,
  isWeekend,
  type Segment,
  type SessionDays,
  sessionsIn,
  type Zone,
} from './zones';

/** Monday = 1 … Friday = 5 (sessions only ever end on a weekday) */
export type Weekday = 1 | 2 | 3 | 4 | 5;

/** A market's usual hours from a date on, in TradingView notation */
export interface SessionHours {
  /** First session day these hours apply to (`YYYY-MM-DD`); absent = always */
  since?: string;
  hours: string;
  /** Hours for one weekday that differ (a Monday opening on Sunday / Friday) */
  weekdays?: Partial<Record<Weekday, string>>;
}

export interface TradFiSession {
  /** Stable id (shared by every base on the same market) */
  id: string;
  /** The TradingView symbol whose sessions this copies */
  tv: string;
  /** IANA zone the hours are written in */
  zone: string;
  /** RTH. Oldest first when hours changed over time */
  regular: readonly SessionHours[];
  /** ETH: the whole trading day, RTH included */
  extended: readonly SessionHours[];
  calendar: TradingCalendar;
  /**
   * The overnight session outside ETH (US stocks' 23 / 5, #1953), for the
   * market's status and the price axis' phase label only: no candle, shade
   * or switch position comes from it. TradingView keeps ETH at 04:00–20:00
   * and files the night apart (its `23h` subsession, `2100-2000`, probed
   * 2026-12-09), so the bars stay as they were. The hours belong to the
   * session day they run into (21:00 the evening before → 04:00); `since`
   * is the first such day
   */
  overnight?: { since: string; hours: string };
  /**
   * A futures market (CME Globex, OSE, ICE): TradingView names its ETH
   * "Electronic trading hours" rather than a stock's "Extended trading
   * hours" (#1919, the session menu)
   */
  futures?: true;
}

// —— The table ——

/**
 * US stocks: NYSE / Nasdaq, regular 09:30–16:00, pre-market from 04:00 and
 * after-hours to 20:00 (New York).
 *
 * 23 / 5 (#1953): Nasdaq, NYSE Arca, Cboe EDGX, MEMX and 24X trade
 * 21:00–04:00 since Sunday 2026-12-06 21:00, so the week runs Sunday 21:00
 * to Friday 20:00 with an hour's pause each weekday at 20:00. Probed on
 * TradingView 2026-12-09 (`NASDAQ:AAPL` `23h`: the first night bar is
 * 12-06 21:00, none at 20:00–21:00 or Friday 20:00 → Sunday 21:00). Its
 * `23h` carries no half-day correction, so a holiday drops the night before
 * it and a half day keeps its night
 */
const US_OVERNIGHT = { since: '2026-12-07', hours: '2100-0400' } as const;

const usEquity = (tv: string): TradFiSession => ({
  id: 'us-equity',
  tv,
  zone: 'America/New_York',
  regular: [{ hours: '0930-1600' }],
  extended: [{ hours: '0400-2000' }],
  overnight: US_OVERNIGHT,
  calendar: NYSE_CALENDAR,
});

/**
 * COMEX / NYMEX on CME Globex: 18:00 the evening before → 17:00 New York
 * (an hour's pause each afternoon, Sunday evening to Friday). TradingView's
 * RTH for every CME future is 09:30–16:15 New York (`us_regular`; CME's own
 * pit hours vary by product, TradingView does not use them).
 */
const cmeFuture = (tv: string): TradFiSession => ({
  id: 'cme-globex',
  tv,
  zone: 'America/New_York',
  regular: [{ hours: '0930-1615' }],
  extended: [{ hours: '1800-1700' }],
  calendar: CME_CALENDAR,
  futures: true,
});

/**
 * ICE Brent: 20:00 the evening before → 18:00 New York, Monday from Sunday
 * 18:00 (see the calendar for why New York and not London). This is ETH:
 * the perp tracks ICE, so the day it shades closed is ICE's.
 *
 * TradingView gives ICE's own symbol one session and no RTH. Its RTH here
 * (#1948) is NYMEX Brent's (`NYMEX:BB1!` / `NYMEX:BZ1!`, `us_regular`
 * 09:30–16:15 New York, probed 2026-12-03): the US day session that WTI
 * (CL) uses, so the two crudes switch to the same hours. ICE's calendar
 * still decides the days (ICE_BRENT_CALENDAR's RTH half days)
 */
const ICE_BRENT_HOURS: readonly SessionHours[] = [
  { hours: '2000-1800', weekdays: { 1: '1800-1800' } },
];
const ICE_BRENT_RTH: readonly SessionHours[] = [{ hours: '0930-1615' }];

/**
 * Nikkei 225: the Osaka future TradingView files as the index's main
 * contract. RTH is the day session 08:45–15:45; ETH adds the night session
 * 17:00 → 06:00, Monday's opening on Friday evening.
 */
const OSE_NIKKEI: TradFiSession = {
  id: 'ose-nikkei',
  tv: 'OSE:NK2251!',
  zone: 'Asia/Tokyo',
  regular: [{ hours: '0845-1546' }],
  extended: [
    {
      hours: '1700F-0601U0845-1546',
      weekdays: { 1: '1700F3-0601F2U0845-1546' },
    },
  ],
  calendar: OSE_CALENDAR,
  futures: true,
};

/**
 * SK hynix on KRX: 09:00–15:30 (TradingView 15:35, the closing auction's
 * print). Korea's after-market to 20:00 started 2026-09-14; before that the
 * extended day was the regular one.
 */
const KRX_EQUITY: TradFiSession = {
  id: 'krx-equity',
  tv: 'KRX:000660',
  zone: 'Asia/Seoul',
  regular: [{ hours: '0900-1535' }],
  extended: [
    { hours: '0900-1535' },
    { since: '2026-09-14', hours: '0900-2000' },
  ],
  calendar: KRX_CALENDAR,
};

/**
 * The US-listed stocks and ETFs among web lib/coin-names' TradFi bases (the
 * rest are commodities, an index and SKHYNIX, which trades in Seoul), each
 * with the TradingView symbol of its listing. Every one has NYSE's hours
 * there (regular 09:30–16:00, extended 04:00–20:00; the ETFs, CRCL and
 * ANT probed 2026-12-03, #1948; SKHY 2026-12-09), so the listing only names
 * the source. Bitget's ANT is Anthropic (`NASDAQ:ANT`): its contract still
 * carries no ISIN, a leftover of its pre-IPO launch, so go by TradingView,
 * not by that.
 *
 * SKHY and SKHYNIX are both SK hynix and both listed on OKX and Bitget, but
 * not the same market: SKHY is the Nasdaq ADR (`NASDAQ:SKHY`, Bitget
 * "SK Hynix(ADR)", `marketRegion` US) on New York hours, SKHYNIX the Seoul
 * share (`KRX:000660`, Bitget `marketRegion` KR, ISIN KR7000660001) on
 * KRX's. Go by the base: the two perps follow different clocks
 */
const US_EQUITY_TV: Readonly<Record<string, string>> = {
  AAPL: 'NASDAQ:AAPL',
  AMD: 'NASDAQ:AMD',
  AMZN: 'NASDAQ:AMZN',
  ANT: 'NASDAQ:ANT',
  COIN: 'NASDAQ:COIN',
  CRCL: 'NYSE:CRCL',
  GOOGL: 'NASDAQ:GOOGL',
  META: 'NASDAQ:META',
  MSFT: 'NASDAQ:MSFT',
  MSTR: 'NASDAQ:MSTR',
  MU: 'NASDAQ:MU',
  NVDA: 'NASDAQ:NVDA',
  QQQ: 'NASDAQ:QQQ',
  SKHY: 'NASDAQ:SKHY',
  SNDK: 'NASDAQ:SNDK',
  SOXL: 'AMEX:SOXL',
  SOXS: 'AMEX:SOXS',
  SQQQ: 'NASDAQ:SQQQ',
  TQQQ: 'NASDAQ:TQQQ',
  TSLA: 'NASDAQ:TSLA',
};

export const US_EQUITY_BASES: readonly string[] = Object.keys(US_EQUITY_TV);

const SESSIONS: Readonly<Record<string, TradFiSession>> = {
  ...Object.fromEntries(
    Object.entries(US_EQUITY_TV).map(([b, tv]) => [b, usEquity(tv)]),
  ),
  // Precious metals and copper: their COMEX / NYMEX futures
  XAU: cmeFuture('COMEX:GC1!'),
  XAG: cmeFuture('COMEX:SI1!'),
  XPT: cmeFuture('NYMEX:PL1!'),
  XPD: cmeFuture('NYMEX:PA1!'),
  XCU: cmeFuture('COMEX:HG1!'),
  // Energy
  CL: cmeFuture('NYMEX:CL1!'),
  NG: cmeFuture('NYMEX:NG1!'),
  BZ: {
    id: 'ice-brent',
    tv: 'ICEEUR:BRN1!',
    zone: 'America/New_York',
    regular: ICE_BRENT_RTH,
    extended: ICE_BRENT_HOURS,
    calendar: ICE_BRENT_CALENDAR,
    futures: true,
  },
  JP225: OSE_NIKKEI,
  SKHYNIX: KRX_EQUITY,
};

// NYSE's hours for the session-breaks study, which draws "US" without any
// particular stock
export const NYSE_SESSION: TradFiSession = usEquity('NASDAQ:AAPL');

/** Bases with a session spec (for the table's own checks) */
export const SESSION_BASES = Object.keys(SESSIONS);

/**
 * The session spec of an underlying by its base, or `null` = not in the
 * table. **Not** a TradFi check: the host decides "is this TradFi" first
 * (web's `tradFiSessionOf` reads the exchange's asset class, the api's
 * RTH daily route the instrument list's), since a crypto token could some
 * day share a base with a stock.
 */
export function sessionSpecOfBase(base: string): TradFiSession | null {
  return SESSIONS[base.toUpperCase()] ?? null;
}

/** Every spec in the table, by id (the api validates ids against it) */
export function sessionSpecById(id: string): TradFiSession | null {
  for (const s of Object.values(SESSIONS)) if (s.id === id) return s;
  return null;
}

/**
 * BTC and ETH (#1950): crypto, but each has a US spot ETF (`NASDAQ:IBIT`,
 * `NASDAQ:ETHA`, both with NYSE's hours, probed 2026-12-03), and the user
 * wants BTC / ETH seen over US market hours. The perp still follows 24 / 7
 * spot: the ETF only lends its clock, and the chart opens on NONE (24 / 7)
 * like every other base with a session option. Kept apart from the TradFi
 * table on purpose: that one's bases equal web's TradFi names (a test holds
 * them equal), and BTC is not TradFi anywhere else in the app (quantity
 * units, asset badges)
 */
const CRYPTO_ETF_TV: Readonly<Record<string, string>> = {
  BTC: 'NASDAQ:IBIT',
  ETH: 'NASDAQ:ETHA',
};

const CRYPTO_ETF_SESSIONS: Readonly<Record<string, TradFiSession>> =
  Object.fromEntries(
    Object.entries(CRYPTO_ETF_TV).map(([b, tv]) => [b, usEquity(tv)]),
  );

/** Crypto bases that borrow a US ETF's hours (#1950) */
export const CRYPTO_ETF_BASES: readonly string[] = Object.keys(CRYPTO_ETF_TV);

/**
 * The hours a crypto perp borrows from its US spot ETF (#1950), or `null`.
 * For crypto only: a TradFi underlying goes by `sessionSpecOfBase`
 */
export function etfSessionSpecOfBase(base: string): TradFiSession | null {
  return CRYPTO_ETF_SESSIONS[base.toUpperCase()] ?? null;
}

/**
 * Whether RTH differs from ETH. TradingView offers no switch for a market
 * with one session (ICE Brent).
 */
export function hasDistinctRth(spec: TradFiSession): boolean {
  return spec.regular !== spec.extended;
}

// —— Hours of a session day ——

const segmentCache = new Map<string, readonly Segment[]>();
const SPAN = /^(\d{2})(\d{2})(F(\d*))?-(\d{2})(\d{2})(F(\d*))?$/;

/**
 * TradingView session notation → minutes after the session day's local
 * midnight, oldest first, end exclusive (negative = days before; notation in
 * trading-calendars.ts). Throws on anything else: the strings are static
 * data and the table's test parses every one.
 */
export function parseTvHours(hours: string): readonly Segment[] {
  const hit = segmentCache.get(hours);
  if (hit) return hit;
  const out: Segment[] = [];
  for (const part of hours.split(/[U,]/)) {
    const m = SPAN.exec(part);
    if (!m) throw new Error(`bad session hours "${hours}"`);
    const [, h1, m1, f1, n1, h2, m2, f2, n2] = m;
    const back = (f: string | undefined, n: string | undefined) =>
      f ? Number(n || 1) * 1440 : 0;
    let start = Number(h1) * 60 + Number(m1) - back(f1, n1);
    const end = Number(h2) * 60 + Number(m2) - back(f2, n2);
    // Wrapping with no day marks: it opened the evening before
    if (!f1 && !f2 && end <= start) start -= 1440;
    if (end <= start) throw new Error(`bad session hours "${hours}"`);
    out.push([start, end]);
  }
  out.sort((a, b) => a[0] - b[0]);
  segmentCache.set(hours, out);
  return out;
}

/** Days since 1970-01-01 → `YYYY-MM-DD` */
export function dayKeyOf(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

const holidaySets = new WeakMap<TradingCalendar, ReadonlySet<string>>();
function holidaysOf(cal: TradingCalendar): ReadonlySet<string> {
  let s = holidaySets.get(cal);
  if (!s) {
    s = new Set(cal.holidays);
    holidaySets.set(cal, s);
  }
  return s;
}

/** Whether the calendar knows this day (holidays outside it are unknown) */
export function calendarCovers(cal: TradingCalendar, day: number): boolean {
  const key = dayKeyOf(day);
  return key >= cal.from && key <= `${cal.through}-12-31`;
}

export type SessionKind = 'regular' | 'extended' | 'overnight';

/**
 * The spans (minutes, see `parseTvHours`) of the session that ends on civil
 * day `day` in the spec's zone; `null` = no session that day (weekend,
 * holiday, or a day the calendar gives no hours for this kind).
 */
export function segmentsOn(
  spec: TradFiSession,
  kind: SessionKind,
  day: number,
): readonly Segment[] | null {
  if (isWeekend(day)) return null;
  if (kind === 'overnight') {
    const night = spec.overnight;
    if (!night || dayKeyOf(day) < night.since) return null;
    return holidaysOf(spec.calendar).has(dayKeyOf(day))
      ? null
      : parseTvHours(night.hours);
  }
  const cal = spec.calendar;
  // A day the calendar lists is known, whatever its coverage says
  // (#1938 review): `through` marks how far the *unlisted* days are known
  // to be ordinary, not a cut-off for the listed ones. ICE Brent's table
  // was complete through 2026 and already named 2027-01-01 (TradingView
  // publishes the first holiday of a year early); dropping it opened a
  // full New Year's Day session the exchange won't hold. Days past
  // `through` that aren't listed still fall back to weekends-only
  const key = dayKeyOf(day);
  if (holidaysOf(cal).has(key)) return null;
  const odd = cal[kind][key];
  if (odd === null) return null;
  if (odd) return parseTvHours(odd);
  return parseTvHours(hoursOn(spec[kind], day));
}

function hoursOn(eras: readonly SessionHours[], day: number): string {
  const key = dayKeyOf(day);
  let era = eras[0] as SessionHours;
  for (const e of eras) {
    if (!e.since || e.since <= key) era = e;
  }
  const wd = ((((day + 4) % 7) + 7) % 7) as Weekday;
  return era.weekdays?.[wd] ?? era.hours;
}

/**
 * How many days before its session day a session may open: the furthest
 * `F` in the spec's hours or its calendar (OSE's holiday weeks reach six).
 */
function lookbackDays(spec: TradFiSession): number {
  let min = 0;
  for (const s of allHours(spec)) {
    for (const [a] of parseTvHours(s)) min = Math.min(min, a);
  }
  return Math.ceil(-min / 1440);
}

/** Every hours string a spec can use: its usual hours and its odd days */
export function allHours(spec: TradFiSession): string[] {
  const eras = [...spec.regular, ...spec.extended];
  return [
    ...eras.map((e) => e.hours),
    ...(spec.overnight ? [spec.overnight.hours] : []),
    ...eras.flatMap((e) => Object.values(e.weekdays ?? {})),
    ...Object.values(spec.calendar.regular),
    ...Object.values(spec.calendar.extended),
  ].filter((h) => h !== null);
}

const lookbacks = new WeakMap<TradFiSession, number>();

/** `sessionsIn`'s per-day hours for one session of a spec */
export function sessionDays(
  spec: TradFiSession,
  kind: SessionKind,
): SessionDays {
  let lb = lookbacks.get(spec);
  if (lb === undefined) {
    lb = lookbackDays(spec);
    lookbacks.set(spec, lb);
  }
  return { segmentsOf: (day) => segmentsOn(spec, kind, day), lookbackDays: lb };
}

// —— Windows ——

/** A span of time, [start, end) in ms */
export type Window = readonly [start: number, end: number];

function windows(
  spec: TradFiSession,
  kind: SessionKind,
  from: number,
  to: number,
): Window[] {
  if (!(to > from)) return [];
  const zone: Zone = { kind: 'iana', name: spec.zone };
  const spans: Array<[number, number]> = [];
  for (const s of sessionsIn(
    zone,
    [],
    true,
    from,
    to,
    sessionDays(spec, kind),
  )) {
    for (const [a, b] of s.spans) {
      const lo = Math.max(a, from);
      const hi = Math.min(b, to);
      if (hi > lo) spans.push([lo, hi]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  // Spans that touch or overlap are one window (CME's evening open after a
  // holiday half day can meet the next session)
  const out: Array<[number, number]> = [];
  for (const sp of spans) {
    const last = out[out.length - 1];
    if (last && sp[0] <= last[1]) last[1] = Math.max(last[1], sp[1]);
    else out.push([sp[0], sp[1]]);
  }
  return out;
}

/** Regular-session windows overlapping [from, to), clipped to it */
export function rthWindows(
  spec: TradFiSession,
  from: number,
  to: number,
): Window[] {
  return windows(spec, 'regular', from, to);
}

/** Extended-session (whole trading day) windows within [from, to) */
export function ethWindows(
  spec: TradFiSession,
  from: number,
  to: number,
): Window[] {
  return windows(spec, 'extended', from, to);
}

/**
 * Overnight-session windows within [from, to) (#1953): none for a spec
 * without one
 */
export function overnightWindows(
  spec: TradFiSession,
  from: number,
  to: number,
): Window[] {
  return spec.overnight ? windows(spec, 'overnight', from, to) : [];
}

/**
 * The rest of [from, to): nights, the daily pause, weekends and holidays —
 * when the perp trades but its market does not
 */
export function offHours(
  spec: TradFiSession,
  from: number,
  to: number,
): Window[] {
  const out: Window[] = [];
  let at = from;
  for (const [a, b] of ethWindows(spec, from, to)) {
    if (a > at) out.push([at, a]);
    at = b;
  }
  if (to > at) out.push([at, to]);
  return out;
}

export type SessionPhase = 'regular' | 'extended' | 'overnight' | 'closed';

/**
 * Which session instant `t` is in: `extended` = pre- / after-market (ETH
 * without RTH), `overnight` = the night outside ETH (US stocks' 23 / 5)
 */
export function sessionPhaseAt(spec: TradFiSession, t: number): SessionPhase {
  if (rthWindows(spec, t, t + 1).length > 0) return 'regular';
  if (ethWindows(spec, t, t + 1).length > 0) return 'extended';
  if (overnightWindows(spec, t, t + 1).length > 0) return 'overnight';
  return 'closed';
}

/** First instant the calendar no longer knows (end of its `through` year) */
export function calendarEnd(cal: TradingCalendar): number {
  return Date.UTC(cal.through + 1, 0, 1);
}
