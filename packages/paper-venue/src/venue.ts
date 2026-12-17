/**
 * The paper venue's operations (#1898) — the **one** implementation of
 * "how an order fills, how a trigger fires, how funding settles", shared by
 * PaperTradingClient (api: market orders and marketable limits fill inline)
 * and the engine matcher (#1900: resting limits, triggers, funding).
 *
 * Why here and not in each process: api and engine may evaluate the same
 * order around a restart or failover. If each had its own fill logic, the
 * same order could fill at two prices depending on which process won.
 * Sharing the code plus the store's deterministic fill ids makes the second
 * evaluation a no-op instead of a second fill.
 *
 * Contract of every function that takes a `tx`: the caller holds the
 * wallet lock (`withWalletLock`) and has already fetched market data (book,
 * marks) **before** taking it. Each returns the events to publish; publish
 * them **after** the transaction commits (`publishPaperEvents`) — a frame
 * for a rolled-back write would send consumers to read a state that never
 * existed.
 */

import type { Db, Tx } from '@hoko/db';
import {
  type AccountState,
  accountState,
  applyReduceOnly,
  bestPrices,
  type ConsumedLevel,
  checkOpen,
  fillRestingLimit,
  fundingAmount,
  fundingEligible,
  fundingIdempotencyKey,
  fundingTarget,
  isolatedLiquidatable,
  type LimitTimeInForce,
  ledgerEntry,
  type MarkedPosition,
  type MatchOk,
  type MatchRejectReason,
  type MatchResult,
  matchLimitOnPlace,
  matchMarketOrder,
  type OpenRejectReason,
  orderMarginReserve,
  paperFee,
  restingLimitCrossed,
  settleCrossLiquidation,
  settleIsolatedLiquidation,
} from '@hoko/paper-exchange';
import type {
  InstrumentMeta,
  NormalizedRejectReason,
  OrderBook,
} from '@hoko/schemas';
import { type PaperBus, paperAccountChannel } from './bus';
import {
  amendLiveOrder,
  appendLedger,
  lockLiquidity,
  type PaperMarketType,
  type PaperSource,
  type PaperWallet,
  paperInstrumentKey,
  readBalance,
  readChildOrders,
  readOpenOrders,
  readOpenPositionOf,
  readOpenPositions,
  readOrder,
  recordFill,
  recordLiquidation,
  type StoredPaperOrder,
  type StoredPaperPosition,
  saveLiquidity,
  setOrderStatus,
  updateOpenPosition,
} from './store';

// —— events ————————————————————————————————————————————————————————

/**
 * What changed, by id only: subscribers re-read the row and map it, so a
 * frame can never carry a stale or differently-mapped copy of the state.
 */
export type PaperEvent =
  | { type: 'order'; orderId: string }
  | { type: 'fill'; fillId: string }
  | {
      type: 'position';
      symbol: string;
      /** Perp when absent (every frame published before epic #1997) */
      marketType?: PaperMarketType;
      qty: number;
      ts: number;
    }
  | { type: 'balance' };

/**
 * Every price source of the paper venue. Deribit since epic #1997: options
 * only (`paperDeribitCapabilities`); its account shares the one wallet.
 */
export const PAPER_SOURCES = ['okx', 'bitget', 'deribit'] as const;

/**
 * Publishes one account's events. Balance frames go to **both** sources'
 * channels: the wallet is shared, so a fill on the OKX feed moves the
 * balance the Bitget-fed account shows too.
 */
export async function publishPaperEvents(
  bus: PaperBus,
  userId: string,
  source: PaperSource,
  events: readonly PaperEvent[],
): Promise<void> {
  for (const event of events) {
    const msg = JSON.stringify(event);
    if (event.type === 'balance') {
      for (const s of PAPER_SOURCES) {
        await bus.publish(paperAccountChannel(userId, s), msg);
      }
    } else {
      await bus.publish(paperAccountChannel(userId, source), msg);
    }
  }
}

// —— account ————————————————————————————————————————————————————————

/** Marks keyed by `paperInstrumentKey`, fetched before the lock. */
export type PaperMarks = ReadonlyMap<string, number>;

/**
 * The mark to value a position at. Falls back to the entry price when no
 * mark was fetched for it (a position opened by a concurrent writer after
 * the marks were read): that values it at zero PnL for this one decision,
 * which is the same as the moment it was opened.
 */
