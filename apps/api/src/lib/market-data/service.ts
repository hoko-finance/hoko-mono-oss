import {
  type CandleInterval,
  configuredSources,
  finestIntervalOf,
  isKeyedSource,
  type MarketDataAssetClass,
  type MarketDataProvider,
  type MarketDataSource,
  PER_TICKER_CLASSES,
  resolveMarketDataSource,
  servesInterval,
  tickerEntitled,
} from '@hoko/schemas';
import { alpacaBars, alpacaQuotes, alpacaSymbols } from './alpaca';
import { cachedPerUser } from './cache';
import {
  loadMarketDataCredentials,
  noteMarketDataEntitlement,
  noteMarketDataTickerEntitlement,
  readMarketDataSettings,
} from './credentials';
import { indexClassFlag } from './entitlements';
import {
  futuresRoot,
  massiveBars,
  massiveForexSymbols,
  massiveFrontContract,
  massiveFuturesBars,
  massiveSearchStocks,
  massiveStaticSymbols,
  quoteFromDaily,
} from './massive';
import { spendMassiveCall } from './quota';
import {
  type BarsRequest,
  type Candle,
  MarketDataError,
  type MarketDataQuote,
  type MarketDataSymbol,
} from './types';
import {
  yahooBars,
  yahooForexSymbols,
  yahooNamed,
  yahooQuote,
  yahooSearch,
} from './yahoo';

/**
 * The 「行情」 page's stocks / ETF / forex / futures / index data, by class
 * (#2283). The api picks the vendor (`resolveMarketDataSource`: the user's
 * choice if that key is there, else the class's coverage order), calls it
 * with the **user's own key**, and caches per user — the free tiers license
 * the key holder alone, so nothing fetched with one user's key is served to
 * another. Yahoo (#2318) has no key: its answers are cached under `yahoo:`
 * for every user who switched it on — fewer calls is the only lever on its
 * unannounced rate limits.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;

/**
 * How long answers keep. Massive's free data stops at the previous close
 * and costs 1 of 5 calls a minute, so it keeps long; Alpaca moves (15 min
 * behind) and allows 200 a minute
 */
const TTL = {
  alpacaList: 24 * HOUR,
  alpacaNewest: MIN,
  alpacaQuote: 15_000,
  massiveSearch: 24 * HOUR,
  massiveForexList: 7 * 24 * HOUR,
  massiveNewest: 10 * MIN,
  massiveQuote: 10 * MIN,
  frontContract: 6 * HOUR,
  /** Pages before a cursor: closed bars, they don't change */
  history: HOUR,
  yahooNewest: MIN,
  yahooQuote: 30_000,
  yahooSearch: 24 * HOUR,
} as const;

/** Rows a symbol answer carries at most */
const MAX_SYMBOLS = 50;

/** Shown when nothing is typed (the list is ~14k rows) */
const STOCK_LEADERS = [
  'AAPL',
  'NVDA',
  'MSFT',
  'TSLA',
  'AMZN',
  'GOOGL',
  'META',
  'AVGO',
  'AMD',
  'NFLX',
  'COIN',
  'MSTR',
  'PLTR',
];
const ETF_LEADERS = [
  'SPY',
  'QQQ',
  'VOO',
  'IVV',
  'VTI',
  'TQQQ',
  'SQQQ',
  'SOXL',
  'IWM',
  'GLD',
  'TLT',
  'IBIT',
  'ARKK',
];

/** Where a request goes, and what the key's plan is known to say of it */
interface SourceAt {
  source: MarketDataSource;
  cls: MarketDataAssetClass;
  /** Set for a per-ticker class (indices): the answer is noted under it */
  ticker?: string;
  /** Whether the plan includes it (undefined = never told) */
  known: boolean | undefined;
  /**
   * Which key the answer will be about: the source key's `verifiedAt` as
   * this request read it (it changes exactly when a key is saved). A note
   * carries it, so an answer the old key earned never lands on its
   * replacement
   */
  keyAsOf: string | null;
}

/**
 * The vendor serving `cls` for this user, or `no_source` — which includes a
 * class every key's plan lacks (#2311). With `ticker`, a per-ticker class
 * (indices) reads that ticker's answer: one refused index doesn't stand for
 * the others
 */
