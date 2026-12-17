import { absDistanceWithinBound } from '../abs-distance-bound';
import { withBreakevenBackstop } from '../breakeven-backstop';
import type {
  ConditionalExecution,
  ConditionalSpec,
  ConditionalTrigger,
} from '../conditional-order';
import { formatGridDecimal } from '../decimal-format';
import {
  isPremiumAxisSource,
  type OptionTriggerPriceSource,
} from '../option-source';
import { alignTriggerAwayFromAnchor, perpLegUp } from '../perp-leg-math';
import {
  isValidCallbackPct,
  type PerpFixedRule,
  type PerpRuleSide,
  type PerpRuleTriggerSources,
  type PerpTpslRule,
  type PerpTrailingRule,
  type PerpTriggerPriceType,
  perpRuleTriggerSources,
} from '../rules-schema';
import {
  type OptionRulesLowerReason,
  type PerpRulesLowerReason,
  type PerpRulesSizing,
  perpRulesShape,
  type RulesSideShape,
  rulesStrategyShape,
} from '../rules-shape';
import {
  isRetiredSingleLegStrategy,
  isValidLimitOffset,
  warnRetiredStrategy,
} from '../tpsl-template';
import { optionAxisFavorableUp } from '../trailing-line';
import type { OptionRefSource } from './option';
import { decStr } from './shared';

// ---------- Rule list → conditional order specs, one planner ----------
// (#1491, review item C4)

/**
 * The single `rules → specs` planner. It reads the **rule list** directly
 * and is parameterized by the **price axis** the triggers live on, instead
 * of first lowering the list into the single-leg format and handing that to
 * one of two product planners (`lowerPerpRules` → `planPerpDeferredLegSpecs`,
 * `lowerOptionRules` → `planDeferredLegSpecs`; both deleted in phase ④).
 *
 * Why: two formats meant ~1,400 lines of translation (lower / raise, nine
 * `LowerSideOpts` switches, five declarations of the leaf leg), and most of
 * the capability gaps between perps and options were really "the single-leg
 * format can't say it". The plan (issue #1491) was:
 *   ① this planner + dual read (rules → here, legacy single-leg → old path);
 *   ② writes switch to rules (options too);
 *   ③ one-off backfill of templates / `orders.tpsl` snapshots;
 *   ④ retire the single-leg format and delete the two single-leg planners.
 * Phase ④ retired the format for storage and planning; #1619 moved the
 * last readers (the native carrier, the carrier decisions, panels,
 * propagation's shape check, web) onto the rule list and deleted the
 * lowering / raising views. The verdict and the side shapes this planner
 * reads live in `rules-shape.ts`, shared with those readers.
 *
 * **Contract**: phases ①–③ proved that for every rule list the output
 * deep-equals what the old two-step path produced — same verdict when the
 * shape can't be planned (the lowering reason codes), same specs, same
 * `skipped` entries, same order — on randomized lists over both products,
 * every axis and every rule shape. With the old path deleted,
 * `planners/rules.test.ts` pins that shared output as digests over the same
 * domain; a change to it is a deliberate re-pin, not an accident.
 *
 * The product differences that used to be nine switches are now read off
 * the axis (see `rulesSideShape` in rules-shape.ts): options can't mix fixed + trailing on the stop
 * side, can't close part of the position with a single trailing rule, can't
 * use an absolute-distance callback, and reject two same-basis stages at one
 * trigger point; perps allow all four and check duplicates on the original
 * basis instead (`perpRulesDuplicateTrigger`, before ROE / PnL conversion).
 */

export type TpslLegName = 'takeProfit' | 'stopLoss';

/**
 * Perp axis: the contract price (last / mark / index). Direction follows the
 * position side; prices land on the tick grid, rounded away from the anchor.
 */