export function markOf(marks: PaperMarks, p: StoredPaperPosition): number {
  return (
    marks.get(paperInstrumentKey(p.source, p.symbol)) ?? p.position.entryPrice
  );
}

/**
 * Margin reserved by resting orders that may open: live regular limits
 * (and triggered limit legs) that are not reduce-only. Untriggered plan
 * orders reserve nothing — neither venue holds margin for a trigger order
 * before it fires; the check happens when it fires (`fireTrigger`).
 */
export function openOrderMargin(orders: readonly StoredPaperOrder[]): number {
  let sum = 0;
  for (const o of orders) {
    if (o.reduceOnly || o.orderType !== 'limit' || o.price === null) continue;
    if (o.kind !== 'regular' && o.triggeredAt === null) continue;
    const rest = (o.quantity ?? 0) - o.filledQuantity;
    if (rest > 0) sum += orderMarginReserve(rest, o.price, o.leverage);
  }
  return sum;
}

export interface PaperAccount {
  state: AccountState;
  positions: StoredPaperPosition[];
  openOrders: StoredPaperOrder[];
  marked: MarkedPosition[];
}

/** Account state across every position of the wallet (both sources). */
export async function loadAccount(
  tx: Db | Tx,
  wallet: PaperWallet,
  marks: PaperMarks,
  opts: { excludeOrderId?: string } = {},
): Promise<PaperAccount> {
  const [balance, positions, openOrders] = await Promise.all([
    readBalance(tx, wallet.id, wallet.epoch),
    readOpenPositions(tx, wallet.id),
    readOpenOrders(tx, wallet),
  ]);
  const marked = positions.map((p) => ({
    position: p.position,
    markPrice: markOf(marks, p),
  }));
  const state = accountState({
    balance,
    positions: marked,
    openOrderMargin: openOrderMargin(
      openOrders.filter((o) => o.id !== opts.excludeOrderId),
    ),
  });
  return { state, positions, openOrders, marked };
}

// —— rejections ————————————————————————————————————————————————————

/** A paper rejection, in the venues' normalized vocabulary. */
export class PaperRejection extends Error {
  constructor(
    readonly reason: NormalizedRejectReason,
    readonly code: string,
  ) {
    super(`paper: ${code}`);
    this.name = 'PaperRejection';
  }
}

const MATCH_REJECT: Record<MatchRejectReason, NormalizedRejectReason> = {
  invalid_qty: 'QTY_NOT_REPRESENTABLE',
  below_min_size: 'MIN_SIZE_NOT_MET',
  // Beyond visible depth / over the per-order cap: the user's move is to
  // split the order, the same as a venue's max-size rejection
  empty_book: 'MAX_SIZE_EXCEEDED',
  insufficient_depth: 'MAX_SIZE_EXCEEDED',
  notional_cap: 'MAX_SIZE_EXCEEDED',
  post_only_would_take: 'PRICE_OUT_OF_RANGE',
  fok_unfilled: 'UNKNOWN',
  reduce_only_no_position: 'REDUCE_ONLY_CONFLICT',
};

const OPEN_REJECT: Record<OpenRejectReason, NormalizedRejectReason> = {
  invalid_leverage: 'LEVERAGE_EXCEEDED',
  leverage_exceeds_tier: 'LEVERAGE_EXCEEDED',
  insufficient_margin: 'INSUFFICIENT_BALANCE',
};

export function matchRejection(reason: MatchRejectReason): PaperRejection {
  return new PaperRejection(MATCH_REJECT[reason], reason);
}

export function openRejection(reason: OpenRejectReason): PaperRejection {
  return new PaperRejection(OPEN_REJECT[reason], reason);
}

// —— matching & booking ————————————————————————————————————————————

function toLimitTif(
  tif: StoredPaperOrder['timeInForce'],
): LimitTimeInForce | undefined {
  if (tif === 'post_only') return 'postOnly';
  return tif ?? undefined;
}

/** Remaining quantity of an order (whole-position legs: none stored). */
export function remainingQty(o: StoredPaperOrder): number {
  return Math.max(0, (o.quantity ?? 0) - o.filledQuantity);
}