export async function sourceOf(
  userId: string,
  cls: MarketDataAssetClass,
  ticker?: string,
): Promise<SourceAt> {
  const settings = await readMarketDataSettings(userId);
  const configured = configuredSources(settings);
  const entitlements = Object.fromEntries(
    settings.providers.map((p) => [p.provider, p.entitlements]),
  );
  const source = resolveMarketDataSource(
    cls,
    settings.routing,
    configured,
    entitlements,
  );
  if (!source) throw new MarketDataError('no_source', cls);
  if (!isKeyedSource(source)) {
    // No key, no plan: nothing to note against
    return { source, cls, known: undefined, keyAsOf: null };
  }
  const perTicker = ticker !== undefined && PER_TICKER_CLASSES.includes(cls);
  return {
    source,
    cls,
    ...(perTicker ? { ticker } : {}),
    known: perTicker
      ? tickerEntitled(entitlements[source], cls, ticker)
      : entitlements[source]?.[cls],
    keyAsOf:
      settings.providers.find((p) => p.provider === source)?.verifiedAt ?? null,
  };
}

export async function sourceFor(
  userId: string,
  cls: MarketDataAssetClass,
): Promise<MarketDataSource> {
  return (await sourceOf(userId, cls)).source;
}

/**
 * Whether a refusal of this bars request speaks for the whole class — or,
 * for indices, the ticker (#2315 review). A plan refuses more than classes:
 * a timeframe, how recent, how far back (Massive's free stocks are
 * end-of-day; Alpaca's free plan refuses SIP bars from the last 15 minutes).
 * Recorded as "the class isn't in the plan", such an answer hid the class
 * for good: its source is then skipped, so nothing ever asks again, and only
 * re-saving the key cleared it.
 *
 * So only a request shaped like the save's own probes counts: Massive, daily
 * bars, the newest page — the shape measured against the free plan
 * (2026-12-15: stocks, forex and included indices answer it; a class or
 * index outside the plan is refused). Alpaca never counts: every Alpaca plan
 * has stocks and ETFs, so its 403 is always about something else. Any other
 * refusal still fails the request with `plan_not_entitled` — the window says
 * so — and is asked again next time.
 */
export function refusalSpeaksForClass(
  source: MarketDataSource,
  req: Pick<BarsRequest, 'interval' | 'before'>,
): boolean {
  return (
    source === 'massive' && req.interval === '1D' && req.before === undefined
  );
}

/**
 * A vendor call, its answer noted against the key's plan (#2311): a refusal
 * that speaks for the class (`classRefusal`: `refusalSpeaksForClass`, or a
 * lookup with no timeframe to refuse) marks the class — or, for indices,
 * that one ticker — as not included (the next request finds another source,
 * `no_source`, or is refused without a vendor call; the settings page and
 * the search say why); the first success where nothing was known marks it
 * included. A note is for the key the request read (`keyAsOf`) and dropped
 * if that key was replaced meanwhile. A failure to note is logged, never the
 * request's failure
 */
async function noting<T>(
  userId: string,
  at: SourceAt,
  classRefusal: boolean,
  call: () => Promise<T>,
): Promise<T> {
  const { keyAsOf, source } = at;
  const write = async (included: boolean) => {
    if (keyAsOf === null || !isKeyedSource(source)) return;
    const asOf = new Date(keyAsOf);
    await (at.ticker === undefined
      ? noteMarketDataEntitlement(userId, source, at.cls, included, asOf)
      : noteMarketDataTickerEntitlement(
          userId,
          source,
          at.cls,
          at.ticker,
          included,
          indexClassFlag,
          asOf,
        ));
  };
  return withPlanNotes(
    (included) =>
      write(included).catch((e) =>
        console.warn('market-data: entitlement note failed', e),
      ),
    at.known,
    classRefusal,
    call,
  );
}

/**
 * `noting`'s rule, with the note injected (tested on its own). A success
 * always counts — data came back, whatever was asked; a refusal only when
 * `classRefusal`
 */
export async function withPlanNotes<T>(
  note: (included: boolean) => Promise<unknown>,
  known: boolean | undefined,
  classRefusal: boolean,
  call: () => Promise<T>,
): Promise<T> {
  try {
    const out = await call();
    if (known === undefined) await note(true);
    return out;
  } catch (e) {
    if (
      classRefusal &&
      e instanceof MarketDataError &&
      e.failure === 'plan_not_entitled'
    ) {
      await note(false);
    }
    throw e;
  }
}

