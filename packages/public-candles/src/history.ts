import type { Candle, CandleInterval, CandlePriceType } from '@hoko/schemas';
import {
  BITGET_PUBLIC_REST,
  type BitgetCandleRaw,
  bitgetHistoryCandlesParams,
  bitgetHistoryRows,
  bitgetRows,
} from './bitget';
import {
  candleIntervalToOkxBar,
  mapOkxCandle,
  mapOkxReferenceCandle,
  OKX_DEMO_HEADERS,
  OKX_PUBLIC_REST,
  type OkxCandleRaw,
  okxCandlesQuery,
  okxPerpInstId,
  perpIndexInstId,
} from './okx';

/**
 * One perp history page fetched straight from the exchange's public REST by
 * the browser (#2407): the request, and how to read the answer into the same
 * candles `/perps/candles` would return for it.
 */
export interface DirectHistoryRequest {
  url: string;
  /** Request headers: OKX demo's `x-simulated-trading`, else none */
  headers: Record<string, string>;
  /**
   * The JSON body → candles, ascending, strictly before `before`. Throws on
   * an error envelope (the caller falls back to the api)
   */
  parse(body: unknown): Candle[];
}

export interface DirectHistoryArgs {
  exchange: string;
  simulated: boolean;
  /** Unified perp symbol (`BTC-USDT-PERP`) */
  symbol: string;
  interval: CandleInterval;
  priceType: CandlePriceType;
  /** Strictly earlier than this open time (ms) */
  before: number;
  limit: number;
}

/**
 * The direct request for one history page, or null where the browser can't
 * fetch it (the caller asks the api):
 * - OKX live and demo: CORS echoes the page's origin, and the preflight lets
 *   `x-simulated-trading` through (measured 2026-12-17, `max-age: 3`).
 * - Bitget live: `Access-Control-Allow-Origin: *`.
 * - **Bitget demo: no** — the preflight for its `paptrading` header answers
 *   403 (same day), and its candles are not the live ones (1D only from
 *   2024-11-07), so live can't stand in.
 * - Every other exchange: not wired.
 *
 * Same endpoint, parameters and row mapping as the adapters' history pages
 * (`okxCandlesQuery`, `bitgetHistoryCandlesParams` are the adapters' own), so
 * a page from here and one from the api line up bar for bar.
 */
export function directHistoryRequest(
  a: DirectHistoryArgs,
): DirectHistoryRequest | null {
  if (a.exchange === 'okx') {
    const bar = candleIntervalToOkxBar(a.interval);
    if (bar === undefined) return null;
    const { path, params } = okxCandlesQuery({
      kind: a.priceType,
      instId:
        a.priceType === 'index'
          ? perpIndexInstId(a.symbol)
          : okxPerpInstId(a.symbol),
      bar,
      limit: a.limit,
      before: a.before,
    });
    const map =
      a.priceType === 'last'
        ? (r: OkxCandleRaw) => mapOkxCandle(r, 'perp')
        : mapOkxReferenceCandle;
    return {
      url: `${OKX_PUBLIC_REST}${path}?${new URLSearchParams(params)}`,
      headers: a.simulated ? { ...OKX_DEMO_HEADERS } : {},
      parse(body) {
        const env = body as { code?: unknown; msg?: unknown; data?: unknown };
        if (env?.code !== '0' || !Array.isArray(env.data)) {
          throw new Error(`okx candles: ${String(env?.msg ?? 'bad body')}`);
        }
        // Newest first upstream; ascending like the adapter
        return (env.data as OkxCandleRaw[])
          .flatMap((r) => map(r) ?? [])
          .reverse();
      },
    };
  }
  if (a.exchange === 'bitget') {
    if (a.simulated) return null;
    const params = bitgetHistoryCandlesParams({
      type: a.priceType === 'last' ? 'market' : a.priceType,
      symbol: a.symbol,
      interval: a.interval,
      limit: a.limit,
      before: a.before,
    });
    return {
      url: `${BITGET_PUBLIC_REST}/api/v3/market/history-candles?${new URLSearchParams(params)}`,
      headers: {},
      parse(body) {
        const env = body as { code?: unknown; msg?: unknown; data?: unknown };
        if (env?.code !== '00000') {
          throw new Error(`bitget candles: ${String(env?.msg ?? 'bad body')}`);
        }
        return bitgetHistoryRows(
          bitgetRows<BitgetCandleRaw>(env.data),
          a.before,
        );
      },
    };
  }
  return null;
}