/**
 * Matches the taking part of an order against the book (pure; nothing is
 * written). Market: all or nothing. Limit: what crosses, at no worse than
 * the limit.
 */
export function matchTaker(params: {
  side: 'buy' | 'sell';
  orderType: 'market' | 'limit';
  price?: number | null;
  timeInForce?: StoredPaperOrder['timeInForce'];
  qty: number;
  book: OrderBook;
  instrument: Pick<InstrumentMeta, 'lotSize' | 'minTradeSize'>;
  consumed: readonly ConsumedLevel[];
  now: number;
}): MatchResult {
  const base = {
    side: params.side,
    qty: params.qty,
    book: params.book,
    instrument: params.instrument,
    consumed: params.consumed,
    now: params.now,
  };
  if (params.orderType === 'market') return matchMarketOrder(base);
  const tif = toLimitTif(params.timeInForce ?? null);
  return matchLimitOnPlace({
    ...base,
    price: params.price ?? 0,
    ...(tif ? { timeInForce: tif } : {}),
  });
}

/** Mid of the book (the fill's slippage reference); null when one-sided. */
export function bookMid(book: OrderBook): number | null {
  const { bestBid, bestAsk } = bestPrices(book);
  return bestBid !== undefined && bestAsk !== undefined
    ? (bestBid + bestAsk) / 2
    : null;
}

/**
 * Deterministic fill id: order id + the filled quantity it started from +
 * the fill's index. Two processes evaluating the same order state produce
 * the same ids, so the second write is a no-op (store.ts recordFill).
 */
export function paperFillId(o: StoredPaperOrder, index: number): string {
  return `${o.id}:${o.filledQuantity}:${index}`;
}

/**
 * Books the taker fills of `match` on `order` and saves the instrument's
 * liquidity consumption — in the caller's locked transaction, which must
 * have taken `lockLiquidity` for this instrument (the `consumed` the match
 * ran on).
 */
export async function bookTakerFills(
  tx: Tx,
  wallet: PaperWallet,
  order: StoredPaperOrder,
  match: MatchOk,
  ctx: { refMid: number | null; now: number },
): Promise<{ order: StoredPaperOrder; events: PaperEvent[] }> {
  const events: PaperEvent[] = [];
  let current = order;
  const start = order;
  for (const [i, f] of match.fills.entries()) {
    const r = await recordFill(tx, wallet, {
      id: paperFillId(start, i),
      orderId: order.id,
      price: f.price,
      qty: f.qty,
      fee: paperFee(f.price * f.qty, 'taker'),
      liquidity: 'taker',
      refMid: ctx.refMid,
      ts: ctx.now,
    });
    if (!r.applied) continue;
    current = r.order;
    events.push({ type: 'fill', fillId: r.fill.id });
    events.push({
      type: 'position',
      symbol: order.symbol,
      qty: r.position?.position.qty ?? 0,
      ts: ctx.now,
    });
  }
  if (match.fills.length > 0) {
    await saveLiquidity(
      tx,
      order.source,
      order.symbol,
      match.consumed,
      ctx.now,
    );
    events.push({ type: 'balance' });
  }
  events.push({ type: 'order', orderId: order.id });
  return { order: current, events };
}

/**
 * The quantity a reduce-only order may still have now: clipped to the
 * position (applyReduceOnly). Throws `PaperRejection` when there is
 * nothing to reduce.
 */
export function reduceOnlyQty(
  side: 'buy' | 'sell',
  qty: number,
  position: StoredPaperPosition | null,
  lotSize: string,
): number {
  const r = applyReduceOnly({
    side,
    qty,
    position: position
      ? { side: position.position.side, qty: position.position.qty }
      : null,
    lotSize,
  });
  if (!r.ok) throw matchRejection(r.reason);
  return r.qty;
}

/**
 * The opening part of `qty` on `side` against the current position:
 * one-way, so a fill first closes the opposite position (no margin needed)
 * and only the rest opens.
 */
