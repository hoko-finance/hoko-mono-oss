import type { AlpacaCredentials, CandleInterval } from '@hoko/schemas';
import {
  type BarsRequest,
  type Candle,
  type Fetch,
  getJson,
  MarketDataError,
  type MarketDataQuote,
  type MarketDataSymbol,
} from './types';
import { ALPACA_DATA_BASE, alpacaHeaders } from './verify';

/**
 * Alpaca, free Basic plan (#2283): US stocks and ETFs. Behaviour measured
 * with a real free key on 2026-12-15 (#2281):
 *
 * - Bars default to the SIP feed (every US venue, overnight included). The
 *   free plan may not ask for the last 15 minutes of SIP: an explicit
 *   `end` within them is a 403, but **no `end` at all is a 200 capped at
 *   about now − 15m**. So the newest page sends no `end`; older pages send
 *   one, which is old enough by construction. IEX (real time, IEX's own
 *   trades only, no overnight, tiny volume) is not used for bars.
 * - History reaches back to 2016 at every timeframe; 200 requests / min.
 * - The asset list has no ETF flag, and names don't tell (QQQ is "Invesco
 *   QQQ Trust", GLD "SPDR Gold Trust") — see `looksLikeFund`.
 * - Snapshots: `feed=iex` works, `feed=sip` is 403 (recent SIP). The
 *   dialog's price is IEX's last trade, its change against the SIP
 *   previous daily bar.
 */

/** Trading API hosts: free accounts are paper; a live key answers on the other */
const ASSET_HOSTS = [
  'https://paper-api.alpaca.markets',
  'https://api.alpaca.markets',
] as const;

/** First bar the history pages may reach (bars start in 2016) */
const HISTORY_START = '2015-12-01T00:00:00Z';

/**
 * Asking for an `end` this close to now is refused on the free plan (the
 * 15 minutes, plus a minute of clock skew)
 */
const RECENT_SIP_MS = 16 * 60_000;

const TIMEFRAME: Record<CandleInterval, string> = {
  '1m': '1Min',
  '5m': '5Min',
  '15m': '15Min',
  '1H': '1Hour',
  '4H': '4Hour',
  '1D': '1Day',
};

/**
 * Alpaca's `exchange` → the listing prefix shown and used in `PREFIX:TICKER`,
 * TradingView's spelling (SPY is `AMEX:SPY` there: NYSE Arca kept the old
 * AMEX code). OTC is left out of the list: no venue, thin data, and not
 * what the 「行情」 page is for
 */
const PREFIX: Record<string, string> = {
  NASDAQ: 'NASDAQ',
  NYSE: 'NYSE',
  ARCA: 'AMEX',
  AMEX: 'AMEX',
  BATS: 'CBOE',
  TXSE: 'TXSE',
};

/**
 * Whether an asset is a fund (ETF / ETN / closed-end fund) by its name —
 * Alpaca has no flag. A name saying ETF / ETN / Fund is one; otherwise an
 * issuer brand counts unless the name reads as an operating company (JPM is
 * "JPMorgan Chase & Co.", IVZ "Invesco Ltd."). "Trust" alone is not a sign:
 * REITs are trusts too. Approximate on purpose (measured 2026-12-15: QQQ,
 * TQQQ, GLD, SPY, IVV, VOO, ARKK, IBIT right; AAPL, BRK.B, O, BX, JPM right):
 * a fund it misses still charts fine, it just sits on the Stocks tab
 */
const FUND_WORD_RE = /\b(ETF|ETFs|ETN|ETNs|Fund)\b/i;
const ISSUER_RE =
  /\b(iShares|SPDR|ProShares|Direxion|Invesco|Vanguard|Schwab|WisdomTree|VanEck|Global X|First Trust|Franklin|JPMorgan|Dimensional|ARK|Roundhill|Defiance|YieldMax|GraniteShares|Grayscale|Bitwise|21Shares|Amplify|Pacer|Xtrackers|Avantis)\b/i;
/** Operating companies whose names happen to contain a brand word */
const COMPANY_RE =
  /(Common Stock|Class [A-C]\b|\bInc\b|\bCorp\b|Corporation|\bLtd\b|\bplc\b|& Co\b|\bCompany\b|\bHoldings\b|\bGroup\b|\bN\.V\.|\bS\.A\.)/i;

