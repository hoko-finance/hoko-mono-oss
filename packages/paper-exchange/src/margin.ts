/**
 * Positions, margin and liquidation for the paper account (Discussion
 * #1895). One-way positions only: one net position per instrument, a fill
 * on the other side reduces it and may flip it.
 *
 * Money model (what every function here assumes):
 *
 * - `balance` is the account's cash: the sum of the current epoch's ledger
 *   entries (ledger.ts). It **includes** isolated margin — moving margin
 *   into an isolated position is not a PnL event, so it is not a ledger
 *   entry; it only changes `position.isolatedMargin`.
 * - The cross wallet is `balance − Σ isolatedMargin`. Cross equity adds the
 *   unrealized PnL of cross positions **across every source venue**: the
 *   paper account is one USDT wallet whether a position's prices come from
 *   OKX or Bitget, so a loss on one feed eats margin for the other.
 * - Cross liquidation: cross equity ≤ Σ cross maintenance margin.
 *   Isolated liquidation: isolatedMargin + unrealized PnL ≤ its maintenance
 *   margin. Both at mark price (triggers.ts / the engine pass the mark).
 *
 * Liquidation-price formulas share `estimatePerpRisk`'s model (margin
 * minus maintenance margin is the loss room) but use the tier table's
 * continuous MM (`notional × mmr − deduction`) at the liquidation price
 * itself, which is what the trigger actually compares; a test pins the two
 * within a fraction of a percent for the simple case.
 */

import { type PerpMarginMode, QTY_DP } from '@hoko/schemas';
import type { OrderSide, PositionSide } from './matching';
import {
  floorToLot,
  MAINTENANCE_TIERS,
  maintenanceMargin,
  maxNotionalForLeverage,
  PAPER_FEE_RATES,
  PAPER_MAX_ORDER_NOTIONAL,
  paperFee,
  roundMoney,
} from './rules';

export interface PaperPosition {
  side: PositionSide;
  /** Size in coins, > 0 */
  qty: number;
  entryPrice: number;
  marginMode: PerpMarginMode;
  leverage: number;
  /** Margin held by an isolated position (USDT); 0 for cross */
  isolatedMargin: number;
}

export interface MarkedPosition {
  position: PaperPosition;
  markPrice: number;
}

function roundQty(n: number): number {
  const r = Number(n.toFixed(QTY_DP));
  return r === 0 ? 0 : r;
}

/** Unrealized PnL (USDT) at `markPrice`. */
export function unrealizedPnl(pos: PaperPosition, markPrice: number): number {
  const diff =
    pos.side === 'long'
      ? markPrice - pos.entryPrice
      : pos.entryPrice - markPrice;
  return roundMoney(diff * pos.qty);
}

/** Maintenance margin of a position at `markPrice` (tiered, rules.ts). */
export function positionMaintenanceMargin(
  pos: PaperPosition,
  markPrice: number,
): number {
  return maintenanceMargin(pos.qty * markPrice);
}

/** Initial margin a position ties up at `markPrice`. */
export function positionInitialMargin(
  pos: PaperPosition,
  markPrice: number,
): number {
  return roundMoney((pos.qty * markPrice) / pos.leverage);
}

/**
 * Margin reserved by a resting open order: initial margin plus a taker fee,
 * the worst case of how it may fill (a crossed resting limit pays maker,
 * but a triggered leg pays taker).
 */
export function orderMarginReserve(
  qty: number,
  price: number,
  leverage: number,
): number {
  const notional = qty * price;
  return roundMoney(notional / leverage + paperFee(notional, 'taker'));
}

export interface AccountState {
  /** Ledger balance of the epoch (includes isolated margin) */
  balance: number;
  /** Σ isolatedMargin */
  isolatedMargin: number;
  /** balance − Σ isolatedMargin */
  crossWallet: number;
  crossUnrealizedPnl: number;
  /** crossWallet + crossUnrealizedPnl */
  crossEquity: number;
  crossMaintenanceMargin: number;
  crossInitialMargin: number;
  /** Everything: balance + Σ unrealized PnL (cross and isolated) */
  totalEquity: number;
  /** What a new order may use (see `accountState`) */
  available: number;
  /** cross equity ≤ Σ cross maintenance margin (and there is a cross position) */
  crossLiquidatable: boolean;
}