export function splitOpenClose(
  side: 'buy' | 'sell',
  qty: number,
  position: StoredPaperPosition | null,
): { closeQty: number; openQty: number; sameSideQty: number } {
  if (!position) return { closeQty: 0, openQty: qty, sameSideQty: 0 };
  const opposite =
    (side === 'buy' && position.position.side === 'short') ||
    (side === 'sell' && position.position.side === 'long');
  if (!opposite) {
    return { closeQty: 0, openQty: qty, sameSideQty: position.position.qty };
  }
  const closeQty = Math.min(qty, position.position.qty);
  return { closeQty, openQty: Math.max(0, qty - closeQty), sameSideQty: 0 };
}

// —— engine matcher operations (#1900 reuses these) ————————————————

/**
 * Fills a **resting** limit order if the book has crossed it (matching.ts
 * `restingLimitCrossed`): the whole remainder at the limit price, maker.
 * Reduce-only orders are clipped to the position first and canceled when
 * there is nothing left to reduce (the venues' behavior once the position
 * is gone).
 *
 * Returns null when the order is not fillable now (not live, not a resting
 * limit, not crossed).
 */
export async function fillRestingOrder(
  tx: Tx,
  wallet: PaperWallet,
  orderId: string,
  ctx: { book: OrderBook; instrument: InstrumentMeta; now: number },
): Promise<{ order: StoredPaperOrder; events: PaperEvent[] } | null> {
  const order = await readOrder(tx, wallet.id, orderId);
  if (!order || !isLive(order) || order.orderType !== 'limit') return null;
  if (order.kind !== 'regular' && order.triggeredAt === null) return null;
  if (order.price === null) return null;
  const { bestBid, bestAsk } = bestPrices(ctx.book);
  if (
    !restingLimitCrossed({
      side: order.side,
      price: order.price,
      bestBid,
      bestAsk,
    })
  ) {
    return null;
  }
  let qty = remainingQty(order);
  if (order.reduceOnly) {
    const position = await readOpenPositionOf(
      tx,
      wallet.id,
      order.source,
      order.symbol,
    );
    try {
      qty = Math.min(
        qty,
        reduceOnlyQty(order.side, qty, position, ctx.instrument.lotSize),
      );
    } catch {
      return cancelWithReason(tx, wallet, order, 'reduce_only_no_position');
    }
  }
  if (!(qty > 0)) return null;
  const fill = fillRestingLimit({ qty, price: order.price });
  const r = await recordFill(tx, wallet, {
    id: paperFillId(order, 0),
    orderId: order.id,
    price: order.price,
    qty,
    fee: fill.fee,
    liquidity: 'maker',
    refMid: bookMid(ctx.book),
    ts: ctx.now,
  });
  if (!r.applied) return null;
  const events: PaperEvent[] = [
    { type: 'fill', fillId: r.fill.id },
    {
      type: 'position',
      symbol: order.symbol,
      qty: r.position?.position.qty ?? 0,
      ts: ctx.now,
    },
    { type: 'balance' },
    { type: 'order', orderId: order.id },
  ];
  let final = r.order;
  // A reduce-only order clipped below its size cannot fill the rest (the
  // position is gone): close it like the venues do
  if (final.status === 'partiallyFilled' && order.reduceOnly) {
    final =
      (await setOrderStatus(tx, wallet, order.id, 'canceled', {
        reason: 'reduce_only_clipped',
      })) ?? final;
  }
  return { order: final, events };
}

function isLive(o: StoredPaperOrder): boolean {
  return (
    o.status === 'pending' ||
    o.status === 'open' ||
    o.status === 'partiallyFilled'
  );
}

async function cancelWithReason(
  tx: Tx,
  wallet: PaperWallet,
  order: StoredPaperOrder,
  reason: string,
): Promise<{ order: StoredPaperOrder; events: PaperEvent[] }> {
  const canceled =
    (await setOrderStatus(tx, wallet, order.id, 'canceled', { reason })) ??
    order;
  return { order: canceled, events: [{ type: 'order', orderId: order.id }] };
}

/**
 * Fires a trigger order (plan order or TP/SL leg) whose trigger the caller
 * has judged met (triggers.ts `isTriggered`). In one locked transaction:
 *
 * 1. An attached leg only fires once its parent has filled something; its
 *    size is what the parent filled. Reduce-only orders are clipped to the
 *    position and canceled when there is nothing to reduce.
 * 2. The order is marked triggered (`setOrderStatus` open + triggeredAt):
 *    from here on it reads as a regular order — the venue's "child order".
 * 3. Its OCO sibling (the other leg of the same parent) is canceled.
 * 4. Market execution takes the book now; limit execution takes what
 *    crosses and rests the remainder. An opening plan order is margin
 *    checked here, at trigger time, like the venues do; failing that it is
 *    rejected (the venue's "trigger failed").
 *
 * `consumed` must come from `lockLiquidity` on this instrument inside the
 * same transaction — this function takes it itself.
 */
