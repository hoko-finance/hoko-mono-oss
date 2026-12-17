import type { OptionTriggerPriceSource } from './option-source';
import type { DeferredPlanOutcome } from './planners/option';
import {
  type OptionPriceAxis,
  planRulesToSpecs,
  type TpslLegName,
} from './planners/rules';
import type { PerpFixedRule, PerpTpslRule } from './rules-schema';
import { type OptionTpslRule, optionRuleSideSources } from './rules-shape';
import {
  isRetiredSingleLegStrategy,
  type StoredOptionStrategy,
  TPSL_LEGACY_FORMAT_RETIRED,
  type TpslRule,
  warnRetiredStrategy,
} from './tpsl-template';

// ---------- Stored TP/SL strategies: the rule list is the only format ----------
// (#1491)

/**
 * The **rule list** is the one stored format for a TP/SL strategy on every
 * carrier (perp templates `rules`; option templates `rules`, order snapshots
 * and runs `optionRules`). Phase ② switched writes to it, phase ③ backfilled
 * what was stored before, and phase ④ retired the single-leg format on both
 * sides:
 * - write: a single-leg body is rejected at the schema
 *   (`TPSL_LEGACY_FORMAT_RETIRED`), never converted or stored;
 * - read: every reader takes the stored object whole and asks one helper per
 *   market — perps `planStoredPerpStrategy` (planners/rules.ts), options
 *   `planStoredOptionStrategy` below. A body without a rule list plans as an
 *   **empty** strategy (`isRetiredSingleLegStrategy` names the case), so a
 *   row that slipped past the backfill can't crash a scan; callers that place
 *   an order from a template refuse it instead of placing it unprotected.
 *
 * Limit offsets are normalized on write to `String(Math.abs(x))` (`-5` /
 * `5.0` → `5`): engine reads the offset as an absolute concession (audit H3)
 * and propagation compares leg shapes, not offset text (`legsMatchSpecs`),
 * so only the text in `spec.execution` changes, never the order price — and
 * equal rules store one canonical text whichever form they came from.
 */

/** Canonical limit-offset text: absolute value, shortest form */
export function canonicalLimitOffset(v: string): string {
  return String(Math.abs(Number(v)));
}

/** Normalizes the limit-offset text of every fixed rule (see header) */
export function normalizeRuleOffsets<T extends PerpTpslRule>(
  rules: readonly T[],
): T[] {
  return rules.map((r) =>
    r.kind === 'fixed' && r.offsetPct !== undefined
      ? { ...r, offsetPct: canonicalLimitOffset(r.offsetPct) }
      : r,
  );
}

/**
 * The stored form of an option rule list (templates' adhoc rows, attach /
 * rebind custom rules → `currentRules`): canonical offsets, breakeven as a
 * rule (the strategy-level switch is always false here).
 */
export function optionStrategyOfRules(
  optionRules: readonly OptionTpslRule[],
): StoredOptionStrategy {
  return {
    breakevenAfterTp: false,
    optionRules: normalizeRuleOffsets(optionRules),
  };
}

// ---------- Option read ----------

/**
 * A stored option strategy as read back (DB rows carry `null` for absent
 * legs). The single-leg fields only appear on rows that predate the phase ③
 * backfill; they are never planned (see the header).
 */
export interface StoredOptionStrategyRead {
  takeProfit?: TpslRule | null | undefined;
  stopLoss?: TpslRule | null | undefined;
  breakevenAfterTp: boolean;
  optionRules?: readonly OptionTpslRule[] | null | undefined;
  /**
   * Never set: a template **row** keeps the option list in its `rules`
   * column, and passing the row itself would read as "no rule list". This
   * makes that a type error — go through `optionStrategyOfTemplateRow`.
   */
  rules?: undefined;
}

const EMPTY: StoredOptionStrategy = { breakevenAfterTp: false };

/**
 * Option template rows keep the option rule list in the `rules` column (a
 * perp row's `rules` is a perp list and is never read as an option one). A
 * row without one — perp, or a retired single-leg body — reads as empty;
 * callers that hold the row and need to tell the two apart ask
 * `isRetiredSingleLegStrategy(row)`.
 */
