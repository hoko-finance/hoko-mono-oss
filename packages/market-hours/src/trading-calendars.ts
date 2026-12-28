/**
 * Exchange calendars for the TradFi perps' trading sessions (#1916): which
 * days an exchange is shut, and the days it keeps other hours (an early
 * close, or a futures market folding a holiday's trading into the next
 * session day). Consumed by trading-sessions.ts.
 *
 * **Hours are written in TradingView's session notation**, because every
 * non-NYSE entry here is transcribed from TradingView's own symbol info
 * (`resolve_symbol` → `subsessions[].session-correction`, printed by
 * `bun apps/web/scripts/probe-tv-sessions.ts`), and copying it verbatim is
 * what keeps a session bar's edges where TradingView draws them:
 * - `HHMM-HHMM`, minutes in the exchange's zone, end exclusive; `U` or `,`
 *   joins spans of one session day.
 * - A session belongs to the day it **ends** on: an end at or before the
 *   start opens the evening before (`1800-1700` = 18:00 yesterday → 17:00).
 * - `F` / `Fn` = that time n days before the session day (`1700F3-0601F2`
 *   on a Monday = Friday 17:00 → Saturday 06:01).
 * Odd-looking ends (`1546`, `0601`, `1535`) are TradingView's: one minute
 * past the bell so the closing-auction print gets a bar.
 *
 * **Coverage**: a calendar knows the days from `from` through the end of
 * year `through`. Outside that span only weekends are closed (holidays
 * unknown, normal hours) — except the days a calendar does list there
 * (TradingView names a year's first holiday early, as it did ICE Brent's
 * 2027-01-01): a listed holiday or odd hours always apply
 * (#1938 review) — the same degrading the session-breaks study had
 * before any calendar existed. `trading-sessions.test.ts` turns red a year
 * before the NYSE table runs out (the US-equity perps are the ones the
 * RTH / ETH switch is for); the futures calendars only warn, since their
 * exchanges publish a year ahead at most and TradingView fills them in
 * later still.
 *
 * Updating: rerun the probe (it prints each symbol's holidays and
 * corrections), copy the dates from the first uncovered year on, bump
 * `through`. NYSE: from https://www.nyse.com/markets/hours-calendars, which
 * lists three years ahead.
 */

/**
 * `YYYY-MM-DD` → hours in TradingView notation; `null` = this session is not
 * held that day though the other one is (ICE Brent stopping before its RTH
 * would open, #2587). A day with neither goes in `holidays`
 */
export type DayHours = Readonly<Record<string, string | null>>;

export interface TradingCalendar {
  id: string;
  /** Where the dates come from */
  source: string;
  /** First day the calendar knows (`YYYY-MM-DD`) */
  from: string;
  /** Last year it knows, inclusive */
  through: number;
  /** Whole days with no session (`YYYY-MM-DD`) */
  holidays: readonly string[];
  /** Regular-session hours that differ from the usual on that day */
  regular: DayHours;
  /** Extended-session hours that differ from the usual on that day */
  extended: DayHours;
}

/** Same hours on every listed day */
function sameHours(hours: string, days: readonly string[]): DayHours {
  return Object.fromEntries(days.map((d) => [d, hours]));
}

// —— NYSE ——

/**
 * NYSE (and Nasdaq, which keeps the same holidays): regular 09:30–16:00,
 * extended 04:00–20:00 New York. Half days close the regular session at
 * 13:00 and the late session at 17:00 (NYSE's footnote: "late trading
 * sessions close at 5:00 p.m."; TradingView's AAPL extended is 0400-1700 on
 * those days).
 *
 * 2026–2028 from nyse.com (read 2026-12-02); 2024–2025 from TradingView's
 * NASDAQ:AAPL, including 2025-01-09 (closed for President Carter's national
 * day of mourning). TradingView also marks 2027-12-23 as a half day; NYSE
 * does not list one (Christmas 2027 is observed Friday the 24th), so it is
 * not here. 2028-01-01 is a Saturday and, per NYSE, not observed.
 */
const NYSE_HALF_DAYS = [
  '2024-07-03',
  '2024-11-29',
  '2024-12-24',
  '2025-07-03',
  '2025-11-28',
  '2025-12-24',
  '2026-11-27',
  '2026-12-24',
  '2027-11-26',
  '2028-07-03',
  '2028-11-24',
];

