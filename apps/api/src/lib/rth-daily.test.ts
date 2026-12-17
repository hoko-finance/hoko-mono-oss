import { describe, expect, test } from 'bun:test';
import {
  aggregateRth,
  dayKeyOf,
  type RthSession,
  rthBuckets,
  rthDailyToBuckets,
  rthSessions,
  sessionSpecOfBase,
  spansOf,
  type TradFiSession,
} from '@hoko/market-hours';
import type { Candle } from '@hoko/schemas';
import {
  aggregateDay,
  backfillRthDaily,
  createRthBackfiller,
  genesisDayOf,
  type RthBackfillBudget,
  type RthDailyStore,
  type RthSeriesKey,
  readRthDaily,
  rthDailyLockKey,
  type StoredRthDay,
  sumDecimalStrings,
} from './rth-daily';

const Q = 15 * 60_000;
const DAY = 86_400_000;
const spec = sessionSpecOfBase('AAPL') as TradFiSession;
const key: RthSeriesKey = {
  exchange: 'bitget',
  env: 'demo',
  symbol: 'AAPL-USDT-PERP',
  priceType: 'last',
  specId: spec.id,
};
// Wednesday 2026-11-18 18:07 UTC = 13:07 New York: the session is open
const NOW = Date.UTC(2026, 10, 18, 18, 7);
// The perp's first 15m candle: a Tuesday, mid-session 2026-08-04 16:00 UTC
const GENESIS = Date.UTC(2026, 7, 4, 16, 0);

/** A 24 / 7 perp: one 15m candle every 15 minutes, prices from the time */
function candleAt(ts: number): Candle {
  const k = ts / Q;
  const base = 100 + (k % 97) / 4;
  return {
    ts,
    open: base.toFixed(2),
    high: (base + 1 + (k % 5) / 10).toFixed(2),
    low: (base - 1 - (k % 3) / 10).toFixed(2),
    close: (base + 0.25).toFixed(2),
    volume: `0.${(k % 9) + 1}`,
  };
}

function exchange(opts: {
  now: () => number;
  failAfter?: number;
  /** First candle (default GENESIS) */
  first?: number;
  /** Answer this many requests with an empty page first (a glitch) */
  emptyFirst?: number;
}) {
  const calls: Array<number | undefined> = [];
  const first = opts.first ?? GENESIS;
  const fetchPage = async (before: number | undefined) => {
    calls.push(before);
    if (opts.failAfter !== undefined && calls.length > opts.failAfter) {
      throw new Error('429 Too Many Requests');
    }
    if (opts.emptyFirst !== undefined && calls.length <= opts.emptyFirst) {
      return [];
    }
    // The head page holds the current, still-open candle
    const end = before ?? Math.floor(opts.now() / Q) * Q + Q;
    const out: Candle[] = [];
    for (let ts = Math.ceil(end / Q) * Q - Q; ts >= first; ts -= Q) {
      if (ts >= end) continue;
      out.push(candleAt(ts));
      if (out.length === 100) break;
    }
    return out.reverse();
  };
  return { fetchPage, calls };
}

function memoryStore() {
  const rows = new Map<string, StoredRthDay>();
  let genesis: number | null = null;
  let upserts = 0;
  const store: RthDailyStore = {
    async days(_k, from, to) {
      return [...rows.values()].filter((r) => r.day >= from && r.day <= to);
    },
    async signatures() {
      return new Map(
        [...rows.values()].map((r) => [
          r.day,
          { spans: r.spans, version: r.version },
        ]),
      );
    },
    async upsert(_k, days) {
      upserts++;
      for (const d of days) rows.set(d.day, { ...d });
    },
    async genesis() {
      return genesis;
    },
    async setGenesis(_k, at) {
      genesis = at;
    },
    async clearGenesis() {
      genesis = null;
    },
  };
  return {
    store,
    rows,
    get genesis() {
      return genesis;
    },
    set genesis(at: number | null) {
      genesis = at;
    },
    get upserts() {
      return upserts;
    },
  };
}

const budget: RthBackfillBudget = {
  pageGapMs: 0,
  maxPages: 10_000,
  tries: 3,
  retryBaseMs: 1,
};
const noSleep = async () => {};
const quiet = () => {};

/** Every row from genesis up to `to`, ascending */
function allRows(to: number): Candle[] {
  const out: Candle[] = [];
  for (let ts = GENESIS; ts < to; ts += Q) out.push(candleAt(ts));
  return out;
}

const firstOpen = (s: RthSession) =>
  (s.spans[0] as readonly [number, number])[0];
