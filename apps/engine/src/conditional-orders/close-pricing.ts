import type { PriceLimit } from '@hoko/exchange-adapters';
import { isValidLimitOffset, limitPriceFromOffsetPct } from '@hoko/schemas';
import { decStr } from '../lib/util';
import type { ConditionalRow } from './executor';

/**
 * Close pricing (split out of executor.ts, #1490): the pure price arithmetic
 * of the close pipeline's pricing hooks (market-profiles/*) — concession,
 * price-band clamp, book sweep. The book / band / ticker reads that feed it
 * stay with the executor (book, priceBand, perpRefPx). Re-exported from
 * executor.ts so existing importers keep working.
 */

/**
 * Market close slippage buffer (same definition as api option-order: one
 * extra notch of margin after sweeping the book)
 */
const CLOSE_MARKET_SLIPPAGE = 0.1;

/**
 * Degradation gate for out-of-range `limitOffsetPct` (audit 2026-09-03,
 * high severity).
 *
 * Since H3, limitOffset is an **absolute concession magnitude**, so `100`
 * means "concede the full 100% = order price goes to zero". The schema's upper
 * bound was still inclusive then, so such a spec could be stored and the
 * panel kept showing "监控中" (Monitoring) until the moment of trigger, when it
 * computed 0 → `invalid_limit_price` with retriable:false → leg final state
 * failed: the protection vanished exactly when it was needed, with no prior
 * warning.
 *
 * The schema is now tightened to `|v| < 100` to block new ones, but **stored
 * specs don't go through the schema** (the read path uses jsonb directly).
 * This catches them: out of range degrades to **placing at the base price**
 * (no concession), the same rule api's `perp-tpsl.planLeg` applies to
 * out-of-range templates. The trade-off is clear — a close order with no
 * concession that may fill a bit slower is far better than a failed
 * protection leg.
 */
export function usableOffsetPct(
  offsetPct: string | undefined,
  row: Pick<ConditionalRow, 'id' | 'kind'>,
): boolean {
  // Not configured = place at the base price, which is the default semantics
  if (offsetPct === undefined) return true;
  if (isValidLimitOffset(offsetPct)) return true;
  console.warn(
    `[executor] limit offset out of range id=${row.id} kind=${row.kind} offsetPct=${offsetPct} → 退化为按基准价挂单（保护照常落地，只是不让价）`,
  );
  return false;
}

/**
 * Order price for a perp limit close: base price (this trigger price) plus
 * the percentage concession, then the absolute concession.
 *
 * Percentage and absolute offsets share **one direction semantics**: the
 * concession always points toward the easier-to-fill side (down when selling
 * to close a long, up when buying to close a short). Before audit H3, pct was
 * added signed as-is while only abs was directional, so the two offset fields
 * in one form pointed opposite ways and nobody expected it; a long limit SL
 * with +1 rested above the trigger price, never filled in a falling market,
 * and the protection vanished at TTL.
 *
 * Absolute concession out of range (long `base − concession` ≤ 0): degrade to
 * placing at the base price, the same rule as usableOffsetPct for an
 * out-of-range percentage (audit L18) — the protection still lands, just
 * without concession. Previously this returned a non-retriable
 * invalid_limit_price and the leg went to final state failed at the moment it
 * was most needed (#975: trailing legs in a protection set once had no upper
 * bound on concession). Planning already rejects most cases via "concession <
 * activation price"; this covers extreme markets (base far below activation)
 * and stored rows. A return value ≤ 0 is left only for base ≤ 0 itself.
 */
export function perpLimitClosePrice(args: {
  base: number;
  execution: {
    limitOffsetPct?: string | undefined;
    limitOffsetAbs?: string | undefined;
  };
  closeSide: 'buy' | 'sell';
  row: Pick<ConditionalRow, 'id' | 'kind'>;
}): number {
  const { base, execution, closeSide, row } = args;
  let price = usableOffsetPct(execution.limitOffsetPct, row)
    ? limitPriceFromOffsetPct({
        triggerPrice: base,
        offsetPct: Number(execution.limitOffsetPct ?? 0),
        closeSide,
      })
    : base;
  const offsetAbs = Number(execution.limitOffsetAbs ?? 0);
  if (offsetAbs > 0) {
    const shifted = price + (closeSide === 'sell' ? -offsetAbs : offsetAbs);
    if (shifted > 0) price = shifted;
    else
      console.warn(
        `[executor] limit offset abs beyond zero id=${row.id} kind=${row.kind} base=${base} offsetAbs=${offsetAbs} → 退化为按基准价挂单（保护照常落地，只是不让价）`,
      );
  }
  return price;
}

/**
 * Order-book read failed (timeout / rate limit / network), as opposed to a
 * book that was read and had no level. Also the leg's error code: hard
 * retriable like `no_liquidity`, but says what actually happened — "no
 * tradable quote" sends the user to look at a book that may well be full.
 */
export const BOOK_UNAVAILABLE = 'book_unavailable' as const;

