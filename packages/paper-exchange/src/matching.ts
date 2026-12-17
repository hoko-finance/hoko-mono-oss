/**
 * Order matching against the **live** L2 book (Discussion #1895).
 *
 * Paper orders never reach the venue, so the book we read does not react to
 * them. Two consequences shape everything here:
 *
 * - Taking liquidity is simulated by walking the visible levels. Whatever
 *   the book cannot show, we cannot honestly price, so market orders beyond
 *   visible depth are **rejected**, not filled at the last level (filling
 *   there would quote a price nobody offered).
 * - Repeated sweeps would otherwise hit the same best level again and
 *   again. Callers pass in what earlier paper fills consumed on this
 *   instrument/side within `PAPER_LIQUIDITY_WINDOW_MS`; it is subtracted
 *   from the snapshot before walking, and the updated state is returned.
 *
 * Resting limits cannot know their queue position, so they fill only when
 * the opposite best price **crosses** the limit (strictly beyond it): a
 * touch is not enough, because on the venue a touch only fills whoever was
 * ahead in the queue. This is deliberately the pessimistic side.
 */

import type { OrderBook } from '@hoko/schemas';
import {
  floorToLot,
  isOnLot,
  type Liquidity,
  PAPER_LIQUIDITY_WINDOW_MS,
  PAPER_MAX_ORDER_NOTIONAL,
  paperFee,
  roundMoney,
} from './rules';

export type OrderSide = 'buy' | 'sell';
export type PositionSide = 'long' | 'short';

export interface BookLevel {
  price: number;
  size: number;
}

/**
 * Liquidity a previous paper fill took from one price level. Keyed by side
 * of the **book** it was taken from (`asks` for buys, `bids` for sells).
 */
export interface ConsumedLevel {
  book: 'bids' | 'asks';
  price: number;
  size: number;
  ts: number;
}

export interface Fill {
  price: number;
  qty: number;
}

export type MatchRejectReason =
  | 'invalid_qty'
  | 'below_min_size'
  | 'empty_book'
  | 'insufficient_depth'
  | 'notional_cap'
  | 'post_only_would_take'
  | 'fok_unfilled'
  | 'reduce_only_no_position';

export interface MatchOk {
  ok: true;
  fills: Fill[];
  filledQty: number;
  /** Volume-weighted average fill price (0 when nothing filled) */
  avgPrice: number;
  notional: number;
  fee: number;
  liquidity: Liquidity;
  /** Unfilled remainder (non-zero only for marketable limits) */
  remainingQty: number;
  /** Consumption state to persist for the next order on this instrument */
  consumed: ConsumedLevel[];
}

export interface MatchRejected {
  ok: false;
  reason: MatchRejectReason;
}

export type MatchResult = MatchOk | MatchRejected;

interface LotRules {
  lotSize: string;
  minTradeSize: string;
}

/** Book side an order of `side` takes from. */
export function takenBook(side: OrderSide): 'bids' | 'asks' {
  return side === 'buy' ? 'asks' : 'bids';
}

/**
 * Parses one side of the book into numeric levels, best first. Levels with
 * a non-positive price or size are dropped (venues send zero-size levels as
 * deletions in incremental frames; a merged snapshot may still carry them).
 */
export function parseLevels(
  levels: OrderBook['bids'],
  book: 'bids' | 'asks',
): BookLevel[] {
  const out: BookLevel[] = [];
  for (const [p, s] of levels) {
    const price = Number(p);
    const size = Number(s);
    if (price > 0 && size > 0) out.push({ price, size });
  }
  // Snapshots are sorted already; sorting again is cheap and removes a
  // silent dependency on every adapter's ordering.
  out.sort((a, b) => (book === 'asks' ? a.price - b.price : b.price - a.price));
  return out;
}

/** Drops consumption older than the window (relative to `now`). */
export function pruneConsumed(
  consumed: readonly ConsumedLevel[],
  now: number,
  windowMs = PAPER_LIQUIDITY_WINDOW_MS,
): ConsumedLevel[] {
  return consumed.filter((c) => now - c.ts < windowMs && c.ts <= now);
}

/**
 * The book side after subtracting what paper fills consumed within the
 * window. Consumption is matched by exact price: a level the venue moved
 * away from simply no longer exists in the snapshot, and liquidity at a new
 * price is genuinely new.
 */
export function effectiveLevels(
  levels: readonly BookLevel[],
  consumed: readonly ConsumedLevel[],
  book: 'bids' | 'asks',
): BookLevel[] {
  const used = new Map<number, number>();
  for (const c of consumed) {
    if (c.book !== book) continue;
    used.set(c.price, (used.get(c.price) ?? 0) + c.size);
  }
  const out: BookLevel[] = [];
  for (const level of levels) {
    const size = level.size - (used.get(level.price) ?? 0);
    if (size > 1e-12) out.push({ price: level.price, size });
  }
  return out;
}