const lastEnd = (s: RthSession) =>
  (s.spans.at(-1) as readonly [number, number])[1];

/** Closed sessions with any data, the reference built straight from rows */
function referenceDays(now: number): StoredRthDay[] {
  const rows = allRows(now);
  return rthSessions(spec, GENESIS - 3 * DAY, now)
    .filter((s) => lastEnd(s) + 5 * 60_000 <= now && lastEnd(s) > GENESIS)
    .map((s) => aggregateDay(rows, s));
}

const num = (c: Candle) => ({
  time: c.ts,
  open: Number(c.open),
  high: Number(c.high),
  low: Number(c.low),
  close: Number(c.close),
  volume: Number(c.volume),
});

describe('aggregateDay', () => {
  test('equals the shared aggregateRth with the session as one bucket', () => {
    const rows = allRows(NOW);
    for (const s of rthSessions(spec, NOW - 40 * DAY, NOW - DAY)) {
      const day = aggregateDay(rows, s);
      const [ref] = aggregateRth(rows.map(num), s.spans, [
        { start: firstOpen(s), end: lastEnd(s) },
      ]);
      expect(ref).toBeDefined();
      expect(day.openTime).toBe(ref?.time as number);
      expect(Number(day.open)).toBe(ref?.open as number);
      expect(Number(day.high)).toBe(ref?.high as number);
      expect(Number(day.low)).toBe(ref?.low as number);
      expect(Number(day.close)).toBe(ref?.close as number);
      expect(Number(day.volume)).toBeCloseTo(ref?.volume as number, 9);
    }
  });

  test('a session without rows is stored as empty, not skipped', () => {
    const [s] = rthSessions(spec, NOW - 10 * DAY, NOW - 8 * DAY);
    const day = aggregateDay([], s as RthSession);
    expect(day.empty).toBe(true);
    expect(day.open).toBeNull();
  });

  test('volume adds up exactly', () => {
    expect(sumDecimalStrings(['0.1', '0.2'])).toBe('0.3');
    expect(sumDecimalStrings(['1', '2.50', '0.005'])).toBe('3.505');
    expect(sumDecimalStrings(['0', '0'])).toBe('0');
    expect(sumDecimalStrings([])).toBe('0');
  });
});

describe('15m → 1D → W / M equals 15m → W / M', () => {
  test.each(['W', 'M'] as const)('%s', (unit) => {
    const rows = allRows(NOW - 2 * DAY).map(num);
    const sessions = rthSessions(spec, GENESIS - 3 * DAY, NOW - 2 * DAY);
    const spans = spansOf(sessions);
    const direct = aggregateRth(
      rows,
      spans,
      rthBuckets({ unit, count: 1 }, sessions),
    );
    const daily = aggregateRth(
      rows,
      spans,
      rthBuckets({ unit: 'D', count: 1 }, sessions),
    );
    const folded = rthDailyToBuckets(daily, { unit, count: 1 }, sessions);
    expect(folded.length).toBe(direct.length);
    folded.forEach((b, i) => {
      const d = direct[i] as (typeof direct)[number];
      expect(b.time).toBe(d.time);
      expect(b.open).toBe(d.open);
      expect(b.high).toBe(d.high);
      expect(b.low).toBe(d.low);
      expect(b.close).toBe(d.close);
      expect(b.volume as number).toBeCloseTo(d.volume as number, 9);
    });
  });
});