/**
 * Account state across every position, whatever venue its prices come
 * from.
 *
 * `available` = min(crossWallet, crossEquity) − cross IM − order reserves:
 * unrealized **profit** is not spendable (the common venue rule — it can
 * vanish before the new position is closed), unrealized loss is deducted.
 * Floored at 0.
 */
export function accountState(params: {
  balance: number;
  positions: readonly MarkedPosition[];
  /** Σ orderMarginReserve of resting open orders */
  openOrderMargin?: number;
}): AccountState {
  let isolatedMargin = 0;
  let crossUpnl = 0;
  let isoUpnl = 0;
  let crossMm = 0;
  let crossIm = 0;
  let hasCross = false;
  for (const { position, markPrice } of params.positions) {
    const upnl = unrealizedPnl(position, markPrice);
    if (position.marginMode === 'isolated') {
      isolatedMargin += position.isolatedMargin;
      isoUpnl += upnl;
      continue;
    }
    hasCross = true;
    crossUpnl += upnl;
    crossMm += positionMaintenanceMargin(position, markPrice);
    crossIm += positionInitialMargin(position, markPrice);
  }
  const crossWallet = roundMoney(params.balance - isolatedMargin);
  const crossEquity = roundMoney(crossWallet + crossUpnl);
  const available = roundMoney(
    Math.max(
      0,
      Math.min(crossWallet, crossEquity) -
        crossIm -
        (params.openOrderMargin ?? 0),
    ),
  );
  return {
    balance: params.balance,
    isolatedMargin: roundMoney(isolatedMargin),
    crossWallet,
    crossUnrealizedPnl: roundMoney(crossUpnl),
    crossEquity,
    crossMaintenanceMargin: roundMoney(crossMm),
    crossInitialMargin: roundMoney(crossIm),
    totalEquity: roundMoney(params.balance + crossUpnl + isoUpnl),
    available,
    crossLiquidatable: hasCross && crossEquity <= crossMm,
  };
}

/** Isolated liquidation test: margin + unrealized PnL ≤ maintenance margin. */
export function isolatedLiquidatable(
  pos: PaperPosition,
  markPrice: number,
): boolean {
  return (
    pos.isolatedMargin + unrealizedPnl(pos, markPrice) <=
    positionMaintenanceMargin(pos, markPrice)
  );
}

/**
 * Solves `buffer + PnL(P) = MM(P)` for P, where `buffer` is the money that
 * absorbs this position's loss before liquidation. Tried tier by tier
 * because MM's rate depends on the notional at P itself; the solution
 * whose notional falls inside the tier it was computed with is the one.
 * `null` when there is none (a long whose buffer exceeds its notional
 * cannot be liquidated by price).
 */
function solveLiquidationPrice(
  side: PositionSide,
  qty: number,
  entryPrice: number,
  buffer: number,
): number | null {
  if (!(qty > 0)) return null;
  let lower = 0;
  for (const tier of MAINTENANCE_TIERS) {
    const p =
      side === 'long'
        ? (qty * entryPrice - buffer - tier.deduction) / (qty * (1 - tier.mmr))
        : (buffer + qty * entryPrice + tier.deduction) / (qty * (1 + tier.mmr));
    const notional = qty * p;
    if (p > 0 && notional > lower - 1e-9 && notional <= tier.maxNotional) {
      return p;
    }
    lower = tier.maxNotional;
  }
  return null;
}

/** Liquidation price of an isolated position. */
export function isolatedLiquidationPrice(pos: PaperPosition): number | null {
  return solveLiquidationPrice(
    pos.side,
    pos.qty,
    pos.entryPrice,
    pos.isolatedMargin,
  );
}

