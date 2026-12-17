import {
  dayKeyOf,
  RTH_DAILY_VERSION,
  type RthSession,
  rthDaySignature,
  rthSessions,
  type TradFiSession,
} from '@hoko/market-hours';
import type { Candle } from '@hoko/schemas';

/**
 * RTH daily bars of TradFi perps, built once and shared (#1927, epic #1921).
 *
 * The chart's RTH view (web, #1918) re-buckets 24 / 7 perp candles by the
 * market's regular session. A US-stock RTH day opens at 9:30, so it needs
 * 15m candles, and candles only come as a contiguous run back from a cursor:
 * one daily bar costs ~134 15m rows (nights and weekends included), 120 bars
 * ~55 OKX / ~163 Bitget requests — per user, per chart load, on the egress IP
 * the whole site shares (Bitget throttles history at ~8 pages, #1471). A
 * closed session never changes, so it is built here once, stored in
 * `hoko.rth_daily_bars` and read by everyone; weekly / monthly bars are
 * folded from these days on the web (`rthDailyToBuckets`, exact).
 *
 * - **Read** (`readRthDaily`): stored days, newest first, as long as they
 *   run contiguously back from the newest closed session — a hole would make
 *   the chart believe the gap is covered (Vela pages by "earlier than the
 *   earliest bar"), so the answer stops at the first missing day and says
 *   `backfilling`. The open session (today) is never stored: it is computed
 *   from the head 15m page per request (the same 3s-cached page the chart's
 *   own candle polling reads).
 * - **Backfill** (`backfillRthDaily`): newest first, 15m pages with `before`,
 *   paced per exchange, a day written only once every row of its session is
 *   in hand (never a half day: a failed page ends the run and the day in
 *   progress is dropped), down to the exchange's first candle (`genesis`).
 *   Started in the background by a read that found a missing day; one per
 *   series across processes (Redis lock, `rthDailyLockKey`). No resident
 *   process: it runs inside the api on the api's own pool (DB budget,
 *   packages/db/src/client.ts), a bounded run per request that found work.
 * - **Staleness**: a row counts only while its stored spans and version still
 *   equal what @hoko/market-hours computes for that day (`rthDaySignature`,
 *   `RTH_DAILY_VERSION`); a calendar fix makes exactly the changed days
 *   missing, and the next backfill rebuilds them.
 */

const DAY_MS = 86_400_000;

/**
 * A session counts as closed this long after its last span ends: the last
 * 15m candle (15:45–16:00) closes at 16:00 and history endpoints may lag a
 * little behind the head. Until then it is "today" and computed live.
 */
export const RTH_SETTLE_MS = 5 * 60_000;

/** The series a row belongs to (the table's key minus the day) */
export interface RthSeriesKey {
  exchange: string;
  env: 'live' | 'demo';
  symbol: string;
  priceType: 'last' | 'mark' | 'index';
  specId: string;
}

/**
 * ⚠️ Cross-process contract: every api instance backfilling the same series
 * must take this exact key (`lock:rth-daily:{exchange}:{env}:{symbol}:
 * {priceType}:{specId}`), or two processes page the same history at once and
 * double the request rate on the shared egress IP. Same `lock:` namespace and
 * SET NX PX semantics as lib/lock.ts.
 */
export function rthDailyLockKey(k: RthSeriesKey): string {
  return `lock:rth-daily:${k.exchange}:${k.env}:${k.symbol}:${k.priceType}:${k.specId}`;
}

/** One stored day (a row of `hoko.rth_daily_bars` without the series key) */
export interface StoredRthDay {
  /** `YYYY-MM-DD`, the civil day (market zone) the session ends on */
  day: string;
  /** The session's first open (the bar's time) */
  openTime: number;
  open: string | null;
  high: string | null;
  low: string | null;
  close: string | null;
  volume: string | null;
  /** No candle at all in the session */
  empty: boolean;
  spans: string;
  version: number;
}

export interface RthDailyStore {
  /** Stored days of the series with `from <= day <= to` */
  days(key: RthSeriesKey, from: string, to: string): Promise<StoredRthDay[]>;
  /** Every stored day's signature (backfill planning) */
  signatures(
    key: RthSeriesKey,
  ): Promise<Map<string, { spans: string; version: number }>>;
  upsert(key: RthSeriesKey, days: readonly StoredRthDay[]): Promise<void>;
  /**
   * Once the backfill reached the exchange's first candle: no candle is
   * earlier than this instant (ms). Stored as a time, not as a session day
   * (#1938 review): which day it falls on depends on the calendar, and a
   * calendar fix (an early close corrected to a full day) must be able to
   * move the first day — see `genesisDayOf`
   */
  genesis(key: RthSeriesKey): Promise<number | null>;
  setGenesis(key: RthSeriesKey, at: number): Promise<void>;
  /** Forget a genesis the stored days contradict (self-healing) */
  clearGenesis(key: RthSeriesKey): Promise<void>;
}