describe('backfillRthDaily', () => {
  test('stores every closed session down to the first candle', async () => {
    const mem = memoryStore();
    const ex = exchange({ now: () => NOW });
    const r = await backfillRthDaily(
      key,
      spec,
      {
        store: mem.store,
        fetchPage: ex.fetchPage,
        now: () => NOW,
        sleep: noSleep,
        log: quiet,
      },
      budget,
    );
    expect(r).toMatchObject({ genesis: true, done: true });
    const ref = referenceDays(NOW);
    expect(
      [...mem.rows.values()].sort((a, b) => (a.day < b.day ? -1 : 1)),
    ).toEqual(ref);
    // The listing day is a partial session: it is what exists
    expect(mem.genesis).toBe(GENESIS);
    expect(genesisDayOf(spec, mem.genesis as number)).toBe(
      ref[0]?.day as string,
    );
    // Today (still open) is never stored
    expect(mem.rows.has('2026-11-18')).toBe(false);
    // Contiguous paging, each page once
    expect(new Set(ex.calls).size).toBe(ex.calls.length);
  });

  test('an interrupted run writes no half day', async () => {
    const mem = memoryStore();
    const ex = exchange({ now: () => NOW, failAfter: 7 });
    const r = await backfillRthDaily(
      key,
      spec,
      {
        store: mem.store,
        fetchPage: ex.fetchPage,
        now: () => NOW,
        sleep: noSleep,
        log: quiet,
      },
      budget,
    );
    expect(r.done).toBe(false);
    expect(r.error).toContain('429');
    expect(mem.genesis).toBeNull();
    const ref = new Map(referenceDays(NOW).map((d) => [d.day, d]));
    expect(mem.rows.size).toBeGreaterThan(0);
    // Every stored day is the whole day, as built from all its rows
    for (const [day, row] of mem.rows)
      expect(row).toEqual(ref.get(day) as StoredRthDay);
    // 7 pages × 100 rows reach back ~5 sessions; the day in progress is not
    // there
    expect(mem.rows.size).toBeLessThan(7);
  });

  test('a lost lock stops the run before the next page', async () => {
    const mem = memoryStore();
    const ex = exchange({ now: () => NOW });
    let left = 3;
    const r = await backfillRthDaily(
      key,
      spec,
      {
        store: mem.store,
        fetchPage: ex.fetchPage,
        now: () => NOW,
        sleep: noSleep,
        log: quiet,
        renew: async () => left-- > 0,
      },
      budget,
    );
    expect(r).toMatchObject({ done: false, error: 'lock lost', pages: 3 });
    expect(ex.calls).toHaveLength(3);
  });

  test('a run over budget resumes where it stopped and ends complete', async () => {
    const mem = memoryStore();
    const deps = {
      store: mem.store,
      fetchPage: exchange({ now: () => NOW }).fetchPage,
      now: () => NOW,
      sleep: noSleep,
      log: quiet,
    };
    let runs = 0;
    for (; runs < 50; runs++) {
      const r = await backfillRthDaily(key, spec, deps, {
        ...budget,
        maxPages: 9,
      });
      if (r.done) break;
    }
    expect(runs).toBeGreaterThan(3);
    expect(
      [...mem.rows.values()].sort((a, b) => (a.day < b.day ? -1 : 1)),
    ).toEqual(referenceDays(NOW));
  });

  test('a changed calendar / version rebuilds exactly the changed days', async () => {
    const mem = memoryStore();
    const deps = {
      store: mem.store,
      fetchPage: exchange({ now: () => NOW }).fetchPage,
      now: () => NOW,
      sleep: noSleep,
      log: quiet,
    };
    await backfillRthDaily(key, spec, deps, budget);
    const stale = '2026-10-14';
    const was = mem.rows.get(stale) as StoredRthDay;
    mem.rows.set(stale, { ...was, version: 0, close: '1' });
    // A read stops at the stale day and asks for the backfill
    const read = await readRthDaily(
      key,
      spec,
      { limit: 300 },
      { store: mem.store, fetchPage: deps.fetchPage, now: () => NOW },
    );
    expect(read.backfilling).toBe(true);
    expect(read.bars[0]?.ts).toBeGreaterThan(was.openTime);
    const ex = exchange({ now: () => NOW });
    const r = await backfillRthDaily(
      key,
      spec,
      { ...deps, fetchPage: ex.fetchPage },
      budget,
    );
    expect(r.done).toBe(true);
    expect(r.written).toBe(1);
    expect(mem.rows.get(stale)).toEqual(was);
    // One day back from its close: a page or two, not the history
    expect(ex.calls.length).toBeLessThanOrEqual(2);
  });
});