/**
 * Walks `levels` taking up to `qty`, never beyond `limitPrice` when given.
 * Every fill is floored to the lot grid so a fill never has a quantity the
 * venue could not have traded.
 */
function walk(
  levels: readonly BookLevel[],
  qty: number,
  lotSize: string,
  side: OrderSide,
  limitPrice?: number,
): { fills: Fill[]; filled: number } {
  const fills: Fill[] = [];
  let remaining = qty;
  for (const level of levels) {
    if (remaining <= 0) break;
    if (limitPrice !== undefined) {
      const beyond =
        side === 'buy' ? level.price > limitPrice : level.price < limitPrice;
      if (beyond) break;
    }
    const take = floorToLot(Math.min(remaining, level.size), lotSize);
    if (take <= 0) continue;
    fills.push({ price: level.price, qty: take });
    remaining = floorToLot(remaining - take, lotSize);
  }
  const filled = floorToLot(
    fills.reduce((s, f) => s + f.qty, 0),
    lotSize,
  );
  return { fills, filled };
}

function summarize(
  fills: Fill[],
  filledQty: number,
  requestedQty: number,
  liquidity: Liquidity,
  lotSize: string,
): Omit<MatchOk, 'ok' | 'consumed'> {
  const notional = roundMoney(fills.reduce((s, f) => s + f.price * f.qty, 0));
  return {
    fills,
    filledQty,
    avgPrice: filledQty > 0 ? notional / filledQty : 0,
    notional,
    fee: paperFee(notional, liquidity),
    liquidity,
    remainingQty: floorToLot(requestedQty - filledQty, lotSize),
  };
}

function validateQty(qty: number, lot: LotRules): MatchRejected | null {
  if (!(qty > 0) || !isOnLot(qty, lot.lotSize)) {
    return { ok: false, reason: 'invalid_qty' };
  }
  if (qty < Number(lot.minTradeSize) - 1e-12) {
    return { ok: false, reason: 'below_min_size' };
  }
  return null;
}

function nextConsumed(
  prior: readonly ConsumedLevel[],
  fills: readonly Fill[],
  book: 'bids' | 'asks',
  now: number,
): ConsumedLevel[] {
  return [
    ...prior,
    ...fills.map((f) => ({ book, price: f.price, size: f.qty, ts: now })),
  ];
}

export interface MarketOrderInput {
  side: OrderSide;
  qty: number;
  book: OrderBook;
  instrument: LotRules;
  /** Consumption state for this instrument (both book sides) */
  consumed: readonly ConsumedLevel[];
  now: number;
  maxNotional?: number;
  windowMs?: number;
}

/**
 * Market order: all or nothing against the effective book.
 *
 * All-or-nothing rather than "fill what's visible, cancel the rest": a
 * partially filled market order is something users rarely meet on the
 * venues (their real books are deeper than the snapshot we hold), so a
 * partial here would mostly be an artifact of our snapshot depth.
 */
export function matchMarketOrder(input: MarketOrderInput): MatchResult {
  const bad = validateQty(input.qty, input.instrument);
  if (bad) return bad;
  const book = takenBook(input.side);
  const consumed = pruneConsumed(input.consumed, input.now, input.windowMs);
  const levels = effectiveLevels(
    parseLevels(input.book[book], book),
    consumed,
    book,
  );
  if (levels.length === 0) return { ok: false, reason: 'empty_book' };
  const { fills, filled } = walk(
    levels,
    input.qty,
    input.instrument.lotSize,
    input.side,
  );
  if (filled + 1e-12 < input.qty) {
    return { ok: false, reason: 'insufficient_depth' };
  }
  const summary = summarize(
    fills,
    filled,
    input.qty,
    'taker',
    input.instrument.lotSize,
  );
  if (summary.notional > (input.maxNotional ?? PAPER_MAX_ORDER_NOTIONAL)) {
    return { ok: false, reason: 'notional_cap' };
  }
  return {
    ok: true,
    ...summary,
    consumed: nextConsumed(consumed, fills, book, input.now),
  };
}

export type LimitTimeInForce = 'gtc' | 'ioc' | 'fok' | 'postOnly';

export interface LimitOrderInput extends Omit<MarketOrderInput, 'side'> {
  side: OrderSide;
  price: number;
  timeInForce?: LimitTimeInForce;
}

/**
 * Limit order **at placement**.
 *
 * - Not marketable (buy below best ask / sell above best bid): rests, no
 *   fills (`filledQty` 0, `remainingQty` = qty). `ioc` / `fok` that cannot
 *   take anything end with nothing filled (fok → rejected).
 * - Marketable: takes as taker from the effective book, only at levels no
 *   worse than the limit price. `gtc` rests the remainder; `ioc` cancels
 *   it; `fok` requires the whole quantity or nothing.
 * - `postOnly` that would take is rejected (the venues' behavior; resting
 *   it at a worse price would silently change the user's order).
 *
 * The notional cap applies to the taking part, same as market orders.
 * Resting orders are bounded by margin instead (margin.ts).
 */