/**
 * One page of 15m candles, ascending: `before` = strictly earlier than
 * (absent = the head page, the newest candles)
 */
export type RthPageFetcher = (before: number | undefined) => Promise<Candle[]>;

const firstOpen = (s: RthSession) =>
  (s.spans[0] as readonly [number, number])[0];
const lastEnd = (s: RthSession) =>
  (s.spans[s.spans.length - 1] as readonly [number, number])[1];

const isClosed = (s: RthSession, now: number) =>
  lastEnd(s) + RTH_SETTLE_MS <= now;

/**
 * The first session day that can hold data when no candle is earlier than
 * `at`: the first session (as the calendar cuts it **now**) still open at
 * `at`. Derived on every use, so a calendar fix moves it
 */
export function genesisDayOf(spec: TradFiSession, at: number): string {
  for (let ahead = 20; ahead <= 640; ahead *= 2) {
    const s = rthSessions(spec, at - 2 * DAY_MS, at + ahead * DAY_MS).find(
      (x) => lastEnd(x) > at,
    );
    if (s) return dayKeyOf(s.day);
  }
  return dayKeyOf(Math.floor(at / DAY_MS));
}

/**
 * Stored days that are valid today and older than `day`: data the exchange
 * had before a genesis that says otherwise (#1938 review). `days` = the
 * stored signatures by day; sessions are rebuilt from the oldest one
 */
function currentDaysBefore(
  spec: TradFiSession,
  day: string,
  days: ReadonlyMap<string, { spans: string; version: number }>,
): boolean {
  let oldest: string | null = null;
  for (const d of days.keys()) {
    if (d < day && (oldest === null || d < oldest)) oldest = d;
  }
  if (oldest === null) return false;
  const lo = Date.parse(`${oldest}T00:00:00Z`) - 2 * DAY_MS;
  const hi = Date.parse(`${day}T00:00:00Z`) + DAY_MS;
  return rthSessions(spec, lo, hi).some((s) => {
    const dk = dayKeyOf(s.day);
    return dk < day && isCurrent(days.get(dk), s);
  });
}

/** A stored row still describes this session as the code cuts it today */
function isCurrent(
  row: { spans: string; version: number } | undefined,
  s: RthSession,
): boolean {
  return (
    row !== undefined &&
    row.version === RTH_DAILY_VERSION &&
    row.spans === rthDaySignature(s)
  );
}

/**
 * Exact sum of decimal strings (volumes): scaled to the longest fraction as
 * BigInt, so a day of 15m volumes adds up to the digit instead of collecting
 * float noise. `sumDecimals` of @hoko/schemas lives under cloud/ and is out
 * of reach of this open-source path.
 */
export function sumDecimalStrings(values: readonly string[]): string {
  let dp = 0;
  for (const v of values) {
    const f = v.split('.')[1];
    if (f && f.length > dp) dp = f.length;
  }
  let total = 0n;
  for (const v of values) {
    const neg = v.startsWith('-');
    const [i = '0', f = ''] = (neg ? v.slice(1) : v).split('.');
    const n = BigInt((i || '0') + f.padEnd(dp, '0'));
    total += neg ? -n : n;
  }
  const neg = total < 0n;
  const digits = (neg ? -total : total).toString().padStart(dp + 1, '0');
  const int = digits.slice(0, digits.length - dp);
  const frac = digits.slice(digits.length - dp).replace(/0+$/, '');
  return `${neg ? '-' : ''}${int}${frac ? `.${frac}` : ''}`;
}

/**
 * One session's bar from its base rows (ascending, any span of time). Rows
 * count by the rule `aggregateRth` (@hoko/market-hours) buckets the chart's
 * bars with: a row opening inside a regular span. The prices stay the
 * exchange's own strings (no float round trip): open of the first row, close
 * of the last, high / low of the extreme rows. A test holds this equal to
 * `aggregateRth` with the session as the single bucket.
 */
