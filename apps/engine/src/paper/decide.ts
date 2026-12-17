/**
 * What the paper matcher (#1900) should do for one wallet, decided from the
 * matcher's in-memory view and the latest tickers — pure, no database, no
 * network.
 *
 * These are **pre-filters**, not the decisions of record: the matcher only
 * takes the wallet lock for what passes here, and the venue functions
 * (`fillRestingOrder`, `fireTrigger`, `liquidate`) re-check everything
 * inside the lock against the order book and the rows as they are then. A
 * false positive here costs one lock round that does nothing; a false
 * negative is only a delay — the polling pass re-evaluates every few
 * seconds. So the filters lean towards "maybe", never towards booking.
 */

import {
  accountState,
  isolatedLiquidatable,
  isPaperTriggerSource,
  isTriggered,
  restingLimitCrossed,
  type TriggerDirection,
  tpslTriggerDirection,
  triggerPrice,
} from '@hoko/paper-exchange';
import {
  type PaperSource,
  paperInstrumentKey,
  type StoredPaperOrder,
  type StoredPaperPosition,
} from '@hoko/paper-venue';
import type { Ticker } from '@hoko/schemas';

/** The matcher's picture of one wallet (refreshed from the database). */
export interface WalletView {
  userId: string;
  balance: number;
  orders: StoredPaperOrder[];
  positions: StoredPaperPosition[];
}

export type TickerLookup = (
  source: PaperSource,
  symbol: string,
) =>
  | Pick<Ticker, 'last' | 'lastTradePrice' | 'markPrice' | 'bid' | 'ask'>
  | undefined;

/**
 * Which way a trigger order fires. Plan orders carry the direction fixed at
 * placement (`trigger_direction`); TP/SL legs take it from the side of the
 * position they close — the leg's own side is the closing side, so a sell
 * leg protects a long. `null` = not a trigger order (or a row this matcher
 * cannot judge; it is then left alone rather than guessed).
 */
export function triggerDirectionOf(
  o: Pick<StoredPaperOrder, 'triggerDirection' | 'tpslRole' | 'side'>,
): TriggerDirection | null {
  if (o.triggerDirection) return o.triggerDirection;
  if (o.tpslRole) {
    return tpslTriggerDirection(
      o.side === 'sell' ? 'long' : 'short',
      o.tpslRole,
    );
  }
  return null;
}

/** A live limit order resting on the book (regular, or a fired leg). */
export function isRestingLimit(o: StoredPaperOrder): boolean {
  return (
    (o.status === 'open' || o.status === 'partiallyFilled') &&
    o.orderType === 'limit' &&
    o.price !== null &&
    (o.kind === 'regular' || o.triggeredAt !== null)
  );
}

/** An untriggered trigger order (plan order or TP/SL leg). */
export function isPendingTrigger(o: StoredPaperOrder): boolean {
  return (
    o.status === 'pending' &&
    o.triggeredAt === null &&
    o.kind !== 'regular' &&
    o.triggerPrice !== null
  );
}

export interface InstrumentPlan {
  /** Resting limits whose ticker crossed them */
  fills: string[];
  /** Trigger orders whose trigger price was reached */
  triggers: string[];
}

/**
 * Resting limits crossed and triggers met on one instrument of one wallet.
 *
 * Attached legs of an entry order that has not filled anything yet are
 * skipped: `fireTrigger` would return null for them anyway (a leg only
 * fires once its parent filled), and judging them here would take the
 * wallet lock on every tick for as long as the price sits beyond the leg.
 */
export function planInstrument(
  view: WalletView,
  source: PaperSource,
  symbol: string,
  ticker: ReturnType<TickerLookup>,
): InstrumentPlan {
  const plan: InstrumentPlan = { fills: [], triggers: [] };
  if (!ticker) return plan;
  const byId = new Map(view.orders.map((o) => [o.id, o]));
  const bestBid = positive(ticker.bid);
  const bestAsk = positive(ticker.ask);
  for (const o of view.orders) {
    if (o.source !== source || o.symbol !== symbol) continue;
    if (isRestingLimit(o)) {
      if (
        restingLimitCrossed({
          side: o.side,
          price: o.price as number,
          bestBid,
          bestAsk,
        })
      ) {
        plan.fills.push(o.id);
      }
      continue;
    }
    if (!isPendingTrigger(o)) continue;
    if (o.kind === 'attached_tpsl' && o.parentOrderId) {
      const parent = byId.get(o.parentOrderId);
      if (parent && parent.filledQuantity <= 0) continue;
    }
    const direction = triggerDirectionOf(o);
    const src = o.triggerSource;
    if (!direction || !src || !isPaperTriggerSource(src)) continue;
    if (
      isTriggered({
        direction,
        triggerAt: o.triggerPrice as number,
        price: triggerPrice(ticker, src),
      })
    ) {
      plan.triggers.push(o.id);
    }
  }
  // Stops before take-profits, then plan orders: if both legs of one
  // position are met in the same tick (a gap), the protective one wins —
  // the same adverse-first rule the downtime replay uses
  plan.triggers.sort((a, b) => rank(byId.get(a)) - rank(byId.get(b)));
  return plan;
}

function rank(o: StoredPaperOrder | undefined): number {
  if (o?.tpslRole === 'sl') return 0;
  if (o?.tpslRole === 'tp') return 1;
  return 2;
}

function positive(v: string | undefined): number | undefined {
  const n = Number(v);
  return v !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Mark prices of every position of the wallet that has one now. */
export function marksOf(
  view: Pick<WalletView, 'positions'>,
  tickerOf: TickerLookup,
): Map<string, number> {
  const marks = new Map<string, number>();
  for (const p of view.positions) {
    const t = tickerOf(p.source, p.symbol);
    const m = t ? triggerPrice(t, 'mark') : undefined;
    if (m !== undefined) marks.set(paperInstrumentKey(p.source, p.symbol), m);
  }
  return marks;
}

/**
 * Whether the wallet may be liquidatable at these marks: any isolated
 * position past its maintenance margin, or the cross account past its
 * maintenance margin. Positions without a mark are not judged (same rule
 * as venue.ts `liquidate`, which makes the decision of record).
 */
export function mayLiquidate(
  view: Pick<WalletView, 'positions' | 'balance'>,
  marks: ReadonlyMap<string, number>,
): boolean {
  const markOf = (p: StoredPaperPosition) =>
    marks.get(paperInstrumentKey(p.source, p.symbol));
  for (const p of view.positions) {
    if (p.position.marginMode !== 'isolated') continue;
    const m = markOf(p);
    if (m !== undefined && isolatedLiquidatable(p.position, m)) return true;
  }
  const cross = view.positions.filter((p) => p.position.marginMode === 'cross');
  if (cross.length === 0 || cross.some((p) => markOf(p) === undefined)) {
    return false;
  }
  const state = accountState({
    balance: view.balance,
    positions: view.positions.map((p) => ({
      position: p.position,
      markPrice: markOf(p) ?? p.position.entryPrice,
    })),
  });
  return state.crossLiquidatable;
}

/** Instruments the wallet has state on (live orders or open positions). */
export function instrumentsOf(
  view: Pick<WalletView, 'orders' | 'positions'>,
): { source: PaperSource; symbol: string }[] {
  const seen = new Map<string, { source: PaperSource; symbol: string }>();
  for (const x of [...view.orders, ...view.positions]) {
    seen.set(paperInstrumentKey(x.source, x.symbol), {
      source: x.source,
      symbol: x.symbol,
    });
  }
  return [...seen.values()];
}
