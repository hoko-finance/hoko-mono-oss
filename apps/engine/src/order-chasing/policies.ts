import { schema } from '@hoko/db';
import { PERP_CHASE_RAW_KEY } from '@hoko/schemas';
import { eq, type SQL, sql } from 'drizzle-orm';

const { orders } = schema;

/**
 * Chase policies: `OrderChaser` (chaser.ts) handles only the machinery of DB
 * sweeps / subscriptions / throttling / amends / final-state close-out;
 * **which price to chase to, in which direction, and where to stop** is
 * decided by the pure functions here. The two policies differ only in these
 * criteria, and cramming them into one if/else would drag the audited option
 * path along with every perp change.
 */

export type ChaseSide = 'buy' | 'sell';

/**
 * One tick's decision: hold / amend to target / hit the cap (stop chasing,
 * leave the order, alert only once)
 */
export type ChaseDecision =
  | { kind: 'hold' }
  | { kind: 'amend'; target: number }
  | { kind: 'cap'; target: number; cap: number };

export interface ChaseState {
  side: ChaseSide;
  /**
   * Current resting price (updated on a successful amend; the order check
   * every 8s corrects it from the exchange's price)
   */
  currentPrice: number;
  /**
   * Starting price: the basis for the chase cap, constant for the whole chase
   * lifetime
   */
  initialPrice: number;
}

export interface ChasePolicy {
  /** Log prefix and part of the metrics task name */
  name: string;
  marketType: 'option' | 'perp';
  /**
   * The **policy-specific** part of the DB sweep predicate (in-flight status
   * set / has exchange id are added uniformly by the chaser)
   */
  where: SQL[];
  /** Derive this tick's decision from the ticker's best bid / best ask */
  decide: (
    state: ChaseState,
    book: { bid: string; ask: string },
  ) => ChaseDecision;
  /**
   * Rounding direction for the new price (passed to the adapter; default =
   * the adapter's nearest)
   */
  priceRounding?: (side: ChaseSide) => 'down' | 'up';
}

/**
 * Minimum relative best-ask move that triggers a chase (debounce: a quote
 * jittering by a tiny tick isn't worth an amend)
 */
export const OPTION_MIN_MOVE_RATIO = 0.0005;
/**
 * Option ask_chase cap % relative to the starting price (beyond it, stop
 * chasing and leave the order at the last price)
 */
export const OPTION_MAX_CHASE_PCT = 10;

/**
 * Simple option `ask_chase`: a buy order chases the **counterparty** best ask,
 * intending to take immediately.
 * Chases upward only (when the best ask moves down, a resting price above it
 * must already have filled; nothing to do).
 */
export function decideOptionAskChase(
  state: ChaseState,
  book: { bid: string; ask: string },
): ChaseDecision {
  const ask = Number(book.ask);
  if (!(ask > 0)) return { kind: 'hold' };
  if (ask <= state.currentPrice * (1 + OPTION_MIN_MOVE_RATIO)) {
    return { kind: 'hold' };
  }
  const cap = state.initialPrice * (1 + OPTION_MAX_CHASE_PCT / 100);
  if (ask > cap) return { kind: 'cap', target: ask, cap };
  return { kind: 'amend', target: ask };
}

export const OPTION_ASK_CHASE: ChasePolicy = {
  name: 'ask-chase',
  marketType: 'option',
  where: [
    eq(orders.side, 'buy'),
    sql`${orders.raw}->>'priceOption' = 'ask_chase'`,
  ],
  decide: decideOptionAskChase,
};

/**
 * Perp chase cap % in the **adverse direction** relative to the starting
 * price: buys only get chased higher and sells lower; beyond it, stop chasing
 * and leave the order at the last price. Tighter than options' 10%: perps are
 * leveraged, and a 10% move on a 20x order is twice its margin; this order
 * already rests at the top of the book, so stopping only costs queue
 * position. The favorable direction (best bid down / best ask up) needs no
 * cap — see decidePerpBookChase; that direction never moves at all.
 */
export const PERP_MAX_CHASE_PCT = 5;

/**
 * Perp chase: buys follow the best bid, sells the best ask (**our own side's**
 * top level — queue, don't take).
 *
 * Why only the adverse direction: the ticker's best bid **includes our own
 * order**. For a buy resting at P, best bid > P means someone queued ahead →
 * follow; best bid == P is us (or someone at our price) at the top → hold;
 * best bid < P can't happen while this order is in flight (it would itself be
 * reported as the best bid), so if it does the order is no longer in flight —
 * left to the 8s order check to close out; hold here.
 * Sells mirror this.
 *
 * Both the top level and the resting price sit on the exchange grid, so "not
 * equal" means at least one tick apart, with no need for options' relative
 * threshold — perp ticks are tiny relative to price (BTC 0.1 / 80000), and a
 * proportional threshold would leave the order dozens of ticks behind the top
 * forever.
 */
export function decidePerpBookChase(
  state: ChaseState,
  book: { bid: string; ask: string },
): ChaseDecision {
  const target = Number(state.side === 'buy' ? book.bid : book.ask);
  if (!(target > 0) || !Number.isFinite(target)) return { kind: 'hold' };
  if (state.side === 'buy') {
    if (target <= state.currentPrice) return { kind: 'hold' };
    const cap = state.initialPrice * (1 + PERP_MAX_CHASE_PCT / 100);
    if (target > cap) return { kind: 'cap', target, cap };
    return { kind: 'amend', target };
  }
  if (target >= state.currentPrice) return { kind: 'hold' };
  const cap = state.initialPrice * (1 - PERP_MAX_CHASE_PCT / 100);
  if (target < cap) return { kind: 'cap', target, cap };
  return { kind: 'amend', target };
}

export const PERP_BOOK_CHASE: ChasePolicy = {
  name: 'perp-chase',
  marketType: 'perp',
  where: [
    eq(orders.type, 'limit'),
    // Flag shape: see perpChaseFlag in @hoko/schemas; stopping the chase / the
    // user manually amending the price deletes the whole key, the row drops
    // out of the scan set, and the chaser unsubscribes accordingly
    sql`${orders.raw}->${PERP_CHASE_RAW_KEY}->>'mode' = 'book'`,
  ],
  decide: decidePerpBookChase,
  // Same as api's place/amend: buy floors / sell ceils, never crossing the
  // book

  priceRounding: (side) => (side === 'buy' ? 'down' : 'up'),
};