/**
 * #1497: keep a perp limit close inside the exchange's price band.
 *
 * The concession is the user's, but the band is a hard exchange constraint:
 * an out-of-band limit is rejected outright (OKX 51006, Bitget 25205 / 25206,
 * all mapped to PRICE_OUT_OF_RANGE), which was an InvalidOrderError →
 * `retriable: false` → monitor wrote the leg **failed** (now a retry, see
 * placePerpCloseOrder's catch). A large concession on a fast move therefore
 * killed the protection at the very moment it fired. Clamping only ever
 * shrinks the concession (a sell goes up to the band floor, a buy down to
 * the band ceiling), and an out-of-band price could not have been placed
 * anyway. Same band source (`priceBand`) and same `clampToPriceBand` as the
 * option IOC path; no band = price unchanged.
 *
 * Margin: the clamp targets a point PERP_BAND_EDGE_MARGIN **inside** the
 * edge, not the edge itself. The band rolls with the mark / index between
 * our read and the exchange's check: the #1497 OKX demo smoke (ETH-USDT-SWAP,
 * band ±1%) clamped to minSell 1895.78 and was rejected 51006 with the band
 * already at 1895.86 a moment later. Sitting exactly on the edge loses that
 * race whenever the band moves against the order; 0.1% is ~25× the drift
 * measured there and a tenth of the narrowest band seen (OKX demo ±1%), so
 * it costs a sliver of concession, never the fill. A price already inside
 * the margin is pulled to it as well — it has the same race.
 *
 * Rounding: inside the band the concession direction stands (sell floors,
 * buy ceils — see placePerpCloseOrder). Once clamped the price sits by the
 * band edge, and that same direction would push it toward / past the edge,
 * so it flips **inward** (sell ceils, buy floors) — the option path's
 * `bandClamped` rule.
 */
export const PERP_BAND_EDGE_MARGIN = 0.001;

export function perpLimitCloseBandPx(args: {
  price: string;
  closeSide: 'buy' | 'sell';
  band: PriceLimit | undefined;
}): { px: string; bandClamped: boolean; priceRounding: 'down' | 'up' } {
  const { price, closeSide, band } = args;
  const minSell = Number(band?.minSell);
  const maxBuy = Number(band?.maxBuy);
  const inner: PriceLimit = {
    ...(minSell > 0
      ? { minSell: decStr(minSell * (1 + PERP_BAND_EDGE_MARGIN)) }
      : {}),
    ...(maxBuy > 0
      ? { maxBuy: decStr(maxBuy * (1 - PERP_BAND_EDGE_MARGIN)) }
      : {}),
  };
  const px = clampToPriceBand(price, closeSide, inner);
  const bandClamped = px !== price;
  const concession = closeSide === 'sell' ? 'down' : 'up';
  const inward = closeSide === 'sell' ? 'up' : 'down';
  return { px, bandClamped, priceRounding: bandClamped ? inward : concession };
}

/**
 * Same definition as api option-order's sweepPrice: accumulate levels until
 * the qty is covered, with a slippage buffer on the worst level
 */
export function sweepPrice(
  levels: [string, string][],
  baseQty: number,
  side: 'buy' | 'sell',
): string {
  let acc = 0;
  let worst = Number(levels[0]?.[0]);
  for (const [px, size] of levels) {
    const p = Number(px);
    if (!(p > 0)) break;
    worst = p;
    acc += Number(size) || 0;
    if (acc >= baseQty) break;
  }
  const slipped =
    side === 'sell'
      ? worst * (1 - CLOSE_MARKET_SLIPPAGE)
      : worst * (1 + CLOSE_MARKET_SLIPPAGE);
  return decStr(slipped > 0 ? slipped : worst);
}

/**
 * Audit T3: clamp the IOC close price into the exchange's price band (same
 * definition as api option-order's clampToPriceBand; changing either one
 * means checking the other).
 *
 * The 10% buffer above is our own addition, while the price band is a hard
 * exchange constraint — if the buffer pushes the price outside the band, **the
 * whole SL close order is rejected**, it can only go to retry, and the
 * protection effectively doesn't work. Clamping only makes the price more
 * conservative, and when the band edge is on the counterparty side it still
 * crosses and fills.
 *
 * Option limit-execution legs are not clamped: they are GTC resting orders
 * priced by the user's configured concession and rest near the trigger
 * price, nowhere near the band edge the way a sweep does. Perp limit closes
 * are (#1497, perpLimitCloseBandPx): their concession is often a large
 * percentage of a fast-moving price, and an out-of-band reject there is
 * terminal for the leg. An option close that is refused for its band anyway
 * is a hard retry, not a dead leg (#1515, see placeSell's catch).
 */
export function clampToPriceBand(
  px: string,
  side: 'buy' | 'sell',
  band: PriceLimit | undefined,
): string {
  const p = Number(px);
  if (!(p > 0)) return px;
  const edge = Number(
    (side === 'sell' ? band?.minSell : band?.maxBuy) ?? Number.NaN,
  );
  if (!(edge > 0)) return px;
  if (side === 'sell') return p >= edge ? px : decStr(edge);
  return p <= edge ? px : decStr(edge);
}

/**
 * Audit T3 (engine-side follow-up, 2026-09-02): the counterparty price
 * **itself** is outside the price band = there is no valid, fillable price
 * right now (when the minimum sell price is above the best bid, no valid sell
 * order can hit the bids).
 *
 * Clamping without this check: the sweep price is clamped to the band edge,
 * the IOC goes out anyway, fills 0 → `ioc_partial:0/qty` takes a hard retry,
 * five attempts burn out and it falls back to active — every round is an
 * order doomed to fill nothing, and the log is full of "accepted, 0 filled".
 * The api side (option-order's bookTopOutsideBand) has long rejected these as
 * `price_band_blocked` without sending; this uses the same definition:
 * return a soft failure and keep monitoring until the band moves with the
 * mark price. Same yardstick as clampToPriceBand; changing the definition
 * means checking both.
 */

export function bookTopOutsideBand(
  top: string,
  side: 'buy' | 'sell',
  band: PriceLimit | undefined,
): boolean {
  const t = Number(top);
  const edge = Number(
    (side === 'sell' ? band?.minSell : band?.maxBuy) ?? Number.NaN,
  );
  if (!(t > 0) || !(edge > 0)) return false;
  return side === 'sell' ? t < edge : t > edge;
}
