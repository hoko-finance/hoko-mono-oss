import { formatDecimal } from '@hoko/schemas';
import { decimalsOf } from '@/lib/price-format';

/**
 * Close-size units for the option "自定义" (Custom) TP/SL form: 张
 * (contracts), coin (BTC / ETH), or % of the opening fill.
 *
 * What's **submitted** is still a ratio % (`TpslRulesUpsert`'s `ratio`): the
 * server anchors each leg on its own opening order and the engine turns
 * "fill × ratio" into an order size only at trigger time (executor
 * `closeTarget` → `alignCloseQty`). Contracts and coin are a display/input
 * layer over that ratio, converted against the opening fill(s) the rules
 * will attach to. Nothing here changes what the server stores.
 *
 * ## Why snap to the lot grid on the frontend
 *
 * The engine floors `fill × ratio` to the lot step, and raises anything
 * below the minimum order size **up** to the minimum (`alignCloseQty`).
 * So with 1 contract held, "50%" doesn't close half: it closes the whole
 * contract. Users read "50%" as half and are surprised; snapping in the
 * form makes the screen say what will actually happen (2026-11-09 user
 * request: 1 contract + 50% → 100% with a note).
 *
 * ## Why the stored ratio is rounded **up**
 *
 * 2 of 3 contracts is 66.666…%. Stored as 66.67 that's fine, but a
 * nearest-rounded 66.666666 times 3 is 1.99999998, which the engine floors
 * to **1** contract. Rounding the ratio up at 6 decimals keeps
 * `lots × ratio / 100` at or just above the intended count for any
 * realistic position (the excess is < 1 lot until 10⁸ lots).
 */
export type CloseQtyUnit = 'contracts' | 'base' | 'pct';

export type CloseQtyBasis = {
  /**
   * Filled size (in base) of each opening order the rules will attach to:
   * one entry for a single-order attach / rebind, every still-unprotected
   * order for the position-wide attach. The engine sizes each order's leg
   * separately, which is why this is a list rather than a total.
   */
  orders: readonly number[];
  /** Lot step in base (instrument `lotSize`) */
  step: number;
  /** Minimum order size in base (instrument `minTradeSize`) */
  minBase: number;
  /** Base per contract (instrument `contractMultiplier`); 0 = no contracts */
  contractMult: number;
};

const EPS = 1e-9;

/** Whole lots in one order's fill (fills sit on the lot grid already) */
function lotsIn(qty: number, step: number): number {
  return Math.max(0, Math.round(qty / step));
}

export function totalLots(b: CloseQtyBasis): number {
  return b.orders.reduce((a, q) => a + lotsIn(q, b.step), 0);
}

/** Smallest order the exchange accepts, in lots (at least 1) */
export function minLots(b: CloseQtyBasis): number {
  return Math.max(1, Math.ceil(b.minBase / b.step - EPS));
}

/**
 * Is the basis usable at all: a positive step and at least one lot.
 * Callers fall back to the plain ratio % field when it isn't (instrument
 * rules not loaded / unavailable, or no fills to convert against).
 */
export function basisUsable(b: CloseQtyBasis | undefined): b is CloseQtyBasis {
  return b !== undefined && b.step > 0 && totalLots(b) > 0;
}

/**
 * Units on offer. Contracts only when a lot is a whole number of contracts:
 * Deribit options have a 1-coin contract and a 0.1 lot, where "张" would
 * have to accept 0.1 — that's not what anyone means by contracts.
 */
export function closeQtyUnits(b: CloseQtyBasis): CloseQtyUnit[] {
  return lotsAreWholeContracts(b.step, b.contractMult)
    ? ['contracts', 'base', 'pct']
    : ['base', 'pct'];
}

/**
 * Is one lot a whole number of contracts (instrument `lotSize` /
 * `contractMultiplier`)? The single rule for "may this instrument's size be
 * written in 张": the close-size cells and the TP/SL dialog header must
 * agree, or Deribit reads "0.1 张" in the header and "0.1 BTC" in the body
 * (2026-11-13 demo test).
 */
export function lotsAreWholeContracts(
  step: number,
  contractMult: number,
): boolean {
  const r = contractMult > 0 ? step / contractMult : 0;
  return r >= 1 - EPS && Math.abs(r - Math.round(r)) < 1e-6;
}

/** Ratio % for a lot count, rounded **up** at 6 decimals (see file header) */
export function pctOfLots(b: CloseQtyBasis, lots: number): string {
  const n = totalLots(b);
  if (lots >= n) return '100';
  const exact = (lots / n) * 100;
  const up = Math.ceil(exact * 1e6 - 1e-6) / 1e6;
  return trimZeros(up.toFixed(6));
}