export interface PerpPriceAxis {
  market: 'perp';
  /** Opening side (buy = long) */
  side: 'buy' | 'sell';
  /**
   * Conversion anchor (contract price): attached = best estimate of the
   * fill price, attach-after = lot cost
   */
  anchorPrice: string;
  /** Minimum price increment; omitted / 0 = no grid alignment */
  tickSize?: number | undefined;
  /**
   * Trigger price type: one for every leg (the strategy-level type), or per
   * side for fixed rules (`perpRuleTriggerSources`, #1627); omitted = the
   * rule-list default (`PERP_RULES_DEFAULT_TRIGGER_SOURCE`)
   */
  source?: PerpTriggerPriceType | PerpRuleTriggerSources | undefined;
}

/**
 * Option axis. Either the **premium axis** (`premium` / `premium_last`,
 * anchored on this order's premium and always "up = favorable") or a
 * **cross-contract axis** (`underlying` / `spot` / `perp` / `perp_mark`,
 * anchored on that source's reference price, favorable direction following
 * call / put).
 *
 * `source` may differ per side: in-place custom rules carry a source per rule
 * and web judges each side with its own source (#267), so one
 * strategy can hold a premium TP and an underlying SL. Breakeven is judged
 * with the stop side's source.
 */
export interface OptionPriceAxis {
  market: 'option';
  optionType: 'call' | 'put';
  source:
    | OptionTriggerPriceSource
    | { tp: OptionTriggerPriceSource; sl: OptionTriggerPriceSource };
  /** Anchor premium (opening order price / average fill price) */
  anchorPremium: string;
  /** Creation-time reference prices for the cross-contract sources */
  refPrices: Partial<Record<OptionRefSource, string>>;
  /**
   * Live premium per premium-axis source, for legs that go active the moment
   * they're stored (see `DeferredPlanInput.currentPremium`)
   */
  currentPremium?: Partial<Record<'premium' | 'premium_last', string>>;
}

export type RulesPriceAxis = PerpPriceAxis | OptionPriceAxis;

/** Perp-only planning context: sizing and the quantity basis of the legs */
export interface PerpRulesPlanCtx {
  /**
   * This order's parameters for ROE (leverage) / PnL-amount (notional)
   * bases; missing when needed → `sizing_required`
   */
  sizing?: PerpRulesSizing;
  baseQty?: string;
  baseManualClosed?: string;
  baseLotId?: string;
  marginMode?: 'cross' | 'isolated';
}

/** Option-only planning context */
export interface OptionRulesPlanCtx {
  /**
   * Which legs to plan (the option attach path plans only the legs the
   * exchange couldn't carry). Omitted = every side that has rules. A listed
   * side with no rules is reported as `rule_missing`, as before.
   */
  legs?: readonly TpslLegName[];
}

export interface RulesPlanSkip {
  leg: TpslLegName;
  reason: string;
}

export type RulesPlanOutcome<R extends string, Extra = unknown> =
  | ({
      ok: true;
      specs: ConditionalSpec[];
      skipped: RulesPlanSkip[];
    } & Extra)
  | { ok: false; reason: R };

/**
 * Perps also return the strategy-level trigger type the legs were planned on
 * (default applied): the native carrier and previews need it
 */
export type PerpRulesPlanOutcome = RulesPlanOutcome<
  PerpRulesLowerReason,
  { triggerSource: PerpTriggerPriceType }
>;
export type OptionRulesPlanOutcome = RulesPlanOutcome<OptionRulesLowerReason>;

export function planRulesToSpecs(
  rules: readonly PerpTpslRule[],
  axis: PerpPriceAxis,
  ctx?: PerpRulesPlanCtx,
): PerpRulesPlanOutcome;
export function planRulesToSpecs(
  rules: readonly PerpTpslRule[],
  axis: OptionPriceAxis,
  ctx?: OptionRulesPlanCtx,
): OptionRulesPlanOutcome;
export function planRulesToSpecs(
  rules: readonly PerpTpslRule[],
  axis: RulesPriceAxis,
  ctx: PerpRulesPlanCtx | OptionRulesPlanCtx = {},
): PerpRulesPlanOutcome | OptionRulesPlanOutcome {
  return axis.market === 'perp'
    ? planPerp(rules, axis, ctx as PerpRulesPlanCtx)
    : planOption(rules, axis, ctx as OptionRulesPlanCtx);
}

