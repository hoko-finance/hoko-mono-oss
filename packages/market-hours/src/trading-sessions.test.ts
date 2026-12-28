import { describe, expect, test } from 'bun:test';
import { TRADING_CALENDARS } from './trading-calendars';
import {
  allHours,
  CRYPTO_ETF_BASES,
  calendarEnd,
  etfSessionSpecOfBase,
  ethWindows,
  hasDistinctRth,
  NYSE_SESSION,
  offHours,
  overnightWindows,
  parseTvHours,
  rthWindows,
  SESSION_BASES,
  sessionPhaseAt,
  sessionSpecById,
  sessionSpecOfBase,
  type TradFiSession,
  US_EQUITY_BASES,
  type Window,
} from './trading-sessions';
import { DAY_MS, isWeekend } from './zones';

const iso = (t: number) => new Date(t).toISOString().replace(':00.000Z', 'Z');
const utc = (s: string) => Date.parse(s);
const show = (ws: Window[]) => ws.map(([a, b]) => [iso(a), iso(b)]);
/** Windows on one UTC day [00:00Z, +24h) — or a longer span */
const onDay = (
  f: (s: TradFiSession, a: number, b: number) => Window[],
  spec: TradFiSession,
  day: string,
  days = 1,
) => {
  const a = utc(`${day}T00:00:00Z`);
  return show(f(spec, a, a + days * DAY_MS));
};
/**
 * ETH windows over a New York day: from 05:00Z, past the previous evening's
 * after-hours (20:00 New York ends at 00:00Z / 01:00Z)
 */
const nyEth = (spec: TradFiSession, day: string) => {
  const a = utc(`${day}T05:00:00Z`);
  return show(ethWindows(spec, a, a + DAY_MS));
};
const spec = (base: string) => {
  const s = sessionSpecOfBase(base);
  if (!s) throw new Error(`no spec for ${base}`);
  return s;
};

describe('TradingView session notation', () => {
  test('plain, overnight, day-marked and joined spans', () => {
    expect(parseTvHours('0930-1600')).toEqual([[570, 960]]);
    // An end at or before the start opened the evening before
    expect(parseTvHours('1800-1700')).toEqual([[-360, 1020]]);
    expect(parseTvHours('1800-1800')).toEqual([[-360, 1080]]);
    // F = one day back, Fn = n days back
    expect(parseTvHours('1700F3-0601F2U0845-1546')).toEqual([
      [1020 - 3 * 1440, 361 - 2 * 1440],
      [525, 946],
    ]);
    expect(parseTvHours('1800F2-1430F1,1800-1700')).toEqual([
      [1080 - 2880, 870 - 1440],
      [-360, 1020],
    ]);
  });

  test('anything else throws', () => {
    expect(() => parseTvHours('0930-1600:23456')).toThrow();
    expect(() => parseTvHours('0900-1130E0900-1137')).toThrow();
  });

  test('every hours string in the table and its calendars parses', () => {
    for (const base of SESSION_BASES) {
      for (const h of allHours(spec(base))) {
        expect(() => parseTvHours(h)).not.toThrow();
      }
    }
  });
});

