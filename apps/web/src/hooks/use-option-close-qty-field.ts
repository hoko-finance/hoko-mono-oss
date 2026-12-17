import type { ExchangeId } from '@hoko/schemas';
import { useMemo, useState } from 'react';
import type { QtyField } from '@/components/tpsl/position-tpsl-rule-card';
import { useOptionInstrument } from '@/hooks/use-option-market';
import { t } from '@/i18n';
import {
  basisUsable,
  type CloseQtyBasis,
  type CloseQtyUnit,
  closeQtyInputRe,
  closeQtyUnits,
  effectiveLots,
  lotsText,
  minLots,
  snapCloseQty,
  totalLots,
} from '@/lib/option-close-qty';
import { decStr, parseOptionSymbol } from '@/lib/option-format';
import type { PositionRuleDraft } from '@/lib/position-tpsl-rules';
import { decimalsOf } from '@/lib/price-format';

/**
 * The option TP/SL close-size cell in 张 / coin / % (2026-11-09 user
 * request; arithmetic in `lib/option-close-qty`). Shared by the two option
 * editors, which **store different things** in `rule.qty`:
 *
 * - `store: 'pct'` — the "自定义" (Custom) form: a ratio % of each opening
 *   order's fill, anchored by the server per order.
 * - `store: 'base'` — the existing-leg editor in "修改止盈止损" (Amend
 *   TP/SL): a coin amount of this one order's fill, which it turns back into
 *   a ratio on submit (`ratioPctOf`).
 *
 * Either way the cell shows and takes 张 / coin / %, snaps typing onto the
 * lot grid on blur and says why when it changed the number. Returns nothing
 * until the instrument rules arrive (or if they can't be fetched, or there
 * are no fills to convert against): the editors then keep their original
 * cell.
 */