/**
 * Liquidation price of one **cross** position, holding every other
 * position's mark fixed: the buffer is the cross wallet plus the others'
 * unrealized PnL minus their maintenance margin. Isolated positions in
 * `others` are ignored (their margin is already outside the cross wallet).
 */
export function crossLiquidationPrice(params: {
  position: PaperPosition;
  crossWallet: number;
  others: readonly MarkedPosition[];
}): number | null {
  let buffer = params.crossWallet;
  for (const { position, markPrice } of params.others) {
    if (position.marginMode !== 'cross') continue;
    buffer +=
      unrealizedPnl(position, markPrice) -
      positionMaintenanceMargin(position, markPrice);
  }
  const { side, qty, entryPrice } = params.position;
  return solveLiquidationPrice(side, qty, entryPrice, buffer);
}

export type OpenRejectReason =
  | 'invalid_leverage'
  | 'leverage_exceeds_tier'
  | 'insufficient_margin';

/**
 * Margin check for the **opening** part of an order (the closing part of a
 * one-way reduce/flip needs none): available must cover initial margin plus
 * the opening fee, and the resulting position notional must stay within
 * the tier that the chosen leverage allows.
 */
export function checkOpen(params: {
  available: number;
  openQty: number;
  price: number;
  leverage: number;
  maxLeverage: number;
  /** Same-side position already held (qty, 0 when none) */
  existingQty?: number;
  liquidity?: 'maker' | 'taker';
}): { ok: true; required: number } | { ok: false; reason: OpenRejectReason } {
  const { openQty, price, leverage } = params;
  if (!(leverage >= 1) || leverage > params.maxLeverage) {
    return { ok: false, reason: 'invalid_leverage' };
  }
  if (openQty <= 0) return { ok: true, required: 0 };
  const newNotional = ((params.existingQty ?? 0) + openQty) * price;
  if (newNotional > maxNotionalForLeverage(leverage)) {
    return { ok: false, reason: 'leverage_exceeds_tier' };
  }
  const notional = openQty * price;
  const required = roundMoney(
    notional / leverage + paperFee(notional, params.liquidity ?? 'taker'),
  );
  if (required > params.available) {
    return { ok: false, reason: 'insufficient_margin' };
  }
  return { ok: true, required };
}

/**
 * Largest quantity an order of `side` can have now: the opposite position
 * (closing it needs no margin) plus what available margin can open, with
 * open **and** close taker fees reserved — same reasoning as
 * `maxPerpQuantity` in @hoko/schemas (a "max" click must never come back
 * insufficient). Capped by the leverage's tier ceiling and the per-order
 * notional cap, floored to the lot grid.
 */
export function maxOpenQty(params: {
  side: OrderSide;
  available: number;
  price: number;
  leverage: number;
  lotSize: string;
  position: { side: PositionSide; qty: number } | null;
}): number {
  const { side, available, price, leverage, position } = params;
  if (!(price > 0) || !(leverage >= 1)) return 0;
  const opposite =
    position !== null &&
    ((side === 'buy' && position.side === 'short') ||
      (side === 'sell' && position.side === 'long'));
  const closable = opposite ? position.qty : 0;
  const sameSideQty = position !== null && !opposite ? position.qty : 0;
  const perUnit = price / leverage + 2 * price * PAPER_FEE_RATES.taker;
  const byMargin = Math.max(0, available) / perUnit;
  const byTier = Math.max(
    0,
    maxNotionalForLeverage(leverage) / price - sameSideQty,
  );
  const fresh = Math.min(byMargin, byTier);
  const byOrderCap = PAPER_MAX_ORDER_NOTIONAL / price;
  return floorToLot(Math.min(closable + fresh, byOrderCap), params.lotSize);
}

export type MarginAdjustRejectReason =
  | 'not_isolated'
  | 'invalid_amount'
  | 'insufficient_available'
  | 'exceeds_reducible';

/**
 * Adding / removing isolated margin.
 *
 * Add: bounded by cross `available`. Reduce: the position must keep at
 * least its initial margin at mark, and unrealized **profit** cannot be
 * withdrawn (only losses count against the margin) — otherwise a user could
 * pull out paper profit and push the liquidation price right next to mark.
 * `maxAmount` is returned either way so the UI can show the bound.
 */
