import { formatDecimal } from './decimal-format';
import {
  isPremiumAxisSource,
  type OptionTriggerPriceSource,
} from './option-source';
import { sortPerpRulesByDistance } from './rules-check';
import type {
  PerpFixedRule,
  PerpRuleBasis,
  PerpRuleSide,
  PerpTpslRule,
  PerpTrailingRule,
} from './rules-schema';

// ---------- The shape a rule list executes in (#1491, #1619) ----------

/**
 * Every reader of a stored TP/SL strategy needs the same two answers from its
 * rule list: **can it be placed at all** (the verdict, with a reason code the
 * save gates and the order panel show), and **which legs does each side
 * become** (the side shape: one whole-leg rule, one trailing rule, or fixed
 * stages with an optional trailing tail). The planner (`planRulesToSpecs`),
 * the carrier decisions, the native attach params, the panels and
 * propagation's shape check all read them from here.
 *
 * Until #1619 these answers came from *lowering* the list into the retired
 * single-leg format (`lowerPerpRules` / `lowerOptionRules`) and reading that
 * format's fields; the verdict and its reason order are unchanged — #1491
 * proved the planner's verdict equal to the lowering's on randomized lists,
 * and #1619 pinned every reader's output across the move.
 *
 * Reason codes keep their historical names (`PerpRulesLowerReason`,
 * `OptionRulesLowerReason`): they are the codes the copy tables in the api
 * and web are keyed on.
 *
 * Product differences, read off `market` (each was once a lowering switch):
 * - **Totals < 100% pass on both sides** (Discussion #255). An under-full TP
 *   side leaves the remainder without TP, still guarded by the SL; an
 *   under-full SL side leaves the remainder without a stop line, bound only
 *   by TP rules (an SL leg with ratio < 100 only deducts its own closed
 *   amount and doesn't cancel same-group siblings). The forms warn about it.
 *   A single fixed rule not closing 100% becomes a one-stage staged leg: a
 *   whole-leg rule has no ratio, and the carrier moves from native to
 *   platform for it — an accepted trade-off.
 * - **Totals > 100% pass** (perps #695, options #729): first come first
 *   served, the executor caps each leg at the group's remainder.
 * - **TP stages may execute as limit** (perps #696, options #730); stop
 *   stages and trailing legs are always market — a stop exits on an adverse
 *   move and a limit that can't keep up is a protection failure.
 * - **Stop-side trailing tracks from entry** (perps #698, options #734): its
 *   activation size and basis are never read.
 * - **Stop side fixed + trailing** (#993) is perps only, as "staged stop +
 *   trailing tail": the OCO reaping judges by the group's closed amount, not
 *   by leg kind, and the breakeven ratchet handles each leg on its own
 *   (moves the line for fixed legs, writes the floor for trailing ones,
 *   #710). Options still refuse it (`mixed_kinds`): an option trailing stop's
 *   mix with fixed stops was never reviewed.
 * - **A lone trailing rule closing < 100%** (#929) and an **absolute-distance
 *   callback** (#928) are perps only: the option planner's trailing leg
 *   always closes 100% and the option API takes no distance.
 * - **Duplicate triggers**: options refuse two same-basis stages at one
 *   trigger point; perps judge duplicates on the **original** basis before
 *   ROE / PnL conversion (`perpRulesDuplicateTrigger`), since two stages
 *   meeting at one price after conversion is no error.
 */
export type PerpRulesLowerReason =
  | 'basis_unsupported'
  | 'spread_callback_unsupported'
  | 'multiple_trailing'
  | 'partial_ratio'
  | 'staged_limit_unsupported'
  | 'too_many_stages'
  | 'duplicate_trigger'
  | 'sizing_required';

/**
 * Option verdict codes: the perp ones plus the stop side's fixed + trailing
 * mix (`mixed_kinds`, perps allow it since #993) and breakeven on a stop not
 * on the premium axis (monitor only moves the line for premium-axis stops)
 */
