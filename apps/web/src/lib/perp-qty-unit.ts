/**
 * The perp order panel's "数量单位" (quantity unit) — which basis the user
 * fills the input in.
 *
 * The exchange side takes only one number: **the size in base** (so does our
 * /perps/orders). So all this layer does is convert "the typed number ↔ base
 * size" both ways, after which it follows the original path of step
 * alignment → minimum order size → submit. The unit itself never goes into
 * the request body or the database.
 *
 * Six bases: the first four are "order by size" (changing leverage changes
 * cost, not position size), the last two are "order by an amount" (changing
 * leverage changes position size, not the amount) — exactly the dividing
 * line between the order mindsets, and why they're laid out as groups
 * rather than six options side by side.
 *
 * - `base`: the coin itself (BTC). The exchange's basis, and the only one
 *   convertible without a price.
 * - `quote`: **notional value** in the quote currency (USDT), not cost —
 *   notional = size × price, independent of leverage. Mixing it up with "cost"
 *   is this feature's most likely mistake: at 10x, "1000 USDT notional" ties
 *   up just over 100, an order of magnitude apart.
 * - `cont`: contracts (contract value). 1 contract = `contractMultiplier`
 *   base.
 * - `lot`: lots, **shown only for TradFi underlyings** (stocks / commodities /
 *   FX / bonds, criterion in isTradFiUnderlying below). 1 lot = 1 unit of the
 *   underlying, equivalent to base for conversion; it exists because stock
 *   sizes are naturally counted in lots; labeling coins with "手" (lots) too
 *   would only invent a basis they don't have.
 * - `cost`: cost (in quote currency, including taker fees). Conversion goes
 *   through @hoko/schemas' perpQuantityForCost — the same formula as
 *   "openable size", so switching back and forth stays consistent.
 * - `loss`: the loss the stop would take (#1972, in quote currency): the
 *   stop sits at the trade settings' stop percent (ROE −X%), size = loss ÷
 *   (price × X% ÷ leverage), see perp-loss-sizing. The order then carries
 *   that stop and nothing else (the panel / popover build it).
 *
 * When conversion isn't possible it always returns 0 (price not read,
 * contract value unknown, leverage 0), and the caller's blockedReason blocks
 * the order; never fudge it with "fall back to 1": that would send the
 * user's 1000 USDT out as 1000 coins.
 */

import type { AssetClass, ExchangeId } from '@hoko/schemas';
import { perpCostForQuantity, perpQuantityForCost } from '@hoko/schemas';
// Relative path rather than the `@/i18n` alias: this file is imported directly
// by the repo-root tests/, and bun only applies paths mapping to "files
// covered by the tsconfig in cwd" (same reason as ./auth).
import { t } from '../i18n';
import { isTradFiBase } from './coin-names';
import { ceilToStep, floorToStep } from './grid';
import {
  perpLossForQuantity,
  perpQuantityForLoss,
  type StopPct,
} from './perp-loss-sizing';

export type PerpQtyUnit = 'base' | 'quote' | 'cont' | 'lot' | 'cost' | 'loss';

/**
 * Size bases (excluding the two money bases, "成本" (cost) and "亏损额"
 * (loss)). The order book only uses these: those are **other people's
 * resting orders**, with no cost or stop to speak of. The order panel and
 * the order book share the same size unit; in a money mode the order book
 * stays on the last selected size basis.
 */
export type PerpSizeUnit = Exclude<PerpQtyUnit, 'cost' | 'loss'>;

/** The money bases: ordering by an amount rather than a size */
export function isPerpMoneyUnit(unit: PerpQtyUnit): unit is 'cost' | 'loss' {
  return unit === 'cost' || unit === 'loss';
}

/**
 * Exchanges whose contract value ("张" (contracts)) has a real upstream
 * basis.
 *
 * Why this allowlist rather than "offer contracts whenever there's a
 * contractMultiplier": Bitget's contract size is natively in base, and the
 * adapter's `contractMultiplier: '1'` is a **hard-coded constant**, not an
 * upstream field (v3 `/market/instruments` doesn't return contract value at
 * all). "Contracts" converted from it would be a number we invented that
 * doesn't match what users see in the Bitget App — worse than not having the
 * option.
 */
const CONTRACT_UNIT_EXCHANGES: readonly ExchangeId[] = ['okx'];

