import { z } from 'zod';
import { decimal } from './common';
import { PERP_RULES_DEFAULT_TRIGGER_SOURCE } from './tpsl-trigger-defaults';

/**
 * The **rule list** format for perp TP/SL strategies (internal design handoff
 * design_handoff_perp_tpsl_rules, option 2b). Coexists with the
 * `takeProfit / stopLoss` single-leg format in tpsl-template.ts:
 *
 *   Single-leg format: one strategy = one TP + one SL, with the shape
 *                      (single stage / staged / trailing) bound to the leg
 *   Rule list:         one strategy = any number of rules, each rule having
 *                      its own shape
 *
 * So combos like "staged TP + one trailing TP as backstop", which users set
 * up by hand on the positions page, can finally be expressed in templates.
 * It also drops the "staged" concept: **staged = several fixed rules on the
 * same side**.
 *
 * Three kinds of rules:
 * · fixed     — close N% of the position when the price is hit (several =
 *               "staged")
 * · trailing  — after activation follows the best price, closes N% on
 *               retracement to the line
 * · breakeven — after the first TP fills, moves the SL line to the
 *               break-even price (entry adjusted for fees); closes nothing
 *               itself and takes no close ratio. `mode: 'ladder'` (#2232)
 *               keeps going: after TPk (k ≥ 2) fills, the SL moves to
 *               TP(k−1)'s trigger price
 *
 * The trigger price type is **strategy-level**, not one per rule: OKX staged
 * requires all stages to match (51080), and trailing only activates on last
 * price; per-rule types would draw self-contradictory TP lines.
 *
 * **No absolute prices appear in a strategy**: templates must apply to
 * different contracts. All numbers are decimal strings.
 *
 * Order entry points judge it with `perpRulesShape` (ROE / PnL-amount bases
 * are first converted at this order's sizing, `perpRulesAtSizing`); a shape
 * the verdict refuses rejects the whole order fail-closed
 * (`template_rules_unsupported`) rather than dropping rules.
 */

export const perpTriggerPriceType = z.enum(['last', 'mark', 'index']);
export type PerpTriggerPriceType = z.infer<typeof perpTriggerPriceType>;

/**
 * The trigger price types a perp rule list plans on (#1627, Discussion
 * #1625): fixed TP and fixed SL rules may sit on different tracks — TP on
 * last (a wick that touches the target should take profit), SL on mark (a
 * wick shouldn't stop the position out).
 *
 * - `tp` / `sl`: the side's **fixed** rules (single and staged stages);
 * - `strategy`: the strategy-level `triggerPriceType`, which trailing rules
 *   (whole-side or a staged tail) keep reading — "trailing logic unchanged"
 *   in the Discussion, and OKX trailing only activates on last anyway.
 */
export interface PerpRuleTriggerSources {
  strategy: PerpTriggerPriceType;
  tp: PerpTriggerPriceType;
  sl: PerpTriggerPriceType;
}

/**
 * **The one reader** of a rule list's trigger types: per-side field →
 * strategy-level `triggerPriceType` → `PERP_RULES_DEFAULT_TRIGGER_SOURCE`.
 * A row written before the per-side fields (both absent) plans every leg on
 * its `triggerPriceType`, exactly as before. Values off the enum (a DB value
 * the CHECK should have stopped) read as absent rather than leaking through.
 */
export function perpRuleTriggerSources(s: {
  triggerPriceType?: string | null | undefined;
  tpTriggerPriceType?: string | null | undefined;
  slTriggerPriceType?: string | null | undefined;
}): PerpRuleTriggerSources {
  const known = (v: string | null | undefined) => {
    const r = perpTriggerPriceType.safeParse(v);
    return r.success ? r.data : undefined;
  };
  const strategy =
    known(s.triggerPriceType) ?? PERP_RULES_DEFAULT_TRIGGER_SOURCE;
  return {
    strategy,
    tp: known(s.tpTriggerPriceType) ?? strategy,
    sl: known(s.slTriggerPriceType) ?? strategy,
  };
}

