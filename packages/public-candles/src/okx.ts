import type { Candle, ChartInterval, MarketType } from '@hoko/schemas';

/** OKX public REST: live and demo share it; demo adds `OKX_DEMO_HEADERS` */
export const OKX_PUBLIC_REST = 'https://www.okx.com';

/** OKX demo trading on the public REST: same domain plus this header */
export const OKX_DEMO_HEADERS: Readonly<Record<string, string>> = {
  'x-simulated-trading': '1',
};

/** Per-page cap of `/market/candles` and `/market/history-candles` */
export const OKX_CANDLES_MAX_LIMIT = 300;

/**
 * Per-page cap of the mark / index price candle endpoints (#1054): the
 * documented 100 (passing 300 was measured to return 300, but undocumented
 * behavior can be withdrawn any time)
 */
export const OKX_REFERENCE_CANDLES_MAX_LIMIT = 100;

/** Unified perp symbol → OKX instId: `BTC-USDT-PERP` → `BTC-USDT-SWAP` */
export function okxPerpInstId(symbol: string): string {
  return symbol.replace(/-PERP$/, '-SWAP');
}

/**
 * Perp → its **index** instId. The index is the spot pair without the
 * contract suffix (`BTC-USDT-PERP` → `BTC-USDT`); subscribing `index-tickers`
 * with the contract instId returns 60018 "channel has no such instrument".
 *
 * Note this is not the same number as the options' `{UND}-USD` index: that
 * is the **underlying's USD index** (getIndexPrice / watchIndexPrices),
 * whereas a USDT perp's index is USDT-quoted; the two differ by a stablecoin
 * premium.
 */
export function perpIndexInstId(symbol: string): string {
  return symbol.replace(/-PERP$/, '');
}

/**
 * OKX candle interval literals. Unified interval → OKX bar: minutes as
 * lowercase m, hours as uppercase H, daily D (OKX is case-sensitive; `1h` is
 * rejected). Daily uses the default tier, not `1Dutc` (day boundary at 8:00
 * Hong Kong time) — the chart is only for reading trends, the day boundary
 * doesn't affect reading, and switching to the utc tier would mismatch the
 * candles shown in the exchange's app.
 */
const OKX_BAR: Partial<Record<ChartInterval, string>> = {
  '1m': '1m',
  '3m': '3m',
  '5m': '5m',
  '15m': '15m',
  '30m': '30m',
  '1H': '1H',
  '2H': '2H',
  '4H': '4H',
  // 6H and up: the default (UTC+8 open) tier, same reason as 1D above
  '6H': '6H',
  '12H': '12H',
  '1D': '1D',
  '2D': '2D',
  '3D': '3D',
  '1W': '1W',
  '1M': '1M',
  '3M': '3M',
};

/**
 * Unified interval → OKX bar; `undefined` for ones OKX has no bar for
 * (10m, 3H are Deribit-only). Which endpoint serves which is narrower still
 * (mark-price candles lack 2D / 3D) — that's gated upstream by schemas'
 * `optionCandleIntervals`, and OKX itself rejects the rest
 */
export function candleIntervalToOkxBar(
  interval: ChartInterval,
): string | undefined {
  return OKX_BAR[interval];
}

/**
 * One row of GET /api/v5/market/candles:
 * [ts, o, h, l, c, vol(contracts), volCcy(base), volCcyQuote, confirm]
 */
export type OkxCandleRaw = string[];

/**
 * OKX candle row → unified Candle. The unified model's `volume` is always
 * **in base**.
 *
 * The two columns' meaning **differs by market**, so neither column alone
 * works (official definition):
 * - Derivatives (SWAP/FUTURES/OPTION): `vol` is in **contracts** (the
 *   contract↔base ratio varies per contract; BTC-USDT-SWAP is 0.01), only
 *   `volCcy` is base; using vol draws volume two orders of magnitude too
 *   small.
 * - Spot/margin: the opposite — `vol` is base, `volCcy` is **quote-
 *   denominated** (column 8, volCcyQuote, is also quote). Taking volCcy here
 *   like derivatives would draw a BTC spot bar's volume as "turnover (USDT)",
 *   five orders of magnitude larger than the real base volume.
 *
 * Hence the split by marketType. The caller (rest.getCandles) already knows
 * ref.marketType; the default is the derivatives basis (the only existing
 * caller is the perp chart).
 */
export function mapOkxCandle(
  raw: OkxCandleRaw,
  marketType: MarketType = 'perp',
): Candle | null {
  const [ts, open, high, low, close, vol, volCcy] = raw;
  if (!ts || !open || !high || !low || !close) return null;
  // Spot/margin base volume is in the vol column; derivatives in volCcy
  const baseVolume = marketType === 'spot' ? (vol ?? volCcy) : (volCcy ?? vol);
  return {
    ts: Number(ts),
    open,
    high,
    low,
    close,
    volume: baseVolume ?? '0',
  };
}

/**
 * Mark / index price candle row (`/market/{mark-price,index}-candles` and
 * the history variants, WS `{mark-price,index}-candle*`) → unified Candle
 * (#1054). The row is `[ts, o, h, l, c, confirm]` with **no volume column**:
 * column 6 is whether the candle is complete, so mapping it with
 * mapOkxCandle would take confirm's "0"/"1" as volume (derivatives fall back
 * to vol when the volCcy column is missing). Mark / index price have no
 * volume by nature; volume is always '0'.
 */
export function mapOkxReferenceCandle(raw: OkxCandleRaw): Candle | null {
  const [ts, open, high, low, close] = raw;
  if (!ts || !open || !high || !low || !close) return null;
  return { ts: Number(ts), open, high, low, close, volume: '0' };
}

/** Which OKX candle series: trade price, or mark / index price (#1054) */
export type OkxCandleKind = 'last' | 'mark' | 'index';

/**
 * Path and query of one OKX candle page. Without a cursor the recent
 * endpoint (`/market/candles`, rate limit 40/2s, twice the history
 * endpoint's); with `before` the history one: the recent endpoints **only
 * reach the latest 1440 candles** (measured 2026-09-27: 15m going back 1500
 * candles returns 0 rows without error — silent truncation; 2026-10-16 the
 * same for mark / index), so paging with them would quietly hit "no earlier
 * data" around page five. `after` was measured to **exclude** that ts (after
 * = a candle's ts returns from the one before it), exactly the endpoint's
 * strictly-less-than contract, so no extra filter is needed. All endpoints
 * also work on demo (`OKX_DEMO_HEADERS`).
 *
 * `instId` is the caller's: the contract's (`okxPerpInstId`, an option's)
 * for trade and mark price, the index pair (`perpIndexInstId`) for index
 * price. Rows come back **newest first**.
 */
export function okxCandlesQuery(args: {
  kind: OkxCandleKind;
  instId: string;
  bar: string;
  limit: number;
  before?: number;
}): { path: string; params: Record<string, string> } {
  const { kind, before } = args;
  const series =
    kind === 'last'
      ? 'candles'
      : kind === 'mark'
        ? 'mark-price-candles'
        : 'index-candles';
  const cap =
    kind === 'last' ? OKX_CANDLES_MAX_LIMIT : OKX_REFERENCE_CANDLES_MAX_LIMIT;
  return {
    path:
      before === undefined
        ? `/api/v5/market/${series}`
        : `/api/v5/market/history-${series}`,
    params: {
      instId: args.instId,
      bar: args.bar,
      limit: String(Math.min(cap, Math.max(1, args.limit))),
      ...(before === undefined ? {} : { after: String(before) }),
    },
  };
}