/**
 * All context needed for conversion. Holds only the three numbers
 * **conversion uses** — whether "张" (contracts) / "手" (lots) appear is
 * decided separately by availablePerpQtyUnits (it needs the exchange and the
 * underlying's asset class, unrelated to conversion); when converting the
 * order book level by level, price is **that level's own price**, so this
 * context is built per call.
 */
export interface PerpQtyUnitContext {
  /**
   * Conversion reference price (the panel's effectivePrice: order price for
   * limit, last price for market)
   */
  price: number;
  /**
   * 1 contract = how much base; ≤0 = unknown, "张" (contracts) conversion not
   * possible
   */
  contractMultiplier: number;
  /**
   * Only the "成本" (cost) and "亏损额" (loss) bases use it; absent means
   * those conversions aren't possible (return 0)
   */
  leverage?: number;
  /**
   * Only the "亏损额" (loss) basis (#1972): the trade settings' stop percent
   * (ROE −X%, `draftRisk.costPct`) or its ATR stop (#2514); absent = loss conversion not possible
   */
  stopPct?: StopPct;
  /**
   * Only the "亏损额" (loss) basis (#1976): the price the stop is measured
   * from, when that isn't `price` — the server anchors an order's TP/SL at
   * its fill estimate (`tpslAnchorPrice`), which for a marketable limit is
   * the mark price, not the limit `price` holds. Absent = `price`
   */
  lossPrice?: number;
  /**
   * Only the "亏损额" (loss) basis (#2226): the taker rate when
   * "止损亏损额含手续费" is on (`useLossFeeRate`) — the open and close fees
   * are then part of the loss. Absent = price move only
   */
  feeRate?: number;
}

/**
 * Whether this underlying counts as TradFi (decides whether to offer "手"
 * (lots)).
 *
 * **Trust upstream first**: OKX's `/public/instruments` gives `instCategory`
 * directly (mapped to InstrumentMeta.assetClass); of 459 USDT perps, 160
 * stocks and 8 commodities are recognized through it — a volume no
 * hand-maintained table can keep up with.
 *
 * **Fall back to the hand-maintained underlying table only when upstream
 * says nothing** (Bitget's contract table has no such field, and OKX's
 * not-yet-open preopen contracts give an empty string too). Anything not in
 * the table is treated as a crypto asset: a miss only loses one unit option,
 * while a false positive labels coins with a basis like "手" (lots) they
 * don't have.
 */
export function isTradFiUnderlying(params: {
  assetClass: AssetClass | undefined;
  base: string;
}): boolean {
  if (params.assetClass !== undefined) return params.assetClass !== 'crypto';
  return isTradFiBase(params.base);
}

/**
 * Context for deciding whether "张" (contracts) / "手" (lots) appear
 * (unrelated to conversion, hence separate from Context)
 */
export interface PerpQtyUnitAvailability {
  exchange: ExchangeId | undefined;
  /**
   * 1 contract = how much base; "张" (contracts) doesn't appear when ≤0 or the
   * source isn't trustworthy
   */
  contractMultiplier: number;
  /** Whether the underlying is TradFi (decides whether "手" (lots) appears) */
  tradFi: boolean;
}

/** Units available for the current contract (order = dropdown order) */
export function availablePerpQtyUnits(
  ctx: PerpQtyUnitAvailability,
): PerpQtyUnit[] {
  const units: PerpQtyUnit[] = ['base', 'quote'];
  if (
    ctx.contractMultiplier > 0 &&
    ctx.exchange !== undefined &&
    CONTRACT_UNIT_EXCHANGES.includes(ctx.exchange)
  ) {
    units.push('cont');
  }
  if (ctx.tradFi) units.push('lot');
  // The two money bases last. "亏损额" (loss, #1972) carries a stop at the
  // trade settings' stop percent; only the open form offers a unit at all
  // (the close form sizes in base), so it never reaches a reducing order
  units.push('cost', 'loss');
  return units;
}

/** Same as above, but size bases only (for the order book's unit dropdown) */
export function availablePerpSizeUnits(
  ctx: PerpQtyUnitAvailability,
): PerpSizeUnit[] {
  return availablePerpQtyUnits(ctx).filter(
    (u): u is PerpSizeUnit => !isPerpMoneyUnit(u),
  );
}

/**
 * Unit name (the suffix after the number in the size box).
 *
 * The cost tier gives **the quote currency itself** (USDT) rather than "成本
 * USDT" (cost USDT): the dropdown on the left of this row already reads
 * "成本 ⌄" (Cost ⌄), and repeating it in the suffix is just noise.
 */
