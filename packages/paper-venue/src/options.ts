/**
 * The paper venue's option operations (epic #1997, #2000): the locked-
 * transaction steps the option order path shares between PaperTradingClient
 * (api: marketable orders fill at placement) and, from #2001, the engine
 * matcher (resting limits, expiry).
 *
 * Same contract as venue.ts: every function taking a `tx` runs inside
 * `withWalletLock`, with market data fetched before the lock, and returns
 * events to publish after commit.
 *
 * Money model (paper-exchange options.ts): a buyer-only cash account in the
 * settlement coin. What a buy may spend = the coin's ledger balance minus
 * what resting option buys in that coin reserve (`optionOrderReserve`). No
 * perp state is read or written here, and no option state is read by the
 * perp paths (store.ts readers default to `market_type = 'perp'`).
 */

import type { Tx } from '@hoko/db';
import {
  bestPrices,
  floorToLot,
  type MatchOk,
  optionOrderReserve,
  optionSettlement,
  type PaperCoinCurrency,
  paperOptionFee,
  restingLimitCrossed,
} from '@hoko/paper-exchange';
import {
  type InstrumentMeta,
  type OrderBook,
  parseOptionExpiryTs,
} from '@hoko/schemas';
import { paperOptionCurrencyOf } from './mapping';
import {
  type PaperWallet,
  readBalance,
  readOpenOrders,
  readOpenPositionOf,
  readOrder,
  recordOptionFill,
  recordOptionSettlement,
  type StoredOptionSettlement,
  type StoredPaperOrder,
  saveLiquidity,
  setOrderStatus,
} from './store';
import { bookMid, type PaperEvent, paperFillId, remainingQty } from './venue';

/**
 * What live option orders in `currency` hold back: the premium + taker fee
 * of every resting buy's remainder. Sells reserve nothing (they close).
 */
export function optionReserved(
  orders: readonly StoredPaperOrder[],
  currency: PaperCoinCurrency,
  opts: { excludeOrderId?: string } = {},
): number {
  let sum = 0;
  for (const o of orders) {
    if (o.marketType !== 'option' || o.side !== 'buy') continue;
    if (o.id === opts.excludeOrderId || o.price === null) continue;
    if (paperOptionCurrencyOf(o.symbol) !== currency) continue;
    sum += optionOrderReserve(remainingQty(o), o.price);
  }
  return sum;
}

/**
 * Quantity live sell orders on `symbol` already claim from the position —
 * the buyer-only rule's "resting sells" (`checkOptionSell`).
 */
export function restingSellQty(
  orders: readonly StoredPaperOrder[],
  symbol: string,
  opts: { excludeOrderId?: string } = {},
): number {
  let sum = 0;
  for (const o of orders) {
    if (o.marketType !== 'option' || o.side !== 'sell') continue;
    if (o.symbol !== symbol || o.id === opts.excludeOrderId) continue;
    sum += remainingQty(o);
  }
  return sum;
}

export interface OptionCoinAccount {
  /** Ledger balance of the coin (cash) */
  cash: number;
  /** Held back by resting buys */
  reserved: number;
  /** What a new buy may spend: cash − reserved, never below 0 */
  available: number;
  /** Live option orders of the wallet (every coin) */
  openOrders: StoredPaperOrder[];
}

/** The coin account a buy is checked against, read inside the lock. */
export async function loadOptionAccount(
  tx: Tx,
  wallet: PaperWallet,
  currency: PaperCoinCurrency,
  opts: { excludeOrderId?: string } = {},
): Promise<OptionCoinAccount> {
  const [cash, openOrders] = await Promise.all([
    readBalance(tx, wallet.id, wallet.epoch, currency),
    readOpenOrders(tx, wallet, { marketType: 'option' }),
  ]);
  const reserved = optionReserved(openOrders, currency, opts);
  return {
    cash,
    reserved,
    available: Math.max(0, cash - reserved),
    openOrders,
  };
}