export function matchLimitOnPlace(input: LimitOrderInput): MatchResult {
  const bad = validateQty(input.qty, input.instrument);
  if (bad) return bad;
  const tif = input.timeInForce ?? 'gtc';
  const book = takenBook(input.side);
  const consumed = pruneConsumed(input.consumed, input.now, input.windowMs);
  const levels = effectiveLevels(
    parseLevels(input.book[book], book),
    consumed,
    book,
  );
  const best = levels[0];
  const marketable =
    best !== undefined &&
    (input.side === 'buy'
      ? best.price <= input.price
      : best.price >= input.price);

  if (marketable && tif === 'postOnly') {
    return { ok: false, reason: 'post_only_would_take' };
  }
  if (!marketable) {
    if (tif === 'fok') return { ok: false, reason: 'fok_unfilled' };
    return {
      ok: true,
      ...summarize([], 0, input.qty, 'taker', input.instrument.lotSize),
      // ioc with nothing to take: caller cancels the remainder
      consumed,
    };
  }
  const { fills, filled } = walk(
    levels,
    input.qty,
    input.instrument.lotSize,
    input.side,
    input.price,
  );
  if (tif === 'fok' && filled + 1e-12 < input.qty) {
    return { ok: false, reason: 'fok_unfilled' };
  }
  const summary = summarize(
    fills,
    filled,
    input.qty,
    'taker',
    input.instrument.lotSize,
  );
  if (summary.notional > (input.maxNotional ?? PAPER_MAX_ORDER_NOTIONAL)) {
    return { ok: false, reason: 'notional_cap' };
  }
  return {
    ok: true,
    ...summary,
    consumed: nextConsumed(consumed, fills, book, input.now),
  };
}

/**
 * Whether a **resting** limit fills now: only when the opposite best price
 * has moved strictly through the limit (buy: best ask < price; sell: best
 * bid > price). On fill, the whole remaining quantity fills at the limit
 * price as maker.
 *
 * Whole-quantity rather than depth-capped: the crossing level's size says
 * how much the market traded *through* our price, not how much would have
 * reached us, and partial maker fills over several ticks would add state
 * without adding realism. Book consumption is not recorded for maker fills
 * either: a crossing book means the liquidity at our price is gone already.
 */
export function restingLimitCrossed(params: {
  side: OrderSide;
  price: number;
  bestBid: number | undefined;
  bestAsk: number | undefined;
}): boolean {
  const { side, price, bestBid, bestAsk } = params;
  if (side === 'buy')
    return bestAsk !== undefined && bestAsk > 0 && bestAsk < price;
  return bestBid !== undefined && bestBid > 0 && bestBid > price;
}

/** Fill of a resting limit that `restingLimitCrossed` reported. */
export function fillRestingLimit(params: { qty: number; price: number }): {
  fills: Fill[];
  filledQty: number;
  avgPrice: number;
  notional: number;
  fee: number;
  liquidity: Liquidity;
} {
  const notional = roundMoney(params.qty * params.price);
  return {
    fills: [{ price: params.price, qty: params.qty }],
    filledQty: params.qty,
    avgPrice: params.price,
    notional,
    fee: paperFee(notional, 'maker'),
    liquidity: 'maker',
  };
}

/**
 * reduceOnly in one-way mode: the order may only shrink the current
 * position, so its quantity is clipped to the position size and an order
 * on the same side as the position (or with no position) is rejected.
 *
 * Clipping rather than rejecting matches both venues for the common case
 * of a TP leg sized before a partial close. The clipped quantity is floored
 * to the lot grid; position sizes are always on it already, so this only
 * removes float noise.
 */
export function applyReduceOnly(params: {
  side: OrderSide;
  qty: number;
  position: { side: PositionSide; qty: number } | null;
  lotSize: string;
}): { ok: true; qty: number } | MatchRejected {
  const { side, qty, position } = params;
  const reduces =
    position !== null &&
    position.qty > 0 &&
    ((side === 'sell' && position.side === 'long') ||
      (side === 'buy' && position.side === 'short'));
  if (!reduces) return { ok: false, reason: 'reduce_only_no_position' };
  return {
    ok: true,
    qty: floorToLot(Math.min(qty, position.qty), params.lotSize),
  };
}

/** Best bid / ask of a snapshot (undefined when that side is empty). */
export function bestPrices(book: OrderBook): {
  bestBid: number | undefined;
  bestAsk: number | undefined;
} {
  return {
    bestBid: parseLevels(book.bids, 'bids')[0]?.price,
    bestAsk: parseLevels(book.asks, 'asks')[0]?.price,
  };
}