/**
 * The user's key for `p`, called only from inside a cache miss's fetcher: a
 * hit needs no key, and loading it is a query plus a decrypt on every poll
 * (PR #2301 review). Serving stays tied to the key's presence without it:
 * `sourceFor` runs before every cache lookup and answers `no_source` once
 * the key is gone, and deleting it also drops the user's entries
 * (`forgetUser`)
 */
async function keyOf<P extends MarketDataProvider>(userId: string, p: P) {
  const creds = await loadMarketDataCredentials(userId, p);
  // Deleted between the source check and here
  if (!creds) throw new MarketDataError('no_source', p);
  return creds;
}

/** Spends a Massive call, then makes it */
async function viaMassive<T>(userId: string, call: () => Promise<T>) {
  await spendMassiveCall(userId);
  return call();
}

/**
 * Exact ticker first, then ticker prefix, then the rest in list order;
 * matches ticker or name. Empty query: `leaders` in their order, then the
 * list's own
 */
export function rankSymbols(
  rows: readonly MarketDataSymbol[],
  query: string,
  leaders: readonly string[] = [],
): MarketDataSymbol[] {
  const q = query.trim().toUpperCase();
  if (!q) {
    const lead = leaders.flatMap((t) => rows.filter((r) => r.ticker === t));
    const rest = rows.filter((r) => !leaders.includes(r.ticker));
    return [...lead, ...rest].slice(0, MAX_SYMBOLS);
  }
  const score = (r: MarketDataSymbol) => {
    const t = r.ticker.toUpperCase();
    if (t === q) return 0;
    if (t.startsWith(q)) return 1;
    if (t.includes(q)) return 2;
    if (r.description.toUpperCase().includes(q)) return 3;
    return -1;
  };
  return rows
    .map((r, i) => ({ r, i, s: score(r) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => a.s - b.s || a.i - b.i)
    .slice(0, MAX_SYMBOLS)
    .map((x) => x.r);
}

export async function searchSymbols(
  userId: string,
  cls: MarketDataAssetClass,
  query: string,
): Promise<{
  source: MarketDataSource;
  finest: CandleInterval;
  symbols: MarketDataSymbol[];
}> {
  const source = await sourceFor(userId, cls);
  const finest = finestIntervalOf(source, cls);
  // Coverage and the finest table disagree: a table edit missed one
  if (!finest) throw new MarketDataError('no_source', `${source}/${cls}`);
  const symbols = await symbolsFrom(userId, source, cls, query.trim());
  return { source, finest, symbols };
}

async function symbolsFrom(
  userId: string,
  source: MarketDataSource,
  cls: MarketDataAssetClass,
  q: string,
): Promise<MarketDataSymbol[]> {
  if (cls === 'futures' || cls === 'index') {
    return rankSymbols(massiveStaticSymbols(cls), q);
  }
  if (source === 'yahoo') return yahooSymbolsFor(cls, q);
  if (source === 'alpaca') {
    const all = await cachedPerUser(
      `${userId}:alpaca:list`,
      TTL.alpacaList,
      async () => alpacaSymbols(await keyOf(userId, 'alpaca')),
    );
    const rows = all.filter((r) => r.type === cls);
    const leaders = cls === 'etf' ? ETF_LEADERS : STOCK_LEADERS;
    return rankSymbols(rows, q, leaders);
  }
  if (cls === 'forex') {
    const all = await cachedPerUser(
      `${userId}:massive:fx`,
      TTL.massiveForexList,
      // Up to three pages, each one of the key's calls
      async () =>
        massiveForexSymbols(await keyOf(userId, 'massive'), {
          beforePage: () => spendMassiveCall(userId),
        }),
    );
    return rankSymbols(all, q);
  }
  // Stocks / ETFs on Massive: one search request per typed query
  if (!q) return [];
  const rows = await cachedPerUser(
    `${userId}:massive:search:${cls}:${q.toUpperCase()}`,
    TTL.massiveSearch,
    async () => {
      const creds = await keyOf(userId, 'massive');
      return viaMassive(userId, () =>
        massiveSearchStocks(creds, cls as 'stock' | 'etf', q),
      );
    },
  );
  return rankSymbols(rows, q);
}

/** Yahoo's lists: forex fixed, stocks / ETFs by its search (shared cache) */
async function yahooSymbolsFor(
  cls: 'stock' | 'etf' | 'forex',
  q: string,
): Promise<MarketDataSymbol[]> {
  if (cls === 'forex') return rankSymbols(yahooForexSymbols(), q);
  if (!q) {
    const leaders = cls === 'etf' ? ETF_LEADERS : STOCK_LEADERS;
    return cachedPerUser(`yahoo:leaders:${cls}`, TTL.yahooSearch, () =>
      yahooNamed(cls, leaders),
    );
  }
  const rows = await cachedPerUser(
    `yahoo:search:${cls}:${q.toUpperCase()}`,
    TTL.yahooSearch,
    () => yahooSearch(cls, q),
  );
  return rankSymbols(rows, q);
}

export async function bars(
  userId: string,
  cls: MarketDataAssetClass,
  req: BarsRequest,
): Promise<Candle[]> {
  const at = await sourceOf(userId, cls, req.ticker);
  const { source } = at;
  // An index this key's plan is known to refuse: answered without spending
  // one of the key's calls on a certain 403
  if (at.ticker !== undefined && at.known === false) {
    throw new MarketDataError('plan_not_entitled', `${cls}:${req.ticker}`);
  }
  if (!servesInterval(source, cls, req.interval)) {
    throw new MarketDataError('interval_not_served', req.interval);
  }
  const page = req.before === undefined ? 'new' : String(req.before);
  if (source === 'yahoo') {
    return cachedPerUser(
      `yahoo:bars:${cls}:${req.ticker}:${req.interval}:${req.limit}:${page}`,
      req.before === undefined ? TTL.yahooNewest : TTL.history,
      () => yahooBars(cls, req),
    );
  }
  const classRefusal = refusalSpeaksForClass(source, req);
  const key = `${userId}:${source}:bars:${cls}:${req.ticker}:${req.interval}:${req.limit}:${page}`;

  if (source === 'alpaca') {
    return cachedPerUser(
      key,
      req.before === undefined ? TTL.alpacaNewest : TTL.history,
      async () =>
        noting(userId, at, classRefusal, async () =>
          alpacaBars(await keyOf(userId, 'alpaca'), req),
        ),
    );
  }
  const ttl = req.before === undefined ? TTL.massiveNewest : TTL.history;
  if (cls === 'futures') {
    const root = futuresRoot(req.ticker);
    if (!root) throw new MarketDataError('not_found', req.ticker);
    const contract = await cachedPerUser(
      `${userId}:massive:front:${root}`,
      TTL.frontContract,
      async () => {
        const creds = await keyOf(userId, 'massive');
        // A contract lookup has no timeframe to refuse: a refusal is
        // about futures
        return noting(userId, at, true, () =>
          viaMassive(userId, () => massiveFrontContract(creds, root)),
        );
      },
    );
    return cachedPerUser(key, ttl, async () => {
      const creds = await keyOf(userId, 'massive');
      return noting(userId, at, classRefusal, () =>
        viaMassive(userId, () => massiveFuturesBars(creds, contract, req)),
      );
    });
  }
  return cachedPerUser(key, ttl, async () => {
    const creds = await keyOf(userId, 'massive');
    return noting(userId, at, classRefusal, () =>
      viaMassive(userId, () => massiveBars(creds, cls, req)),
    );
  });
}

export async function quote(
  userId: string,
  cls: MarketDataAssetClass,
  ticker: string,
): Promise<MarketDataQuote | null> {
  const source = await sourceFor(userId, cls);
  if (source === 'yahoo') {
    return cachedPerUser(`yahoo:quote:${cls}:${ticker}`, TTL.yahooQuote, () =>
      yahooQuote(cls, ticker),
    );
  }
  if (source === 'alpaca') {
    const [q] = await cachedPerUser(
      `${userId}:alpaca:quote:${ticker}`,
      TTL.alpacaQuote,
      async () => alpacaQuotes(await keyOf(userId, 'alpaca'), [ticker]),
    );
    return q ?? null;
  }
  // Massive's free plan has no snapshots: the last two daily bars. Not
  // shared with the chart's pages (the bars cache key includes `limit`, and
  // the chart asks up to 300 a page), so each miss here spends one of the
  // key's 5 calls a minute — two for futures when the front contract isn't
  // cached yet. Kept for 10 minutes for that reason
  const daily = await cachedPerUser(
    `${userId}:massive:quote:${cls}:${ticker}`,
    TTL.massiveQuote,
    () => bars(userId, cls, { ticker, interval: '1D', limit: 2 }),
  );
  return quoteFromDaily(ticker, daily);
}
