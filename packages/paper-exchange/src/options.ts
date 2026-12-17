/**
 * Paper option rules (epic #1997, #1999): buyer-only, coin-margined options
 * on the paper venue.
 *
 * ## Scope decided with the user (2026-12-05)
 * - **Buy only**: buying opens, selling only closes what is held. No short
 *   options, hence no seller margin — the hardest part of an options venue
 *   (portfolio margin on short gamma) is simply not offered.
 * - **Coin-margined only** (`option.settle === 'coin'`, settlement in BTC /
 *   ETH): OKX `BTC-USD-…` and Deribit `BTC-…`. Premium, fees and the expiry
 *   payout all move the settlement coin's balance (ledger.ts currencies),
 *   never USDT, and nothing converts between them. USDC-settled options are
 *   out: the paper wallet holds no USDC.
 *
 * ## Money model: a cash account, apart from the perp margin model
 * A long option is paid for in full, so there is nothing to margin and
 * nothing to liquidate. The coin balance is cash: a buy debits
 * `qty × price` (`premium`) and the fee, a sell credits `qty × price` and
 * debits the fee, expiry credits the payout (`settlement`). Equity in that
 * coin = cash + Σ qty × mark of the open options. None of it touches
 * margin.ts — mixing a premium into perp margin would let a BTC call fund a
 * USDT perp, which the no-conversion rule forbids.
 *
 * ## Units (same as the venues)
 * Quantity is in coins of the underlying (`PlaceOrderRequest.quantity` is
 * base everywhere, the api converts contracts with the source multiplier).
 * Price is the venues' coin ratio: BTC paid per 1 BTC of underlying (OKX
 * coin-margined and Deribit both quote this way), so `qty × price` is the
 * premium in the settlement coin directly.
 *
 * ## Fees: Hoko policy, sized like the venues
 * Both venues charge a fraction of the **underlying** amount, capped at a
 * fraction of the premium (Deribit 0.03% capped 12.5%; OKX's tiers are in
 * the same range). The cap matters on cheap far-OTM options, where a flat
 * underlying-based fee would exceed the premium itself. One table for both
 * sources, for the same reason as the perp fees (rules.ts header): the same
 * option must cost the same whichever feed it was bought on.
 */

import { type InstrumentMeta, QTY_DP } from '@hoko/schemas';
import type { OrderSide } from './matching';
import {
  PAPER_COIN_CURRENCIES,
  type PaperCoinCurrency,
  roundMoney,
} from './rules';

/** Option fee rates, by underlying amount (coins). */
export const PAPER_OPTION_FEE_RATES = {
  maker: 0.0002,
  taker: 0.0003,
} as const;

/** A fill's fee never exceeds this fraction of its premium (`qty × price`). */
export const PAPER_OPTION_FEE_CAP = 0.125;

/**
 * Exercise fee on an in-the-money expiry, by underlying amount, capped at
 * `PAPER_OPTION_FEE_CAP` of the payout (Deribit's delivery fee shape). An
 * out-of-the-money expiry pays nothing: there is nothing to deliver.
 */
export const PAPER_OPTION_EXERCISE_FEE_RATE = 0.00015;

export type OptionLiquidity = keyof typeof PAPER_OPTION_FEE_RATES;

/**
 * Source option → paper option, or `null` when paper trading does not
 * support it: anything not a live, coin-margined option settling in a coin
 * the wallet holds.
 *
 * Unlike perps (`toPaperInstrument`) nothing is rewritten: lot / min size
 * are already in coins, the tick grid must match the live book, and the
 * contract multiplier is what the api uses to turn the user's contracts
 * into coins — paper must agree with it or a "1 contract" order would be a
 * different size here than on the chain the user picked it from.
 */
export function toPaperOptionInstrument(
  source: InstrumentMeta,
): InstrumentMeta | null {
  if (source.ref.marketType !== 'option' || !source.option) return null;
  if (source.option.settle !== 'coin') return null;
  if (source.status !== 'live') return null;
  if (optionSettleCurrency(source) === null) return null;
  return source;
}