export async function fireTrigger(
  tx: Tx,
  wallet: PaperWallet,
  orderId: string,
  ctx: {
    book: OrderBook;
    instrument: InstrumentMeta;
    marks: PaperMarks;
    now: number;
  },
): Promise<{ order: StoredPaperOrder; events: PaperEvent[] } | null> {
  const order = await readOrder(tx, wallet.id, orderId);
  if (order?.status !== 'pending' || order.triggeredAt !== null) {
    return null;
  }
  if (order.kind === 'regular') return null;
  const position = await readOpenPositionOf(
    tx,
    wallet.id,
    order.source,
    order.symbol,
  );
  let qty = order.quantity ?? position?.position.qty ?? 0;
  if (order.kind === 'attached_tpsl' && order.parentOrderId) {
    const parent = await readOrder(tx, wallet.id, order.parentOrderId);
    if (!parent || parent.filledQuantity <= 0) return null;
    qty = Math.min(qty, parent.filledQuantity);
  }
  if (order.reduceOnly) {
    try {
      qty = reduceOnlyQty(order.side, qty, position, ctx.instrument.lotSize);
    } catch {
      const out = await cancelWithReason(
        tx,
        wallet,
        order,
        'reduce_only_no_position',
      );
      return out;
    }
  }
  if (!(qty > 0)) return null;

  const events: PaperEvent[] = [];
  if (order.quantity !== qty) {
    await amendLiveOrder(tx, wallet, order.id, { quantity: qty });
  }
  const fired = await setOrderStatus(tx, wallet, order.id, 'open', {
    triggeredAt: new Date(ctx.now),
  });
  if (!fired) return null;
  events.push({ type: 'order', orderId: order.id });

  if (order.kind === 'attached_tpsl' && order.parentOrderId) {
    for (const sib of await readChildOrders(
      tx,
      wallet.id,
      order.parentOrderId,
    )) {
      if (sib.id === order.id || sib.status !== 'pending') continue;
      if (sib.triggeredAt !== null) continue;
      await setOrderStatus(tx, wallet, sib.id, 'canceled', { reason: 'oco' });
      events.push({ type: 'order', orderId: sib.id });
    }
  }

  if (!order.reduceOnly) {
    const account = await loadAccount(tx, wallet, ctx.marks);
    const split = splitOpenClose(order.side, qty, position);
    const refPrice =
      order.orderType === 'limit' && order.price !== null
        ? order.price
        : (bookMid(ctx.book) ?? order.triggerPrice ?? 0);
    const check = checkOpen({
      available: account.state.available,
      openQty: split.openQty,
      price: refPrice,
      leverage: order.leverage,
      maxLeverage: ctx.instrument.perp?.maxLeverage ?? order.leverage,
      existingQty: split.sameSideQty,
    });
    if (!check.ok) {
      await setOrderStatus(tx, wallet, order.id, 'rejected', {
        reason: check.reason,
      });
      return { order: { ...fired, status: 'rejected' }, events };
    }
  }

  const consumed = await lockLiquidity(tx, order.source, order.symbol, ctx.now);
  const match = matchTaker({
    side: order.side,
    orderType: order.orderType,
    price: order.price,
    timeInForce: order.timeInForce ?? 'gtc',
    qty,
    book: ctx.book,
    instrument: ctx.instrument,
    consumed,
    now: ctx.now,
  });
  if (!match.ok) {
    const rejected =
      (await setOrderStatus(tx, wallet, order.id, 'rejected', {
        reason: match.reason,
      })) ?? fired;
    return { order: rejected, events };
  }
  const booked = await bookTakerFills(
    tx,
    wallet,
    { ...fired, quantity: qty },
    match,
    { refMid: bookMid(ctx.book), now: ctx.now },
  );
  return { order: booked.order, events: [...events, ...booked.events] };
}