/**
 * Trigger condition basis: change (price %) / ROE (leveraged %) / PnL amount
 * (quote currency) / **price** (`value` is the absolute trigger price,
 * Issue #492).
 *
 * `price` is only for option in-place customization (attach / rebind /
 * one-off strategies): the planner writes that price into the conditional
 * order as is (`trigger.absolute`). Perp rule lists are **persisted** as
 * templates, and templates may not contain hardcoded price levels
 * (`checkPerpRules` rejects them).
 */
export const perpRuleBasis = z.enum(['change', 'roi', 'pnl', 'price']);
export type PerpRuleBasis = z.infer<typeof perpRuleBasis>;

export const perpRuleSide = z.enum(['tp', 'sl']);
export type PerpRuleSide = z.infer<typeof perpRuleSide>;

export const perpRuleExec = z.enum(['market', 'limit']);
export type PerpRuleExec = z.infer<typeof perpRuleExec>;

/**
 * Retracement basis: ratio (%) / spread (absolute price distance in quote
 * currency)
 */
export const perpCallbackMode = z.enum(['ratio', 'spread']);
export type PerpCallbackMode = z.infer<typeof perpCallbackMode>;

/**
 * Cap on rules per side: OKX's order carrier allows at most 10 staged TPs
 * (51079); the platform side uses the same cap
 */
export const PERP_RULES_MAX_PER_SIDE = 10;
/**
 * Valid range of ratio retracement (%): **open interval (0, 100), defined
 * only here across the repo** (#981). Retracement line = extreme × (1 ∓
 * retracement%): at ≥ 100, a leg whose favorable direction is up computes a
 * line ≤ 0 and never triggers — a dead protection sitting at "监控中"
 * (Monitoring) (audit A1); the lower bound is backstopped by tick
 * alignment. Absolute-distance retracement doesn't use this (absolute
 * price; for longs its upper bound is the reference price, see
 * `absDistanceWithinBound`).
 *
 * The rule list used to have its own 0.1%–30%, commented as "the
 * intersection of both exchanges' native trailing orders" (Bitget
 * trailing_stop measured rejecting 0.09 / 40) — but trailing rules in the
 * rule list always go to platform legs (a trailing side is never sent with
 * the main order), so that exchange bound never applied to them;
 * protection set / standalone trailing / web cards were always (0, 100).
 * The same user could place a 50% trailing SL on the positions page but got
 * rejected writing 50% in the strategy form. If rule-list trailing rules
 * ever go to the exchange-native carrier, add the exchange bound on that
 * carrier decision; don't change this.
 */
export function isValidCallbackPct(n: number): boolean {
  return Number.isFinite(n) && n > 0 && n < 100;
}
export const CALLBACK_PCT_MESSAGE = '回调幅度需大于 0 且小于 100%';

const positiveDecimal = decimal.refine((v) => Number(v) > 0, {
  message: '必须大于 0',
});
/**
 * Close ratio (%): (0, 100] per rule; no bounds on the same-side total (see
 * checkPerpRules)
 */
const ratioDecimal = decimal.refine((v) => Number(v) > 0 && Number(v) <= 100, {
  message: '平仓比例需在 0–100% 之间',
});
/**
 * Limit concession size (%): [0, 100), the same upper bound as the
 * single-leg format's limitOffset (=100 would push the order price to 0)
 */
const offsetDecimal = decimal.refine((v) => Number(v) >= 0 && Number(v) < 100, {
  message: '限价偏移需在 0% 与 100% 之间（不含 100）',
});