/**
 * Books the taker fills of `match` on an option order (fees by
 * `paperOptionFee`, cash in `currency`) and saves the instrument's
 * liquidity consumption — the option twin of venue.ts `bookTakerFills`,
 * same deterministic fill ids.
 */
export async function bookOptionTakerFills(
  tx: Tx,
  wallet: PaperWallet,
  order: StoredPaperOrder,
  match: MatchOk,
  ctx: { refMid: number | null; now: number; currency: PaperCoinCurrency },
): Promise<{ order: StoredPaperOrder; events: PaperEvent[] }> {
  const events: PaperEvent[] = [];
  let current = order;
  for (const [i, f] of match.fills.entries()) {
    const r = await recordOptionFill(tx, wallet, {
      id: paperFillId(order, i),
      orderId: order.id,
      price: f.price,
      qty: f.qty,
      fee: paperOptionFee({ qty: f.qty, price: f.price, liquidity: 'taker' }),
      liquidity: 'taker',
      refMid: ctx.refMid,
      ts: ctx.now,
      currency: ctx.currency,
    });
    if (!r.applied) continue;
    current = r.order;
    events.push({ type: 'fill', fillId: r.fill.id });
    events.push({
      type: 'position',
      symbol: order.symbol,
      marketType: 'option',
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

// —— engine operations (#2001) ————————————————————————————————————

const LIVE = new Set(['pending', 'open', 'partiallyFilled']);

/**
 * Fills a **resting** option limit when the book has crossed it — the option
 * twin of venue.ts `fillRestingOrder`: the remainder at the limit price,
 * maker fee. A sell is clipped to the position still held (the user may
 * have closed part of it by hand since) and canceled when nothing is left
 * — never a short. A buy needs no balance re-check: its premium + taker fee
 * has been reserved since placement (`optionReserved`), and a maker fill
 * at the limit costs no more than that.
 *
 * Returns null when the order is not fillable now.
 */
export async function fillRestingOptionOrder(
  tx: Tx,
  wallet: PaperWallet,
  orderId: string,
  ctx: {
    book: OrderBook;
    instrument: Pick<InstrumentMeta, 'lotSize' | 'settle'>;
    currency: PaperCoinCurrency;
    now: number;
  },
): Promise<{ order: StoredPaperOrder; events: PaperEvent[] } | null> {
  const order = await readOrder(tx, wallet.id, orderId);
  if (
    order?.marketType !== 'option' ||
    !LIVE.has(order.status) ||
    order.orderType !== 'limit' ||
    order.price === null
  ) {
    return null;
  }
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
  if (order.side === 'sell') {
    const position = await readOpenPositionOf(
      tx,
      wallet.id,
      order.source,
      order.symbol,
    );
    const open = await readOpenOrders(tx, wallet, { marketType: 'option' });
    const room = floorToLot(
      Math.max(
        0,
        (position?.position.qty ?? 0) -
          restingSellQty(open, order.symbol, { excludeOrderId: order.id }),
      ),
      ctx.instrument.lotSize,
    );
    if (!(room > 0)) {
      const canceled =
        (await setOrderStatus(tx, wallet, order.id, 'canceled', {
          reason: 'reduce_only_no_position',
        })) ?? order;
      return {
        order: canceled,
        events: [{ type: 'order', orderId: order.id }],
      };
    }
    qty = Math.min(qty, room);
  }
  if (!(qty > 0)) return null;
  const r = await recordOptionFill(tx, wallet, {
    id: paperFillId(order, 0),
    orderId: order.id,
    price: order.price,
    qty,
    fee: paperOptionFee({ qty, price: order.price, liquidity: 'maker' }),
    liquidity: 'maker',
    refMid: bookMid(ctx.book),
    ts: ctx.now,
    currency: ctx.currency,
  });
  if (!r.applied) return null;
  let final = r.order;
  // A sell clipped below its size cannot fill the rest: close it like the
  // venues close a reduce-only order whose position is gone
  if (final.status === 'partiallyFilled' && order.side === 'sell') {
    final =
      (await setOrderStatus(tx, wallet, order.id, 'canceled', {
        reason: 'reduce_only_clipped',
      })) ?? final;
  }
  return {
    order: final,
    events: [
      { type: 'fill', fillId: r.fill.id },
      {
        type: 'position',
        symbol: order.symbol,
        marketType: 'option',
        qty: r.position?.position.qty ?? 0,
        ts: ctx.now,
      },
      { type: 'balance' },
      { type: 'order', orderId: order.id },
    ],
  };
}

/** Strike, type and expiry of a unified option symbol; null if unparseable. */
export function parsePaperOptionSymbol(symbol: string): {
  strike: number;
  type: 'call' | 'put';
  expiryTs: number;
} | null {
  const parts = symbol.split('-');
  const expiryTs = parseOptionExpiryTs(symbol);
  // Deribit writes fractional strikes with `d` (0d55); BTC / ETH never do,
  // but the parse must not misread one as a whole number
  const strike = Number((parts[2] ?? '').replace('d', '.'));
  const cp = parts[3];
  if (expiryTs === undefined || !(strike > 0) || (cp !== 'C' && cp !== 'P')) {
    return null;
  }
  return { strike, type: cp === 'C' ? 'call' : 'put', expiryTs };
}

/**
 * Settles one expired option position at the venue's delivery price
 * (paper-exchange `optionSettlement`: ITM pays `qty × intrinsic / S` minus
 * the exercise fee, OTM nothing) and cancels what still rests on that
 * option — an expired contract trades no more. Idempotent: a position
 * settled already, or closed meanwhile, books nothing (store
 * `recordOptionSettlement`).
 *
 * The caller has checked the expiry has passed and fetched the delivery
 * price **before** the lock; a price not yet published means "try again
 * later", never a settlement at the mark.
 */
export async function settleExpiredOption(
  tx: Tx,
  wallet: PaperWallet,
  positionId: string,
  ctx: {
    source: StoredPaperOrder['source'];
    symbol: string;
    deliveryPrice: number;
    now: number;
  },
): Promise<{
  settlement: StoredOptionSettlement | null;
  events: PaperEvent[];
}> {
  const spec = parsePaperOptionSymbol(ctx.symbol);
  const currency = paperOptionCurrencyOf(ctx.symbol);
  if (!spec || !currency) {
    throw new Error(`paper option: cannot settle ${ctx.symbol}`);
  }
  const events: PaperEvent[] = [];
  const position = await readOpenPositionOf(
    tx,
    wallet.id,
    ctx.source,
    ctx.symbol,
  );
  if (!position || position.id !== positionId) {
    return { settlement: null, events };
  }
  const value = optionSettlement({
    type: spec.type,
    strike: spec.strike,
    deliveryPrice: ctx.deliveryPrice,
    qty: position.position.qty,
  });
  const r = await recordOptionSettlement(tx, wallet, {
    positionId,
    currency,
    deliveryPrice: ctx.deliveryPrice,
    gross: value.gross,
    fee: value.fee,
    ts: ctx.now,
  });
  if (!r.applied) return { settlement: null, events };
  events.push(
    {
      type: 'position',
      symbol: ctx.symbol,
      marketType: 'option',
      qty: 0,
      ts: ctx.now,
    },
    { type: 'balance' },
  );
  events.push(
    ...(await expireOptionOrders(tx, wallet, position.source, ctx.symbol)),
  );
  return { settlement: r.settlement, events };
}

/**
 * Cancels every live order of this wallet on an expired option (reason
 * `expired`), the venues' behavior at delivery.
 */
export async function expireOptionOrders(
  tx: Tx,
  wallet: PaperWallet,
  source: StoredPaperOrder['source'],
  symbol: string,
): Promise<PaperEvent[]> {
  const events: PaperEvent[] = [];
  const open = await readOpenOrders(tx, wallet, { marketType: 'option' });
  for (const o of open) {
    if (o.source !== source || o.symbol !== symbol) continue;
    const done = await setOrderStatus(tx, wallet, o.id, 'canceled', {
      reason: 'expired',
    });
    if (done) events.push({ type: 'order', orderId: o.id });
  }
  return events;
}