/**
 * Books one funding settlement on one position (funding.ts): eligible only
 * if it was open at `fundingTs`; idempotent on (position, fundingTs) through
 * the ledger key, so a replayed settlement is a no-op. An isolated
 * position's margin moves with its funding (funding.ts `fundingTarget`).
 */
export async function settleFunding(
  tx: Tx,
  wallet: PaperWallet,
  position: StoredPaperPosition,
  ctx: {
    fundingTs: number;
    rate: number;
    markPrice: number;
    closedAt?: number | null;
  },
): Promise<{ amount: number; applied: boolean; events: PaperEvent[] }> {
  if (
    !fundingEligible({
      openedAt: position.openedAt.getTime(),
      closedAt: ctx.closedAt ?? null,
      fundingTs: ctx.fundingTs,
    })
  ) {
    return { amount: 0, applied: false, events: [] };
  }
  const amount = fundingAmount({
    side: position.position.side,
    qty: position.position.qty,
    markPrice: ctx.markPrice,
    rate: ctx.rate,
  });
  if (amount === 0) return { amount, applied: false, events: [] };
  const applied = await appendLedger(
    tx,
    wallet,
    ledgerEntry({
      epoch: wallet.epoch,
      type: 'funding',
      amount,
      ref: fundingIdempotencyKey(position.id, ctx.fundingTs),
      instrument: paperInstrumentKey(position.source, position.symbol),
      ts: ctx.fundingTs,
    }),
    { positionId: position.id },
  );
  if (
    applied &&
    fundingTarget(position.position.marginMode) === 'isolatedMargin'
  ) {
    await updateOpenPosition(tx, wallet, position.id, {
      isolatedMargin: position.position.isolatedMargin + amount,
    });
  }
  return {
    amount,
    applied,
    events: applied
      ? [
          { type: 'balance' },
          {
            type: 'position',
            symbol: position.symbol,
            qty: position.position.qty,
            ts: ctx.fundingTs,
          },
        ]
      : [],
  };
}

/** One liquidated position. */
export interface LiquidatedPosition {
  positionId: string;
  source: PaperSource;
  symbol: string;
  mode: 'isolated' | 'cross';
  price: number;
  realizedPnl: number;
  fee: number;
  /** Loss beyond the margin / wallet, absorbed by Hoko (never owed) */
  absorbed: number;
}

/** Events of one price source (publish with `publishPaperEvents`). */
export interface SourcedPaperEvents {
  source: PaperSource;
  events: PaperEvent[];
}

/**
 * Liquidation (#1900), in the caller's wallet-locked transaction.
 *
 * 1. **Isolated**, per position: margin + unrealized PnL ≤ maintenance
 *    margin at mark (margin.ts `isolatedLiquidatable`) → closed at mark,
 *    loss capped at its margin (`settleIsolatedLiquidation`). Done first:
 *    an isolated close never touches the cross wallet beyond its own
 *    margin, while the reverse order would value the cross account with
 *    isolated positions that are about to be gone.
 * 2. **Cross**, per wallet: cross equity ≤ Σ cross maintenance margin,
 *    with every cross position valued at its own source's mark — the paper
 *    wallet is one USDT account across OKX- and Bitget-priced positions.
 *    Every cross position is closed at mark; the wallet is floored at 0
 *    (`settleCrossLiquidation`).
 *
 * A position without a mark in `ctx.marks` is **not judged** (and a cross
 * account with any unmarked cross position is not judged at all): `markOf`'s
 * entry-price fallback values it at zero PnL, which is fine for a margin
 * check at placement but would hide exactly the loss a liquidation check
 * is looking for. The caller fetches every mark before the lock.
 *
 * Orders that go with the closed position are canceled: the instrument's
 * reduce-only orders and TP/SL legs (their position is gone; left live they
 * would sit there until a future position woke them), except legs of an
 * entry order still resting (they belong to the position it will open). A
 * cross liquidation also cancels the wallet's live cross **opening**
 * orders, as the venues do: the cross wallet that reserved for them was
 * just used up.
 *
 * Idempotent through `recordLiquidation` (closes only a still-open
 * position, ids derived from the position id).
 *
 * Returns events grouped by price source (a cross liquidation can close
 * positions on both), instead of the single list the other operations
 * return.
 */