describe('readRthDaily', () => {
  test('after the backfill: whole history from storage, only the head page upstream', async () => {
    const mem = memoryStore();
    await backfillRthDaily(
      key,
      spec,
      {
        store: mem.store,
        fetchPage: exchange({ now: () => NOW }).fetchPage,
        now: () => NOW,
        sleep: noSleep,
        log: quiet,
      },
      budget,
    );
    const ex = exchange({ now: () => NOW });
    const read = await readRthDaily(
      key,
      spec,
      { limit: 300 },
      { store: mem.store, fetchPage: ex.fetchPage, now: () => NOW },
    );
    expect(read.backfilling).toBe(false);
    expect(read.genesis).toBe(true);
    const ref = referenceDays(NOW);
    // Every stored day plus today's open session
    expect(read.bars.length).toBe(ref.length + 1);
    expect(ex.calls).toEqual([undefined]);
    // Paging back: nothing upstream at all
    const older = exchange({ now: () => NOW });
    const page = await readRthDaily(
      key,
      spec,
      { limit: 20, before: (read.bars.at(-10) as Candle).ts },
      { store: mem.store, fetchPage: older.fetchPage, now: () => NOW },
    );
    expect(page.bars.length).toBe(20);
    expect(page.bars.at(-1)?.ts).toBe((read.bars.at(-11) as Candle).ts);
    expect(page.genesis).toBe(false);
    expect(older.calls).toEqual([]);
  });

  test("today's bar follows the latest 15m candle", async () => {
    const mem = memoryStore();
    let now = NOW;
    const deps = {
      store: mem.store,
      fetchPage: exchange({ now: () => now }).fetchPage,
      now: () => now,
    };
    const today = rthSessions(spec, NOW - DAY, NOW + DAY).find(
      (s) => dayKeyOf(s.day) === '2026-11-18',
    ) as RthSession;
    const first = await readRthDaily(key, spec, { limit: 5 }, deps);
    const live = first.bars.at(-1) as Candle;
    expect(live.ts).toBe(firstOpen(today));
    // Up to and including the open 15m candle (18:00 UTC)
    const upTo = allRows(Math.floor(now / Q) * Q + Q);
    expect(live).toEqual(
      expect.objectContaining({
        close: (upTo.at(-1) as Candle).close,
        open: (aggregateDay(upTo, today) as StoredRthDay).open as string,
      }),
    );
    now += Q;
    const next = (await readRthDaily(key, spec, { limit: 5 }, deps)).bars.at(
      -1,
    ) as Candle;
    expect(next.ts).toBe(live.ts);
    expect(next.close).toBe(candleAt(Math.floor(now / Q) * Q).close);
    expect(next.volume).not.toBe(live.volume);
  });

  test('nothing stored: today only, backfilling', async () => {
    const mem = memoryStore();
    const read = await readRthDaily(
      key,
      spec,
      { limit: 300 },
      {
        store: mem.store,
        fetchPage: exchange({ now: () => NOW }).fetchPage,
        now: () => NOW,
      },
    );
    expect(read.backfilling).toBe(true);
    expect(read.bars.length).toBe(1);
  });
});

describe('createRthBackfiller', () => {
  /** A Redis SET NX stand-in shared by "processes" */
  function sharedLock() {
    const held = new Set<string>();
    return async <T>(
      k: string,
      fn: (renew: () => Promise<boolean>) => Promise<T>,
    ) => {
      if (held.has(k)) return { acquired: false as const };
      held.add(k);
      try {
        return {
          acquired: true as const,
          value: await fn(async () => held.has(k)),
        };
      } finally {
        held.delete(k);
      }
    };
  }

  test('two concurrent requests start one backfill (one process)', async () => {
    let runs = 0;
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const b = createRthBackfiller({
      lock: sharedLock(),
      run: async () => {
        runs++;
        await gate;
        return { pages: 1, written: 1, genesis: false, done: true };
      },
      now: () => NOW,
      log: quiet,
    });
    const a = b.ensure(key, spec);
    const c = b.ensure(key, spec);
    release();
    await Promise.all([a, c]);
    expect(runs).toBe(1);
  });

  test('two api processes: one runs, the other finds the lock taken', async () => {
    let runs = 0;
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const lock = sharedLock();
    const run = async () => {
      runs++;
      await gate;
      return { pages: 1, written: 1, genesis: false, done: true };
    };
    const p1 = createRthBackfiller({ lock, run, now: () => NOW, log: quiet });
    const p2 = createRthBackfiller({ lock, run, now: () => NOW, log: quiet });
    const a = p1.ensure(key, spec);
    const c = p2.ensure(key, spec);
    release();
    await Promise.all([a, c]);
    expect(runs).toBe(1);
  });

  test('series of one exchange run one after another, other exchanges alongside', async () => {
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    const b = createRthBackfiller({
      lock: sharedLock(),
      run: async (k) => {
        active++;
        peak = Math.max(peak, active);
        order.push(`${k.exchange}:${k.symbol}`);
        await Bun.sleep(5);
        active--;
        return { pages: 1, written: 1, genesis: false, done: true };
      },
      now: () => NOW,
      log: quiet,
    });
    const okx = { ...key, exchange: 'okx' };
    await Promise.all([
      b.ensure(key, spec),
      b.ensure({ ...key, symbol: 'TSLA-USDT-PERP' }, spec),
      b.ensure({ ...key, env: 'live' }, spec),
      b.ensure(okx, spec),
    ]);
    expect(order).toHaveLength(4);
    // Bitget's three one at a time; OKX ran beside the first
    expect(peak).toBe(2);
    expect(order.slice(0, 2).sort()).toEqual([
      'bitget:AAPL-USDT-PERP',
      'okx:AAPL-USDT-PERP',
    ]);
  });

  test('a failed run cools down before the next one', async () => {
    let runs = 0;
    let now = NOW;
    const b = createRthBackfiller({
      lock: sharedLock(),
      run: async () => {
        runs++;
        return {
          pages: 3,
          written: 0,
          genesis: false,
          done: false,
          error: '429',
        };
      },
      now: () => now,
      log: quiet,
      cooldownMs: 30_000,
    });
    await b.ensure(key, spec);
    await b.ensure(key, spec);
    expect(runs).toBe(1);
    now += 31_000;
    await b.ensure(key, spec);
    expect(runs).toBe(2);
  });

  test('the lock key is the documented cross-process contract', () => {
    expect(rthDailyLockKey(key)).toBe(
      'lock:rth-daily:bitget:demo:AAPL-USDT-PERP:last:us-equity',
    );
  });
});