export const perpFixedRule = z.object({
  kind: z.literal('fixed'),
  side: perpRuleSide,
  basis: perpRuleBasis,
  /** Trigger size: % for change/roi, quote-currency amount for pnl */
  value: positiveDecimal,
  /** Close ratio % */
  ratio: ratioDecimal,
  exec: perpRuleExec,
  /**
   * Concession size % relative to the trigger price for limit execution
   * (empty = place at the trigger price); only allowed with exec=limit
   */
  offsetPct: offsetDecimal.optional(),
  /**
   * Plan this rule as a **stage** even when it is its side's only fixed rule
   * and closes 100% (#1491 phase ②). Without it such a rule plans as a single
   * leg (no `stageIndex`); the legacy single-leg format could also say
   * "staged with one 100% stage", which plans as stage 0 (platform carrier,
   * TP-only limit gate, staged reaping). Raising that legacy shape used to
   * drop the distinction (the "one_full_stage" lossy shape of
   * `planners/rules.test.ts`), so the raise (now only in the test kit,
   * `planners/legs-testkit.ts`) sets this flag and the side shape keeps the
   * stage (`rulesSideShape`). Forms never write it; on any other side shape
   * it changes nothing.
   */
  staged: z.literal(true).optional(),
});
export type PerpFixedRule = z.infer<typeof perpFixedRule>;

export const perpTrailingRule = z.object({
  kind: z.literal('trailing'),
  side: perpRuleSide,
  /**
   * Activation condition: tracking starts only once reached (always in the
   * favorable direction, regardless of TP/SL)
   */
  actBasis: perpRuleBasis,
  /**
   * Activation size. **Not used on the perp SL side** (Issue #698): a perp
   * trailing SL takes effect at entry and tracks from the entry price (the
   * planner writes "activation price = anchor + hard stop line = anchor ×
   * (1 ∓ retracement)", see trailingSpec in planRulesToSpecs).
   * Previously the SL side also needed a favorable activation size, and until
   * the price got there first there was **no SL at all** — the opposite of a
   * conventional trailing stop, while users thought they were protected.
   * Hence optional: required on the TP side (checkPerpRules); values left in
   * existing SL-side templates are ignored on read (executed by the new
   * semantics, the user's decision), and the form no longer writes them on
   * save. Options have done the same since Issue #734 (the planner
   * planRulesToSpecs doesn't read activation size for SL legs; the
   * single-leg format's value may be absent for trailing SL).
   */
  act: positiveDecimal.optional(),
  cbMode: perpCallbackMode,
  /** Retracement size: % for ratio, quote-currency distance for spread */
  cb: positiveDecimal,
  ratio: ratioDecimal,
});
export type PerpTrailingRule = z.infer<typeof perpTrailingRule>;

/**
 * How far the breakeven rule moves the stop (#2232, Discussion #2231):
 * - `entry` — once, to breakeven, after the first TP fills (the original
 *   rule, and what a stored rule without `mode` means);
 * - `ladder` — TP1 fills → breakeven, as `entry`; TPk (k ≥ 2) fills → the
 *   trigger price of TP(k−1), a couple of ticks toward the entry
 *   (`LADDER_BUFFER_TICKS`). Rungs are ordered by distance from the entry,
 *   nearest = TP1. Perps only, and only for shapes where it differs from
 *   `entry` (`ladderBlocker`).
 */
export const breakevenMode = z.enum(['entry', 'ladder']);
export type BreakevenMode = z.infer<typeof breakevenMode>;

/** Breakeven can only be on the SL side: it moves the SL line */
export const perpBreakevenRule = z.object({
  kind: z.literal('breakeven'),
  side: z.literal('sl'),
  /**
   * Optional: rules stored before #2232 have none and mean `entry`. Writers
   * omit it for `entry` too, so an untouched strategy's jsonb stays byte
   * for byte what it was (template propagation compares shapes).
   */
  mode: breakevenMode.optional(),
});
export type PerpBreakevenRule = z.infer<typeof perpBreakevenRule>;

export const perpTpslRule = z.discriminatedUnion('kind', [
  perpFixedRule,
  perpTrailingRule,
  perpBreakevenRule,
]);
export type PerpTpslRule = z.infer<typeof perpTpslRule>;

/**
 * Rule list: both sides mixed in one array (carrier decisions and breakeven
 * preconditions need to see everything at once)
 */
export const perpTpslRules = z
  .array(perpTpslRule)
  .min(1, '至少添加一条止盈或止损规则')
  .max(PERP_RULES_MAX_PER_SIDE * 2, '规则条数超过上限');