export function perpQtyUnitLabel(
  unit: PerpQtyUnit,
  names: { base: string; quote: string },
): string {
  switch (unit) {
    case 'base':
      return names.base;
    case 'quote':
      return names.quote;
    case 'cont':
      return t('order-contracts-unit');
    case 'lot':
      return t('order-lot');
    case 'cost':
    case 'loss':
      return names.quote;
  }
}

/**
 * Description of each dropdown item (basis differences are explained only
 * here, not repeated elsewhere)
 */
export function perpQtyUnitHint(
  unit: PerpQtyUnit,
  names: { base: string; quote: string },
  contractMultiplier: number,
): string {
  switch (unit) {
    case 'base':
      return t('order-coins');
    case 'quote':
      return t('order-notional-size-price-not-cost');
    case 'cont':
      return t('order-1-contract-contractmultiplier-base', {
        contractMultiplier,
        base: names.base,
      });
    case 'lot':
      return t('order-1-lot-1-base', { base: names.base });
    case 'cost':
      return t('order-margin-fees-changing-leverage-does-not');
    case 'loss':
      return t('perp-loss-unit-hint');
  }
}

/** Typed number → base size; 0 when conversion isn't possible */
export function toPerpBaseQty(
  value: number,
  unit: PerpQtyUnit,
  ctx: PerpQtyUnitContext,
): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  switch (unit) {
    case 'base':
    case 'lot':
      return value;
    case 'quote':
      return ctx.price > 0 ? value / ctx.price : 0;
    case 'cont':
      return ctx.contractMultiplier > 0 ? value * ctx.contractMultiplier : 0;
    case 'cost':
      return perpQuantityForCost({
        cost: value,
        price: ctx.price,
        leverage: ctx.leverage ?? 0,
      });
    case 'loss':
      return perpQuantityForLoss({
        loss: value,
        price: ctx.lossPrice ?? ctx.price,
        leverage: ctx.leverage ?? 0,
        stopPct: ctx.stopPct ?? 0,
        feeRate: ctx.feeRate,
      });
  }
}

/**
 * Base size → number in this unit (percentage-button backfill,
 * size-preserving conversion when switching units); 0 when not possible
 */
export function fromPerpBaseQty(
  baseQty: number,
  unit: PerpQtyUnit,
  ctx: PerpQtyUnitContext,
): number {
  if (!Number.isFinite(baseQty) || baseQty <= 0) return 0;
  switch (unit) {
    case 'base':
    case 'lot':
      return baseQty;
    case 'quote':
      return ctx.price > 0 ? baseQty * ctx.price : 0;
    case 'cont':
      return ctx.contractMultiplier > 0 ? baseQty / ctx.contractMultiplier : 0;
    case 'cost':
      return perpCostForQuantity({
        quantity: baseQty,
        price: ctx.price,
        leverage: ctx.leverage ?? 0,
      });
    case 'loss':
      return perpLossForQuantity({
        quantity: baseQty,
        price: ctx.lossPrice ?? ctx.price,
        leverage: ctx.leverage ?? 0,
        stopPct: ctx.stopPct ?? 0,
        feeRate: ctx.feeRate,
      });
  }
}

/**
 * How many decimals the input shows in this unit.
 *
 * Size units follow the contract's step (`lotSize` is in base; the contracts
 * step is lotSize ÷ contract value); amount units are fixed at two — notional
 * and cost are money, and extra digits are just noise.
 */
export function perpQtyUnitDecimals(
  unit: PerpQtyUnit,
  opts: { lotSize: number; contractMultiplier: number },
): number {
  if (unit === 'quote' || isPerpMoneyUnit(unit)) return 2;
  if (unit === 'cont') {
    return opts.contractMultiplier > 0
      ? stepDecimals(opts.lotSize / opts.contractMultiplier)
      : 0;
  }
  return stepDecimals(opts.lotSize);
}

/**
 * Decimals needed by a step value (0.001 → 3; 1 → 0); 8 when the step is
 * unavailable (don't proactively cut precision)
 */
function stepDecimals(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 8;
  if (step >= 1) return 0;
  // toFixed(12) first, then strip trailing zeros: reading the decimal length
  // of String(step) directly gets thrown off by scientific notation
  // (1e-7 → "1e-7") and float tails (0.001 is stored as
  // 0.001000000000000000020816…)
  const s = step.toFixed(12).replace(/0+$/, '');
  const dot = s.indexOf('.');
  return dot < 0 ? 0 : Math.min(8, s.length - dot - 1);
}