export function aggregateDay(
  rows: readonly Candle[],
  s: RthSession,
): StoredRthDay {
  const inSession = rows.filter((r) =>
    s.spans.some(([a, b]) => r.ts >= a && r.ts < b),
  );
  const base = {
    day: dayKeyOf(s.day),
    openTime: firstOpen(s),
    spans: rthDaySignature(s),
    version: RTH_DAILY_VERSION,
  };
  const first = inSession[0];
  const last = inSession.at(-1);
  if (!first || !last) {
    return {
      ...base,
      open: null,
      high: null,
      low: null,
      close: null,
      volume: null,
      empty: true,
    };
  }
  let high = first;
  let low = first;
  for (const r of inSession) {
    if (Number(r.high) > Number(high.high)) high = r;
    if (Number(r.low) < Number(low.low)) low = r;
  }
  return {
    ...base,
    open: first.open,
    high: high.high,
    low: low.low,
    close: last.close,
    volume: sumDecimalStrings(inSession.map((r) => r.volume)),
    empty: false,
  };
}

function toCandle(d: StoredRthDay): Candle | null {
  if (d.empty || d.open === null) return null;
  return {
    ts: d.openTime,
    open: d.open,
    high: d.high ?? d.open,
    low: d.low ?? d.open,
    close: d.close ?? d.open,
    volume: d.volume ?? '0',
  };
}

/**
 * Sessions to answer a read with: at least `limit` sessions that open before
 * `end`, oldest first. Long holidays (or a calendar gap) widen the window.
 */
function sessionsBefore(
  spec: TradFiSession,
  end: number,
  limit: number,
): RthSession[] {
  let back = Math.ceil(((limit * 7) / 5) * 1.2) * DAY_MS + 15 * DAY_MS;
  let out: RthSession[] = [];
  for (let i = 0; i < 4; i++) {
    out = rthSessions(spec, end - back, end).filter((s) => firstOpen(s) < end);
    if (out.length >= limit) break;
    back *= 2;
  }
  return out.slice(-limit);
}

/**
 * Rows from `from` up to the head: pages back from the head until a row at
 * or before `from` is in hand (a session is at most a day: one OKX page, one
 * or two Bitget pages). Ascending, deduplicated.
 */
async function rowsSince(
  fetchPage: RthPageFetcher,
  from: number,
  maxPages = 4,
): Promise<Candle[]> {
  const byTs = new Map<number, Candle>();
  let before: number | undefined;
  for (let i = 0; i < maxPages; i++) {
    const page = await fetchPage(before);
    if (page.length === 0) break;
    for (const c of page) byTs.set(c.ts, c);
    const earliest = page.reduce(
      (m, c) => Math.min(m, c.ts),
      Number.POSITIVE_INFINITY,
    );
    if (earliest <= from) break;
    before = earliest;
  }
  return [...byTs.values()]
    .filter((c) => c.ts >= from)
    .sort((a, b) => a.ts - b.ts);
}

export interface RthDailyRead {
  /** 1D RTH bars, ascending, each at its session's first open */
  bars: Candle[];
  /**
   * A closed session in the asked window is not stored yet (or stale): the
   * answer stops at the newest such day and the backfill is (or will be)
   * running — ask again later
   */
  backfilling: boolean;
  /** Nothing older exists at the exchange than the oldest bar here */
  genesis: boolean;
}

/**
 * Up to `limit` daily bars opening before `before` (absent = up to now, the
 * open session included). Stops at the first missing day, newest first.
 */