/** The coin an option settles in, or null when the wallet holds no such coin. */
export function optionSettleCurrency(
  meta: Pick<InstrumentMeta, 'settle'>,
): PaperCoinCurrency | null {
  const c = meta.settle.toUpperCase();
  return (PAPER_COIN_CURRENCIES as readonly string[]).includes(c)
    ? (c as PaperCoinCurrency)
    : null;
}

/** Premium of `qty` at `price`, in the settlement coin. */
export function optionPremium(qty: number, price: number): number {
  return roundMoney(qty * price);
}

/**
 * Fee (settlement coin, positive) of an option fill: the rate on the
 * underlying amount, capped at `PAPER_OPTION_FEE_CAP` of the premium.
 */
export function paperOptionFee(params: {
  qty: number;
  price: number;
  liquidity: OptionLiquidity;
}): number {
  const qty = Math.abs(params.qty);
  const byUnderlying = qty * PAPER_OPTION_FEE_RATES[params.liquidity];
  const cap = PAPER_OPTION_FEE_CAP * qty * Math.abs(params.price);
  return roundMoney(Math.min(byUnderlying, cap));
}

/**
 * What a resting buy limit holds back from the coin balance: its premium
 * plus the **taker** fee. Taker, not maker: a limit that turns marketable
 * on an amend (or fills on placement) pays taker, and a reservation that
 * comes up short is a fill the balance cannot pay for.
 */
export function optionOrderReserve(qty: number, price: number): number {
  if (!(qty > 0) || !(price > 0)) return 0;
  return roundMoney(
    optionPremium(qty, price) +
      paperOptionFee({ qty, price, liquidity: 'taker' }),
  );
}

export type OptionRejectReason =
  /** The buy (premium + fee) exceeds the coin's available balance */
  | 'insufficient_balance'
  /** A sell with no long position to close: would open a short */
  | 'no_position'
  /** A sell larger than the position minus sells already resting */
  | 'sell_exceeds_position';

/**
 * Balance check of a buy. `available` = the settlement coin's cash minus
 * what resting buys reserve (`optionOrderReserve`).
 */
export function checkOptionBuy(params: {
  available: number;
  qty: number;
  price: number;
  liquidity?: OptionLiquidity;
}): { ok: true; required: number } | { ok: false; reason: OptionRejectReason } {
  const { qty, price } = params;
  if (!(qty > 0) || !(price > 0)) return { ok: true, required: 0 };
  const required = roundMoney(
    optionPremium(qty, price) +
      paperOptionFee({ qty, price, liquidity: params.liquidity ?? 'taker' }),
  );
  return required > params.available
    ? { ok: false, reason: 'insufficient_balance' }
    : { ok: true, required };
}

/**
 * The buyer-only rule on a sell: it may only close. `restingSellQty` is
 * what live sell orders on the same option already claim — two resting
 * sells for the whole position would otherwise both fill and the second
 * would open a short.
 */
export function checkOptionSell(params: {
  qty: number;
  positionQty: number;
  restingSellQty: number;
}): { ok: true } | { ok: false; reason: OptionRejectReason } {
  if (!(params.positionQty > 0)) return { ok: false, reason: 'no_position' };
  const room = params.positionQty - Math.max(0, params.restingSellQty);
  // Same float tolerance as the lot grid (rules.ts `isOnLot`)
  return params.qty > room + 1e-9
    ? { ok: false, reason: 'sell_exceeds_position' }
    : { ok: true };
}

/** Which side may trade at all: buys open, sells close. */
export function optionSideAllowed(
  side: OrderSide,
  positionQty: number,
): boolean {
  return side === 'buy' || positionQty > 0;
}

/** A held option: long only, so side is implied. */
export interface PaperOptionPosition {
  /** Size in coins of the underlying, > 0 */
  qty: number;
  /** Average premium paid per coin (the venues' coin ratio) */
  entryPrice: number;
}

export interface OptionFillApplied {
  /** The position after the fill; null when it closed out */
  position: PaperOptionPosition | null;
  /**
   * Premium moved by the fill, in the settlement coin: − for a buy (paid),
   * + for a sell (received). Fee excluded (booked as its own entry)
   */
  premium: number;
  /** PnL of the part that closed (sell price − entry) × qty; 0 for a buy */
  realizedPnl: number;
}