/** A fixed rule's limit execution, or market (out-of-range offsets dropped, audit L18) */
function fixedExecution(r: PerpFixedRule): ConditionalExecution {
  return r.exec === 'limit'
    ? {
        type: 'limit',
        ...(r.offsetPct !== undefined && isValidLimitOffset(r.offsetPct)
          ? { limitOffsetPct: r.offsetPct }
          : {}),
      }
    : { type: 'market' };
}

/**
 * Activation size a trailing rule contributes: TP-side only; a stop tracks
 * from entry and reads none (an empty / missing one fails closed as
 * `trailing_params_missing` on the TP side)
 */
function activationPctOf(t: PerpTrailingRule, fromEntry: boolean): number {
  return fromEntry || t.act === undefined ? 0 : Number(t.act);
}

const sideOf = (leg: TpslLegName): PerpRuleSide =>
  leg === 'takeProfit' ? 'tp' : 'sl';

// ---------- Perp ----------

function planPerp(
  rules: readonly PerpTpslRule[],
  axis: PerpPriceAxis,
  ctx: PerpRulesPlanCtx,
): PerpRulesPlanOutcome {
  // The verdict and the shape at this order's sizing (ROE / PnL converted)
  const shaped = perpRulesShape(rules, ctx.sizing);
  if (!shaped.ok) return shaped;
  const sources: PerpRuleTriggerSources =
    typeof axis.source === 'object'
      ? axis.source
      : perpRuleTriggerSources({ triggerPriceType: axis.source });
  // Trailing legs (whole-side or a staged tail) stay on the strategy-level
  // type; fixed legs take their side's (#1627)
  const source = sources.strategy;
  const shapes: Record<TpslLegName, RulesSideShape> = {
    takeProfit: shaped.tp,
    stopLoss: shaped.sl,
  };
  const specs: ConditionalSpec[] = [];
  const skipped: RulesPlanSkip[] = [];
  const done = (out: ConditionalSpec[]) => ({
    ok: true as const,
    specs: out,
    skipped,
    triggerSource: source,
  });

  const anchor = Number(axis.anchorPrice);
  if (!(anchor > 0)) {
    for (const leg of ['takeProfit', 'stopLoss'] as const) {
      if (shapes[leg].mode !== 'none')
        skipped.push({ leg, reason: 'no_anchor' });
    }
    return done(specs);
  }
  const tick = axis.tickSize ?? 0;
  const favorUp = axis.side === 'buy';
  const common = {
    anchorPremium: axis.anchorPrice,
    positionSide: favorUp ? ('long' as const) : ('short' as const),
    ...(ctx.baseQty !== undefined ? { baseQty: ctx.baseQty } : {}),
    ...(ctx.baseManualClosed !== undefined
      ? { baseManualClosed: ctx.baseManualClosed }
      : {}),
    ...(ctx.baseLotId !== undefined ? { baseLotId: ctx.baseLotId } : {}),
    ...(ctx.marginMode !== undefined ? { marginMode: ctx.marginMode } : {}),
  };

  /**
   * One trailing leg (a whole-side trailing rule or the tail after fixed
   * stages). Activation always sits on the favorable side; a stop tracks
   * from entry: activation = anchor, hard stop = anchor ∓ callback, aligned
   * away from the anchor on the adverse side. Same math as the old perp
   * planner's `trailingSpec`.
   */
  const trailingSpec = (args: {
    kind: 'tp' | 'sl';
    rule: PerpTrailingRule;
    ratioPct: string;
    stageIndex?: number;
    breakevenFlag: { breakevenAfterTp?: boolean; breakevenMode?: 'ladder' };
  }): { ok: true; spec: ConditionalSpec } | { ok: false; reason: string } => {
    const fromEntry = args.kind === 'sl';
    const activationPct = activationPctOf(args.rule, fromEntry);
    const abs = args.rule.cbMode === 'spread' ? args.rule.cb : undefined;
    const callback = args.rule.cbMode === 'spread' ? undefined : args.rule.cb;
    if (!fromEntry && !(activationPct > 0))
      return { ok: false, reason: 'trailing_params_missing' };
    const activation = fromEntry
      ? anchor
      : alignTriggerAwayFromAnchor(
          anchor * (1 + (favorUp ? 1 : -1) * (activationPct / 100)),
          anchor,
          favorUp,
          tick,
        );
    if (activation === undefined)
      return { ok: false, reason: 'activation_beyond_zero' };
    // A distance at or past the activation price puts a long's line ≤ 0:
    // a dead leg (#928, shared bound with amend and web)
    if (
      abs !== undefined &&
      !absDistanceWithinBound({
        distance: Number(abs),
        reference: activation,
        lineBelow: favorUp,
      })
    )
      return { ok: false, reason: 'callback_beyond_zero' };
    let hardStop: number | undefined;
    if (fromEntry) {
      const cb = Number(abs ?? callback);
      if (abs !== undefined ? !(cb > 0) : !isValidCallbackPct(cb))
        return { ok: false, reason: 'trailing_params_missing' };
      const distance = abs !== undefined ? cb : anchor * (cb / 100);
      hardStop = alignTriggerAwayFromAnchor(
        anchor + (favorUp ? -1 : 1) * distance,
        anchor,
        !favorUp,
        tick,
      );
      if (hardStop === undefined)
        return { ok: false, reason: 'hard_stop_beyond_zero' };
    }
    return {
      ok: true,
      spec: {
        kind: args.kind,
        trigger: {
          source,
          direction: favorUp ? 'risesTo' : 'fallsTo',
          // The activation price lives only in trailing.activationPrice (#1487)
          refPrice: decStr(anchor),
        },
        execution: { type: 'market' },
        ratioPct: args.ratioPct,
        ...(args.stageIndex !== undefined
          ? { stageIndex: args.stageIndex }
          : {}),
        trailing: {
          activationPrice: formatGridDecimal(activation, tick),
          ...(abs !== undefined
            ? { callbackAbs: abs }
            : { callbackPct: callback }),
          ...(hardStop !== undefined
            ? { hardStopPrice: formatGridDecimal(hardStop, tick) }
            : {}),
        },
        ...common,
        ...args.breakevenFlag,
      },
    };
  };

  /**
   * Fixed trigger price: change % off the anchor, aligned away from it.
   * Price-basis rules have no size here (perp templates reject them, #492)
   * and fail as an invalid value
   */
  const fixedPct = (r: PerpFixedRule) =>
    r.basis === 'price' ? Number.NaN : Number(r.value);

  // Stop before take-profit (the old planner's order, kept for equality)
  for (const leg of ['stopLoss', 'takeProfit'] as const) {
    const shape = shapes[leg];
    if (shape.mode === 'none') continue;
    const kind = sideOf(leg);
    const breakevenFlag: {
      breakevenAfterTp?: boolean;
      breakevenMode?: 'ladder';
    } =
      kind === 'sl' && shaped.breakeven && shaped.tp.mode !== 'none'
        ? {
            breakevenAfterTp: true,
            // #2232: the ladder rides on the same stops
            ...(shaped.breakevenLadder ? { breakevenMode: 'ladder' } : {}),
          }
        : {};
    const up = perpLegUp(leg, axis.side);
    const direction: ConditionalTrigger['direction'] = up
      ? 'risesTo'
      : 'fallsTo';

    if (shape.mode === 'staged') {
      let produced = 0;
      // Per-stage failures are each recorded (callers reject the whole order
      // on any skip), deduped by reason
      const skip = (reason: string) => {
        if (!skipped.some((s) => s.leg === leg && s.reason === reason))
          skipped.push({ leg, reason });
      };
      for (const [i, stage] of shape.stages.entries()) {
        // The reason names the stage as entered (#1551); stageIndex stays
        // the distance order the legs execute in
        const n = shape.inputIndex[i] ?? i;
        const pct = fixedPct(stage);
        if (!(pct > 0)) {
          skip(`stage_${n}_invalid`);
          continue;
        }
        if (kind === 'sl' && pct >= 100) {
          skip('sl_beyond_max_loss');
          continue;
        }
        const raw = anchor * (1 + (up ? pct : -pct) / 100);
        const price = alignTriggerAwayFromAnchor(raw, anchor, up, tick);
        if (price === undefined) {
          skip(`stage_${n}_beyond_zero`);
          continue;
        }
        produced += 1;
        specs.push({
          kind,
          trigger: {
            source: sources[kind],
            direction,
            price: formatGridDecimal(price, tick),
            refPrice: decStr(anchor),
          },
          // Limit only on TP stages; the shape already refuses limit stops
          execution: kind === 'tp' ? fixedExecution(stage) : { type: 'market' },
          ratioPct: stage.ratio,
          stageIndex: i,
          ...common,
          ...breakevenFlag,
        });
      }
      if (shape.tail) {
        const r = trailingSpec({
          kind,
          rule: shape.tail,
          ratioPct: shape.tail.ratio,
          stageIndex: shape.stages.length,
          breakevenFlag,
        });
        if (r.ok) {
          produced += 1;
          specs.push(r.spec);
        } else skip(r.reason);
      }
      if (!produced && !skipped.some((s) => s.leg === leg))
        skipped.push({ leg, reason: 'template_invalid' });
      continue;
    }

    if (shape.mode === 'trailing') {
      const r = trailingSpec({
        kind,
        rule: shape.rule,
        ratioPct: shape.partial ? shape.rule.ratio : '100',
        // A partial single trailing leg is stage 0 so the executor caps it at
        // the group's remainder (#695 / #929)
        ...(shape.partial ? { stageIndex: 0 } : {}),
        breakevenFlag,
      });
      if (r.ok) specs.push(r.spec);
      else skipped.push({ leg, reason: r.reason });
      continue;
    }

    const pct = fixedPct(shape.rule);
    if (!(pct > 0)) {
      skipped.push({ leg, reason: 'invalid_trigger_value' });
      continue;
    }
    if (kind === 'sl' && pct >= 100) {
      skipped.push({ leg, reason: 'sl_beyond_max_loss' });
      continue;
    }
    const raw = anchor * (1 + (up ? pct : -pct) / 100);
    const price = alignTriggerAwayFromAnchor(raw, anchor, up, tick);
    if (price === undefined) {
      skipped.push({ leg, reason: 'trigger_beyond_zero' });
      continue;
    }
    specs.push({
      kind,
      trigger: {
        source: sources[kind],
        direction,
        price: formatGridDecimal(price, tick),
        refPrice: decStr(anchor),
      },
      execution: fixedExecution(shape.rule),
      ratioPct: '100',
      ...common,
      ...breakevenFlag,
    });
  }
  // Breakeven backstop (#1488): with breakeven on and the stops covering
  // < 100%, one more stop leg covers the rest once the first TP fills. With
  // no stop rule (#1645) it's the whole breakeven stop, on the stop side's
  // trigger type. Stop rules that planned no leg here (skipped, or left to
  // another carrier) aren't "no stop": the backstop still copies a planned
  // stop then, as before
  return done(
    withBreakevenBackstop(specs, {
      breakeven:
        shaped.breakeven &&
        shaped.tp.mode !== 'none' &&
        shaped.sl.mode === 'none',
      ...(shaped.breakevenLadder ? { ladder: true } : {}),
      source: sources.sl,
    }),
  );
}