describe('the table', () => {
  test('SK hynix, gold, Brent and the Nikkei are not US stocks', () => {
    expect(spec('SKHYNIX').id).toBe('krx-equity');
    expect(spec('XAU').id).toBe('cme-globex');
    expect(spec('BZ').id).toBe('ice-brent');
    expect(spec('JP225').id).toBe('ose-nikkei');
    expect(spec('nvda').id).toBe('us-equity');
    for (const base of ['SKHYNIX', 'XAU', 'JP225', 'BZ']) {
      expect(US_EQUITY_BASES as readonly string[]).not.toContain(base);
    }
  });

  test('a base outside the table has none', () => {
    expect(sessionSpecOfBase('BTC')).toBeNull();
    expect(sessionSpecOfBase('ORCL')).toBeNull();
  });

  test('BTC / ETH (#1950): their US spot ETF’s NYSE hours, kept apart from the TradFi table', () => {
    // TradingView, 2026-12-03: IBIT and ETHA trade the NYSE sessions
    // (regular 09:30–16:00, extended 04:00–20:00 New York)
    const btc = etfSessionSpecOfBase('BTC');
    const eth = etfSessionSpecOfBase('eth');
    expect(btc?.id).toBe('us-equity');
    expect(btc?.tv).toBe('NASDAQ:IBIT');
    expect(eth?.id).toBe('us-equity');
    expect(eth?.tv).toBe('NASDAQ:ETHA');
    for (const s of [btc, eth]) {
      if (!s) throw new Error('no spec');
      expect(s.regular).toEqual(NYSE_SESSION.regular);
      expect(s.extended).toEqual(NYSE_SESSION.extended);
      expect(s.calendar).toBe(NYSE_SESSION.calendar);
      expect(hasDistinctRth(s)).toBe(true);
    }
    expect(etfSessionSpecOfBase('SOL')).toBeNull();
    expect(etfSessionSpecOfBase('AAPL')).toBeNull();
    // Not TradFi: the TradFi table (and web's TRADFI_BASES) stays as it is
    for (const b of CRYPTO_ETF_BASES) {
      expect(SESSION_BASES as readonly string[]).not.toContain(b);
    }
    expect([...CRYPTO_ETF_BASES].sort()).toEqual(['BTC', 'ETH']);
  });

  test('ids find a spec of that id', () => {
    for (const base of SESSION_BASES) {
      expect(sessionSpecById(spec(base).id)?.id).toBe(spec(base).id);
    }
    expect(sessionSpecById('nope')).toBeNull();
  });

  test('a one-session market has no RTH to switch to', () => {
    // No market in the table is one-session since Brent took NYMEX's RTH
    // (#1948); the path stays for the next one that is
    const brent = spec('BZ');
    expect(hasDistinctRth({ ...brent, regular: brent.extended })).toBe(false);
    for (const base of SESSION_BASES) {
      expect(hasDistinctRth(spec(base))).toBe(true);
    }
  });

  test('SKHY is the Nasdaq ADR on New York hours, SKHYNIX the Seoul share', () => {
    expect(spec('SKHY').id).toBe('us-equity');
    expect(spec('SKHY').tv).toBe('NASDAQ:SKHY');
    expect(spec('SKHY').zone).toBe('America/New_York');
    expect(spec('SKHY').overnight).toBeDefined();
    expect(US_EQUITY_BASES).toContain('SKHY');
    expect(spec('SKHYNIX').id).toBe('krx-equity');
    expect(US_EQUITY_BASES as readonly string[]).not.toContain('SKHYNIX');
  });

  test('the US ETFs and the stocks added in #1948 are NYSE', () => {
    for (const base of [
      'QQQ',
      'TQQQ',
      'SQQQ',
      'SOXL',
      'SOXS',
      'AMD',
      'CRCL',
      'ANT',
    ]) {
      expect(spec(base).id).toBe('us-equity');
      expect(US_EQUITY_BASES).toContain(base);
    }
    expect(spec('SOXL').tv).toBe('AMEX:SOXL');
    expect(spec('CRCL').tv).toBe('NYSE:CRCL');
    expect(spec('QQQ').tv).toBe('NASDAQ:QQQ');
    expect(spec('ANT').tv).toBe('NASDAQ:ANT');
  });
});