export function optionStrategyOfTemplateRow(row: {
  scope: 'option' | 'perp';
  rules?: readonly PerpTpslRule[] | null;
}): StoredOptionStrategy {
  if (row.rules && row.scope === 'option')
    return {
      breakevenAfterTp: false,
      optionRules: row.rules as OptionTpslRule[],
    };
  return { ...EMPTY };
}

/**
 * Copies a stored strategy for re-storing elsewhere (snapshots, specs). Only
 * the rule list travels: a retired single-leg body isn't plannable, and
 * copying it would just spread a format nothing reads into a new carrier.
 */
export function copyStoredOptionStrategy(
  s: StoredOptionStrategyRead,
): StoredOptionStrategy {
  if (s.optionRules)
    return { breakevenAfterTp: false, optionRules: [...s.optionRules] };
  return { ...EMPTY };
}

const SIDE_OF: Record<TpslLegName, 'tp' | 'sl'> = {
  takeProfit: 'tp',
  stopLoss: 'sl',
};

/**
 * Which legs a stored strategy has, with each one's trigger source: drives
 * which cross-contract reference prices to fetch and which legs to plan
 */
export function optionStrategyLegSources(
  s: StoredOptionStrategyRead,
): Partial<Record<TpslLegName, OptionTriggerPriceSource>> {
  const out: Partial<Record<TpslLegName, OptionTriggerPriceSource>> = {};
  if (!s.optionRules) return out;
  for (const leg of ['takeProfit', 'stopLoss'] as const) {
    const r = s.optionRules.find(
      (x) => x.side === SIDE_OF[leg] && x.kind !== 'breakeven',
    );
    if (r) out[leg] = r.source ?? 'premium';
  }
  return out;
}

/** Whether this leg carries an absolute trigger price (a level, not a size) */
export function optionStrategyHasAbsolutePrice(
  s: StoredOptionStrategyRead,
  leg: TpslLegName,
): boolean {
  return (s.optionRules ?? []).some(
    (r): r is PerpFixedRule & OptionTpslRule =>
      r.side === SIDE_OF[leg] && r.kind === 'fixed' && r.basis === 'price',
  );
}

/**
 * Plans a stored option strategy's platform legs — the option counterpart of
 * `planStoredPerpStrategy`: `planRulesToSpecs` on the option axis with each
 * side's own source.
 *
 * A rule list the planner refuses as a whole (only a dirty row can — writes
 * are validated by the same verdict) becomes a skip on every requested leg
 * (`rules_rejected:<reason>`); a body without a rule list skips every
 * requested leg too — `TPSL_LEGACY_FORMAT_RETIRED` for a retired single-leg
 * body (warned once when `ctx.ref` names the row), `rule_missing` for an
 * empty one. Callers already treat a skipped leg as missing protection and
 * report it; legs are requested from `optionStrategyLegSources`, which is
 * empty for both, so the usual outcome is simply nothing planned.
 */
export function planStoredOptionStrategy(
  s: StoredOptionStrategyRead,
  axis: Omit<OptionPriceAxis, 'market' | 'source'>,
  ctx: { legs: readonly TpslLegName[]; ref?: string | undefined },
): DeferredPlanOutcome {
  const skipAll = (reason: string): DeferredPlanOutcome => ({
    specs: [],
    skipped: ctx.legs.map((leg) => ({ leg, reason })),
  });
  if (!s.optionRules) {
    if (!isRetiredSingleLegStrategy(s)) return skipAll('rule_missing');
    if (ctx.ref) warnRetiredStrategy(ctx.ref);
    return skipAll(TPSL_LEGACY_FORMAT_RETIRED);
  }
  const sides = optionRuleSideSources(s.optionRules);
  if (!sides.ok) return skipAll(`rules_rejected:${sides.reason}`);
  const planned = planRulesToSpecs(
    s.optionRules,
    { market: 'option', ...axis, source: sides.sources },
    { legs: ctx.legs },
  );
  if (!planned.ok) return skipAll(`rules_rejected:${planned.reason}`);
  return { specs: planned.specs, skipped: planned.skipped };
}
