import type { InstrumentRef } from '@hoko/schemas';
import { usdQuoteCurrency } from './quote';

/**
 * Close PnL (**gross**, excluding all fees).
 *
 * ## Why a separate function
 * A flipped direction sign raises no error anywhere — in a bull market it
 * just looks like "losing more". It used to live only in `realizedPnl` in
 * `apps/api/src/lib/position-lots.ts`; the notification chain needs to report
 * a PnL at the moment of trigger (engine too, and engine can't import
 * apps/api), so copying it would be a second implementation. With both
 * sharing one `grossClosePnl`, the direction rule has a single source.
 *
 * ## Two definitions — don't mix them
 * - **Ledger basis** (review page): lot cost price (FIFO) + net of fees on
 *   both sides; see position-lots;
 * - **Exchange basis** (notifications): position average price, fees
 *   excluded — i.e. the number shown in the exchange app (the algorithm of
 *   OKX `fillPnl` / Bitget `execPnl`).
 *
 * Using the exchange basis for notifications is a **product decision**: at
 * trigger time the ledger hasn't been projected yet (it's a cursor
 * projection of fills, lagging by seconds up to a sync round), while the
 * user already has the average price on the position card — a number that
 * matches is the trustworthy one. The two differ slightly (fees + cost
 * basis), so the copy must state "未计手续费" (fees not included).
 */
export function grossClosePnl(args: {
  /**
   * Which side of the position was closed (**position side**, not order side)
   */
  positionSide: 'long' | 'short';
  entryPrice: number;
  closePrice: number;
  /** Quantity closed this time (base) */
  qty: number;
}): number {
  const diff =
    args.positionSide === 'long'
      ? args.closePrice - args.entryPrice
      : args.entryPrice - args.closePrice;
  return diff * args.qty;
}

export interface ClosePnl {
  /** Gross PnL, in `currency` */
  pnl: number;
  /** Quote currency (USD family: USDT / USDC / …) */
  currency: string;
  /**
   * Price change ratio (0.0125 = +1.25%) = (close avg price − position avg
   * price) ÷ position avg price. It is the move of **the market itself**,
   * independent of position side: a price drop on a short prints negative.
   * **Leverage not included**. On options it is the premium's change ratio.
   *
   * It used to be signed by position side (= gross PnL ÷ notional): a 10x
   * short with BTC falling from 80000 to 79200 was notified as "价格 +1.00%"
   * (price +1.00%), which users read as the price rising (#469). "Win or
   * lose" is expressed by the signs of PnL and ROE; the word "price" may only
   * refer to the market.
   */
  priceChangeRatio: number;
  /**
   * ROE (leveraged) = side-signed change ratio × leverage, i.e. "PnL ÷ the
   * initial margin this part of the position used" — same definition as
   * "收益率" (ROE) on the exchange app's position card (see
   * Position.unrealizedPnlRatio). On a short with falling price it is
   * positive — opposite in sign to priceChangeRatio, which is correct.
   *
   * Present only for perps, and only when the leverage of the position
   * **before the close** is available; absent means not shown. Never
   * substitute the price change ratio — off by 10x on a 10x position, which
   * is exactly the recurring check in [[pnl-ratio-is-roe]].
   */
  roe?: number;
}

/**
 * The PnL line in notifications. **Returns undefined when it can't be
 * computed**, never an estimate — if "unknown" is written as a number,
 * users will act on it.
 *
 * Four requirements (the first three shared with the ledger's
 * `realizedPnl`):
 * 1. The contract is USD-family quoted (for coin-margined instruments the
 *    price difference is in the underlying coin; this layer has no index
 *    price);
 * 2. Position avg price is known (no snapshot / exchange didn't provide →
 *    not shown);
 * 3. Close fill avg price is known (always absent when a limit leg was
 *    accepted but not filled → not shown);
 * 4. Quantity closed this time > 0.
 */
export function closePnl(input: {
  ref: Pick<InstrumentRef, 'marketType' | 'symbol'>;
  positionSide: 'long' | 'short';
  entryPrice: number | string | null | undefined;
  closePrice: number | string | null | undefined;
  qty: number | string | null | undefined;
  /**
   * Leverage of the position before the close; used only for `roe`.
   * Absent / non-positive = no ROE
   */
  leverage?: number | string | null | undefined;
}): ClosePnl | undefined {
  const currency = usdQuoteCurrency(input.ref);
  if (!currency) return undefined;
  const entryPrice = num(input.entryPrice);
  const closePrice = num(input.closePrice);
  const qty = num(input.qty);
  if (entryPrice === undefined || closePrice === undefined) return undefined;
  if (qty === undefined || !(qty > 0)) return undefined;
  if (!(entryPrice > 0) || !(closePrice > 0)) return undefined;
  const pnl = grossClosePnl({
    positionSide: input.positionSide,
    entryPrice,
    closePrice,
    qty,
  });
  const priceChangeRatio = (closePrice - entryPrice) / entryPrice;
  const leverage = num(input.leverage);
  // Options have no leverage as such (a buyer's cost is the premium); the
  // lever field exchanges occasionally backfill means nothing there. Perps
  // only.
  // ROE must be signed by position side; base it on pnl ÷ notional rather
  // than multiplying priceChangeRatio by a direction: the direction rule
  // lives only in grossClosePnl (see file header)
  const roe =
    input.ref.marketType === 'perp' && leverage !== undefined && leverage > 0
      ? (pnl / (entryPrice * qty)) * leverage
      : undefined;
  return {
    pnl,
    currency,
    priceChangeRatio,
    ...(roe !== undefined ? { roe } : {}),
  };
}

/**
 * Parse to number: empty string / null / NaN all mean "none", never 0 (0
 * would make PnL display as breakeven)
 */
function num(value: number | string | null | undefined): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}