describe('NYSE', () => {
  const aapl = () => spec('AAPL');

  test('daylight saving starts (Sunday 2026-03-08): opens an hour earlier in UTC', () => {
    expect(onDay(rthWindows, aapl(), '2026-03-06')).toEqual([
      ['2026-03-06T14:30Z', '2026-03-06T21:00Z'],
    ]);
    expect(onDay(rthWindows, aapl(), '2026-03-09')).toEqual([
      ['2026-03-09T13:30Z', '2026-03-09T20:00Z'],
    ]);
    expect(nyEth(aapl(), '2026-03-06')).toEqual([
      ['2026-03-06T09:00Z', '2026-03-07T01:00Z'],
    ]);
    expect(nyEth(aapl(), '2026-03-09')).toEqual([
      ['2026-03-09T08:00Z', '2026-03-10T00:00Z'],
    ]);
  });

  test('daylight saving ends (Sunday 2026-11-01): opens an hour later in UTC', () => {
    expect(onDay(rthWindows, aapl(), '2026-10-30')).toEqual([
      ['2026-10-30T13:30Z', '2026-10-30T20:00Z'],
    ]);
    expect(onDay(rthWindows, aapl(), '2026-11-02')).toEqual([
      ['2026-11-02T14:30Z', '2026-11-02T21:00Z'],
    ]);
    // 20:00 EST = 01:00Z the next day
    const a = utc('2026-11-02T00:00:00Z');
    expect(show(ethWindows(aapl(), a, a + 2 * DAY_MS))).toEqual([
      ['2026-11-02T09:00Z', '2026-11-03T01:00Z'],
      ['2026-11-03T09:00Z', '2026-11-04T00:00Z'],
    ]);
  });

  test('half days close at 13:00, the late session at 17:00', () => {
    // Day after Thanksgiving, Christmas Eve (EST)
    for (const day of ['2026-11-27', '2026-12-24']) {
      expect(onDay(rthWindows, aapl(), day)).toEqual([
        [`${day}T14:30Z`, `${day}T18:00Z`],
      ]);
      expect(nyEth(aapl(), day)).toEqual([[`${day}T09:00Z`, `${day}T22:00Z`]]);
    }
    // The 3rd of July in a year it is a weekday before the 4th (EDT)
    expect(onDay(rthWindows, aapl(), '2028-07-03')).toEqual([
      ['2028-07-03T13:30Z', '2028-07-03T17:00Z'],
    ]);
  });

  test('holidays have no session at all', () => {
    for (const day of [
      '2026-01-01',
      '2026-07-03', // Independence Day observed
      '2026-11-26',
      '2026-12-25',
      '2027-12-24', // Christmas observed
      '2025-01-09', // national day of mourning
      '2028-04-14', // Good Friday
    ]) {
      expect(onDay(rthWindows, aapl(), day)).toEqual([]);
      expect(nyEth(aapl(), day)).toEqual([]);
    }
  });

  test('a Saturday New Year is not moved to Friday (2027-12-31 trades)', () => {
    expect(onDay(rthWindows, aapl(), '2027-12-31')).toEqual([
      ['2027-12-31T14:30Z', '2027-12-31T21:00Z'],
    ]);
  });

  test('weekends have no session; off hours run from Friday 20:00 to Monday 04:00', () => {
    expect(onDay(rthWindows, aapl(), '2026-12-05', 2)).toEqual([]);
    const a = utc('2026-12-04T21:00:00Z');
    const b = utc('2026-12-07T12:00:00Z');
    expect(show(offHours(aapl(), a, b))).toEqual([
      ['2026-12-05T01:00Z', '2026-12-07T09:00Z'],
    ]);
  });

  test('off hours and ETH tile the span', () => {
    const a = utc('2026-11-20T00:00:00Z');
    const b = a + 14 * DAY_MS;
    const parts = [...ethWindows(aapl(), a, b), ...offHours(aapl(), a, b)]
      .slice()
      .sort((x, y) => x[0] - y[0]);
    let at = a;
    for (const [s, e] of parts) {
      expect(s).toBe(at);
      at = e;
    }
    expect(at).toBe(b);
  });

  test('the phase of an instant', () => {
    const p = (s: string) => sessionPhaseAt(aapl(), utc(s));
    expect(p('2026-12-02T15:00:00Z')).toBe('regular');
    expect(p('2026-12-02T12:00:00Z')).toBe('extended'); // 07:00 pre-market
    expect(p('2026-12-02T23:00:00Z')).toBe('extended'); // 18:00 after-hours
    expect(p('2026-12-03T03:00:00Z')).toBe('closed'); // 22:00
    expect(p('2026-12-25T15:00:00Z')).toBe('closed');
    // The open is in, the close is out
    expect(p('2026-12-02T14:30:00Z')).toBe('regular');
    expect(p('2026-12-02T21:00:00Z')).toBe('extended');
  });

  test('23 / 5 (#1953): the night runs 21:00 → 04:00 from Sunday 2026-12-06', () => {
    const p = (s: string) => sessionPhaseAt(aapl(), utc(s));
    // Before the launch the night was closed
    expect(p('2026-12-02T03:00:00Z')).toBe('closed'); // Tue 12-01 22:00
    expect(p('2026-12-06T01:00:00Z')).toBe('closed'); // Sat 20:00
    // Sunday 21:00 New York (02:00Z Monday) opens Monday's night
    expect(p('2026-12-07T01:59:00Z')).toBe('closed');
    expect(p('2026-12-07T02:00:00Z')).toBe('overnight');
    expect(p('2026-12-07T08:59:00Z')).toBe('overnight'); // 03:59
    expect(p('2026-12-07T09:00:00Z')).toBe('extended'); // 04:00 pre-market
    // The pause each weekday at 20:00–21:00
    expect(p('2026-12-08T01:30:00Z')).toBe('closed'); // Mon 20:30
    expect(p('2026-12-08T03:00:00Z')).toBe('overnight'); // Mon 22:00
    // Friday 20:00 → Sunday 21:00 closed
    expect(p('2026-12-12T02:00:00Z')).toBe('closed'); // Fri 21:00
    expect(p('2026-12-13T03:00:00Z')).toBe('closed'); // Sat 22:00
    expect(
      show(
        overnightWindows(
          aapl(),
          utc('2026-12-06T00:00Z'),
          utc('2026-12-09T00:00Z'),
        ),
      ),
    ).toEqual([
      ['2026-12-07T02:00Z', '2026-12-07T09:00Z'],
      ['2026-12-08T02:00Z', '2026-12-08T09:00Z'],
    ]);
  });

  test('23 / 5: a holiday drops the night before it, a half day keeps its own', () => {
    const p = (s: string) => sessionPhaseAt(aapl(), utc(s));
    // Christmas Friday 2026-12-25: no night from Thursday 21:00
    expect(p('2026-12-25T03:00:00Z')).toBe('closed');
    // Christmas Eve is a half day: its night (from Wednesday 21:00) stands
    expect(p('2026-12-24T03:00:00Z')).toBe('overnight');
    // The Monday after Christmas: Sunday 21:00 opens as usual
    expect(p('2026-12-28T03:00:00Z')).toBe('overnight');
  });

  test('only US stocks have a night', () => {
    expect(spec('XAU').overnight).toBeUndefined();
    expect(spec('JP225').overnight).toBeUndefined();
    expect(spec('SKHYNIX').overnight).toBeUndefined();
    expect(etfSessionSpecOfBase('BTC')?.overnight).toEqual(aapl().overnight);
  });

  test('past the calendar: weekdays trade normal hours (holidays unknown)', () => {
    expect(onDay(rthWindows, aapl(), '2029-12-25')).toEqual([
      ['2029-12-25T14:30Z', '2029-12-25T21:00Z'],
    ]);
  });

  test('the session-breaks study shares the stock spec', () => {
    expect(NYSE_SESSION.calendar).toBe(aapl().calendar);
    expect(NYSE_SESSION.regular).toEqual(aapl().regular);
  });
});

