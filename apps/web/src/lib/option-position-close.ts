import type { Order, Position } from '@hoko/schemas';
import { t } from '@/i18n';
import { exchangeName } from '@/lib/exchanges';
import {
  decStr,
  fmtMarkPx,
  fmtPx,
  fmtQty,
  fmtSignedPnl,
  isBullishOnUnderlying,
  parseOptionSymbol,
} from '@/lib/option-format';
import type { CloseOptionPositionRequest } from '@/lib/option-orders';
import { fmtSignedUsd, fmtUsd } from '@/lib/perp-format';

/**
 * Quantity definition for the option close entry points.
 *
 * **Extracted because there are two callers** (the option trading page's
 * position panel, the position management page's position rows), and what's
 * computed here is a boundary the exchange rejects on: closable qty must
 * subtract what resting close orders occupy, and computing it in two places
 * would sooner or later yield two numbers.
 */

/**
 * Quantity of this position already occupied by in-flight close orders (in
 * base): the sum of unfilled parts of opposite-side resting orders on the
 * same exchange and contract. In net mode an opposite fill always offsets
 * the position first, so counting it as "occupied" doesn't overcount.
 * Used for: the inline "平仓中" (Closing) hint + capping the close entry at
 * the closable qty — otherwise a duplicate close is rejected by the exchange
 * with 51018 (options can't be net short), and the user sees only a cryptic
 * error.
 */
export function pendingCloseBaseQty(
  p: AccountPosition,
  orders: AccountOrder[],
): number {
  return pendingCloseOrders(p, orders).reduce(
    (sum, o) => sum + unfilledBase(o),
    0,
  );
}

/** Position / open order carrying its owning account row (#830) */
export type AccountPosition = Position & { accountId: string };
export type AccountOrder = Order & { accountId: string };

/** Unfilled part of an order, in base */
export function unfilledBase(o: Order): number {
  return Math.max(0, Number(o.quantity) - Number(o.filledQuantity));
}

/**
 * The resting orders that occupy this position's closable quantity (see
 * `pendingCloseBaseQty`), oldest first. The close dialog lists them so a
 * fully occupied position can be re-priced or freed in place rather than
 * sending the user off to "当前委托" (Open orders).
 *
 * **Same account only**: the order list spans every bound account (#830),
 * and two accounts on one exchange are two separate positions on the
 * exchange side. Counting another account's resting buy against this
 * account's short would zero out a closable position for no reason.
 * Fully filled rows (unfilled 0) occupy nothing and are dropped.
 */
export function pendingCloseOrders<O extends AccountOrder>(
  p: AccountPosition,
  orders: O[],
): O[] {
  const closeSide = p.side === 'long' ? 'sell' : 'buy';
  return orders
    .filter(
      (o) =>
        o.accountId === p.accountId &&
        o.ref.exchange === p.ref.exchange &&
        o.ref.symbol === p.ref.symbol &&
        o.side === closeSide &&
        unfilledBase(o) > 0,
    )
    .sort((a, b) => a.createdTs - b.createdTs);
}

/**
 * An option position's size (or a part of it, `base`) as text, in **one unit
 * for every place that shows it** — the row, its hint, the close dialogs and
 * the TP/SL dialog header: 张 only where a lot is a whole number of contracts
 * (`lotsAreWholeContracts`, the rule the close-size cells use), coin
 * otherwise. Deribit reports `contracts` too (1 contract = 1 coin, lot 0.1),
 * and "0.1 张" there is not what anyone means by contracts — the body below
 * it said "0.1 BTC" (2026-11-13 demo test).
 *
 * `wholeContracts` undefined = instrument rules not loaded yet: the old
 * rule (contracts whenever the position carries a count).
 *
 * `base` omitted = the whole position, printed from the snapshot's own
 * strings (no conversion tail).
 */