export const NYSE_CALENDAR: TradingCalendar = {
  id: 'nyse',
  source: 'https://www.nyse.com/markets/hours-calendars',
  from: '2024-01-01',
  through: 2028,
  holidays: [
    '2024-01-01',
    '2024-01-15',
    '2024-02-19',
    '2024-03-29',
    '2024-05-27',
    '2024-06-19',
    '2024-07-04',
    '2024-09-02',
    '2024-11-28',
    '2024-12-25',
    '2025-01-01',
    '2025-01-09',
    '2025-01-20',
    '2025-02-17',
    '2025-04-18',
    '2025-05-26',
    '2025-06-19',
    '2025-07-04',
    '2025-09-01',
    '2025-11-27',
    '2025-12-25',
    '2026-01-01',
    '2026-01-19',
    '2026-02-16',
    '2026-04-03',
    '2026-05-25',
    '2026-06-19',
    '2026-07-03',
    '2026-09-07',
    '2026-11-26',
    '2026-12-25',
    '2027-01-01',
    '2027-01-18',
    '2027-02-15',
    '2027-03-26',
    '2027-05-31',
    '2027-06-18',
    '2027-07-05',
    '2027-09-06',
    '2027-11-25',
    '2027-12-24',
    '2028-01-17',
    '2028-02-21',
    '2028-04-14',
    '2028-05-29',
    '2028-06-19',
    '2028-07-04',
    '2028-09-04',
    '2028-11-23',
    '2028-12-25',
  ],
  regular: sameHours('0930-1300', NYSE_HALF_DAYS),
  extended: sameHours('0400-1700', NYSE_HALF_DAYS),
};

// —— CME Globex: COMEX metals and NYMEX energy ——

/**
 * One calendar for gold, silver, platinum, palladium, copper, WTI and natural
 * gas: TradingView gives the same holidays and the same corrections for
 * COMEX:GC1! / SI1! / HG1! and NYMEX:PL1! / PA1! / CL1! / NG1!.
 *
 * A US holiday on a weekday removes that session day, but Globex still
 * trades its morning: the session after it opens two days back and pauses
 * at 14:30 (`1800F2-1430F1,1800-1700` on the Tuesday after a Monday
 * holiday). 2027's half sessions were read 2026-12-28 (#2587). 2027 has no
 * Christmas Eve half day: the 24th is a Friday and the holiday itself.
 */
export const CME_CALENDAR: TradingCalendar = {
  id: 'cme',
  source:
    'TradingView COMEX:GC1! session_holidays / subsessions (bun apps/web/scripts/probe-tv-sessions.ts)',
  from: '2025-01-01',
  through: 2027,
  holidays: [
    '2025-01-01',
    '2025-01-20',
    '2025-02-17',
    '2025-04-18',
    '2025-05-26',
    '2025-06-19',
    '2025-07-04',
    '2025-09-01',
    '2025-11-27',
    '2025-12-25',
    '2026-01-01',
    '2026-01-19',
    '2026-02-16',
    '2026-04-03',
    '2026-05-25',
    '2026-06-19',
    '2026-07-03',
    '2026-09-07',
    '2026-11-26',
    '2026-12-25',
    '2027-01-01',
    '2027-01-18',
    '2027-02-15',
    '2027-03-26',
    '2027-05-31',
    '2027-06-18',
    '2027-07-05',
    '2027-09-06',
    '2027-11-25',
    '2027-12-24',
  ],
  // `us_regular`
  regular: {
    ...sameHours('0930-1445', ['2025-11-28', '2026-11-27', '2027-11-26']),
    ...sameHours('0930-1345', ['2025-12-24', '2026-12-24']),
  },
  // `regular` (TradingView's name for the whole Globex day)
  extended: {
    ...sameHours('1800-1345', ['2025-12-24', '2026-12-24']),
    ...sameHours('1800F2-1430F1,1800-1445', [
      '2025-11-28',
      '2026-11-27',
      '2027-11-26',
    ]),
    ...sameHours('1800F2-1430F1,1800-1700', [
      '2025-01-21',
      '2025-02-18',
      '2025-05-27',
      '2025-06-20',
      '2025-09-02',
      '2026-01-20',
      '2026-02-17',
      '2026-05-26',
      '2026-09-08',
      '2027-01-19',
      '2027-02-16',
      '2027-06-01',
      '2027-07-06',
      '2027-09-07',
    ]),
    ...sameHours('1800F4-1300F3,1800-1700', [
      '2025-07-07',
      '2026-06-22',
      '2026-07-06',
      '2027-06-21',
    ]),
  },
};