/**
 * Lots the engine will actually close for a ratio, summed over the orders —
 * same arithmetic as executor `alignCloseQty` on a fresh leg: floor to the
 * lot, but never below the minimum order size (capped at that order's
 * fill). Used for display, so a prefilled 50% on 1 contract reads "1 张",
 * not "0.5 张".
 */
export function effectiveLots(b: CloseQtyBasis, pct: number): number {
  if (!(pct > 0)) return 0;
  const min = minLots(b);
  let sum = 0;
  for (const q of b.orders) {
    const lots = lotsIn(q, b.step);
    if (lots <= 0) continue;
    const floored = Math.floor((lots * Math.min(pct, 100)) / 100 + EPS);
    sum += floored < min ? Math.min(min, lots) : floored;
  }
  return sum;
}

export type CloseQtyAdjust = 'capped' | 'rounded' | 'raised';

export type CloseQtySnap = {
  /** Lots requested after snapping (over all orders) */
  lots: number;
  /** Ratio % to submit */
  pct: string;
  /** Why the typed value was changed; absent when it was already on grid */
  adjust?: CloseQtyAdjust;
};

/**
 * Snap a typed value in `unit` onto the lot grid: cap at what's held,
 * round to the nearest lot, raise to the minimum order size. `undefined`
 * for an empty or non-numeric cell (the caller clears the ratio).
 */
export function snapCloseQty(
  b: CloseQtyBasis,
  unit: CloseQtyUnit,
  raw: string,
): CloseQtySnap | undefined {
  const s = raw.trim();
  const v = Number(s);
  if (s === '' || !Number.isFinite(v) || v < 0) return undefined;
  const n = totalLots(b);
  if (n <= 0) return undefined;
  const exact =
    unit === 'contracts'
      ? (v * b.contractMult) / b.step
      : unit === 'base'
        ? v / b.step
        : (v / 100) * n;
  if (exact > n + EPS) return { lots: n, pct: '100', adjust: 'capped' };
  let lots = Math.round(exact);
  let adjust: CloseQtyAdjust | undefined =
    Math.abs(lots - exact) > 1e-6 ? 'rounded' : undefined;
  const min = minLots(b);
  if (lots < min) {
    lots = Math.min(min, n);
    adjust = 'raised';
  }
  return { lots, pct: pctOfLots(b, lots), ...(adjust ? { adjust } : {}) };
}

/** A lot count in `unit`, as the number that goes in the input */
export function lotsText(
  b: CloseQtyBasis,
  unit: CloseQtyUnit,
  lots: number,
): string {
  if (unit === 'contracts') {
    return trimZeros(((lots * b.step) / b.contractMult).toFixed(0));
  }
  if (unit === 'base') {
    return trimZeros((lots * b.step).toFixed(decimalsOf(b.step)));
  }
  return trimZeros(((lots / totalLots(b)) * 100).toFixed(2));
}

/**
 * The input's text for a stored ratio. Contracts / coin show what the
 * engine will close; % shows the stored ratio itself (2 decimals) — a
 * prefilled off-grid ratio stays visible as typed rather than silently
 * becoming another number, and the per-order note explains the gap.
 */
export function pctText(
  b: CloseQtyBasis,
  unit: CloseQtyUnit,
  pct: string,
): string {
  const p = Number(pct);
  if (pct.trim() === '' || !Number.isFinite(p)) return '';
  if (unit === 'pct') return trimZeros(p.toFixed(2));
  return lotsText(b, unit, effectiveLots(b, p));
}

/** Input pattern per unit: contracts are whole, coin follows the lot's decimals */
export function closeQtyInputRe(b: CloseQtyBasis, unit: CloseQtyUnit): RegExp {
  if (unit === 'contracts') return /^\d*$/;
  const dp = unit === 'base' ? decimalsOf(b.step) : 2;
  return dp > 0 ? new RegExp(`^\\d*(\\.\\d{0,${dp}})?$`) : /^\d*$/;
}

function trimZeros(s: string): string {
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
}

/**
 * A quantity typed in one form unit, re-expressed in another, keeping its
 * **base amount** (`unitBase` = base per form unit: the contract size when
 * the form counts in 张, 1 when it counts in coin).
 *
 * The close dialog's unit can flip while it is open (instrument rules arrive
 * and `lotsAreWholeContracts` says coin, not 张): leaving the typed number as
 * is would reinterpret "2 张" as "2 coins". Returns the input unchanged when
 * there is nothing to convert (empty / not a positive number / same unit /
 * a unit base that isn't positive).
 */
export function rebaseTypedQty(
  qty: string,
  prevUnitBase: number,
  nextUnitBase: number,
): string {
  const n = Number(qty);
  if (
    !(n > 0) ||
    !(prevUnitBase > 0) ||
    !(nextUnitBase > 0) ||
    prevUnitBase === nextUnitBase
  ) {
    return qty;
  }
  return formatDecimal((n * prevUnitBase) / nextUnitBase, 8);
}