export function optionPositionQtyText(
  p: Pick<Position, 'ref' | 'quantity' | 'contracts'>,
  base: number | undefined,
  wholeContracts: boolean | undefined,
): string {
  const asset = parseOptionSymbol(p.ref.symbol).asset;
  const contracts = Number(p.contracts);
  if (contracts > 0 && wholeContracts !== false) {
    if (base === undefined) {
      return t('option-v0-contract', { v0: fmtQty(p.contracts as string) });
    }
    const multiplier = Number(p.quantity) / contracts;
    return t('option-v0-contract', { v0: fmtQty(decStr(base / multiplier)) });
  }
  return base === undefined
    ? `${fmtQty(p.quantity)} ${asset}`
    : `${fmtQty(decStr(base))} ${asset}`;
}

/**
 * The "市价全平" (Market close all) order params and the quantity text in the
 * confirm dialog, **computed once and stored together**.
 *
 * Both must share one source: if the quantity in the dialog and the quantity
 * actually sent are computed separately, the user isn't confirming the trade
 * about to be closed. The caller invokes this at click time and stores the
 * result in state, then uses it as is on confirm — don't recompute from the
 * latest snapshot in the dialog (10s polling would make it disagree with the
 * row the user saw).
 */
export function optionMarketCloseVars(
  /**
   * With its owning account (#830): the close is sent for this row's
   * account
   */
  p: Position & { accountId: string },
  pendingBase: number,
  /** `useOptionWholeContracts` for this row (unit of `qtyText`) */
  wholeContracts?: boolean | undefined,
): { vars: CloseOptionPositionRequest; qtyText: string } {
  const availBase = Math.max(0, Number(p.quantity) - pendingBase);
  /**
   * Base per contract (for the `contracts` sent with a partial close); rows
   * without a contract-count definition send none
   */
  const multiplier =
    Number(p.contracts) > 0 ? Number(p.quantity) / Number(p.contracts) : 1;
  return {
    qtyText:
      pendingBase > 0
        ? optionPositionQtyText(p, availBase, wholeContracts)
        : optionPositionQtyText(p, undefined, wholeContracts),
    vars: {
      exchange: p.ref.exchange,
      accountId: p.accountId,
      symbol: p.ref.symbol,
      positionSide: p.side,
      // With nothing occupied by resting orders use the snapshot's raw
      // value, avoiding rounding tails from conversion
      baseQty: pendingBase > 0 ? decStr(availBase) : p.quantity,
      contracts:
        pendingBase > 0
          ? Number(p.contracts) > 0
            ? decStr(availBase / multiplier)
            : undefined
          : p.contracts,
      marginMode:
        p.marginMode === 'cross' || p.marginMode === 'isolated'
          ? p.marginMode
          : undefined,
      execution: 'market',
    },
  };
}

/**
 * `≈ +$12.34`: a coin-margined option PnL converted at the underlying index
 * price, as a reference next to the coin amount (the close dialogs' "预计收益"
 * (Est. PnL) is in the settlement coin, and a few ten-thousandths of a BTC
 * don't read as money).
 *
 * `spot` is the chain quote's `underlyingPrice` — the same index price the
 * amend dialog converts the order price with ("按指数价 X 折算" (converted at
 * an index price of X)). USD-margined (`unit === 'USD'`, the `_USD` family
 * including USDC) is already dollars: undefined, nothing to add. No index
 * price → undefined, the segment is left out rather than filled from another
 * number (`notionalUsd` is notional, an order of magnitude off; see
 * `approxUsdText` in the option panel).
 */
export function approxPnlUsdText(
  pnl: number,
  unit: string,
  spot: number | undefined,
): string | undefined {
  if (unit === 'USD' || !Number.isFinite(pnl)) return undefined;
  if (spot === undefined || !(spot > 0)) return undefined;
  return `≈ ${fmtSignedUsd(pnl * spot)}`;
}