// —— ICE Futures Europe: Brent ——

/**
 * ICE Brent (TradingView ICEEUR:BRN1!), written in New York time: ICE keeps
 * Brent's day pinned to New York (20:00 the evening before → 18:00), which
 * TradingView writes in London time with a switch for each week the two
 * zones change clocks apart. In New York time it is one rule. The half days
 * below are TradingView's London hours shifted by five hours (both zones are
 * on standard time in late November / December and on summer time in May –
 * September, so the gap is five hours on every one of them).
 *
 * 2027's closed days and early closes (#2587) match ICE's own schedule
 * (https://www.ice.com/publicdocs/Trading_Schedule.pdf, December 2026
 * edition, which prints New York times too). 2027's winter half days open at
 * 01:00 London like any other day, where TradingView had 00:00 in 2025 and
 * 2026: hence 20:00, not 19:00, here. 2027-12-24 is a US holiday (Christmas
 * observed) on which ICE trades only to 13:00 London, 08:00 New York.
 */
const ICE_BRENT_HALF_DAYS: DayHours = {
  ...sameHours('1900-1330', ['2025-11-27', '2026-11-26']),
  ...sameHours('1900-1400', ['2025-12-24', '2026-12-24']),
  ...sameHours('1900-1500', [
    '2025-11-28',
    '2025-12-31',
    '2026-11-27',
    '2026-12-31',
  ]),
  ...sameHours('2000-1330', [
    '2025-06-19',
    '2025-07-04',
    '2026-06-19',
    '2026-07-03',
    '2027-06-18',
    '2027-11-25',
  ]),
  ...sameHours('2000-1500', ['2027-11-26', '2027-12-31']),
  '2027-12-24': '2000-0800',
  // Mondays, which open on Sunday at 18:00
  ...sameHours('1800-1330', [
    '2025-05-26',
    '2025-09-01',
    '2026-05-25',
    '2026-09-07',
    '2027-05-31',
    '2027-07-05',
    '2027-09-06',
  ]),
};

/**
 * RTH on ICE's half days (#1948). Brent's RTH is borrowed from NYMEX Brent
 * (09:30–16:15 New York, see trading-sessions.ts), but the perp follows ICE,
 * and on these days ICE stops early: RTH ends where ICE's day does. Derived
 * from the half days above, not from NYMEX's own list (NYMEX closes on US
 * holidays such as Juneteenth, ICE only shortens them). On 2027-12-24 ICE
 * stops at 08:00, before RTH would open: no RTH that day
 */
const ICE_BRENT_RTH_HALF_DAYS: DayHours = {
  ...sameHours('0930-1330', [
    '2025-05-26',
    '2025-06-19',
    '2025-07-04',
    '2025-09-01',
    '2025-11-27',
    '2026-05-25',
    '2026-06-19',
    '2026-07-03',
    '2026-09-07',
    '2026-11-26',
    '2027-05-31',
    '2027-06-18',
    '2027-07-05',
    '2027-09-06',
    '2027-11-25',
  ]),
  ...sameHours('0930-1400', ['2025-12-24', '2026-12-24']),
  ...sameHours('0930-1500', [
    '2025-11-28',
    '2025-12-31',
    '2026-11-27',
    '2026-12-31',
    '2027-11-26',
    '2027-12-31',
  ]),
  '2027-12-24': null,
};

export const ICE_BRENT_CALENDAR: TradingCalendar = {
  id: 'ice-brent',
  source:
    'TradingView ICEEUR:BRN1! session_holidays / subsessions (bun apps/web/scripts/probe-tv-sessions.ts)',
  from: '2025-01-01',
  through: 2027,
  holidays: [
    '2025-01-01',
    '2025-04-18',
    '2025-12-25',
    '2026-01-01',
    '2026-04-03',
    '2026-12-25',
    '2027-01-01',
    '2027-03-26',
  ],
  regular: ICE_BRENT_RTH_HALF_DAYS,
  extended: ICE_BRENT_HALF_DAYS,
};

// —— Osaka Exchange: Nikkei 225 futures ——

/**
 * OSE Nikkei 225 futures (TradingView OSE:NK2251!). On a Japanese holiday
 * OSE holds "holiday trading": TradingView drops the holiday as a session
 * day and folds its day and night sessions into the next one, so those days
 * list several spans reaching back (`0845F-1546F` = the holiday's day
 * session). Night session 17:00 → 06:00, day session 08:45 → 15:45 since
 * 2024-11-05.
 */