/**
 * Numeric string for backfilling the input: truncated **down** to the unit's
 * decimals.
 *
 * Round-down-only is intentional: the 100% button backfills "openable size",
 * and rounding up would make the backfilled number exceed available margin on
 * the spot, greying out the button as soon as it's clicked, with the user
 * unable to tell what they did wrong.
 */
export function perpQtyUnitValue(
  value: number,
  unit: PerpQtyUnit,
  opts: { lotSize: number; contractMultiplier: number },
): string {
  if (!Number.isFinite(value) || value <= 0) return '';
  const dp = perpQtyUnitDecimals(unit, opts);
  const factor = 10 ** dp;
  const floored = Math.floor(value * factor + 1e-9) / factor;
  if (!(floored > 0)) return '';
  const s = floored.toFixed(dp);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

/**
 * Input regex for the size box: at most `dp` decimals. With 0 decimals not
 * even the decimal point is accepted — typing "1." on a contract with step
 * ≥ 1 would just be trimmed back to 1. Extra digits raise no error; they're
 * only quietly trimmed by floorToStep on submit, so the typed number and the
 * size sent don't match — hence blocking it at typing time.
 *
 * Conversely it's also a constraint: **every path that backfills the box must
 * produce a value matching this regex**, otherwise the user can't edit the
 * number — as long as a decimal point remains, every edit is rejected and the
 * only way out is select-all and retype (Issue #465: close 50% filled 2.5 on
 * an integer-step contract).
 */
export function perpQtyInputRe(dp: number): RegExp {
  return new RegExp(dp > 0 ? `^\\d*(\\.\\d{0,${dp}})?$` : '^\\d*$');
}

/**
 * Size string (in base) backfilled by the close form's 25/50/75/100% buttons:
 * rounded down to the lotSize grid, with decimals on the same basis as the
 * box's input regex (perpQtyUnitDecimals).
 *
 * Two deliberate differences from perpQtyUnitValue on the open side:
 * - **Align to the step itself, not just the step's decimals**: with
 *   lotSize=5, 0 decimals can hold 6, but 6 isn't a step; backfilling a
 *   number that gets quietly trimmed to 5 on submit is exactly "what's typed
 *   doesn't match what's sent".
 * - **Give "0" rather than an empty string when truncated to 0**: in the close
 *   box an empty string means "close all" — with 1 contract held, backfilling
 *   an empty string on 25% would turn "close a quarter" into closing the whole
 *   position, irreversibly. "0" is judged an invalid size by the form and the
 *   button greys out, so the user can see this tier can't close anything.
 *
 * The old form `decStr(q, decimalsOf(lotSize) || 8)` conflated "integer step
 * → 0 decimals" with "step missing" (0 treated as absent by `||`), filling 2.5
 * on integer-step contracts (#465). Here, when lotSize is missing (≤0), give 8
 * decimals like perpQtyUnitDecimals and don't align to the grid — consistent
 * with "send as is when there's no step" on submit.
 *
 * **100% aligns up** (Issue #484): close-all goes `q >= heldQty` → no size
 * sent, the server closes the live position; when the position size isn't on
 * the grid (old positions from before a step change, ADL leftovers), aligning
 * down fills a number smaller than the position, submitting a partial close
 * and leaving an uncloseable remainder. For reduce-only orders the exchange
 * rejects sizes beyond the position (OKX docs: no truncation), so "one step
 * more" here never over-closes; it's just absorbed by the close-all check.
 * Other tiers still round down — that's "close at most this much".
 */
export function perpCloseQtyForPercent(
  heldQty: number,
  pct: number,
  lotSize: number,
): string {
  if (!(heldQty > 0) || !(pct > 0)) return '0';
  const raw = (heldQty * Math.min(pct, 100)) / 100;
  const opts = { lotSize, contractMultiplier: 0 };
  const dp = perpQtyUnitDecimals('base', opts);
  const onGrid =
    lotSize > 0
      ? pct >= 100
        ? ceilToStep(raw, lotSize, dp)
        : floorToStep(raw, lotSize, dp)
      : raw;
  return perpQtyUnitValue(onGrid, 'base', opts) || '0';
}