describe('CME Globex (metals, energy)', () => {
  const gold = () => spec('XAU');

  test('Sunday evening open, an hour’s pause each afternoon, Friday close', () => {
    // Sunday 2026-03-08 is also the day DST starts: 18:00 EDT = 22:00Z
    const a = utc('2026-03-06T00:00:00Z');
    expect(show(ethWindows(gold(), a, a + 4 * DAY_MS))).toEqual([
      ['2026-03-06T00:00Z', '2026-03-06T22:00Z'], // Fri 17:00 EST
      ['2026-03-08T22:00Z', '2026-03-09T21:00Z'],
      ['2026-03-09T22:00Z', '2026-03-10T00:00Z'],
    ]);
  });

  test('TradingView’s RTH is 09:30–16:15 New York', () => {
    expect(onDay(rthWindows, gold(), '2026-12-02')).toEqual([
      ['2026-12-02T14:30Z', '2026-12-02T21:15Z'],
    ]);
  });

  test('a Monday holiday trades its morning, folded into Tuesday', () => {
    // MLK day 2026-01-19: Sunday 18:00 → Monday 14:30, then Monday 18:00 on
    const a = utc('2026-01-18T12:00:00Z');
    expect(show(ethWindows(gold(), a, a + 2 * DAY_MS))).toEqual([
      ['2026-01-18T23:00Z', '2026-01-19T19:30Z'],
      ['2026-01-19T23:00Z', '2026-01-20T12:00Z'],
    ]);
    expect(onDay(rthWindows, gold(), '2026-01-19')).toEqual([]);
  });

  test('Christmas Eve closes at 13:45, Christmas is shut', () => {
    expect(onDay(rthWindows, gold(), '2026-12-24')).toEqual([
      ['2026-12-24T14:30Z', '2026-12-24T18:45Z'],
    ]);
    const a = utc('2026-12-24T00:00:00Z');
    expect(show(ethWindows(gold(), a, a + 3 * DAY_MS))).toEqual([
      ['2026-12-24T00:00Z', '2026-12-24T18:45Z'],
    ]);
  });

  test('2027: holidays trade their morning, the day after Thanksgiving is short (#2587)', () => {
    // Independence Day observed, Monday 2027-07-05 (EDT): Sunday 18:00 →
    // Monday 14:30, then Monday 18:00 on
    const jul = utc('2027-07-04T12:00:00Z');
    expect(show(ethWindows(gold(), jul, jul + 2 * DAY_MS))).toEqual([
      ['2027-07-04T22:00Z', '2027-07-05T18:30Z'],
      ['2027-07-05T22:00Z', '2027-07-06T12:00Z'],
    ]);
    // Juneteenth observed, Friday 2027-06-18: Thursday 18:00 → Friday 13:00
    const jun = utc('2027-06-17T21:00:00Z');
    expect(show(ethWindows(gold(), jun, jun + 2 * DAY_MS))).toEqual([
      ['2027-06-17T22:00Z', '2027-06-18T17:00Z'],
    ]);
    // Friday 2027-11-26 stops at 14:45 (EST)
    expect(onDay(rthWindows, gold(), '2027-11-26')).toEqual([
      ['2027-11-26T14:30Z', '2027-11-26T19:45Z'],
    ]);
  });
});