export const OSE_CALENDAR: TradingCalendar = {
  id: 'ose',
  source:
    'TradingView OSE:NK2251! session_holidays / subsessions (bun apps/web/scripts/probe-tv-sessions.ts)',
  from: '2025-01-01',
  through: 2027,
  holidays: [
    '2025-01-01',
    '2025-01-02',
    '2025-01-03',
    '2025-01-13',
    '2025-02-11',
    '2025-02-24',
    '2025-03-20',
    '2025-04-29',
    '2025-05-05',
    '2025-05-06',
    '2025-07-21',
    '2025-08-11',
    '2025-09-15',
    '2025-09-23',
    '2025-10-13',
    '2025-11-03',
    '2025-11-24',
    '2025-12-31',
    '2026-01-01',
    '2026-01-02',
    '2026-01-12',
    '2026-02-11',
    '2026-02-23',
    '2026-03-20',
    '2026-04-29',
    '2026-05-04',
    '2026-05-05',
    '2026-05-06',
    '2026-07-20',
    '2026-08-11',
    '2026-09-21',
    '2026-09-22',
    '2026-09-23',
    '2026-10-12',
    '2026-11-03',
    '2026-11-23',
    '2026-12-31',
    '2027-01-01',
    '2027-01-11',
    '2027-02-11',
    '2027-02-23',
    '2027-03-22',
    '2027-04-29',
    '2027-05-03',
    '2027-05-04',
    '2027-05-05',
    '2027-07-19',
    '2027-08-11',
    '2027-09-20',
    '2027-09-23',
    '2027-10-11',
    '2027-11-03',
    '2027-11-23',
    '2027-12-31',
  ],
  // `jp_regular` (the day session)
  regular: {
    ...sameHours('0845F-1546FU0845-1546', [
      '2025-02-12',
      '2025-02-25',
      '2025-03-21',
      '2025-04-30',
      '2025-07-22',
      '2025-08-12',
      '2025-09-24',
      '2025-10-14',
      '2025-11-04',
      '2025-11-25',
      '2026-01-13',
      '2026-02-12',
      '2026-02-24',
      '2026-04-30',
      '2026-07-21',
      '2026-08-12',
      '2026-10-13',
      '2026-11-04',
      '2027-01-12',
      '2027-02-12',
      '2027-02-24',
      '2027-03-23',
      '2027-04-30',
      '2027-07-20',
      '2027-08-12',
      '2027-09-24',
      '2027-11-04',
      '2027-11-24',
    ]),
    '2025-05-07': '0845F2-1546F2U0845F-1546FU0845-1546',
    ...sameHours('0845F3-1546F3U0845-1546', ['2025-01-06', '2026-03-23']),
    ...sameHours('0845F3-1546F3U0845F2-1546F2U0845F-1546FU0845-1546', [
      '2026-05-07',
      '2026-09-24',
      '2027-05-06',
    ]),
  },
  // `regular` (night + day). 2025-01-06 is the union of `jp_regular` and
  // `jp_after_hours`: TradingView's own string for it carries an auction
  // marker this notation leaves out
  extended: {
    '2025-01-06': '0845F3-1546F3U1700F3-0601F2U0845-1546',
    ...sameHours('1700F2-0601FU0845F-1546FU1700F-0601U0845-1546', [
      '2025-02-12',
      '2025-03-21',
      '2025-04-30',
      '2025-09-24',
      '2026-02-12',
      '2026-04-30',
      '2026-08-12',
      '2026-11-04',
      '2027-02-12',
      '2027-02-24',
      '2027-04-30',
      '2027-08-12',
      '2027-09-24',
      '2027-11-04',
      '2027-11-24',
    ]),
    ...sameHours('1700F4-0601F3U0845-1546', [
      '2025-01-14',
      '2025-09-16',
      '2026-11-24',
      '2027-09-21',
      '2027-10-12',
    ]),
    ...sameHours('1700F4-0601F3U0845F-1546FU1700F-0601U0845-1546', [
      '2025-02-25',
      '2025-07-22',
      '2025-08-12',
      '2025-10-14',
      '2025-11-04',
      '2025-11-25',
      '2026-01-13',
      '2026-02-24',
      '2026-07-21',
      '2026-10-13',
      '2027-01-12',
      '2027-03-23',
      '2027-07-20',
    ]),
    '2026-03-23': '1700F4-0601F3U0845F3-1546F3U1700F3-0601F2U0845-1546',
    '2025-05-07':
      '1700F5-0601F4U0845F2-1546F2U1700F2-0601FU0845F-1546FU1700F-0601U0845-1546',
    '2026-01-05': '1700F6-0601F5U0845-1546',
    '2027-01-04': '1700F5-0601F4U0845-1546',
    ...sameHours(
      '1700F6-0601F5U0845F3-1546F3U1700F3-0601F2U0845F2-1546F2U1700F2-0601FU0845F-1546FU1700F-0601U0845-1546',
      ['2026-05-07', '2026-09-24', '2027-05-06'],
    ),
  },
};