// ---------- Options ----------

function planOption(
  rules: readonly PerpTpslRule[],
  axis: OptionPriceAxis,
  ctx: OptionRulesPlanCtx,
): OptionRulesPlanOutcome {
  const sourceOf = (side: PerpRuleSide): OptionTriggerPriceSource =>
    typeof axis.source === 'string' ? axis.source : axis.source[side];
  const shaped = rulesStrategyShape(rules, 'option');
  if (!shaped.ok) return shaped;
  // The ratchet raises the stop line to the anchor premium: only meaningful
  // when the stop is on the premium axis (axis criterion, premium_last too)
  if (shaped.breakeven && !isPremiumAxisSource(sourceOf('sl')))
    return { ok: false, reason: 'breakeven_requires_premium' };
  const shapes: Record<TpslLegName, RulesSideShape> = {
    takeProfit: shaped.tp,
    stopLoss: shaped.sl,
  };
  const wanted = new Set<TpslLegName>(
    ctx.legs ??
      (['takeProfit', 'stopLoss'] as const).filter(
        (l) => shapes[l].mode !== 'none',
      ),
  );
  const specs: ConditionalSpec[] = [];
  const skipped: RulesPlanSkip[] = [];

  for (const leg of ['takeProfit', 'stopLoss'] as const) {
    if (!wanted.has(leg)) continue;
    const shape = shapes[leg];
    if (shape.mode === 'none') {
      skipped.push({ leg, reason: 'rule_missing' });
      continue;
    }
    const kind = sideOf(leg);
    const source = sourceOf(kind);
    // `perp_mark` = engine's perp source read on the mark basis (#260)
    const triggerSource = source === 'perp_mark' ? 'perp' : source;
    const basis = source === 'perp_mark' ? ({ basis: 'mark' } as const) : {};
    const premiumAxis = isPremiumAxisSource(source);
    const favorSign = optionAxisFavorableUp(source, axis.optionType) ? 1 : -1;
    const legSign = kind === 'tp' ? favorSign : -favorSign;
    const direction: ConditionalTrigger['direction'] =
      legSign > 0 ? 'risesTo' : 'fallsTo';
    const ref = premiumAxis ? axis.anchorPremium : axis.refPrices[source];
    if (!ref || !(Number(ref) > 0)) {
      skipped.push({ leg, reason: `no_ref_price:${source}` });
      continue;
    }
    const refNum = Number(ref);
    const breakevenFlag =
      kind === 'sl' && shaped.breakeven && shaped.tp.mode !== 'none'
        ? { breakevenAfterTp: true }
        : {};
    // Absolute prices are checked against the live premium when given (a
    // profit-locking stop above entry is legitimate on a running position)
    const liveNum = premiumAxis
      ? Number(
          axis.currentPremium?.[source as 'premium' | 'premium_last'] ??
            Number.NaN,
        )
      : Number.NaN;
    const sideRef = liveNum > 0 ? liveNum : refNum;
    const absoluteOf = (raw: string): number | undefined => {
      const price = Number(raw);
      if (!(price > 0)) return undefined;
      const onRightSide = legSign > 0 ? price > sideRef : price < sideRef;
      return onRightSide ? price : undefined;
    };

    if (shape.mode === 'staged') {
      // Fold every stage into an absolute price, then number them by
      // distance from the anchor (price stages have no size to sort by)
      const resolved: {
        i: number;
        stage: PerpFixedRule;
        price: number;
        absolute: boolean;
      }[] = [];
      shape.stages.forEach((stage, i) => {
        // The reason names the stage as entered (#1551)
        const n = shape.inputIndex[i] ?? i;
        if (stage.basis === 'price') {
          const price = absoluteOf(stage.value);
          if (price === undefined)
            skipped.push({ leg, reason: `stage_${n}_price_crossed` });
          else resolved.push({ i, stage, price, absolute: true });
          return;
        }
        const price = refNum * (1 + (legSign * Number(stage.value)) / 100);
        if (!(price > 0))
          skipped.push({ leg, reason: `stage_${n}_beyond_zero` });
        else resolved.push({ i, stage, price, absolute: false });
      });
      resolved.sort(
        (a, b) =>
          Math.abs(a.price - refNum) - Math.abs(b.price - refNum) || a.i - b.i,
      );
      const legSpecsFrom = specs.length;
      resolved.forEach((r, stageIndex) => {
        specs.push({
          kind,
          trigger: {
            source: triggerSource,
            ...basis,
            direction,
            price: decStr(r.price),
            refPrice: decStr(refNum),
            ...(r.absolute ? { absolute: true } : {}),
          },
          execution:
            kind === 'tp' ? fixedExecution(r.stage) : { type: 'market' },
          ratioPct: r.stage.ratio,
          anchorPremium: axis.anchorPremium,
          stageIndex,
          ...breakevenFlag,
        });
      });
      // Trailing tail (#736): fails closed with the whole side (dropping just
      // the tail would leave the remainder without TP)
      const tail = shape.tail;
      if (tail) {
        const fromEntry = kind === 'sl';
        const act = activationPctOf(tail, fromEntry);
        const cb = Number(tail.cb);
        const activation = refNum * (1 + (favorSign * act) / 100);
        const bad =
          kind !== 'tp'
            ? 'not_take_profit'
            : !(act > 0) || !isValidCallbackPct(cb)
              ? 'params_missing'
              : !(activation > 0)
                ? 'activation_beyond_zero'
                : undefined;
        if (bad) {
          specs.splice(legSpecsFrom);
          skipped.push({ leg, reason: `trailing_tail_${bad}` });
          continue;
        }
        specs.push({
          kind,
          trigger: {
            source: triggerSource,
            ...basis,
            direction: favorSign > 0 ? 'risesTo' : 'fallsTo',
            refPrice: decStr(refNum),
          },
          execution: { type: 'market' },
          ratioPct: tail.ratio,
          trailing: {
            activationPrice: decStr(activation),
            callbackPct: tail.cb,
          },
          anchorPremium: axis.anchorPremium,
          stageIndex: resolved.length,
          ...breakevenFlag,
        });
      }
      continue;
    }

    if (shape.mode === 'trailing') {
      // Stop legs track from entry (#734): activation = anchor, hard stop on
      // the adverse side; take-profits activate on a favorable move first
      const fromEntry = kind === 'sl';
      const activationPct = activationPctOf(shape.rule, fromEntry);
      const callback = shape.rule.cb;
      if (!fromEntry && !(activationPct > 0)) {
        skipped.push({ leg, reason: 'trailing_params_missing' });
        continue;
      }
      const activation = fromEntry
        ? refNum
        : refNum * (1 + (favorSign * activationPct) / 100);
      if (!(activation > 0)) {
        skipped.push({ leg, reason: 'activation_beyond_zero' });
        continue;
      }
      let hardStop: number | undefined;
      if (fromEntry) {
        const cb = Number(callback);
        if (!isValidCallbackPct(cb)) {
          skipped.push({ leg, reason: 'trailing_params_missing' });
          continue;
        }
        hardStop = refNum * (1 - (favorSign * cb) / 100);
        if (!(hardStop > 0)) {
          skipped.push({ leg, reason: 'hard_stop_beyond_zero' });
          continue;
        }
      }
      specs.push({
        kind,
        trigger: {
          source: triggerSource,
          ...basis,
          direction: favorSign > 0 ? 'risesTo' : 'fallsTo',
          refPrice: decStr(refNum),
        },
        execution: { type: 'market' },
        ratioPct: '100',
        trailing: {
          activationPrice: decStr(activation),
          callbackPct: callback,
          ...(hardStop !== undefined
            ? { hardStopPrice: decStr(hardStop) }
            : {}),
        },
        anchorPremium: axis.anchorPremium,
        ...breakevenFlag,
      });
      continue;
    }

    const rule = shape.rule;
    let price: number;
    const absoluteTrigger = rule.basis === 'price';
    if (absoluteTrigger) {
      const abs = absoluteOf(rule.value);
      if (abs === undefined) {
        skipped.push({ leg, reason: 'trigger_price_crossed' });
        continue;
      }
      price = abs;
    } else {
      const pct = Number(rule.value);
      if (!(pct > 0)) {
        skipped.push({ leg, reason: 'invalid_trigger_value' });
        continue;
      }
      // Premium −100% = zero = the buyer's maximum loss, nothing to place
      if (kind === 'sl' && premiumAxis && pct >= 100) {
        skipped.push({ leg, reason: 'sl_beyond_max_loss' });
        continue;
      }
      price = refNum * (1 + (legSign * pct) / 100);
      if (!(price > 0)) {
        skipped.push({ leg, reason: 'trigger_beyond_zero' });
        continue;
      }
    }
    specs.push({
      kind,
      trigger: {
        source: triggerSource,
        ...basis,
        direction,
        price: decStr(price),
        refPrice: decStr(refNum),
        ...(absoluteTrigger ? { absolute: true } : {}),
      },
      execution: fixedExecution(rule),
      ratioPct: '100',
      anchorPremium: axis.anchorPremium,
      ...breakevenFlag,
    });
  }
  return {
    ok: true,
    // Breakeven backstop (#1488), same rule as perps; with no stop rule
    // (#1645) on the stop side's source — on the premium axis whenever
    // breakeven is on (checked above), so never `perp_mark` here. Stop rules
    // that planned no leg aren't "no stop rule" (see planPerp)
    specs: withBreakevenBackstop(specs, {
      breakeven:
        shaped.breakeven &&
        shaped.tp.mode !== 'none' &&
        shaped.sl.mode === 'none',
      ...(isPremiumAxisSource(sourceOf('sl'))
        ? { source: sourceOf('sl') as 'premium' | 'premium_last' }
        : {}),
    }),
    skipped,
  };
}