export function checkIsolatedMarginAdjust(params: {
  position: PaperPosition;
  markPrice: number;
  type: 'add' | 'reduce';
  amount: number;
  available: number;
}):
  | { ok: true; newMargin: number; maxAmount: number }
  | { ok: false; reason: MarginAdjustRejectReason; maxAmount: number } {
  const { position, markPrice, type, amount } = params;
  if (position.marginMode !== 'isolated') {
    return { ok: false, reason: 'not_isolated', maxAmount: 0 };
  }
  const maxAmount =
    type === 'add'
      ? roundMoney(Math.max(0, params.available))
      : roundMoney(
          Math.max(
            0,
            position.isolatedMargin +
              Math.min(0, unrealizedPnl(position, markPrice)) -
              positionInitialMargin(position, markPrice),
          ),
        );
  if (!(amount > 0)) return { ok: false, reason: 'invalid_amount', maxAmount };
  if (amount > maxAmount) {
    return {
      ok: false,
      reason: type === 'add' ? 'insufficient_available' : 'exceeds_reducible',
      maxAmount,
    };
  }
  const newMargin = roundMoney(
    position.isolatedMargin + (type === 'add' ? amount : -amount),
  );
  return { ok: true, newMargin, maxAmount };
}

export interface FillApplied {
  position: PaperPosition | null;
  /** Realized PnL of the closed part (fee not included) */
  realizedPnl: number;
  closedQty: number;
  openedQty: number;
  /**
   * Change of `isolatedMargin` caused by this fill (positive = locked from
   * the cross wallet, negative = released back). Always 0 for cross.
   */
  isolatedMarginDelta: number;
}

/**
 * Applies one fill to the one-way position.
 *
 * - Same side (or no position): increases size, entry becomes the
 *   size-weighted average; isolated locks `openedQty × price / leverage`.
 * - Opposite side: closes up to the position size, realizing PnL against
 *   entry; isolated releases margin pro rata to the closed share. The rest
 *   (if any) opens a new position on the fill's side with the old
 *   position's margin mode and leverage — the venues refuse to change
 *   either while a position is open, so a flip inherits them.
 *
 * Fees are not applied here: they are their own ledger entries.
 */
export function applyFill(
  prev: PaperPosition | null,
  fill: { side: OrderSide; qty: number; price: number },
  opts: { marginMode: PerpMarginMode; leverage: number },
): FillApplied {
  const fillSide: PositionSide = fill.side === 'buy' ? 'long' : 'short';
  const marginMode = prev?.marginMode ?? opts.marginMode;
  const leverage = prev?.leverage ?? opts.leverage;
  const lockFor = (qty: number) =>
    marginMode === 'isolated' ? roundMoney((qty * fill.price) / leverage) : 0;

  if (prev === null || prev.side === fillSide) {
    const qty = roundQty((prev?.qty ?? 0) + fill.qty);
    const entryPrice = prev
      ? (prev.qty * prev.entryPrice + fill.qty * fill.price) / qty
      : fill.price;
    const locked = lockFor(fill.qty);
    return {
      position: {
        side: fillSide,
        qty,
        entryPrice,
        marginMode,
        leverage,
        isolatedMargin: roundMoney((prev?.isolatedMargin ?? 0) + locked),
      },
      realizedPnl: 0,
      closedQty: 0,
      openedQty: fill.qty,
      isolatedMarginDelta: locked,
    };
  }

  const closedQty = Math.min(prev.qty, fill.qty);
  const diff =
    prev.side === 'long'
      ? fill.price - prev.entryPrice
      : prev.entryPrice - fill.price;
  const realizedPnl = roundMoney(diff * closedQty);
  const remaining = roundQty(prev.qty - closedQty);
  const released =
    marginMode === 'isolated'
      ? remaining > 0
        ? roundMoney((prev.isolatedMargin * closedQty) / prev.qty)
        : prev.isolatedMargin
      : 0;
  if (remaining > 0) {
    return {
      position: {
        ...prev,
        qty: remaining,
        isolatedMargin: roundMoney(prev.isolatedMargin - released),
      },
      realizedPnl,
      closedQty,
      openedQty: 0,
      isolatedMarginDelta: -released,
    };
  }
  const openedQty = roundQty(fill.qty - closedQty);
  if (openedQty <= 0) {
    return {
      position: null,
      realizedPnl,
      closedQty,
      openedQty: 0,
      isolatedMarginDelta: -released,
    };
  }
  const locked = lockFor(openedQty);
  return {
    position: {
      side: fillSide,
      qty: openedQty,
      entryPrice: fill.price,
      marginMode,
      leverage,
      isolatedMargin: locked,
    },
    realizedPnl,
    closedQty,
    openedQty,
    isolatedMarginDelta: roundMoney(locked - released),
  };
}

