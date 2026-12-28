import type { ExchangeId } from '@hoko/schemas';

/**
 * 24h turnover of the 「行情」 page's extra venues (Binance, Hyperliquid),
 * for the symbol search. Our own venues' contract list already carries it;
 * Vela's providers list symbols without quotes, so this asks the venue
 * itself, from the browser like Vela does (same hosts, already in the
 * site's CSP `connect-src`).
 *
 * Measured 2026-12-24, all gzipped or small: Binance futures 69 KB (request
 * weight 40), Binance spot MINI 83 KB (80), Hyperliquid ~72 KB per dex.
 *
 * - Binance: `quoteVolume` of `GET /fapi/v1/ticker/24hr` and
 *   `GET /api/v3/ticker/24hr?type=MINI`. It is in the quote asset, so only
 *   dollar-pegged quotes are kept (`ETHBTC` would read as dollars).
 *   api.binance.com only: where Vela falls back to Binance.US its rows get
 *   no turnover, rather than the other exchange's.
 * - Hyperliquid: `dayNtlVlm` of `metaAndAssetCtxs`, dollars (checked against
 *   `dayBaseVlm` × price), one request per perp dex. `allPerpMetas` covers
 *   every dex at once but answers the metas alone, without volumes.
 */

/** Venue ticker as Vela lists it (`BTCUSDT.P`, `BTC`, `xyz:AAPL`) → dollars */
export type VenueTurnover = Record<string, number>;

/** A dollar-pegged quote at the end of a Binance symbol */
export const USD_QUOTE = /(USDT|USDC|USD1|FDUSD|U)$/;

const dollars = (v: unknown): number | undefined => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** Binance 24h tickers; `suffix` is what Vela adds to a perp's symbol */
export function binanceTurnover(
  body: unknown,
  suffix: '' | '.P',
): VenueTurnover {
  const out: VenueTurnover = {};
  if (!Array.isArray(body)) return out;
  for (const r of body as { symbol?: unknown; quoteVolume?: unknown }[]) {
    const v = dollars(r?.quoteVolume);
    if (typeof r?.symbol !== 'string' || v === undefined) continue;
    if (USD_QUOTE.test(r.symbol)) out[`${r.symbol}${suffix}`] = v;
  }
  return out;
}

/** Hyperliquid `metaAndAssetCtxs`: `[{ universe }, ctxs]`, paired by index */
export function hyperliquidTurnover(body: unknown): VenueTurnover {
  const out: VenueTurnover = {};
  if (!Array.isArray(body)) return out;
  const [meta, ctxs] = body as [
    { universe?: { name?: unknown }[] } | undefined,
    { dayNtlVlm?: unknown }[] | undefined,
  ];
  if (!Array.isArray(meta?.universe) || !Array.isArray(ctxs)) return out;
  meta.universe.forEach((u, i) => {
    const v = dollars(ctxs[i]?.dayNtlVlm);
    if (typeof u?.name === 'string' && v !== undefined) out[u.name] = v;
  });
  return out;
}

/** The dexes the listed tickers trade on, the main one (`''`) included */
export function hyperliquidDexes(tickers: readonly string[]): string[] {
  return [
    ...new Set(
      tickers.map((s) => (s.includes(':') ? s.slice(0, s.indexOf(':')) : '')),
    ),
  ];
}

export async function venueJson(
  url: string,
  init: RequestInit,
): Promise<unknown> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${new URL(url).host} ${res.status}`);
  return res.json();
}

/**
 * The venue's turnover by ticker. One market failing leaves its rows
 * without a number; only all of them failing is an error
 */
export async function fetchVenueTurnover(
  venue: ExchangeId,
  /** The tickers the venue lists (which Hyperliquid dexes to ask) */
  tickers: readonly string[],
  signal: AbortSignal,
): Promise<VenueTurnover> {
  const parts: Promise<VenueTurnover>[] =
    venue === 'binance'
      ? [
          venueJson('https://fapi.binance.com/fapi/v1/ticker/24hr', {
            signal,
          }).then((b) => binanceTurnover(b, '.P')),
          venueJson(
            'https://api.binance.com/api/v3/ticker/24hr?type=MINI&symbolStatus=TRADING',
            { signal },
          ).then((b) => binanceTurnover(b, '')),
        ]
      : venue === 'hyperliquid'
        ? hyperliquidDexes(tickers).map((dex) =>
            venueJson('https://api.hyperliquid.xyz/info', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ type: 'metaAndAssetCtxs', dex }),
              signal,
            }).then(hyperliquidTurnover),
          )
        : [];
  const done = await Promise.allSettled(parts);
  const failed = done.find((d) => d.status === 'rejected');
  if (failed && done.every((d) => d.status === 'rejected')) throw failed.reason;
  return Object.assign(
    {},
    ...done.map((d) => (d.status === 'fulfilled' ? d.value : {})),
  );
}