/**
 * Applies one fill to a long option position. A sell beyond the position is
 * a caller bug (`checkOptionSell` rejects it before any fill), so it
 * throws rather than silently opening a short.
 */
export function applyOptionFill(
  position: PaperOptionPosition | null,
  fill: { side: OrderSide; qty: number; price: number },
): OptionFillApplied {
  const { qty, price } = fill;
  if (!(qty > 0) || !(price >= 0)) {
    throw new RangeError(`paper option fill: bad qty ${qty} / price ${price}`);
  }
  const premium = optionPremium(qty, price);
  if (fill.side === 'buy') {
    const held = position?.qty ?? 0;
    const total = roundQty(held + qty);
    const entryPrice =
      ((position?.entryPrice ?? 0) * held + price * qty) / total;
    return {
      position: { qty: total, entryPrice },
      premium: -premium,
      realizedPnl: 0,
    };
  }
  if (!position || qty > position.qty + 1e-9) {
    throw new RangeError(
      `paper option fill: sell ${qty} exceeds position ${position?.qty ?? 0}`,
    );
  }
  const rest = roundQty(position.qty - qty);
  return {
    position: rest > 0 ? { qty: rest, entryPrice: position.entryPrice } : null,
    premium,
    realizedPnl: roundMoney((price - position.entryPrice) * qty),
  };
}

/** Mark value of a position in the settlement coin (what equity counts). */
export function optionMarkValue(qty: number, markPrice: number): number {
  return roundMoney(qty * markPrice);
}

/** Unrealized PnL in the settlement coin at `markPrice`. */
export function optionUnrealizedPnl(
  position: PaperOptionPosition,
  markPrice: number,
): number {
  return roundMoney((markPrice - position.entryPrice) * position.qty);
}

/**
 * Payout per coin of underlying at expiry, in the settlement coin: the
 * intrinsic value in USD divided by the delivery price — that is what a
 * coin-margined option pays (a 10% ITM call pays 10% of a coin, not $X).
 * 0 out of the money, and 0 when the delivery price is not a usable number
 * (callers must not settle on it — see `optionSettlement`).
 */
export function optionPayoffPerCoin(params: {
  type: 'call' | 'put';
  strike: number;
  deliveryPrice: number;
}): number {
  const { strike, deliveryPrice: s } = params;
  if (!(s > 0) || !(strike > 0)) return 0;
  const intrinsic = params.type === 'call' ? s - strike : strike - s;
  return intrinsic > 0 ? intrinsic / s : 0;
}

export interface OptionSettlement {
  /** Expired in the money */
  itm: boolean;
  /** Payout before the exercise fee (settlement coin) */
  gross: number;
  /** Exercise fee (settlement coin, positive; 0 when OTM) */
  fee: number;
  /** What the holder receives: gross − fee */
  net: number;
}

/**
 * Cash settlement of `qty` coins of an expired option at the venue's
 * published delivery price. In the money: `qty × payoff` minus the
 * exercise fee (`PAPER_OPTION_EXERCISE_FEE_RATE` on the underlying, capped
 * at `PAPER_OPTION_FEE_CAP` of the payout). Out of the money: nothing
 * either way.
 *
 * Throws on a non-positive delivery price: settling on a missing price
 * would void every ITM position at 0, and the engine retries until the
 * venue publishes it instead (#2001).
 */
export function optionSettlement(params: {
  type: 'call' | 'put';
  strike: number;
  deliveryPrice: number;
  qty: number;
}): OptionSettlement {
  if (!(params.deliveryPrice > 0)) {
    throw new RangeError(
      `paper option settlement: delivery price ${params.deliveryPrice}`,
    );
  }
  const gross = roundMoney(params.qty * optionPayoffPerCoin(params));
  if (!(gross > 0)) return { itm: false, gross: 0, fee: 0, net: 0 };
  const fee = roundMoney(
    Math.min(
      params.qty * PAPER_OPTION_EXERCISE_FEE_RATE,
      PAPER_OPTION_FEE_CAP * gross,
    ),
  );
  return { itm: true, gross, fee, net: roundMoney(gross - fee) };
}

function roundQty(n: number): number {
  const r = Number(n.toFixed(QTY_DP));
  return r === 0 ? 0 : r;
}
