import { describe, expect, test } from 'bun:test';
import {
  aggregateRth,
  ethAsRegular,
  type RthTimeframe,
  rthBase,
  rthBuckets,
  rthSessions,
  rthSpecFor,
  spansOf,
} from './rth-bars';
import { sessionSpecOfBase, type TradFiSession } from './trading-sessions';

const MIN = 60_000;
const utc = (s: string) => Date.parse(s);
const iso = (t: number) => new Date(t).toISOString().slice(0, 16);
const spec = (base: string): TradFiSession => {
  const s = sessionSpecOfBase(base);
  if (!s) throw new Error(`no spec for ${base}`);
  return s;
};
/** `22m` / `1H` / `1D` … → its unit and count (web's timeframeSpec, minimal) */
const tf = (t: string): RthTimeframe => {
  const m = /^(\d+)([mHDWM])$/.exec(t);
  if (!m) throw new Error(`no timeframe ${t}`);
  return { count: Number(m[1]), unit: m[2] as RthTimeframe['unit'] };
};
/** Buckets over [from, to), as `start→end` in UTC */
const buckets = (base: string, t: string, from: string, to: string) =>
  rthBuckets(tf(t), rthSessions(spec(base), utc(from), utc(to))).map(
    (b) => `${iso(b.start)}→${iso(b.end)}`,
  );

describe('which requests are RTH', () => {
  const h1 = tf('1H');
  test('crypto, no spec and a one-session market stay 24 / 7', () => {
    expect(rthSpecFor(null, 'regular', h1)).toBeNull();
    expect(rthSpecFor(undefined, undefined, h1)).toBeNull();
    expect(rthSpecFor(null, 'extended', h1)).toBeNull();
    const brent = spec('BZ');
    const oneSession = { ...brent, regular: brent.extended };
    expect(rthSpecFor(oneSession, 'regular', h1)).toBeNull();
    expect(rthSpecFor(oneSession, 'extended', h1)).toBeNull();
  });
  test('Brent has an RTH since #1948', () => {
    expect(rthSpecFor(spec('BZ'), 'regular', h1)?.id).toBe('ice-brent');
  });
  test('regular and absent (Vela: provider default) are RTH', () => {
    expect(rthSpecFor(spec('AAPL'), 'regular', h1)).toBe(spec('AAPL'));
    expect(rthSpecFor(spec('XAU'), undefined, h1)).toBe(spec('XAU'));
  });
  test('extended is ETH intraday (#1950): the extended hours as the session', () => {
    const aapl = spec('AAPL');
    const eth = rthSpecFor(aapl, 'extended', h1);
    expect(eth).toBe(ethAsRegular(aapl));
    expect(eth?.regular).toBe(aapl.extended);
    expect(eth?.calendar.regular).toBe(aapl.calendar.extended);
    // Memoized: hosts key on the object
    expect(rthSpecFor(aapl, 'extended', tf('15m'))).toBe(eth);
  });
  test('extended at daily and above is RTH (TradingView: ETH is intraday only)', () => {
    for (const t of ['1D', '1W', '1M']) {
      expect(rthSpecFor(spec('AAPL'), 'extended', tf(t))).toBe(spec('AAPL'));
    }
  });
});

describe('ETH bars (#1950)', () => {
  const ethBuckets = (base: string, t: string, from: string, to: string) =>
    rthBuckets(
      tf(t),
      rthSessions(ethAsRegular(spec(base)), utc(from), utc(to)),
    ).map((b) => `${iso(b.start)}→${iso(b.end)}`);
  test('US stock 1H: 04:00 … 19:00 New York, nights and weekends out (EST)', () => {
    // From after Thursday's session (it ends 01:00Z): Friday 12-04, then
    // Monday 12-07 — 16 one-hour bars a day, no weekend
    const out = ethBuckets(
      'AAPL',
      '1H',
      '2026-12-04T05:00Z',
      '2026-12-08T00:00Z',
    );
    expect(out).toHaveLength(32);
    expect(out[0]).toBe('2026-12-04T09:00→2026-12-04T10:00');
    expect(out[15]).toBe('2026-12-05T00:00→2026-12-05T01:00');
    expect(out[16]).toBe('2026-12-07T09:00→2026-12-07T10:00');
  });
  test('a half day closes the extended session early (day after Thanksgiving)', () => {
    const out = ethBuckets(
      'AAPL',
      '1H',
      '2026-11-27T00:00Z',
      '2026-11-28T00:00Z',
    );
    expect(out[0]).toBe('2026-11-27T09:00→2026-11-27T10:00');
    // ETH ends 17:00 New York that day (TradingView: 0400-1700)
    expect(out.at(-1)).toBe('2026-11-27T21:00→2026-11-27T22:00');
  });
  test('CME gold: the Globex day, Sunday evening open, the daily pause out', () => {
    const out = ethBuckets(
      'XAU',
      '1H',
      '2026-12-06T00:00Z',
      '2026-12-08T00:00Z',
    );
    // Opens Sunday 18:00 New York (23:00Z); pause 17:00–18:00 Monday
    expect(out[0]).toBe('2026-12-06T23:00→2026-12-07T00:00');
    expect(out).not.toContain('2026-12-07T22:00→2026-12-07T23:00');
    expect(out).toContain('2026-12-07T21:00→2026-12-07T22:00');
    expect(out).toContain('2026-12-07T23:00→2026-12-08T00:00');
  });
});