export type OptionRulesLowerReason =
  | PerpRulesLowerReason
  | 'mixed_kinds'
  | 'breakeven_requires_premium';

/** Cap on staged stages per side */
export const PERP_RULES_MAX_STAGES = 6;

const RATIO_EPS = 1e-9;

/**
 * How one side's rules execute:
 * - none     — no rule on this side
 * - single   — one fixed rule closing 100%: one market / limit leg
 * - trailing — one trailing rule and nothing else (`partial`: closes < 100%,
 *              perps only)
 * - staged   — fixed rules (sorted near → far; one rule closing < 100% or
 *              flagged `staged` counts too), optionally followed by one
 *              trailing tail leg
 */
export type RulesSideShape =
  | { mode: 'none' }
  | { mode: 'single'; rule: PerpFixedRule }
  | { mode: 'trailing'; rule: PerpTrailingRule; partial: boolean }
  | {
      mode: 'staged';
      /** Nearest the anchor first (`sortPerpRulesByDistance`) */
      stages: PerpFixedRule[];
      /**
       * `stages[k]`'s position among this side's fixed rules **as the user
       * entered them** (#1551): what a per-stage skip reason
       * (`stage_${n}_…`) names, so "第 N 档" points at the row the user
       * wrote. The sorted position isn't it: by raw value ascending, a
       * price-entered stop is numbered far → near (the reverse of how it
       * executes), and a form that doesn't sort (custom rules) shows another
       * order still.
       */
      inputIndex: number[];
      tail?: PerpTrailingRule;
    };

type SideReason =
  | Exclude<PerpRulesLowerReason, 'sizing_required'>
  | 'mixed_kinds';

/** The shape verdict of one side (reasons in the order they're checked) */
export function rulesSideShape(
  rules: readonly PerpTpslRule[],
  side: PerpRuleSide,
  market: 'perp' | 'option',
): { ok: true; shape: RulesSideShape } | { ok: false; reason: SideReason } {
  const option = market === 'option';
  const entered = rules.filter(
    (r): r is PerpFixedRule => r.side === side && r.kind === 'fixed',
  );
  const fixed = sortPerpRulesByDistance(entered);
  const trailing = rules.filter(
    (r): r is PerpTrailingRule => r.side === side && r.kind === 'trailing',
  );
  if (!fixed.length && !trailing.length)
    return { ok: true, shape: { mode: 'none' } };
  if (trailing.length > 1) return { ok: false, reason: 'multiple_trailing' };
  if (option && side === 'sl' && trailing.length && fixed.length)
    return { ok: false, reason: 'mixed_kinds' };

  const t = trailing[0];
  // A stop tracking from entry has no activation condition, so its basis
  // (leftover in old templates) doesn't matter
  const fromEntry = side === 'sl';
  if (t) {
    if (!fromEntry && t.actBasis !== 'change')
      return { ok: false, reason: 'basis_unsupported' };
    if (t.cbMode !== 'ratio' && option)
      return { ok: false, reason: 'spread_callback_unsupported' };
    if (!fixed.length) {
      const partial = Math.abs(Number(t.ratio) - 100) > RATIO_EPS;
      if (partial && option) return { ok: false, reason: 'partial_ratio' };
      return { ok: true, shape: { mode: 'trailing', rule: t, partial } };
    }
  }

  // Change and price bases place as is (price lands as an absolute trigger);
  // ROE / PnL have been converted to change by now (perps) or are not an
  // option basis at all
  if (fixed.some((r) => r.basis !== 'change' && r.basis !== 'price'))
    return { ok: false, reason: 'basis_unsupported' };
  const f = fixed[0];
  // A rule flagged `staged` keeps its one 100% stage (see perpFixedRule)
  if (
    f &&
    fixed.length === 1 &&
    !t &&
    !f.staged &&
    Math.abs(Number(f.ratio) - 100) <= RATIO_EPS
  )
    return { ok: true, shape: { mode: 'single', rule: f } };
  if (fixed.length > PERP_RULES_MAX_STAGES)
    return { ok: false, reason: 'too_many_stages' };
  if (side !== 'tp' && fixed.some((r) => r.exec !== 'market'))
    return { ok: false, reason: 'staged_limit_unsupported' };
  /**
   * "Two stages at one trigger point" is only checked **within one basis**:
   * size stages compare sizes, price stages compare prices. A list mixing
   * the two can't be ordered here (price stages only convert to a size once
   * the planner has the anchor); the planner orders every stage by its
   * absolute distance from the anchor.
   */
  if (option) {
    for (const basis of ['change', 'price'] as const) {
      const same = fixed.filter((r) => r.basis === basis);
      for (let i = 1; i < same.length; i++) {
        if (Number(same[i]?.value) <= Number(same[i - 1]?.value))
          return { ok: false, reason: 'duplicate_trigger' };
      }
    }
  }
  return {
    ok: true,
    shape: {
      mode: 'staged',
      stages: fixed,
      inputIndex: fixed.map((r) => entered.indexOf(r)),
      ...(t ? { tail: t } : {}),
    },
  };
}