export async function liquidate(
  tx: Tx,
  wallet: PaperWallet,
  ctx: { marks: PaperMarks; now: number },
): Promise<{ liquidated: LiquidatedPosition[]; events: SourcedPaperEvents[] }> {
  const liquidated: LiquidatedPosition[] = [];
  const out = new Map<PaperSource, PaperEvent[]>();
  const push = (source: PaperSource, ...events: PaperEvent[]) => {
    const list = out.get(source) ?? [];
    list.push(...events);
    out.set(source, list);
  };
  const markFor = (p: StoredPaperPosition): number | undefined => {
    const m = ctx.marks.get(paperInstrumentKey(p.source, p.symbol));
    return m !== undefined && m > 0 ? m : undefined;
  };

  const book = async (
    p: StoredPaperPosition,
    price: number,
    settle: { realizedPnl: number; fee: number; absorbed: number },
    mode: 'isolated' | 'cross',
  ): Promise<boolean> => {
    const r = await recordLiquidation(tx, wallet, {
      position: p,
      price,
      realizedPnl: settle.realizedPnl,
      fee: settle.fee,
      ts: ctx.now,
    });
    if (!r.applied) return false;
    liquidated.push({
      positionId: p.id,
      source: p.source,
      symbol: p.symbol,
      mode,
      price,
      realizedPnl: settle.realizedPnl,
      fee: settle.fee,
      absorbed: settle.absorbed,
    });
    push(
      p.source,
      { type: 'fill', fillId: r.fill.id },
      { type: 'order', orderId: r.order.id },
      { type: 'position', symbol: p.symbol, qty: 0, ts: ctx.now },
    );
    return true;
  };

  // 1. isolated
  for (const p of await readOpenPositions(tx, wallet.id)) {
    if (p.position.marginMode !== 'isolated') continue;
    const mark = markFor(p);
    if (mark === undefined || !isolatedLiquidatable(p.position, mark)) {
      continue;
    }
    await book(
      p,
      mark,
      settleIsolatedLiquidation(p.position, mark),
      'isolated',
    );
  }

  // 2. cross (re-read: step 1 may have closed some)
  const cross = (await readOpenPositions(tx, wallet.id)).filter(
    (p) => p.position.marginMode === 'cross',
  );
  let crossLiquidated = false;
  if (cross.length > 0 && cross.every((p) => markFor(p) !== undefined)) {
    const account = await loadAccount(tx, wallet, ctx.marks);
    if (account.state.crossLiquidatable) {
      const settled = settleCrossLiquidation({
        crossWallet: account.state.crossWallet,
        positions: cross.map((p) => ({
          position: p.position,
          markPrice: markFor(p) as number,
        })),
      });
      for (const [i, p] of cross.entries()) {
        const s = settled.perPosition[i];
        if (s && (await book(p, markFor(p) as number, s, 'cross'))) {
          crossLiquidated = true;
        }
      }
    }
  }

  if (liquidated.length > 0) {
    const closedKeys = new Set(
      liquidated.map((l) => paperInstrumentKey(l.source, l.symbol)),
    );
    const live = await readOpenOrders(tx, wallet);
    const liveIds = new Set(live.map((o) => o.id));
    for (const o of live) {
      const onClosed = closedKeys.has(paperInstrumentKey(o.source, o.symbol));
      const isLeg = o.kind === 'attached_tpsl' || o.kind === 'position_tpsl';
      const parentResting =
        o.kind === 'attached_tpsl' &&
        o.parentOrderId !== null &&
        liveIds.has(o.parentOrderId);
      const goesWithPosition =
        onClosed && (o.reduceOnly || isLeg) && !parentResting;
      const crossOpening =
        crossLiquidated && !o.reduceOnly && o.marginMode === 'cross';
      if (!goesWithPosition && !crossOpening) continue;
      const canceled = await setOrderStatus(tx, wallet, o.id, 'canceled', {
        reason: 'liquidation',
      });
      if (canceled) push(o.source, { type: 'order', orderId: o.id });
    }
    // One balance frame is enough: publishPaperEvents sends it to both
    // sources' channels
    const first = liquidated[0];
    if (first) push(first.source, { type: 'balance' });
  }

  return {
    liquidated,
    events: [...out.entries()].map(([source, events]) => ({ source, events })),
  };
}