export async function readRthDaily(
  key: RthSeriesKey,
  spec: TradFiSession,
  q: { before?: number | undefined; limit: number },
  deps: {
    store: RthDailyStore;
    fetchPage: RthPageFetcher;
    now: () => number;
  },
): Promise<RthDailyRead> {
  const now = deps.now();
  const end = Math.min(q.before ?? now + 1, now + 1);
  const sessions = sessionsBefore(spec, end, q.limit);
  const first = sessions[0];
  const last = sessions.at(-1);
  if (!first || !last) return { bars: [], backfilling: false, genesis: false };
  const [rows, genesisAt] = await Promise.all([
    deps.store.days(key, dayKeyOf(first.day), dayKeyOf(last.day)),
    deps.store.genesis(key),
  ]);
  const byDay = new Map(rows.map((r) => [r.day, r]));
  let genesis = genesisAt === null ? null : genesisDayOf(spec, genesisAt);
  if (genesis !== null && currentDaysBefore(spec, genesis, byDay)) {
    // Valid stored days older than the recorded start (#1938 review): the
    // genesis is wrong, not the days. Read on past it; the backfill this
    // read starts drops it
    genesis = null;
  }
  const out: Candle[] = [];
  let backfilling = false;
  let atGenesis = false;
  for (let i = sessions.length - 1; i >= 0; i--) {
    const s = sessions[i] as RthSession;
    const dk = dayKeyOf(s.day);
    if (genesis !== null && dk < genesis) {
      atGenesis = true;
      break;
    }
    if (!isClosed(s, now)) {
      // Today (open, or closed less than the settle time ago): live, from
      // the head page. Only ever the newest session of a head request
      if (q.before === undefined && firstOpen(s) <= now) {
        const live = aggregateDay(
          await rowsSince(deps.fetchPage, firstOpen(s)),
          s,
        );
        const bar = toCandle(live);
        if (bar) out.push(bar);
      }
      continue;
    }
    const row = byDay.get(dk);
    if (!isCurrent(row, s)) {
      backfilling = true;
      break;
    }
    const bar = toCandle(row as StoredRthDay);
    if (bar) out.push(bar);
  }
  if (!backfilling && !atGenesis && genesis !== null) {
    // The window ended exactly on the genesis day
    atGenesis = dayKeyOf(first.day) <= genesis;
  }
  out.reverse();
  return { bars: out, backfilling, genesis: atGenesis };
}

/** Pacing and limits of one backfill run */
export interface RthBackfillBudget {
  /** Pause between pages (per exchange, see `rthPageGapMs`) */
  pageGapMs: number;
  /** Pages per run; a read that still finds holes starts the next run */
  maxPages: number;
  /** Tries per page (the first included) before the run ends */
  tries: number;
  /** First retry wait, doubled each time */
  retryBaseMs: number;
}

/**
 * Seconds between history pages, per exchange. The egress IP is shared with
 * every user's chart, so the backfill stays well under the limits:
 * OKX history candles allow 20 / 2s, Bitget throttled at 8–10 / s in #1471.
 */
export function rthPageGapMs(exchange: string): number {
  return exchange === 'bitget' ? 500 : 250;
}

export interface RthBackfillResult {
  pages: number;
  written: number;
  /** Reached the exchange's first candle this run */
  genesis: boolean;
  /** Every closed session down to genesis is stored */
  done: boolean;
  error?: string | undefined;
}

/**
 * Closed sessions, newest first, in windows going back from `now`; stops at
 * `stopDay` (exclusive) when given. Windows overlap at their edges, so a day
 * is yielded only once (strictly older than the last one).
 */
function* closedSessionsDesc(
  spec: TradFiSession,
  now: number,
  stopDay: string | null,
): Generator<RthSession> {
  let hi = now;
  let lastDay = Number.POSITIVE_INFINITY;
  // Far enough back for any listing; the exchange's empty page ends it first
  const floor = now - 30 * 365 * DAY_MS;
  while (hi > floor) {
    const lo = hi - 120 * DAY_MS;
    const ss = rthSessions(spec, lo, hi);
    for (let i = ss.length - 1; i >= 0; i--) {
      const s = ss[i] as RthSession;
      if (s.day >= lastDay || !isClosed(s, now)) continue;
      if (stopDay !== null && dayKeyOf(s.day) < stopDay) return;
      lastDay = s.day;
      yield s;
    }
    hi = lo;
  }
}

/**
 * One bounded backfill run of a series (the caller holds the series lock).
 * Walks closed sessions newest first; each run of missing / stale days is
 * fetched as one contiguous 15m run from the newest one's close back, and a
 * day is written once the run reaches its open (every row of the session in
 * hand). A stored day ends the run; the next missing day starts a new one at
 * its own close, so valid days are never fetched again. An empty page = the
 * exchange's first candle is behind us: the pending days that overlap data
 * (the listing stretch) are written as they exist and `genesis` recorded.
 */