/** Both sides' shapes plus the strategy-level breakeven switch */
export interface RulesStrategyShape {
  tp: RulesSideShape;
  sl: RulesSideShape;
  breakeven: boolean;
  /**
   * The breakeven rule is the ladder (#2232). Only ever true with
   * `breakeven`; option verdicts leave it false (options refuse the ladder
   * in `checkOptionRules`).
   */
  breakevenLadder?: boolean;
}

/**
 * Both sides' shapes plus the breakeven switch. Breakeven needs no stop of
 * the user's (#1645): with none, the breakeven backstop is the whole
 * breakeven stop (`breakevenBackstopSpec`); a trailing stop works too
 * (perps #710, options #735), the ratchet writing the floor on it. Whether
 * anything is left after the first TP is `breakevenBlocker`'s call.
 */
export function rulesStrategyShape(
  rules: readonly PerpTpslRule[],
  market: 'perp' | 'option',
): ({ ok: true } & RulesStrategyShape) | { ok: false; reason: SideReason } {
  const tp = rulesSideShape(rules, 'tp', market);
  if (!tp.ok) return tp;
  const sl = rulesSideShape(rules, 'sl', market);
  if (!sl.ok) return sl;
  const breakeven = rules.some((r) => r.kind === 'breakeven');
  const breakevenLadder = rules.some(
    (r) => r.kind === 'breakeven' && r.mode === 'ladder',
  );
  return {
    ok: true,
    tp: tp.shape,
    sl: sl.shape,
    breakeven,
    ...(breakevenLadder ? { breakevenLadder } : {}),
  };
}

/**
 * Whether a side needs Hoko platform legs whatever the context: staged
 * stages, a trailing leg and a trailing tail have no exchange-native form
 * (the carrier decision, `perpTpslCarrier`, adds breakeven and context)
 */
export function sideNeedsPlatform(shape: RulesSideShape): boolean {
  return shape.mode === 'staged' || shape.mode === 'trailing';
}

// ---------- Perps: sizing and the verdict ----------

/**
 * Whether the rule list has bases that need leverage conversion (Issue #924).
 * Counts only what **will actually be read**: fixed rules with
 * `basis = 'roi'`, TP-side trailing with `actBasis = 'roi'`. SL-side trailing
 * tracks from entry (#698), so its activation size and basis aren't read,
 * and leftover roi in existing templates shouldn't force callers to read
 * leverage from the exchange.
 *
 * The server uses this to decide whether to fetch leverage: strategies
 * without roi behave as before, with no extra exchange hit for a number that
 * isn't needed.
 */
export function perpRulesNeedLeverage(rules: readonly PerpTpslRule[]): boolean {
  return rules.some((r) => readsBasis(r, 'roi'));
}