describe('ICE Brent', () => {
  test('Monday opens Sunday 18:00 New York, other days 20:00 the evening before', () => {
    const a = utc('2026-12-06T00:00:00Z'); // Sunday
    expect(show(ethWindows(spec('BZ'), a, a + 3 * DAY_MS))).toEqual([
      ['2026-12-06T23:00Z', '2026-12-07T23:00Z'],
      ['2026-12-08T01:00Z', '2026-12-08T23:00Z'],
    ]);
  });

  test('RTH is NYMEX Brent’s 09:30–16:15 New York (#1948)', () => {
    const a = utc('2026-12-06T00:00:00Z'); // Sunday, EST
    expect(show(rthWindows(spec('BZ'), a, a + 3 * DAY_MS))).toEqual([
      ['2026-12-07T14:30Z', '2026-12-07T21:15Z'],
      ['2026-12-08T14:30Z', '2026-12-08T21:15Z'],
    ]);
    // Summer time: the same New York hours, an hour earlier in UTC
    expect(onDay(rthWindows, spec('BZ'), '2026-06-17')).toEqual([
      ['2026-06-17T13:30Z', '2026-06-17T20:15Z'],
    ]);
  });

  test('RTH follows ICE’s days: it ends where an ICE half day does', () => {
    const bz = spec('BZ');
    // Juneteenth: NYMEX is shut, ICE trades to 13:30 New York (EDT)
    expect(onDay(rthWindows, bz, '2026-06-19')).toEqual([
      ['2026-06-19T13:30Z', '2026-06-19T17:30Z'],
    ]);
    // Christmas Eve to 14:00, New Year's Eve to 15:00 (EST)
    expect(onDay(rthWindows, bz, '2026-12-24')).toEqual([
      ['2026-12-24T14:30Z', '2026-12-24T19:00Z'],
    ]);
    expect(onDay(rthWindows, bz, '2026-12-31')).toEqual([
      ['2026-12-31T14:30Z', '2026-12-31T20:00Z'],
    ]);
    // Christmas: ICE is shut, so is RTH
    expect(onDay(rthWindows, bz, '2026-12-25')).toEqual([]);
  });

  test('2027 half days (#2587)', () => {
    const bz = spec('BZ');
    const eth = (day: string) => {
      const a = utc(`${day}T12:00:00Z`) - DAY_MS;
      const all = show(ethWindows(bz, a, a + 2 * DAY_MS));
      return all.filter(([, end]) => end?.startsWith(day));
    };
    // Memorial Day, a Monday: Sunday 18:00 → 13:30 New York (EDT)
    expect(eth('2027-05-31')).toEqual([
      ['2027-05-30T22:00Z', '2027-05-31T17:30Z'],
    ]);
    expect(onDay(rthWindows, bz, '2027-05-31')).toEqual([
      ['2027-05-31T13:30Z', '2027-05-31T17:30Z'],
    ]);
    // Thanksgiving: 01:00 → 18:30 London (GMT)
    expect(eth('2027-11-25')).toEqual([
      ['2027-11-25T01:00Z', '2027-11-25T18:30Z'],
    ]);
    // Good Friday is shut
    expect(eth('2027-03-26')).toEqual([]);
  });

  test('2027-12-24 stops at 08:00 New York: an ETH day with no RTH', () => {
    const bz = spec('BZ');
    expect(onDay(ethWindows, bz, '2027-12-24')).toEqual([
      ['2027-12-24T01:00Z', '2027-12-24T13:00Z'],
    ]);
    expect(onDay(rthWindows, bz, '2027-12-24')).toEqual([]);
    expect(sessionPhaseAt(bz, utc('2027-12-24T12:00:00Z'))).toBe('extended');
    expect(sessionPhaseAt(bz, utc('2027-12-24T15:00:00Z'))).toBe('closed');
    // Monday the 27th, a UK holiday, trades as usual
    expect(onDay(rthWindows, bz, '2027-12-27')).toEqual([
      ['2027-12-27T14:30Z', '2027-12-27T21:15Z'],
    ]);
  });

  test('every ICE half day has an RTH close, inside its ETH day', () => {
    const cal = spec('BZ').calendar;
    expect(Object.keys(cal.regular).sort()).toEqual(
      Object.keys(cal.extended).sort(),
    );
    for (const day of Object.keys(cal.extended)) {
      const eth = onDay(ethWindows, spec('BZ'), day);
      const [rth] = onDay(rthWindows, spec('BZ'), day);
      const last = eth[eth.length - 1];
      // Listed as having no RTH: ICE stopped before it would open
      if (cal.regular[day] === null) {
        expect(rth).toBeUndefined();
        expect(sessionPhaseAt(spec('BZ'), utc(`${day}T14:30:00Z`))).toBe(
          'closed',
        );
        continue;
      }
      expect(rth?.[1]).toBe(last?.[1]);
    }
  });
});

