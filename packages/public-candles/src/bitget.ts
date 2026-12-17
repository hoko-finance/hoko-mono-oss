import {
  type Candle,
  type CandleInterval,
  candleIntervalMs,
} from '@hoko/schemas';

/**
 * Bitget field mapping for public market data (moved from the adapter's
 * map.ts for #2407; the adapter re-exports these).
 * Bitget native symbol: perp BTCUSDT (no separator), but USDC perps are
 * BTCPERP (#2194, see USDC_PERP_SUFFIX); category distinguishes product type
 * and margin currency (USDT-FUTURES / USDC-FUTURES / COIN-FUTURES).
 * Unified symbol: perp BTC-USDT-PERP.
 */

/** Bitget public REST: live only here — demo needs `paptrading`, see below */
export const BITGET_PUBLIC_REST = 'https://api.bitget.com';

/** Unified perp symbol → Bitget category (USDT-margined / USDC-margined) */
export function perpSymbolToBitgetCategory(symbol: string): string {
  const quote = symbol.split('-')[1] ?? '';
  return `${quote}-FUTURES`;
}

/**
 * Bitget names its USDC-margined perpetuals `BASE` + `PERP` (BTCPERP,
 * ETHPERP), not `BASE` + `USDC` the way USDT ones are `BASE` + `USDT`
 * (#2194). Measured 2026-12-10 on `/api/v3/market/instruments?category=
 * USDC-FUTURES`: all 50 instruments are exactly `baseCoin + 'PERP'`, and
 * `BTCUSDC` answers 25100 "does not exist". The docs mirror never spells the
 * rule out, which is how the naive `BASE+QUOTE` mapping survived.
 */
export const USDC_PERP_SUFFIX = 'PERP';

/**
 * Unified perp symbol → Bitget symbol: BTC-USDT-PERP → BTCUSDT,
 * BTC-USDC-PERP → BTCPERP (see USDC_PERP_SUFFIX)
 */
export function perpSymbolToBitget(symbol: string): string {
  const [base, quote] = symbol.split('-');
  if (!base || !quote) throw new Error(`invalid perp symbol: ${symbol}`);
  return quote === 'USDC' ? `${base}${USDC_PERP_SUFFIX}` : `${base}${quote}`;
}

/**
 * Unified interval → Bitget v3 `interval`. The spelling happens to match
 * OKX's (lowercase m for minutes, uppercase H for hours, 1D daily), but an
 * explicit table is still kept: if either exchange changes its basis, the
 * other isn't dragged along.
 */
const BITGET_INTERVAL: Record<CandleInterval, string> = {
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '1H': '1H',
  '4H': '4H',
  '1D': '1D',
};

export function candleIntervalToBitget(interval: CandleInterval): string {
  return BITGET_INTERVAL[interval];
}

/**
 * One row of GET /api/v3/market/candles:
 * [ts, o, h, l, c, vol(base), turnover(quote)]
 */
export type BitgetCandleRaw = string[];

/**
 * Bitget candle row → unified Candle (volume already in base, no contract
 * conversion)
 */
export function mapBitgetCandle(raw: BitgetCandleRaw): Candle | null {
  const [ts, open, high, low, close, volume] = raw;
  if (!ts || !open || !high || !low || !close) return null;
  return { ts: Number(ts), open, high, low, close, volume: volume ?? '0' };
}

/**
 * Per-page cap of `/api/v3/market/history-candles` (official docs: default
 * 100, max 100)
 */
export const BITGET_HISTORY_CANDLES_MAX_LIMIT = 100;

/**
 * `type` for the two candle endpoints (market-data.md): last price, mark
 * price and index price are used
 */
export type BitgetCandleType = 'market' | 'mark' | 'index';

/**
 * Query of one history page, `/api/v3/market/history-candles`, returning
 * only candles with open time < `before`.
 *
 * Why not `/market/candles` with endTime: it only reaches the recent
 * stretch (tested 2026-09-27: 3000 candles back on 15m returns 0 rows, no
 * error), so paging would silently hit "the end". The history endpoint was
 * tested to go back over a year, and works on demo trading (paptrading
 * header) too.
 *
 * **endTime's bound semantics differ from `/market/candles`** (tested,
 * undocumented): candles is "open time ≤ endTime", history is "**close**
 * time ≤ endTime" — with endTime at a candle's open ts, that candle itself
 * isn't returned, nor with it +7 minutes (15m). So to get every candle with
 * "open < before", endTime must be `before - 1 + one interval`, then
 * filtered again by ts strictly less (`bitgetHistoryRows`; the docs also say
 * endTime crossing an interval boundary may return one extra).
 *
 * `type` is sent only for non-last prices: the last-price request is
 * byte-identical to before #1054 (the default is market)
 */
export function bitgetHistoryCandlesParams(args: {
  type: BitgetCandleType;
  symbol: string;
  interval: CandleInterval;
  limit: number;
  before: number;
}): Record<string, string> {
  return {
    category: perpSymbolToBitgetCategory(args.symbol),
    symbol: perpSymbolToBitget(args.symbol),
    interval: candleIntervalToBitget(args.interval),
    ...(args.type === 'market' ? {} : { type: args.type }),
    endTime: String(args.before - 1 + candleIntervalMs[args.interval]),
    limit: String(
      Math.min(BITGET_HISTORY_CANDLES_MAX_LIMIT, Math.max(1, args.limit)),
    ),
  };
}

/**
 * A history page's rows → candles strictly before `before`, ascending
 * (upstream doesn't guarantee direction)
 */
export function bitgetHistoryRows(
  rows: readonly BitgetCandleRaw[],
  before: number,
): Candle[] {
  return rows
    .flatMap((r) => mapBitgetCandle(r) ?? [])
    .filter((c) => c.ts < before)
    .sort((a, b) => a.ts - b.ts);
}

/** `data` of a Bitget envelope: the rows, bare or under `list` */
export function bitgetRows<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  const list = (data as { list?: T[] } | null)?.list;
  return Array.isArray(list) ? list : [];
}