/**
 * Summary rows of the market close-all confirm dialog. The close quantity is
 * **the closable qty computed at this moment** (minus what resting close
 * orders occupy), same definition as the inline tooltip — what the user
 * confirms is exactly "how much this click closes".
 *
 * Takes the whole result of `optionMarketCloseVars` rather than a lone
 * `qtyText`: "预计收益" (Est. PnL) must be computed from **the quantity
 * actually sent** (`vars.baseQty`). If the summary and the order params each
 * read their own quantity, you get "the dialog estimates the whole position,
 * but only the closable part is actually closed".
 */
export function optionCloseDetailRows(
  p: Position,
  close: { qtyText: string; vars: CloseOptionPositionRequest },
  /**
   * Underlying index price for the `≈ $` reference on coin-margined
   * positions (`approxPnlUsdText`); undefined = not loaded / unavailable,
   * the rows are as before
   */
  spot?: number,
): [string, string][] {
  const s = parseOptionSymbol(p.ref.symbol);
  // Same definition as the list: long/short by direction on the underlying,
  // not by which side of the option is held
  const bullish = isBullishOnUnderlying(p.side, s.isPut);
  const rows: [string, string][] = [
    [t('misc-instrument'), p.ref.symbol],
    [t('perp-exchange'), exchangeName(p.ref.exchange)],
    [
      t('order-side'),
      `${bullish ? t('positions-long') : t('positions-short')}·${s.kind}`,
    ],
    [t('option-close-size'), close.qtyText],
    [t('perp-avg-entry-price'), `${fmtPx(p.entryPrice)} ${s.unit}`],
    [t('positions-mark-price'), `${fmtMarkPx(p.markPrice)} ${s.unit}`],
  ];
  /**
   * Est. PnL = (mark price − average entry) × base qty of this close, sign
   * flipped for shorts; same definition, word for word, as that row in the
   * close form dialog and the position row's unrealized PnL (exchange
   * definition: by average price, **excluding fees**). A market close-all
   * takes the opponent price, a spread + slippage away from mark, so it's an
   * estimate — the dialog body's "成交价随盘口滑动" (fill price moves with the
   * book) already says so up front.
   *
   * If prices are unavailable (upstream gave no mark/average price), fall
   * back to the exchange's whole-position unrealized PnL rather than printing
   * `—`: that row used to show exactly this number; better one dimension
   * less (whole position rather than this close) than a row missing out of
   * nowhere.
   */
  const closeBase = Number(close.vars.baseQty);
  const est =
    (Number(p.markPrice) - Number(p.entryPrice)) *
    closeBase *
    (p.side === 'long' ? 1 : -1);
  if (!Number.isFinite(est) || !(closeBase > 0)) {
    rows.push([
      t('misc-unrealized-pnl'),
      fmtSignedPnl(p.unrealizedPnl, s.unit),
    ]);
    return rows;
  }
  /**
   * With resting orders occupying part of it, this close only closes the
   * closable part, so whole-position unrealized PnL and this close's est.
   * PnL are two numbers and need two rows side by side; on a full close
   * they're the same, so only the latter stays — printing the same number
   * twice makes people think they should differ and go hunting for a bug.
   */
  if (Math.abs(closeBase - Number(p.quantity)) > Number(p.quantity) * 1e-9) {
    rows.push([
      t('positions-unrealized-pnl-whole-position'),
      fmtSignedPnl(p.unrealizedPnl, s.unit),
    ]);
  }
  rows.push([t('positions-estimated-pnl'), fmtSignedPnl(est, s.unit)]);
  /**
   * Coin-margined: the dollars on a row of their own, then which index price
   * they came from (#774: a converted amount says at what rate). Not
   * appended to the coin row: the summary's values are single-line and
   * truncated, and at 375px `+0.00054342 BTC ≈ -$1,234.56` beside an
   * English label loses its dollars to the ellipsis
   */
  const estUsd = approxPnlUsdText(est, s.unit, spot);
  if (estUsd && spot !== undefined) {
    rows.push([t('positions-estimated-pnl-usd'), estUsd]);
    rows.push([t('perp-index-price'), fmtUsd(spot)]);
  }
  return rows;
}