// —— Korea Exchange ——

/**
 * KRX (TradingView KRX:000660, SK hynix). The college entrance exam day
 * (2025-11-13, 2026-11-19) shifts the day an hour later; TradingView keeps
 * the 09:00 start and moves the close. 2027 read 2026-12-28.
 */
export const KRX_CALENDAR: TradingCalendar = {
  id: 'krx',
  source:
    'TradingView KRX:000660 session_holidays / subsessions (bun apps/web/scripts/probe-tv-sessions.ts)',
  from: '2025-01-01',
  through: 2027,
  holidays: [
    '2025-01-01',
    '2025-01-27',
    '2025-01-28',
    '2025-01-29',
    '2025-01-30',
    '2025-03-03',
    '2025-05-01',
    '2025-05-05',
    '2025-05-06',
    '2025-06-03',
    '2025-06-06',
    '2025-08-15',
    '2025-10-03',
    '2025-10-06',
    '2025-10-07',
    '2025-10-08',
    '2025-10-09',
    '2025-12-25',
    '2025-12-31',
    '2026-01-01',
    '2026-02-16',
    '2026-02-17',
    '2026-02-18',
    '2026-03-02',
    '2026-05-01',
    '2026-05-05',
    '2026-05-25',
    '2026-06-03',
    '2026-07-17',
    '2026-08-17',
    '2026-09-24',
    '2026-09-25',
    '2026-10-05',
    '2026-10-09',
    '2026-12-25',
    '2026-12-31',
    '2027-01-01',
    '2027-02-08',
    '2027-02-09',
    '2027-03-01',
    '2027-05-03',
    '2027-05-05',
    '2027-05-13',
    '2027-07-19',
    '2027-08-16',
    '2027-09-14',
    '2027-09-15',
    '2027-09-16',
    '2027-10-04',
    '2027-10-11',
    '2027-12-27',
    '2027-12-31',
  ],
  regular: {
    '2025-11-13': '0900-1700',
    '2026-11-19': '0900-1635',
    '2027-11-18': '0900-1635',
  },
  extended: { '2025-11-13': '0900-1700' },
};

// —— Stock markets of the market clock (market-clock.ts) ——

/**
 * Read 2026-12-28 with the probe above (TSE:7203, SSE:600519, HKEX:700,
 * LSE:SHEL). 2027 agrees with the exchanges' own lists for Shanghai (notice
 * of 2026-12-23) and Hong Kong; for Tokyo and London it was not compared,
 * their sites refuse automated reads. An exchange may still add a day (a
 * mourning day, an election in Korea).
 */

/** KRX by its bells; the exam day runs an hour late, after-market included */
export const KRX_CLOCK_CALENDAR: TradingCalendar = {
  ...KRX_CALENDAR,
  id: 'krx-clock',
  regular: sameHours('1000-1630', ['2026-11-19', '2027-11-18']),
  extended: sameHours('1000-1630,1700-2000', ['2026-11-19', '2027-11-18']),
};

export const TSE_CALENDAR: TradingCalendar = {
  id: 'tse',
  source: 'TradingView TSE:7203 session_holidays',
  from: '2026-01-01',
  through: 2027,
  holidays: [
    '2026-01-01',
    '2026-01-02',
    '2026-01-12',
    '2026-02-11',
    '2026-02-23',
    '2026-03-20',
    '2026-04-29',
    '2026-05-04',
    '2026-05-05',
    '2026-05-06',
    '2026-07-20',
    '2026-08-11',
    '2026-09-21',
    '2026-09-22',
    '2026-09-23',
    '2026-10-12',
    '2026-11-03',
    '2026-11-23',
    '2026-12-31',
    '2027-01-01',
    '2027-01-11',
    '2027-02-11',
    '2027-02-23',
    '2027-03-22',
    '2027-04-29',
    '2027-05-03',
    '2027-05-04',
    '2027-05-05',
    '2027-07-19',
    '2027-08-11',
    '2027-09-20',
    '2027-09-23',
    '2027-10-11',
    '2027-11-03',
    '2027-11-23',
    '2027-12-31',
  ],
  regular: {},
  extended: {},
};