describe('OSE Nikkei 225', () => {
  const nk = () => spec('JP225');

  test('Monday’s night session opens on Friday; the day session is RTH', () => {
    // JST = UTC+9: Fri 17:00 = 08:00Z, Sat 06:01 = Fri 21:01Z
    const a = utc('2026-12-04T00:00:00Z'); // Friday
    expect(show(ethWindows(nk(), a, a + 4 * DAY_MS))).toEqual([
      ['2026-12-04T00:00Z', '2026-12-04T06:46Z'],
      ['2026-12-04T08:00Z', '2026-12-04T21:01Z'],
      ['2026-12-06T23:45Z', '2026-12-07T06:46Z'],
      ['2026-12-07T08:00Z', '2026-12-07T21:01Z'],
      // Tuesday's day session, 08:45 JST
      ['2026-12-07T23:45Z', '2026-12-08T00:00Z'],
    ]);
    // Monday's day session, 08:45–15:46 JST
    const mon = utc('2026-12-06T20:00:00Z');
    expect(show(rthWindows(nk(), mon, mon + DAY_MS))).toEqual([
      ['2026-12-06T23:45Z', '2026-12-07T06:46Z'],
    ]);
  });

  test('holiday trading (2026-02-11) is folded into the next session day', () => {
    // The holiday's day session still trades
    expect(onDay(rthWindows, nk(), '2026-02-10', 2)).toEqual([
      ['2026-02-10T00:00Z', '2026-02-10T06:46Z'],
      ['2026-02-10T23:45Z', '2026-02-11T06:46Z'],
      ['2026-02-11T23:45Z', '2026-02-12T00:00Z'],
    ]);
  });

  test('2027 (#2587): Golden Week trades, 2027-09-20 does not', () => {
    // May 3rd–5th are holidays with holiday trading: all three day sessions
    expect(onDay(rthWindows, nk(), '2027-05-02', 4)).toEqual([
      ['2027-05-02T23:45Z', '2027-05-03T06:46Z'],
      ['2027-05-03T23:45Z', '2027-05-04T06:46Z'],
      ['2027-05-04T23:45Z', '2027-05-05T06:46Z'],
      ['2027-05-05T23:45Z', '2027-05-06T00:00Z'],
    ]);
    // Monday 2027-09-20: JPX holds no holiday trading (a disaster-recovery
    // test). Friday's night session, then nothing until Tuesday 08:45 JST
    const fri = utc('2027-09-17T07:00:00Z');
    expect(show(ethWindows(nk(), fri, fri + 4 * DAY_MS))).toEqual([
      ['2027-09-17T08:00Z', '2027-09-17T21:01Z'],
      ['2027-09-20T23:45Z', '2027-09-21T06:46Z'],
    ]);
  });
});