export interface LiquidationSettlement {
  /** Realized PnL booked (after the loss cap) */
  realizedPnl: number;
  /** Liquidation fee booked (after the loss cap) */
  fee: number;
  /** Loss beyond what the account could cover, absorbed by Hoko */
  absorbed: number;
}

/**
 * Closing an isolated position by liquidation at `markPrice`.
 *
 * The position can never lose more than its margin: loss is charged first,
 * then the taker fee out of what is left, and anything beyond the margin is
 * `absorbed` (the venues' insurance fund). Without the cap a gap through
 * the liquidation price would drain the cross wallet — exactly what
 * isolated margin promises not to do.
 */
export function settleIsolatedLiquidation(
  pos: PaperPosition,
  markPrice: number,
): LiquidationSettlement {
  const pnl = unrealizedPnl(pos, markPrice);
  const fullFee = paperFee(pos.qty * markPrice, 'taker');
  const realizedPnl = Math.max(pnl, -pos.isolatedMargin);
  const fee = roundMoney(
    Math.min(fullFee, Math.max(0, pos.isolatedMargin + realizedPnl)),
  );
  const absorbed = roundMoney(realizedPnl - pnl + (fullFee - fee));
  return { realizedPnl: roundMoney(realizedPnl), fee, absorbed };
}

/**
 * Cross liquidation: every cross position is closed at its mark. The
 * cross wallet is floored at 0 — a paper account never owes money (a reset
 * is the way out, not a debt) — and isolated margin is untouched. The
 * shortfall is spread back onto the positions' realized PnL in order, so
 * the ledger still sums to the floored balance.
 */
export function settleCrossLiquidation(params: {
  crossWallet: number;
  positions: readonly MarkedPosition[];
}): { perPosition: LiquidationSettlement[]; absorbed: number } {
  const perPosition: LiquidationSettlement[] = params.positions.map(
    ({ position, markPrice }) => ({
      realizedPnl: unrealizedPnl(position, markPrice),
      fee: paperFee(position.qty * markPrice, 'taker'),
      absorbed: 0,
    }),
  );
  const after =
    params.crossWallet +
    perPosition.reduce((s, p) => s + p.realizedPnl - p.fee, 0);
  let shortfall = roundMoney(Math.max(0, -after));
  const total = shortfall;
  // Waive fees first (they are ours to waive), then losses.
  for (const p of perPosition) {
    if (shortfall <= 0) break;
    const waive = Math.min(p.fee, shortfall);
    p.fee = roundMoney(p.fee - waive);
    p.absorbed = roundMoney(p.absorbed + waive);
    shortfall = roundMoney(shortfall - waive);
  }
  for (const p of perPosition) {
    if (shortfall <= 0) break;
    if (p.realizedPnl >= 0) continue;
    const waive = Math.min(-p.realizedPnl, shortfall);
    p.realizedPnl = roundMoney(p.realizedPnl + waive);
    p.absorbed = roundMoney(p.absorbed + waive);
    shortfall = roundMoney(shortfall - waive);
  }
  return { perPosition, absorbed: total };
}
