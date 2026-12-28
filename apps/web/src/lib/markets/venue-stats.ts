import type { ExchangeId, Ticker } from '@hoko/schemas';
import { useQuery } from '@tanstack/react-query';
import { livePollInterval } from '@/lib/market-live';
import { tickerOpenInterest, tickerTurnover } from '@/lib/perp-market';
import { USD_QUOTE, venueJson } from './venue-turnover';

/**
 * The 24h figures of one contract as the 「行情」 page writes them: under each
 * window's status line, the active window's also in the page title. A venue
 * that doesn't give a figure leaves it out (spot has no open interest) —
 * missing, never zero.
 */
export interface MarketStats {
  last?: number | undefined;
  /** Percent, 1.25 = +1.25% */
  changePct?: number | undefined;
  /** The price 24h ago, to work the change out against a newer price */
  open24h?: number | undefined;
  /** Dollars */
  turnover24h?: number | undefined;
  /** Dollars */
  openInterest?: number | undefined;
}

const positive = (v: unknown): number | undefined => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

const pctOf = (last: number | undefined, open: number | undefined) =>
  last !== undefined && open !== undefined
    ? ((last - open) / open) * 100
    : undefined;

/** Our own venues' ticker */
export function statsOfTicker(tk: Ticker): MarketStats {
  const last = positive(tk.last);
  const pct = Number(tk.change24hPct);
  return {
    last,
    changePct: last !== undefined && Number.isFinite(pct) ? pct : undefined,
    open24h: positive(tk.open24h),
    turnover24h: positive(tickerTurnover(tk)),
    openInterest: positive(tickerOpenInterest(tk)),
  };
}

/**
 * Binance's 24h ticker of one symbol (futures, or spot MINI: the fields read
 * here are in both) and, for a perp, its open interest in base. Dollar
 * amounts only on a dollar-pegged quote: `ETHBTC`'s turnover is in BTC
 */
export function binanceStats(ticker: unknown, interest?: unknown): MarketStats {
  const r = (ticker ?? {}) as Record<string, unknown>;
  const last = positive(r.lastPrice);
  const open24h = positive(r.openPrice);
  const usd = typeof r.symbol === 'string' && USD_QUOTE.test(r.symbol);
  const oi = positive(
    (interest as { openInterest?: unknown } | undefined)?.openInterest,
  );
  return {
    last,
    open24h,
    changePct: pctOf(last, open24h),
    turnover24h: usd ? positive(r.quoteVolume) : undefined,
    openInterest:
      usd && oi !== undefined && last !== undefined ? oi * last : undefined,
  };
}

/**
 * Hyperliquid's `metaAndAssetCtxs` of one dex, by coin. Open interest is in
 * the coin; `midPx` is null on a coin with an empty book, the mark is always
 * there
 */
export function hyperliquidStats(body: unknown): Record<string, MarketStats> {
  const out: Record<string, MarketStats> = {};
  if (!Array.isArray(body)) return out;
  const [meta, ctxs] = body as [
    { universe?: { name?: unknown }[] } | undefined,
    Record<string, unknown>[] | undefined,
  ];
  if (!Array.isArray(meta?.universe) || !Array.isArray(ctxs)) return out;
  meta.universe.forEach((u, i) => {
    const c = ctxs[i];
    if (typeof u?.name !== 'string' || !c) return;
    const mark = positive(c.markPx);
    const last = positive(c.midPx) ?? mark;
    const open24h = positive(c.prevDayPx);
    const oi = positive(c.openInterest);
    out[u.name] = {
      last,
      open24h,
      changePct: pctOf(last, open24h),
      turnover24h: positive(c.dayNtlVlm),
      openInterest:
        oi !== undefined && mark !== undefined ? oi * mark : undefined,
    };
  });
  return out;
}

async function fetchBinance(
  ticker: string,
  signal: AbortSignal,
): Promise<MarketStats> {
  const perp = ticker.endsWith('.P');
  const symbol = encodeURIComponent(perp ? ticker.slice(0, -2) : ticker);
  if (!perp)
    return binanceStats(
      await venueJson(
        `https://api.binance.com/api/v3/ticker/24hr?symbol=${symbol}&type=MINI`,
        { signal },
      ),
    );
  const fapi = 'https://fapi.binance.com/fapi/v1';
  const [tk, oi] = await Promise.all([
    venueJson(`${fapi}/ticker/24hr?symbol=${symbol}`, { signal }),
    // Without it the rest still show
    venueJson(`${fapi}/openInterest?symbol=${symbol}`, { signal }).catch(
      () => undefined,
    ),
  ]);
  return binanceStats(tk, oi);
}

/**
 * The page's extra venues, asked by the browser like their candles. Binance
 * answers per symbol (request weight 1 + 1). Hyperliquid only per dex,
 * ~72 KB a time: every window on the dex shares one answer, and it is asked
 * less often — the price shown follows the chart's own candles meanwhile
 */
export function useExtraVenueStats(
  venue: ExchangeId | undefined,
  ticker: string,
  background = false,
): MarketStats | undefined {
  const binance = useQuery({
    queryKey: ['markets-venue-stats', 'binance', ticker],
    queryFn: ({ signal }) => fetchBinance(ticker, signal),
    enabled: venue === 'binance',
    refetchInterval: livePollInterval(10_000),
    refetchIntervalInBackground: background,
    retry: false,
  });
  const dex = ticker.includes(':') ? ticker.slice(0, ticker.indexOf(':')) : '';
  const hyperliquid = useQuery({
    queryKey: ['markets-venue-stats', 'hyperliquid', dex],
    queryFn: async ({ signal }) =>
      hyperliquidStats(
        await venueJson('https://api.hyperliquid.xyz/info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'metaAndAssetCtxs', dex }),
          signal,
        }),
      ),
    enabled: venue === 'hyperliquid',
    refetchInterval: livePollInterval(30_000),
    refetchIntervalInBackground: background,
    retry: false,
  });
  if (venue === 'binance') return binance.data;
  if (venue === 'hyperliquid') return hyperliquid.data?.[ticker];
  return undefined;
}

/** The figures against a newer price than the venue's answer came with */
export function statsAt(
  stats: MarketStats | undefined,
  last: number | undefined,
): MarketStats | undefined {
  if (last === undefined) return stats;
  return {
    ...stats,
    last,
    changePct: pctOf(last, stats?.open24h) ?? stats?.changePct,
  };
}