describe('KRX (SK hynix)', () => {
  test('the after-market to 20:00 starts 2026-09-14', () => {
    // KST = UTC+9
    expect(onDay(ethWindows, spec('SKHYNIX'), '2026-09-11')).toEqual([
      ['2026-09-11T00:00Z', '2026-09-11T06:35Z'],
    ]);
    expect(onDay(ethWindows, spec('SKHYNIX'), '2026-09-14')).toEqual([
      ['2026-09-14T00:00Z', '2026-09-14T11:00Z'],
    ]);
    expect(onDay(rthWindows, spec('SKHYNIX'), '2026-09-14')).toEqual([
      ['2026-09-14T00:00Z', '2026-09-14T06:35Z'],
    ]);
  });

  test('Chuseok (2026-09-24, 25) is shut', () => {
    expect(onDay(ethWindows, spec('SKHYNIX'), '2026-09-24', 2)).toEqual([]);
  });
});

describe('calendars', () => {
  const YEAR_MS = 365 * DAY_MS;

  test('NYSE is filled in at least a year ahead', () => {
    const nyse = NYSE_SESSION.calendar;
    const left = calendarEnd(nyse) - Date.now();
    if (left < YEAR_MS) {
      throw new Error(
        `NYSE holidays only go through ${nyse.through}: add ${nyse.through + 1} ` +
          `(holidays and 13:00 half days) to NYSE_CALENDAR in ` +
          `apps/web/src/lib/trading-calendars.ts, from ${nyse.source}`,
      );
    }
  });

  test('the futures calendars warn a year ahead (exchanges publish late)', () => {
    for (const cal of TRADING_CALENDARS) {
      if (cal === NYSE_SESSION.calendar) continue;
      if (calendarEnd(cal) - Date.now() < YEAR_MS) {
        console.warn(
          `[trading-calendars] ${cal.id} holidays only go through ${cal.through}; ` +
            'refresh with `bun apps/web/scripts/probe-tv-sessions.ts` ' +
            'and add the next year to apps/web/src/lib/trading-calendars.ts',
        );
      }
    }
  });

  test('dates are real weekdays inside the coverage, odd days are not holidays', () => {
    for (const cal of TRADING_CALENDARS) {
      const dates = [
        ...cal.holidays,
        ...Object.keys(cal.regular),
        ...Object.keys(cal.extended),
      ];
      for (const d of dates) {
        const day = Date.parse(`${d}T00:00:00Z`) / DAY_MS;
        expect(`${cal.id} ${d} ${Number.isInteger(day)}`).toBe(
          `${cal.id} ${d} true`,
        );
        expect(`${cal.id} ${d} weekend=${isWeekend(day)}`).toBe(
          `${cal.id} ${d} weekend=false`,
        );
        expect(d >= cal.from).toBe(true);
      }
      expect([...cal.holidays]).toEqual([...cal.holidays].sort());
      for (const d of [
        ...Object.keys(cal.regular),
        ...Object.keys(cal.extended),
      ]) {
        expect(`${cal.id} ${d} holiday=${cal.holidays.includes(d)}`).toBe(
          `${cal.id} ${d} holiday=false`,
        );
      }
    }
  });
});