export function useOptionCloseQtyField(args: {
  exchange: ExchangeId;
  symbol: string;
  /** Fill size (base) of each opening order the rules apply to */
  orders: readonly number[];
  store: 'pct' | 'base';
}): {
  field?: QtyField;
  /** Group header totals in the same unit (see the editor's `qtyAlloc`) */
  alloc?: (rules: PositionRuleDraft[]) => { used: string; cap: string };
  basis?: CloseQtyBasis;
} {
  const { exchange, symbol, orders, store } = args;
  const asset = parseOptionSymbol(symbol).asset;
  /**
   * Instrument rules are static and cached 5 minutes (same query as the
   * order panels)
   */
  const instQ = useOptionInstrument(exchange, symbol);
  const ordersKey = orders.join(',');
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by value, not array identity
  const basis = useMemo((): CloseQtyBasis | undefined => {
    const inst = instQ.data;
    if (!inst) return undefined;
    const b: CloseQtyBasis = {
      orders: orders.filter((q) => q > 0),
      step: Number(inst.lotSize),
      minBase: Number(inst.minTradeSize) || 0,
      contractMult: Number(inst.contractMultiplier) || 0,
    };
    return basisUsable(b) ? b : undefined;
  }, [instQ.data, ordersKey]);
  /**
   * One unit for the whole editor (default 张, 2026-11-09 user decision):
   * the group headers total each side in it, and mixing units across one
   * side's cards would make that total meaningless. Falls back to coin
   * where a lot isn't whole contracts (Deribit).
   */
  const [unitPick, setUnitPick] = useState<CloseQtyUnit>('contracts');
  if (!basis) return {};
  const b = basis;
  const offered = closeQtyUnits(b);
  const unit: CloseQtyUnit = offered.includes(unitPick)
    ? unitPick
    : (offered[0] ?? 'pct');

  const totalBase = b.orders.reduce((a, q) => a + q, 0);
  /** A stored value as a ratio % of the fills (what the engine sizes by) */
  const pctOf = (stored: string): number => {
    const v = Number(stored);
    if (stored.trim() === '' || !Number.isFinite(v)) return Number.NaN;
    return store === 'pct' ? v : (v / totalBase) * 100;
  };
  /** Lots → the stored value */
  const storedOf = (n: number, pct: string): string =>
    store === 'pct' ? pct : trimZeros((n * b.step).toFixed(decimalsOf(b.step)));

  const unitLabel = (u: CloseQtyUnit) =>
    u === 'contracts' ? t('order-contracts-unit') : u === 'base' ? asset : '%';
  /** A number in a unit, for sentences: "2 张", "0.02 BTC", "40%" */
  const withUnit = (u: CloseQtyUnit, v: string) =>
    u === 'contracts'
      ? t('option-v0-contract', { v0: v })
      : u === 'base'
        ? `${v} ${asset}`
        : `${v}%`;
  /**
   * One lot, named in contracts when a lot is whole contracts, else in coin
   * — "%" has no step of its own to name
   */
  const lotUnit: CloseQtyUnit = offered.includes('contracts')
    ? 'contracts'
    : 'base';
  const inUnit = (n: number, u: CloseQtyUnit = unit) =>
    withUnit(u, lotsText(b, u, n));
  /**
   * The input's text: contracts / coin show what the engine will close; %
   * shows the ratio itself (2 decimals), so a prefilled off-grid ratio
   * stays as it was rather than silently becoming another number
   */
  const text = (stored: string): string => {
    const p = pctOf(stored);
    if (!Number.isFinite(p)) return '';
    if (unit === 'pct') return decStr(p, 2);
    return lotsText(b, unit, effectiveLots(b, p));
  };

  const field: QtyField = {
    unit,
    units: offered.map((u) => ({ value: u, label: unitLabel(u) })),
    // The card is unit-agnostic (string); the values are the ones in `units`
    onUnit: (u) => setUnitPick(u as CloseQtyUnit),
    re: closeQtyInputRe(b, unit),
    text,
    label: (stored) => {
      const s = text(stored);
      return s === '' ? '—' : withUnit(unit, s);
    },
    snap: (raw) => {
      const r = snapCloseQty(b, unit, raw);
      if (!r) return undefined;
      const now = inUnit(r.lots);
      const note =
        r.adjust === 'capped'
          ? t('option-close-qty-capped', { max: now })
          : r.adjust === 'raised'
            ? t('option-close-qty-raised', {
                min: inUnit(minLots(b), lotUnit),
                v: now,
              })
            : r.adjust === 'rounded'
              ? t('option-close-qty-rounded', {
                  step: inUnit(1, lotUnit),
                  v: now,
                })
              : undefined;
      return { value: storedOf(r.lots, r.pct), ...(note ? { note } : {}) };
    },
    /**
     * Several orders: the engine sizes each order's leg on its own (floor to
     * the lot, never below the minimum), so the total can differ from what
     * the ratio says of the sum — 50% of two 1-contract orders is 1 contract
     * each, 2 in all. State the real total when it differs.
     */
    note: (stored) => {
      if (b.orders.length < 2) return undefined;
      const p = pctOf(stored);
      if (!(p > 0)) return undefined;
      const asked = Math.round((Math.min(p, 100) / 100) * totalLots(b));
      const real = effectiveLots(b, p);
      return real === asked
        ? undefined
        : t('option-close-qty-per-order', { v: inUnit(real) });
    },
  };

  /**
   * The % unit keeps the ratio sum (a side may total over 100%, first come
   * first served); contracts / coin sum what each rule would close
   */
  const alloc = (rules: PositionRuleDraft[]) => {
    if (unit === 'pct') {
      const used = rules.reduce((a, r) => a + (pctOf(r.qty) || 0), 0);
      return { used: decStr(used, 2), cap: '100 %' };
    }
    const used = rules.reduce(
      (a, r) => a + effectiveLots(b, pctOf(r.qty) || 0),
      0,
    );
    return {
      used: lotsText(b, unit, used),
      cap: `${lotsText(b, unit, totalLots(b))} ${unitLabel(unit)}`,
    };
  };

  return { field, alloc, basis: b };
}

function trimZeros(s: string): string {
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
}