/**
 * Same as above, for the PnL-amount basis (#927): needs this order's notional
 * (quantity × anchor price) to convert
 */
export function perpRulesNeedNotional(rules: readonly PerpTpslRule[]): boolean {
  return rules.some((r) => readsBasis(r, 'pnl'));
}

function readsBasis(r: PerpTpslRule, basis: PerpRuleBasis): boolean {
  return (
    (r.kind === 'fixed' && r.basis === basis) ||
    (r.kind === 'trailing' && r.side === 'tp' && r.actBasis === basis)
  );
}

/**
 * Conversion decimals: the result only passes through the shape → planner in
 * memory, isn't persisted, and needn't be rounded to 4 places like the
 * "自定义…" (Custom…) dialog (perp-adhoc-rules' PCT_DP exists so stored values
 * look tidy). 8 places keep a 0.01% ROE at 125x (= 0.00008% price) from
 * rounding to 0.
 */
const SIZING_PCT_DP = 8;

/**
 * This order's parameters: ROE needs leverage, PnL amount needs notional
 * (quote currency, quantity × anchor price)
 */
export interface PerpRulesSizing {
  leverage?: number | undefined;
  /**
   * Notional = base quantity × anchor price (#927). Place / plan order: this
   * order's quantity × the TP/SL conversion anchor; position attach: Σ lot
   * remainder × lot entry price — each lot uses the same change % anchored to
   * its own entry price, so the total PnL equals exactly the amount entered
   * (Σ qᵢ·pᵢ·Δ = notional·Δ).
   */
  notional?: number | undefined;
}

/**
 * ROE / PnL amount → change % (#924 / #927):
 * - ROE: `change = roi ÷ leverage` (the same formula as web's
 *   position-tpsl-rules `triggerFromPct`:
 *   `price = entry × (1 + roi / (100 × lev))`);
 * - PnL amount: the PnL of the portion this rule closes, filled at the
 *   trigger price = the amount entered (fees excluded, same basis as the
 *   position card's `rulePnl`),
 *   `change = pnl ÷ (notional × close ratio) × 100`. A trailing rule's
 *   activation condition uses its own close ratio.
 *
 * Only bases with the parameter given are converted; the others are left as
 * is (the shape rejects them with basis_unsupported). Retracement `cb` is
 * untouched: ratio retracement is a percentage of price and spread
 * retracement an absolute distance, neither an ROE basis. SL-side trailing
 * activation size isn't read (see perpRulesNeedLeverage) and is left as is.
 *
 * Conversion happens **at placement** and the result is frozen with the
 * order: later changes to leverage / adds and reduces don't move placed legs.
 */
export function perpRulesAtSizing(
  rules: readonly PerpTpslRule[],
  sizing: PerpRulesSizing,
): PerpTpslRule[] {
  const lev = validSizing(sizing.leverage);
  const notional = validSizing(sizing.notional);
  const toChange = (
    basis: PerpRuleBasis,
    v: string,
    ratio: string,
  ): string | undefined => {
    if (basis === 'roi' && lev !== undefined)
      return formatDecimal(Number(v) / lev, SIZING_PCT_DP);
    if (basis === 'pnl' && notional !== undefined) {
      const slice = (notional * Number(ratio)) / 100;
      return slice > 0
        ? formatDecimal((Number(v) / slice) * 100, SIZING_PCT_DP)
        : undefined;
    }
    return undefined;
  };
  return rules.map((r) => {
    if (r.kind === 'fixed') {
      const value = toChange(r.basis, r.value, r.ratio);
      return value === undefined
        ? r
        : { ...r, basis: 'change' as const, value };
    }
    if (r.kind === 'trailing' && r.side === 'tp' && r.act !== undefined) {
      const act = toChange(r.actBasis, r.act, r.ratio);
      return act === undefined ? r : { ...r, actBasis: 'change' as const, act };
    }
    return r;
  });
}