export function looksLikeFund(name: string): boolean {
  if (FUND_WORD_RE.test(name)) return true;
  return ISSUER_RE.test(name) && !COMPANY_RE.test(name);
}

interface AlpacaAsset {
  symbol: string;
  name: string;
  exchange: string;
  status: string;
  tradable: boolean;
}

/** The active US equity list as symbol rows (stocks and funds, OTC dropped) */
export async function alpacaSymbols(
  creds: AlpacaCredentials,
  fetchImpl: Fetch = fetch,
): Promise<MarketDataSymbol[]> {
  let last: unknown;
  for (const host of ASSET_HOSTS) {
    try {
      const rows = await getJson<AlpacaAsset[]>(
        fetchImpl,
        `${host}/v2/assets?status=active&asset_class=us_equity`,
        alpacaHeaders(creds),
      );
      return rows.flatMap((r) => {
        const prefix = PREFIX[r.exchange];
        if (!prefix || r.status !== 'active') return [];
        return [
          {
            ticker: r.symbol,
            description: r.name,
            type: looksLikeFund(r.name) ? ('etf' as const) : ('stock' as const),
            prefix,
          },
        ];
      });
    } catch (err) {
      // A paper key is refused by the live host and the other way round:
      // only an auth refusal moves on to the other host
      if (
        err instanceof MarketDataError &&
        err.failure === 'credentials_invalid'
      ) {
        last = err;
        continue;
      }
      throw err;
    }
  }
  throw last;
}

interface AlpacaBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/**
 * Up to `limit` bars before `before` (or up to now − 15m), oldest first —
 * `/perps/candles`' shape. Newest first from Alpaca (`sort=desc`), so one
 * page is the newest `limit`
 */
export async function alpacaBars(
  creds: AlpacaCredentials,
  req: BarsRequest,
  fetchImpl: Fetch = fetch,
  now = Date.now(),
): Promise<Candle[]> {
  const q = new URLSearchParams({
    timeframe: TIMEFRAME[req.interval],
    start: HISTORY_START,
    limit: String(Math.min(req.limit, 10_000)),
    sort: 'desc',
    adjustment: 'split',
  });
  // An `end` inside the last 15 minutes is refused; leave it off and drop
  // what isn't before the cursor instead
  const sendEnd = req.before !== undefined && req.before <= now - RECENT_SIP_MS;
  if (sendEnd) q.set('end', new Date((req.before as number) - 1).toISOString());
  const body = await getJson<{ bars?: AlpacaBar[] | null }>(
    fetchImpl,
    `${ALPACA_DATA_BASE}/v2/stocks/${encodeURIComponent(req.ticker)}/bars?${q}`,
    alpacaHeaders(creds),
  );
  const bars = (body.bars ?? [])
    .map((b) => ({
      ts: Date.parse(b.t),
      open: String(b.o),
      high: String(b.h),
      low: String(b.l),
      close: String(b.c),
      volume: String(b.v),
    }))
    .filter((b) => req.before === undefined || b.ts < req.before);
  return bars.reverse();
}

interface AlpacaSnapshot {
  latestTrade?: { p: number; t: string };
  prevDailyBar?: { c: number };
  dailyBar?: { c: number; t: string };
}

/** Last price (IEX, real time) and previous close per ticker */
export async function alpacaQuotes(
  creds: AlpacaCredentials,
  tickers: readonly string[],
  fetchImpl: Fetch = fetch,
): Promise<MarketDataQuote[]> {
  const q = new URLSearchParams({ symbols: tickers.join(','), feed: 'iex' });
  const body = await getJson<Record<string, AlpacaSnapshot | null>>(
    fetchImpl,
    `${ALPACA_DATA_BASE}/v2/stocks/snapshots?${q}`,
    alpacaHeaders(creds),
  );
  return tickers.flatMap((ticker) => {
    const s = body[ticker];
    const trade = s?.latestTrade;
    if (!trade) return [];
    return [
      {
        ticker,
        price: String(trade.p),
        prevClose: s.prevDailyBar ? String(s.prevDailyBar.c) : null,
        ts: Date.parse(trade.t),
      },
    ];
  });
}
