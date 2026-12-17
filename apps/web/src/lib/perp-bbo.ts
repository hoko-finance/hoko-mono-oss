/**
 * Best price (BBO): takes a concrete limit price from **one level of the
 * current order book** and fills it into the order price for the user.
 *
 * It isn't an exchange-side order type. Both exchanges' order APIs take only
 * an explicit price (OKX's `ordType` is only market / limit / post_only /
 * fok / ioc, Bitget's `orderType` only limit / market), and the exchanges'
 * own web UIs likewise read that book level in the frontend and send it as a
 * limit. So the price resolved here ends up as the `px` of a plain limit
 * order.
 *
 * Why resolving in the browser is safe: a limit order caps the fill price on
 * the **unfavorable side**. If the book moves away in those couple of
 * seconds, the worst case for an "对手价" (opponent price) buy is resting
 * unfilled (price left behind by the market), never a fill worse than what
 * was seen. It's the same as the user clicking a book level to fill in the
 * price, minus the click.
 */

/**
 * Four choices.
 * - `opponent*` opponent price: best price on the **opposite** side (a buy
 *   looks at asks) — takes liquidity immediately;
 * - `queue*` queue price: best price on the **same** side (a buy looks at
 *   bids) — joins the front of the queue to wait for a fill.
 * The number is the level index: 1 = first book level, 5 = fifth book level.
 */
export const PERP_BBO_REFS = [
  'opponent1',
  'opponent5',
  'queue1',
  'queue5',
] as const;
export type PerpBboRef = (typeof PERP_BBO_REFS)[number];

/**
 * Only the orderBook's two sides; readonly so it accepts the schema's tuple
 * arrays directly
 */
export interface PerpBboBook {
  bids: readonly (readonly [string, string])[];
  asks: readonly (readonly [string, string])[];
}

/**
 * Resolves that level's price; returns undefined when the book lacks that
 * level (thin book, snapshot not yet arrived) — **no fallback to an adjacent
 * level**: the user chose "level 5", and passing off level 3 as it would
 * mean ordering at a price never shown on screen. The caller blocks submit
 * on this and has the user switch to last price or retry later.
 */
export function resolveBboPrice(
  book: PerpBboBook | undefined,
  side: 'buy' | 'sell',
  ref: PerpBboRef,
): number | undefined {
  if (!book) return undefined;
  const opponent = ref === 'opponent1' || ref === 'opponent5';
  // For a buy, the opponent side is asks and the same side is bids; reversed
  // for a sell. Comparing the two booleans is exactly this truth table
  const levels = (side === 'buy') === opponent ? book.asks : book.bids;
  const px = Number(levels[ref.endsWith('5') ? 4 : 0]?.[0]);
  return Number.isFinite(px) && px > 0 ? px : undefined;
}