export async function backfillRthDaily(
  key: RthSeriesKey,
  spec: TradFiSession,
  deps: {
    store: RthDailyStore;
    fetchPage: RthPageFetcher;
    now: () => number;
    sleep: (ms: number) => Promise<void>;
    log: (msg: string) => void;
    /**
     * Keeps the series lock (called before each page); false = it is no
     * longer ours, the run stops before asking for another page
     */
    renew?: () => Promise<boolean>;
  },
  budget: RthBackfillBudget,
): Promise<RthBackfillResult> {
  const now = deps.now();
  const [known, storedGenesis] = await Promise.all([
    deps.store.signatures(key),
    deps.store.genesis(key),
  ]);
  let genesis =
    storedGenesis === null ? null : genesisDayOf(spec, storedGenesis);
  if (genesis !== null && currentDaysBefore(spec, genesis, known)) {
    // A genesis the stored days contradict (written before #1938's review
    // fix): forget it and walk on to the real start
    await deps.store.clearGenesis(key);
    genesis = null;
  }
  const tag = `${key.exchange}:${key.env} ${key.symbol} ${key.priceType}`;
  const result: RthBackfillResult = {
    pages: 0,
    written: 0,
    genesis: false,
    done: false,
  };
  /** The run being fetched: its pending sessions, newest first */
  let pending: RthSession[] = [];
  /** Rows of the run not spent yet, by open time */
  let rows = new Map<number, Candle>();
  /** Next page: strictly earlier than this */
  let cursor = 0;
  /** Earliest row of the run so far: everything after it up to the cursor
   * start is in hand (contiguous) */
  let earliest = Number.POSITIVE_INFINITY;
  /** A run is going: the next missing day continues it without a reset */
  let runOpen = false;
  /** No candle earlier than this, once an empty page said so */
  let genesisAt: number | null = null;

  /** Pending sessions the fetched run fully covers (open reached) */
  const finishCovered = async () => {
    const done: StoredRthDay[] = [];
    while (pending.length > 0) {
      const s = pending[0] as RthSession;
      if (earliest > firstOpen(s)) break;
      const mine = [...rows.values()]
        .filter((c) => c.ts >= firstOpen(s) && c.ts < lastEnd(s))
        .sort((a, b) => a.ts - b.ts);
      done.push(aggregateDay(mine, s));
      pending.shift();
      // Rows at or after this session's open are spent
      for (const ts of rows.keys()) if (ts >= firstOpen(s)) rows.delete(ts);
    }
    if (done.length === 0) return;
    await deps.store.upsert(key, done);
    result.written += done.length;
  };
  /** One page with retries; undefined = every try failed */
  const fetchOne = async (): Promise<Candle[] | undefined> => {
    const at = new Date(cursor).toISOString();
    for (let t = 0; t < budget.tries; t++) {
      const started = deps.now();
      try {
        const page = await deps.fetchPage(cursor);
        deps.log(
          `[rth-daily] ${tag} before=${at} rows=${page.length} status=ok ms=${deps.now() - started}`,
        );
        result.error = undefined;
        return page;
      } catch (e) {
        const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
        deps.log(
          `[rth-daily] ${tag} before=${at} status=error try=${t + 1}/${budget.tries} ms=${deps.now() - started} ${msg}`,
        );
        result.error = msg;
        if (t + 1 < budget.tries) await deps.sleep(budget.retryBaseMs * 2 ** t);
      }
    }
    return undefined;
  };
  /** Fetches the current run until its pending sessions are written */
  const fetchRun = async (): Promise<'ok' | 'genesis' | 'budget' | 'error'> => {
    await finishCovered();
    while (pending.length > 0) {
      if (result.pages >= budget.maxPages) return 'budget';
      if (result.pages > 0) await deps.sleep(budget.pageGapMs);
      if (deps.renew && !(await deps.renew())) {
        result.error = 'lock lost';
        return 'error';
      }
      const page = await fetchOne();
      result.pages++;
      // A failed page ends the run; the day in progress is dropped with it
      if (page === undefined) return 'error';
      if (page.length === 0) {
        // No candle before the earliest row of the run (or before the
        // cursor, when the run's first page is the empty one)
        const at = Number.isFinite(earliest) ? earliest : cursor;
        if (currentDaysBefore(spec, genesisDayOf(spec, at), known)) {
          // Stored days older than that (#1938 review): the exchange had
          // data there, so this empty page is a glitch, not the start.
          // Recording it would hide those days for good; retry later
          result.error = `empty page before ${new Date(at).toISOString()} contradicts stored history`;
          return 'error';
        }
        // Sessions ending at or before the first candle have no data at
        // all; pending sessions that overlap data are the listing stretch,
        // written as they exist
        pending = pending.filter((s) => lastEnd(s) > at);
        earliest = Number.NEGATIVE_INFINITY;
        await finishCovered();
        genesisAt = at;
        return 'genesis';
      }
      for (const c of page) {
        if (c.ts >= cursor) continue;
        rows.set(c.ts, c);
        if (c.ts < earliest) earliest = c.ts;
      }
      // A page of nothing new (exchange ignored the cursor): treat as the end
      // rather than asking for the same page forever
      if (earliest >= cursor) return 'error';
      cursor = earliest;
      await finishCovered();
    }
    return 'ok';
  };
  const finish = (r: 'ok' | 'genesis' | 'budget' | 'error') => {
    if (r === 'genesis') result.genesis = true;
    result.done = r === 'ok' || r === 'genesis';
    if (r === 'error' && !result.error) result.error = 'no progress';
    return r !== 'ok';
  };

  try {
    for (const s of closedSessionsDesc(spec, now, genesis)) {
      if (isCurrent(known.get(dayKeyOf(s.day)), s)) {
        // A stored day ends the run: fetch what is pending, then jump
        if (pending.length > 0 && finish(await fetchRun())) return result;
        runOpen = false;
        continue;
      }
      if (!runOpen) {
        rows = new Map();
        cursor = lastEnd(s);
        earliest = Number.POSITIVE_INFINITY;
        runOpen = true;
      }
      pending.push(s);
      // Bound a run's memory; the cursor carries on with the next day
      if (pending.length >= 30 && finish(await fetchRun())) return result;
    }
    finish(pending.length > 0 ? await fetchRun() : 'ok');
    return result;
  } finally {
    if (result.genesis && genesisAt !== null) {
      await deps.store.setGenesis(key, genesisAt);
    }
  }
}