describe('bucket boundaries come from the market calendar', () => {
  test('US stock 1H: 9:30 … 15:30, the last half an hour (EST)', () => {
    expect(
      buckets('AAPL', '1H', '2026-12-01T00:00Z', '2026-12-02T00:00Z'),
    ).toEqual([
      '2026-12-01T14:30→2026-12-01T15:30',
      '2026-12-01T15:30→2026-12-01T16:30',
      '2026-12-01T16:30→2026-12-01T17:30',
      '2026-12-01T17:30→2026-12-01T18:30',
      '2026-12-01T18:30→2026-12-01T19:30',
      '2026-12-01T19:30→2026-12-01T20:30',
      '2026-12-01T20:30→2026-12-01T21:00',
    ]);
  });
  test('US stock across DST: the open moves from 13:30Z to 14:30Z', () => {
    expect(
      buckets('AAPL', '1D', '2026-10-30T00:00Z', '2026-11-03T00:00Z'),
    ).toEqual([
      '2026-10-30T13:30→2026-10-30T20:00',
      '2026-11-02T14:30→2026-11-02T21:00',
    ]);
  });
  test('NYSE early close (2026-11-27, 13:00) and Thanksgiving off', () => {
    expect(
      buckets('AAPL', '1D', '2026-11-25T00:00Z', '2026-11-28T00:00Z'),
    ).toEqual([
      '2026-11-25T14:30→2026-11-25T21:00',
      '2026-11-27T14:30→2026-11-27T18:00',
    ]);
  });
  test('Monday open: the week starts on Monday, Friday ends it', () => {
    expect(
      buckets('AAPL', '1W', '2026-11-30T00:00Z', '2026-12-05T00:00Z'),
    ).toEqual(['2026-11-30T14:30→2026-12-04T21:00']);
  });
  test('CME metals RTH: 09:30–16:15 New York', () => {
    expect(
      buckets('XAU', '4H', '2026-12-01T00:00Z', '2026-12-02T00:00Z'),
    ).toEqual([
      '2026-12-01T14:30→2026-12-01T18:30',
      '2026-12-01T18:30→2026-12-01T21:15',
    ]);
  });
  test('KRX closes at 15:30 on the 15m grid (TradingView 15:35)', () => {
    expect(
      buckets('SKHYNIX', '1D', '2026-12-01T00:00Z', '2026-12-01T12:00Z'),
    ).toEqual(['2026-12-01T00:00→2026-12-01T06:30']);
  });
  test('Osaka day session ends 15:45 (TradingView 15:46)', () => {
    expect(
      buckets('JP225', '1D', '2026-12-01T00:00Z', '2026-12-01T12:00Z'),
    ).toEqual(['2026-11-30T23:45→2026-12-01T06:45']);
  });
  test('Osaka holiday-merged day: two spans, one daily bar', () => {
    const s = rthSessions(
      spec('JP225'),
      utc('2025-02-11T00:00Z'),
      utc('2025-02-13T00:00Z'),
    );
    const merged = s.find((x) => x.spans.length === 2);
    expect(merged?.spans.map(([a, b]) => `${iso(a)}→${iso(b)}`)).toEqual([
      '2025-02-10T23:45→2025-02-11T06:45',
      '2025-02-11T23:45→2025-02-12T06:45',
    ]);
    const d = rthBuckets(tf('1D'), [merged as never]);
    expect(d.map((b) => `${iso(b.start)}→${iso(b.end)}`)).toEqual([
      '2025-02-10T23:45→2025-02-12T06:45',
    ]);
  });
  test('22m steps from the open, restarting each session', () => {
    const b = buckets('AAPL', '22m', '2026-12-01T00:00Z', '2026-12-02T00:00Z');
    expect(b[0]).toBe('2026-12-01T14:30→2026-12-01T14:52');
    expect(b.at(-1)).toBe('2026-12-01T20:44→2026-12-01T21:00');
  });
});