describe('#1938 review: genesis', () => {
  const deps = (
    mem: ReturnType<typeof memoryStore>,
    fetchPage = exchange({ now: () => NOW }).fetchPage,
  ) => ({
    store: mem.store,
    fetchPage,
    now: () => NOW,
    sleep: noSleep,
    log: quiet,
  });
  const fullStore = async () => {
    const mem = memoryStore();
    await backfillRthDaily(key, spec, deps(mem), budget);
    return mem;
  };

  test('an empty page contradicting stored days is retried, not genesis', async () => {
    const mem = await fullStore();
    // Monday is missing, Friday and older are stored, no start known yet
    mem.rows.delete('2026-11-16');
    mem.genesis = null;
    const glitch = exchange({ now: () => NOW, emptyFirst: 1 });
    const r = await backfillRthDaily(
      key,
      spec,
      deps(mem, glitch.fetchPage),
      budget,
    );
    expect(r.genesis).toBe(false);
    expect(r.error).toContain('contradicts');
    expect(mem.genesis).toBeNull();
    // The read still says "filling", and the next run fills the day
    const read = await readRthDaily(key, spec, { limit: 30 }, deps(mem));
    expect(read.backfilling).toBe(true);
    expect(read.genesis).toBe(false);
    const again = await backfillRthDaily(key, spec, deps(mem), budget);
    expect(again.written).toBeGreaterThanOrEqual(1);
    expect(mem.rows.has('2026-11-16')).toBe(true);
  });

  test('a genesis newer than valid stored days heals on read and backfill', async () => {
    const mem = await fullStore();
    // Written by the first version on a glitch: "nothing before Monday 17th"
    mem.genesis = Date.UTC(2026, 10, 16, 21, 0);
    const read = await readRthDaily(key, spec, { limit: 300 }, deps(mem));
    expect(read.bars.length).toBeGreaterThan(30);
    expect(read.bars[0]?.ts).toBeLessThan(Date.UTC(2026, 10, 1));
    await backfillRthDaily(key, spec, deps(mem), budget);
    // Dropped, then found again at the real start
    expect(genesisDayOf(spec, mem.genesis as number)).toBe('2026-08-04');
  });

  test('a calendar fix moves the first day', async () => {
    // The listing day was first cut as a 13:00 half day; the first candle
    // is at 13:15 New York, so the day had no data and was skipped
    const cal = spec.calendar;
    const early: TradFiSession = {
      ...spec,
      calendar: {
        ...cal,
        regular: { ...cal.regular, '2026-08-04': '0930-1300' },
      },
    };
    const first = Date.UTC(2026, 7, 4, 17, 15);
    const mem = memoryStore();
    const ex = () => exchange({ now: () => NOW, first }).fetchPage;
    await backfillRthDaily(key, early, deps(mem, ex()), budget);
    expect(mem.rows.has('2026-08-04')).toBe(false);
    expect(genesisDayOf(early, mem.genesis as number)).toBe('2026-08-05');
    // Corrected to a full day: the day comes back
    const fixed = exchange({ now: () => NOW, first });
    const r = await backfillRthDaily(
      key,
      spec,
      deps(mem, fixed.fetchPage),
      budget,
    );
    expect(fixed.calls.length).toBeGreaterThan(0);
    expect(r.written).toBe(1);
    const day = mem.rows.get('2026-08-04');
    expect(day?.openTime).toBe(Date.UTC(2026, 7, 4, 13, 30));
    expect(day?.empty).toBe(false);
    const read = await readRthDaily(key, spec, { limit: 300 }, deps(mem));
    expect(read.genesis).toBe(true);
    expect(read.bars[0]?.ts).toBe(Date.UTC(2026, 7, 4, 13, 30));
  });
});