/**
 * Background runner: one run per series at a time in this process, one
 * across processes (`lock`), a cooldown after a failed run so a throttled
 * exchange is not hit again by the next read.
 *
 * Runs of one exchange queue behind each other (a lane per exchange): the
 * pacing in `rthPageGapMs` is per run, and the history limits are per IP —
 * on the first deploy every TradFi contract (× live / demo × price basis)
 * starts a backfill with its first chart load, and side by side they would
 * add up past Bitget's ~8 pages a second (2026-12-03: two Bitget series at
 * once already ran ~2.7 pages / s). Demo and live share the lane: same host,
 * same IP limit.
 */
export function createRthBackfiller(deps: {
  /**
   * Takes the series lock across processes; `fn` gets the renewal hook
   * (short TTL, renewed per page: a process killed mid-run — a deploy —
   * holds the series up for one TTL, not the length of a run)
   */
  lock: <T>(
    key: string,
    fn: (renew: () => Promise<boolean>) => Promise<T>,
  ) => Promise<{ acquired: true; value: T } | { acquired: false }>;
  run: (
    key: RthSeriesKey,
    spec: TradFiSession,
    renew: () => Promise<boolean>,
  ) => Promise<RthBackfillResult>;
  now: () => number;
  log: (msg: string) => void;
  /** Wait after a run that ended on an error */
  cooldownMs?: number;
}) {
  const running = new Map<string, Promise<void>>();
  const failedAt = new Map<string, number>();
  /** The last queued run per exchange (never rejects) */
  const lanes = new Map<string, Promise<void>>();
  const cooldown = deps.cooldownMs ?? 30_000;
  return {
    /** Starts a run unless one is going or cooling down; never throws */
    ensure(key: RthSeriesKey, spec: TradFiSession): Promise<void> {
      const lockKey = rthDailyLockKey(key);
      const going = running.get(lockKey);
      if (going) return going;
      const failed = failedAt.get(lockKey);
      if (failed !== undefined && deps.now() - failed < cooldown) {
        return Promise.resolve();
      }
      const lane = lanes.get(key.exchange) ?? Promise.resolve();
      const task = (async () => {
        await lane;
        try {
          const out = await deps.lock(lockKey, (renew) =>
            deps.run(key, spec, renew),
          );
          if (!out.acquired) return;
          const r = out.value;
          deps.log(
            `[rth-daily] ${lockKey} run: pages=${r.pages} written=${r.written} done=${r.done} genesis=${r.genesis}${r.error ? ` error=${r.error}` : ''}`,
          );
          if (r.error) failedAt.set(lockKey, deps.now());
          else failedAt.delete(lockKey);
        } catch (e) {
          failedAt.set(lockKey, deps.now());
          deps.log(
            `[rth-daily] ${lockKey} run failed: ${e instanceof Error ? e.message : String(e)}`,
          );
        } finally {
          running.delete(lockKey);
        }
      })();
      running.set(lockKey, task);
      lanes.set(key.exchange, task);
      void task.then(() => {
        if (lanes.get(key.exchange) === task) lanes.delete(key.exchange);
      });
      return task;
    },
    /** Whether a run of this series is going in this process */
    isRunning(key: RthSeriesKey): boolean {
      return running.has(rthDailyLockKey(key));
    },
  };
}