describe('base interval', () => {
  test('the finest grid a boundary needs', () => {
    expect(rthBase(tf('1m'))).toBe('1m');
    expect(rthBase(tf('22m'))).toBe('1m');
    expect(rthBase(tf('5m'))).toBe('5m');
    expect(rthBase(tf('15m'))).toBe('15m');
    expect(rthBase(tf('1H'))).toBe('15m');
    expect(rthBase(tf('1D'))).toBe('15m');
    expect(rthBase(tf('1W'))).toBe('15m');
  });
});

/** A tape of base candles: price = minute index, volume 1 */
interface Row {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}
function tape(from: number, to: number, step: number): Row[] {
  const rows: Row[] = [];
  for (let t = from; t < to; t += step) {
    const i = (t - from) / MIN;
    rows.push({
      time: t,
      open: i,
      high: i + 0.5,
      low: i - 0.5,
      close: i + 0.25,
      volume: step / MIN,
    });
  }
  return rows;
}
/** Folds a 1m tape into a coarser one aligned to the UTC grid */
function coarser(rows: ReturnType<typeof tape>, step: number) {
  const out: ReturnType<typeof tape> = [];
  for (const r of rows) {
    const t = Math.floor(r.time / step) * step;
    const cur = out.at(-1);
    if (cur && cur.time === t) {
      cur.high = Math.max(cur.high, r.high);
      cur.low = Math.min(cur.low, r.low);
      cur.close = r.close;
      cur.volume += r.volume;
    } else out.push({ ...r, time: t });
  }
  return out;
}

describe('aggregation', () => {
  const from = utc('2026-11-23T00:00Z');
  const to = utc('2026-12-05T00:00Z');
  const minutes = tape(from, to, MIN);
  const quarter = coarser(minutes, 15 * MIN);
  for (const [base, t] of [
    ['AAPL', '1H'],
    ['AAPL', '4H'],
    ['AAPL', '1D'],
    ['AAPL', '1W'],
    ['XAU', '1D'],
    ['SKHYNIX', '1H'],
  ] as const) {
    test(`${base} ${t} from 15m equals ${t} from a 1m tape`, () => {
      const s = rthSessions(spec(base), from, to);
      const b = rthBuckets(tf(t), s);
      const fromQuarter = aggregateRth(quarter, spansOf(s), b);
      const fromMinutes = aggregateRth(minutes, spansOf(s), b);
      expect(fromQuarter.length).toBeGreaterThan(0);
      expect(fromQuarter).toEqual(fromMinutes);
    });
  }

  test('nights and pre / after-market add neither price nor volume', () => {
    const s = rthSessions(
      spec('AAPL'),
      utc('2026-12-01T00:00Z'),
      utc('2026-12-02T00:00Z'),
    );
    const day = tape(
      utc('2026-12-01T00:00Z'),
      utc('2026-12-02T00:00Z'),
      15 * MIN,
    );
    const [bar] = aggregateRth(day, spansOf(s), rthBuckets(tf('1D'), s));
    const open = (utc('2026-12-01T14:30Z') - utc('2026-12-01T00:00Z')) / MIN;
    const close = (utc('2026-12-01T21:00Z') - utc('2026-12-01T00:00Z')) / MIN;
    expect(bar?.time).toBe(utc('2026-12-01T14:30Z'));
    expect(bar?.open).toBe(open);
    expect(bar?.close).toBe(close - 15 + 0.25);
    expect(bar?.volume).toBe(26 * 15);
  });

  test('a bar is stamped with its bucket open even when quiet at first', () => {
    const s = rthSessions(
      spec('AAPL'),
      utc('2026-12-01T00:00Z'),
      utc('2026-12-02T00:00Z'),
    );
    const rows = tape(
      utc('2026-12-01T15:00Z'),
      utc('2026-12-01T16:00Z'),
      15 * MIN,
    );
    const [bar] = aggregateRth(rows, spansOf(s), rthBuckets(tf('1H'), s));
    expect(bar?.time).toBe(utc('2026-12-01T14:30Z'));
  });
});

describe('stays pure (shared by web and api, #1927)', () => {
  test('no Vela, no network, no database: runtime imports only within the package', async () => {
    for (const file of [
      './rth-bars.ts',
      './rth-daily.ts',
      './trading-sessions.ts',
      './trading-calendars.ts',
      './zones.ts',
    ]) {
      const src = await Bun.file(new URL(file, import.meta.url)).text();
      const runtime = [
        ...src.matchAll(/^import\s+(?!type\b)[\s\S]*?from\s+'([^']+)';/gm),
      ].map((m) => m[1] as string);
      for (const spec of runtime) expect(spec).toMatch(/^\.\//);
      expect(src).not.toMatch(/@luxalgo|fetch\(|apiFetch|@hoko\/db/);
    }
  });
});