function validSizing(n: number | undefined): number | undefined {
  return n !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Two same-side fixed rules with **the same basis and value** (#926): they
 * would trigger together at the same moment, effectively one rule split into
 * two, most likely a typo. Only checked within the original basis — ROE 20%
 * and change 2% hit the same price level at 10x but not at 5x, which can't be
 * judged at save time, nor should it be: the planner places each stage
 * independently (same prices after tick alignment already happen today), and
 * two stages at the same price are equivalent to one with the ratios merged,
 * with no execution problem. So placement no longer checks duplicates;
 * otherwise a storable strategy couldn't be placed at some leverage.
 */
export function perpRulesDuplicateTrigger(
  rules: readonly PerpTpslRule[],
): boolean {
  const seen = new Set<string>();
  for (const r of rules) {
    if (r.kind !== 'fixed') continue;
    const key = `${r.side}|${r.basis}|${Number(r.value)}`;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

/**
 * A perp rule list's verdict and shape at this order's sizing. The shape's
 * rules are the **converted** ones (ROE / PnL → change %), so a caller that
 * computes prices from them (the native carrier) reads this order's numbers.
 *
 * Order parameters missing for a basis that needs them (the strategy page,
 * or a caller that couldn't fetch them): the **shape** is checked once with
 * placeholder parameters — a shape that can't be placed gets its real
 * reason, and only a fine one gets `sizing_required` ("no order parameters
 * here", not "can't be placed"). Conversion divides everything by one
 * positive number per basis, and duplicates are judged on the original
 * basis, so placeholders don't change the verdict.
 */
export function perpRulesShape(
  rules: readonly PerpTpslRule[],
  sizing: PerpRulesSizing = {},
):
  | ({ ok: true } & RulesStrategyShape)
  | { ok: false; reason: PerpRulesLowerReason } {
  if (perpRulesDuplicateTrigger(rules))
    return { ok: false, reason: 'duplicate_trigger' };
  const missing =
    (perpRulesNeedLeverage(rules) &&
      validSizing(sizing.leverage) === undefined) ||
    (perpRulesNeedNotional(rules) &&
      validSizing(sizing.notional) === undefined);
  if (missing) {
    const shape = rulesStrategyShape(
      perpRulesAtSizing(rules, { leverage: 1, notional: 1 }),
      'perp',
    );
    return shape.ok
      ? { ok: false, reason: 'sizing_required' }
      : { ok: false, reason: shape.reason as PerpRulesLowerReason };
  }
  const shaped = rulesStrategyShape(perpRulesAtSizing(rules, sizing), 'perp');
  return shaped.ok
    ? shaped
    : { ok: false, reason: shaped.reason as PerpRulesLowerReason };
}

/**
 * The save-time gate (#926): whether this rule list can be placed. Returns a
 * rejection reason; undefined = allowed. `sizing_required` isn't a
 * rejection (see `perpRulesShape`). Invariant: allowed here ⇒ placeable with
 * any valid leverage / notional (pinned by the randomized cases in
 * perp-tpsl-rules.test.ts).
 */
export function perpRulesSaveRejection(
  rules: readonly PerpTpslRule[],
): PerpRulesLowerReason | undefined {
  const shaped = perpRulesShape(rules);
  if (shaped.ok || shaped.reason === 'sizing_required') return undefined;
  return shaped.reason;
}

// ---------- Options: a stored rule list with per-rule sources ----------
// (#1491 phase ②)

/**
 * An option rule as **stored** (templates, `orders.tpsl` snapshots, entry
 * snapshots, propagation runs): the shared rule shape plus the trigger price
 * source it is evaluated on. Breakeven rules carry none (they don't trigger,
 * they move the stop). Omitted = the premium axis.
 *
 * Why per rule rather than one strategy-level source: in-place custom rules
 * already pick a source per rule (#267), and TP and SL on different sources
 * is a real shape (the planner's option axis takes `{ tp, sl }`). Within one
 * side every rule must share a source — the planner has one axis per side —
 * which `optionRuleSideSources` checks.
 */
export type OptionTpslRule = PerpTpslRule & {
  source?: OptionTriggerPriceSource | undefined;
};

/**
 * Each side's trigger source, or the side whose rules disagree. A side
 * without sourced rules defaults to the premium axis — which is also the
 * axis a breakeven-only stop side's backstop watches (#1645).
 */
export function optionRuleSideSources(rules: readonly OptionTpslRule[]):
  | {
      ok: true;
      sources: { tp: OptionTriggerPriceSource; sl: OptionTriggerPriceSource };
    }
  | { ok: false; side: PerpRuleSide; reason: 'mixed_sources' } {
  const out = {
    tp: 'premium' as OptionTriggerPriceSource,
    sl: 'premium' as OptionTriggerPriceSource,
  };
  for (const side of ['tp', 'sl'] as const) {
    const seen = new Set(
      rules
        .filter((r) => r.side === side && r.kind !== 'breakeven')
        .map((r) => r.source ?? 'premium'),
    );
    if (seen.size > 1) return { ok: false, side, reason: 'mixed_sources' };
    const [only] = [...seen];
    if (only) out[side] = only;
  }
  return { ok: true, sources: out };
}

export type OptionRuleListVerdict =
  | ({
      ok: true;
      sources: { tp: OptionTriggerPriceSource; sl: OptionTriggerPriceSource };
    } & RulesStrategyShape)
  | {
      ok: false;
      side: PerpRuleSide;
      reason: OptionRulesLowerReason | 'mixed_sources';
    };

/**
 * An option rule list's verdict and shape, judged **one side at a time**
 * with that side's source: the take-profit side first (sources, then shape),
 * then the stop side, whose verdict also carries breakeven — its
 * precondition (the stop side is on the premium axis) is a stop-side fact. The first failing side is named, so the forms can prefix
 * the reason with it.
 *
 * `sourceOf` gives a rule's source (stored lists: its own `source`; the
 * template form: the strategy's one source).
 */
export function optionRuleListVerdict(
  rules: readonly OptionTpslRule[],
  sourceOf: (rule: OptionTpslRule) => OptionTriggerPriceSource = (r) =>
    r.source ?? 'premium',
): OptionRuleListVerdict {
  const out: {
    tp: RulesSideShape;
    sl: RulesSideShape;
    breakeven: boolean;
    sources: { tp: OptionTriggerPriceSource; sl: OptionTriggerPriceSource };
  } = {
    tp: { mode: 'none' },
    sl: { mode: 'none' },
    breakeven: false,
    sources: { tp: 'premium', sl: 'premium' },
  };
  for (const side of ['tp', 'sl'] as const) {
    const mine = rules.filter((r) => r.side === side);
    if (!mine.length) continue;
    const sources = new Set(
      mine.filter((r) => r.kind !== 'breakeven').map(sourceOf),
    );
    if (sources.size > 1) return { ok: false, side, reason: 'mixed_sources' };
    // A side left with breakeven only has no source: its backstop is on the
    // premium axis (#1645), so the default passes the premium check below
    const [source = 'premium'] = [...sources];
    const shaped = rulesSideShape(mine, side, 'option');
    if (!shaped.ok) return { ok: false, side, reason: shaped.reason };
    out[side] = shaped.shape;
    out.sources[side] = source;
    if (side === 'sl') {
      const breakeven = mine.some((r) => r.kind === 'breakeven');
      /**
       * Axis criterion (not price track): premium_last anchors on the
       * premium like premium, and the ratchet raising the stop to the anchor
       * holds for both (engine's isFillAxisSource)
       */
      if (breakeven && !isPremiumAxisSource(source))
        return { ok: false, side, reason: 'breakeven_requires_premium' };
      out.breakeven = breakeven;
    }
  }
  return { ok: true, ...out };
}