// ---------- Stored perp strategy → specs ----------

/**
 * A perp strategy as stored on a template row: the rule list with its
 * strategy-level trigger type. The single-leg fields only appear on rows
 * that predate the #1491 phase ③ backfill and are never planned.
 */
export interface StoredPerpStrategy {
  rules?: readonly PerpTpslRule[] | null | undefined;
  triggerPriceType?: string | null | undefined;
  /** Per-side types of the fixed rules (#1627); absent = `triggerPriceType` */
  tpTriggerPriceType?: string | null | undefined;
  slTriggerPriceType?: string | null | undefined;
  takeProfit?: unknown;
  stopLoss?: unknown;
  breakevenAfterTp?: boolean | null | undefined;
}

/**
 * Plans a stored perp strategy on the platform carrier: the rule list goes to
 * `planRulesToSpecs` on its own trigger type.
 *
 * A body without a rule list plans as an empty strategy (no specs, nothing
 * skipped — perps request no legs by name): the single-leg format was retired
 * in #1491 phase ④, and placing paths refuse such a template before they get
 * here (`resolvePerpTemplate`), so this only keeps a scan or a preview over
 * an old row from failing. A retired body is warned once when `ctx.ref`
 * names the row.
 */
export function planStoredPerpStrategy(
  strategy: StoredPerpStrategy,
  market: Omit<PerpPriceAxis, 'source'>,
  ctx: PerpRulesPlanCtx & { ref?: string | undefined } = {},
): PerpRulesPlanOutcome {
  const sources = perpRuleTriggerSources(strategy);
  const { ref, ...planCtx } = ctx;
  if (!strategy.rules) {
    if (ref && isRetiredSingleLegStrategy(strategy)) warnRetiredStrategy(ref);
    return {
      ok: true,
      specs: [],
      skipped: [],
      triggerSource: sources.strategy,
    };
  }
  return planRulesToSpecs(
    strategy.rules,
    { ...market, source: sources },
    planCtx,
  );
}