describe('#1938 review: a listed day past `through` still applies', () => {
  test('covered through 2026 with 2027-01-01 listed: that day is closed, other 2027 days are weekends-only', () => {
    // ICE Brent's table as it stood in #1938, before 2027 was filled in
    const now = spec('BZ');
    const until2026 = (d: string) => d <= '2027-01-01';
    const brent: TradFiSession = {
      ...now,
      calendar: {
        ...now.calendar,
        through: 2026,
        holidays: now.calendar.holidays.filter(until2026),
        extended: Object.fromEntries(
          Object.entries(now.calendar.extended).filter(([d]) => until2026(d)),
        ),
      },
    };
    expect(brent.calendar.holidays).toContain('2027-01-01');
    // The comment's case: New Year's Day returned 01:00–23:00Z
    expect(onDay(ethWindows, brent, '2027-01-01')).toEqual([]);
    // An unlisted weekday of 2027 is still a normal session (holidays not
    // known yet, the same as before)…
    expect(onDay(ethWindows, brent, '2027-01-04')).not.toEqual([]);
    // …including 2027's Good Friday, which that table didn't list
    expect(onDay(ethWindows, brent, '2027-03-26')).not.toEqual([]);
    // Inside coverage nothing changed: New Year's Day 2026 closed, the day
    // after open
    expect(onDay(ethWindows, brent, '2026-01-01')).toEqual([]);
    expect(onDay(ethWindows, brent, '2026-01-02')).not.toEqual([]);
  });
});