export const SSE_CALENDAR: TradingCalendar = {
  id: 'sse',
  source: 'https://www.sse.com.cn/disclosure/dealinstruc/closed/list/',
  from: '2026-01-01',
  through: 2027,
  holidays: [
    '2026-01-01',
    '2026-01-02',
    '2026-02-16',
    '2026-02-17',
    '2026-02-18',
    '2026-02-19',
    '2026-02-20',
    '2026-02-23',
    '2026-04-06',
    '2026-05-01',
    '2026-05-04',
    '2026-05-05',
    '2026-06-19',
    '2026-09-25',
    '2026-10-01',
    '2026-10-02',
    '2026-10-05',
    '2026-10-06',
    '2026-10-07',
    '2027-01-01',
    '2027-02-05',
    '2027-02-08',
    '2027-02-09',
    '2027-02-10',
    '2027-02-11',
    '2027-02-12',
    '2027-04-05',
    '2027-05-03',
    '2027-05-04',
    '2027-05-05',
    '2027-06-09',
    '2027-09-15',
    '2027-10-01',
    '2027-10-04',
    '2027-10-05',
    '2027-10-06',
    '2027-10-07',
  ],
  regular: {},
  extended: {},
};

/** Half days (morning only, from 2026-12-24 on) are HKEX's, not TradingView's */
export const HKEX_CALENDAR: TradingCalendar = {
  id: 'hkex',
  source: 'https://www.hkex.com.hk/News/HKEX-Calendar',
  from: '2026-01-01',
  through: 2027,
  holidays: [
    '2026-01-01',
    '2026-02-17',
    '2026-02-18',
    '2026-02-19',
    '2026-04-03',
    '2026-04-06',
    '2026-04-07',
    '2026-05-01',
    '2026-05-25',
    '2026-06-19',
    '2026-07-01',
    '2026-10-01',
    '2026-10-19',
    '2026-12-25',
    '2027-01-01',
    '2027-02-08',
    '2027-02-09',
    '2027-03-26',
    '2027-03-29',
    '2027-04-05',
    '2027-05-13',
    '2027-06-09',
    '2027-07-01',
    '2027-09-16',
    '2027-10-01',
    '2027-10-08',
    '2027-12-27',
  ],
  regular: sameHours('0930-1200', [
    '2026-12-24',
    '2026-12-31',
    '2027-02-05',
    '2027-12-24',
    '2027-12-31',
  ]),
  extended: sameHours('0930-1200', [
    '2026-12-24',
    '2026-12-31',
    '2027-02-05',
    '2027-12-24',
    '2027-12-31',
  ]),
};

export const LSE_CALENDAR: TradingCalendar = {
  id: 'lse',
  source: 'TradingView LSE:SHEL session_holidays / subsessions',
  from: '2026-01-01',
  through: 2027,
  holidays: [
    '2026-01-01',
    '2026-04-03',
    '2026-04-06',
    '2026-05-04',
    '2026-05-25',
    '2026-08-31',
    '2026-12-25',
    '2026-12-28',
    '2027-01-01',
    '2027-03-26',
    '2027-03-29',
    '2027-05-03',
    '2027-05-31',
    '2027-08-30',
    '2027-12-27',
    '2027-12-28',
  ],
  regular: sameHours('0800-1230', [
    '2026-12-24',
    '2026-12-31',
    '2027-12-24',
    '2027-12-31',
  ]),
  extended: sameHours('0800-1230', [
    '2026-12-24',
    '2026-12-31',
    '2027-12-24',
    '2027-12-31',
  ]),
};

export const TRADING_CALENDARS: readonly TradingCalendar[] = [
  NYSE_CALENDAR,
  CME_CALENDAR,
  ICE_BRENT_CALENDAR,
  OSE_CALENDAR,
  KRX_CALENDAR,
  KRX_CLOCK_CALENDAR,
  TSE_CALENDAR,
  SSE_CALENDAR,
  HKEX_CALENDAR,
  LSE_CALENDAR,
];
