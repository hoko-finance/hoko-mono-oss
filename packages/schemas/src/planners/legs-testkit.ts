import type { ConditionalSpec } from '../conditional-order';
import type { OptionTriggerPriceSource } from '../option-source';
import type {
  PerpFixedRule,
  PerpRuleBasis,
  PerpRuleSide,
  PerpTpslRule,
  PerpTriggerPriceType,
} from '../rules-schema';
import {
  type OptionRulesLowerReason,
  type OptionTpslRule,
  optionRuleListVerdict,
  optionRuleSideSources,
  type PerpRulesLowerReason,
  type PerpRulesSizing,
  perpRulesShape,
  type RulesSideShape,
} from '../rules-shape';
import type { TpslRule } from '../tpsl-template';
import {
  PERP_RULES_DEFAULT_TRIGGER_SOURCE,
  PERP_SINGLE_LEG_TRIGGER_SOURCE,
} from '../tpsl-trigger-defaults';
import type { DeferredPlanOutcome, OptionRefSource } from './option';
import { planRulesToSpecs, type TpslLegName } from './rules';

/**
 * **Test notation only — never import this from runtime code.**
 *
 * #1491 phase ④ deleted the two single-leg planners (`planDeferredLegSpecs`,
 * `planPerpDeferredLegSpecs`); `planRulesToSpecs` is the one planner. Many
 * suites state their cases in the single-leg shape ("a staged TP at 30/60%,
 * a market SL at 10%"), which is still the compact way to write them and
 * how the cases were first written. These two helpers take that notation,
 * raise it into the rule list (`raiseLegsToRules` below) and plan it with
 * `planRulesToSpecs` — so every assertion runs against the planner the
 * product uses, not a retired one.
 *
 * The raise lived in the package until #1619 removed its last runtime
 * reader (the strategy form's refill of single-leg templates); it is kept
 * here for this notation and for the smoke / diag scripts that seed
 * templates the same way (`apps/api/scripts/lib/rule-list-template.ts`).
 *
 * The raise is lossless on every shape a rule list can express (phase ①/②
 * proved the planned specs equal); a case written in a shape it can't
 * express (risk-reward / order triggers, legs with both a value and a price,
 * …) throws here instead of planning something else: such a strategy can no
 * longer be stored, so its test has nothing left to pin.
 */

type LegName = TpslLegName;

// ---------- Raising: single-leg notation → rule list ----------

/**
 * Inverse of the retired lowering, valid only on its image: single stage → one
 * fixed rule closing 100%, staged → N market fixed rules, trailing → one
 * trailing rule, breakevenAfterTp → one breakeven rule. So strategies within
 * this subset can be edited back and forth in the rule-list form without
 * losing information.
 *
 * What can't map back (each with a reason code): risk-reward triggers and
 * order triggers (the rule list has no such concepts), and different trigger
 * price sources on the two legs (one call takes one source).
 *
 * The option limit offset (limitOffset) is stored signed, but since H3 the
 * semantics are an **absolute-value concession size**, so abs is taken per H3
 * into offsetPct. Staged with a trailing tail (#736) raises back to "N fixed
 * + 1 trailing" (ratios as is); missing it, one edit would delete the tail.
 * Staged stages default to market, and TP stages may carry
 * `execution: 'limit'` + `limitOffset` (Issue #730): raised back as is to
 * limit fixed rules — missing it, one edit of an existing strategy would
 * quietly turn limit stages back into market.
 */
export type RaiseLegsReason = 'trigger_type_unsupported' | 'mixed_sources';
export interface RaisableLeg {
  triggerType: 'market_trigger' | 'order_trigger' | 'rr_ratio';
  triggerPriceSource?: OptionTriggerPriceSource | undefined;
  execution: 'market' | 'limit' | 'staged' | 'trailing';
  value?: string | undefined;
  /**
   * Absolute trigger price (mutually exclusive with value) → raised to a fixed
   * rule with basis='price'
   */
  triggerPrice?: string | undefined;
  limitOffset?: string | undefined;
  stages?:
    | {
        value?: string | undefined;
        triggerPrice?: string | undefined;
        ratio: string;
        execution?: 'limit' | undefined;
        limitOffset?: string | undefined;
      }[]
    | undefined;
  trailingOffset?: string | undefined;
  /** Trailing tail after staged (#736): raised back to one trailing rule */
  trailingTail?:
    | { value: string; trailingOffset: string; ratio: string }
    | undefined;
}

/**
 * Single stage / one stage → fixed rule basis and value: by price if a price
 * is present (basis='price'), else by size
 */
function raisedTrigger(leg: {
  value?: string | undefined;
  triggerPrice?: string | undefined;
}): { basis: PerpRuleBasis; value: string } {
  return leg.triggerPrice !== undefined
    ? { basis: 'price', value: leg.triggerPrice }
    : { basis: 'change', value: leg.value ?? '' };
}
export type RaiseLegsResult =
  | {
      ok: true;
      rules: PerpTpslRule[];
      /**
       * Trigger price source shared by both legs (options); undefined when
       * perp legs carry no source
       */
      triggerPriceSource: OptionTriggerPriceSource | undefined;
    }
  | { ok: false; reason: RaiseLegsReason };

export function raiseLegsToRules(input: {
  takeProfit?: RaisableLeg | null | undefined;
  stopLoss?: RaisableLeg | null | undefined;
  breakevenAfterTp: boolean;
}): RaiseLegsResult {
  const legs: [PerpRuleSide, RaisableLeg][] = [];
  if (input.takeProfit) legs.push(['tp', input.takeProfit]);
  if (input.stopLoss) legs.push(['sl', input.stopLoss]);

  const sources = new Set(
    legs.map(([, leg]) => leg.triggerPriceSource ?? undefined),
  );
  if (sources.size > 1) return { ok: false, reason: 'mixed_sources' };
  if (legs.some(([, leg]) => leg.triggerType !== 'market_trigger'))
    return { ok: false, reason: 'trigger_type_unsupported' };

  const rules: PerpTpslRule[] = [];
  for (const [side, leg] of legs) {
    if (leg.execution === 'staged') {
      // One stage closing 100% without a tail stays a stage (#1491 phase ②,
      // perpFixedRule.staged): as a plain fixed rule it would plan as a
      // single leg and lose `stageIndex: 0`
      const oneFullStage =
        leg.stages?.length === 1 &&
        !leg.trailingTail &&
        Number(leg.stages[0]?.ratio) === 100;
      for (const s of leg.stages ?? []) {
        const limit = s.execution === 'limit';
        rules.push({
          kind: 'fixed',
          side,
          ...raisedTrigger(s),
          ratio: s.ratio,
          exec: limit ? 'limit' : 'market',
          ...(limit && s.limitOffset !== undefined
            ? { offsetPct: String(Math.abs(Number(s.limitOffset))) }
            : {}),
          ...(oneFullStage ? { staged: true as const } : {}),
        });
      }
      if (leg.trailingTail) {
        rules.push({
          kind: 'trailing',
          side,
          actBasis: 'change',
          act: leg.trailingTail.value,
          cbMode: 'ratio',
          cb: leg.trailingTail.trailingOffset,
          ratio: leg.trailingTail.ratio,
        });
      }
    } else if (leg.execution === 'trailing') {
      rules.push({
        kind: 'trailing',
        side,
        actBasis: 'change',
        ...(leg.value !== undefined ? { act: leg.value } : {}),
        cbMode: 'ratio',
        cb: leg.trailingOffset ?? '',
        ratio: '100',
      });
    } else {
      const offset =
        leg.execution === 'limit' && leg.limitOffset !== undefined
          ? String(Math.abs(Number(leg.limitOffset)))
          : undefined;
      rules.push({
        kind: 'fixed',
        side,
        ...raisedTrigger(leg),
        ratio: '100',
        exec: leg.execution,
        ...(offset !== undefined ? { offsetPct: offset } : {}),
      });
    }
  }
  if (input.breakevenAfterTp) rules.push({ kind: 'breakeven', side: 'sl' });
  return {
    ok: true,
    rules,
    triggerPriceSource: [...sources][0] ?? undefined,
  };
}

/**
 * Shapes where "raise → planRulesToSpecs" would plan something other than
 * what the case says (the phase ① "raise lossiness" sweep): refused, so a
 * test can't pass by pinning a different strategy than it states
 */
function lossyShape(
  legs: {
    takeProfit?: RaisableLeg | null | undefined;
    stopLoss?: RaisableLeg | null | undefined;
  },
  market: 'option' | 'perp',
): string | undefined {
  for (const side of ['takeProfit', 'stopLoss'] as const) {
    const l = legs[side];
    if (!l) continue;
    if (l.triggerType !== 'market_trigger') return 'trigger_type';
    if (
      (l.value !== undefined && l.triggerPrice !== undefined) ||
      (l.execution === 'trailing' && l.triggerPrice !== undefined)
    )
      return 'dirty_value';
    if (l.execution === 'trailing' && !l.trailingOffset)
      return 'trailing_no_cb';
    if (l.execution !== 'staged') continue;
    const stages = l.stages ?? [];
    if (!stages.length) return 'empty_staged';
    if (side === 'stopLoss' && stages.some((s) => s.execution === 'limit'))
      return 'stop_limit_stage';
    // Perps take a stop tail (fixed + trailing stops lower to it, #993)
    if (market === 'option' && side === 'stopLoss' && l.trailingTail)
      return 'stop_tail';
    if (
      stages.some((s) => s.value !== undefined && s.triggerPrice !== undefined)
    )
      return 'dirty_value';
    // Stage order is not refused: the rule list keeps the input order and
    // the planner sorts by distance and names skipped stages as entered
    // (#1551), which is what such a case asserts
  }
  return undefined;
}

function raiseOrThrow(
  legs: {
    takeProfit?: RaisableLeg | null | undefined;
    stopLoss?: RaisableLeg | null | undefined;
    breakevenAfterTp: boolean;
  },
  market: 'option' | 'perp',
): PerpTpslRule[] {
  const loss = lossyShape(legs, market);
  if (loss) throw new Error(`legs not expressible as a rule list: ${loss}`);
  const raised = raiseLegsToRules(legs);
  if (!raised.ok)
    throw new Error(`legs not expressible as a rule list: ${raised.reason}`);
  return raised.rules;
}

/** The single-leg input of the retired option planner */
export interface OptionLegsPlanInput {
  rules: {
    takeProfit?: TpslRule | null;
    stopLoss?: TpslRule | null;
    breakevenAfterTp: boolean;
  };
  deferred: { leg: LegName }[];
  anchorPremium: string;
  optionType: 'call' | 'put';
  refPrices: Partial<Record<OptionRefSource, string>>;
  currentPremium?: Partial<Record<'premium' | 'premium_last', string>>;
}

/**
 * Option legs → rule list (per side, so each side keeps its own source;
 * breakeven travels with the stop side) → `planRulesToSpecs`
 */
export function planOptionLegs(
  input: OptionLegsPlanInput,
): DeferredPlanOutcome {
  const list: OptionTpslRule[] = [];
  for (const side of ['takeProfit', 'stopLoss'] as const) {
    const leg = input.rules[side];
    if (!leg) continue;
    const source: OptionTriggerPriceSource =
      leg.triggerPriceSource ?? 'premium';
    for (const r of raiseOrThrow(
      {
        [side]: leg as RaisableLeg,
        breakevenAfterTp: side === 'stopLoss' && input.rules.breakevenAfterTp,
      },
      'option',
    ))
      list.push(r.kind === 'breakeven' ? r : { ...r, source });
  }
  if (input.rules.breakevenAfterTp && !input.rules.stopLoss)
    list.push({ kind: 'breakeven', side: 'sl' });
  const sides = optionRuleSideSources(list);
  if (!sides.ok) throw new Error(`mixed sources on ${sides.side}`);
  const planned = planRulesToSpecs(
    list,
    {
      market: 'option',
      optionType: input.optionType,
      anchorPremium: input.anchorPremium,
      refPrices: input.refPrices,
      ...(input.currentPremium ? { currentPremium: input.currentPremium } : {}),
      source: sides.sources,
    },
    { legs: input.deferred.map((d) => d.leg) },
  );
  if (!planned.ok) throw new Error(`rule list rejected: ${planned.reason}`);
  return { specs: planned.specs, skipped: planned.skipped };
}

/**
 * A perp leg in single-leg notation, plus the extras the retired perp
 * lowering kept in memory only: a lone trailing rule's close ratio (#929),
 * an absolute-distance callback (#928) on the leg or its tail
 */
export type PerpLegNotation = Omit<TpslRule, 'trailingTail'> & {
  trailingRatio?: string;
  trailingCallbackAbs?: string;
  trailingTail?: {
    value: string;
    trailingOffset?: string;
    callbackAbs?: string;
    ratio: string;
  };
};

/** The single-leg input of the retired perp planner */
export interface PerpLegsPlanInput {
  rules: {
    takeProfit?: PerpLegNotation | null;
    stopLoss?: PerpLegNotation | null;
    breakevenAfterTp: boolean;
  };
  side: 'buy' | 'sell';
  anchorPrice: string;
  tickSize?: number;
  triggerSource?: 'last' | 'mark' | 'index';
  baseQty?: string;
  baseManualClosed?: string;
  baseLotId?: string;
  marginMode?: 'cross' | 'isolated';
}

/**
 * Perp legs → rule list → `planRulesToSpecs`. The perp lowering's in-memory
 * extras (`trailingRatio`, `trailingCallbackAbs`, a tail's `callbackAbs`) map
 * back to the trailing rule's ratio and spread callback.
 */
export function planPerpLegs(input: PerpLegsPlanInput): {
  specs: ConditionalSpec[];
  skipped: { leg: LegName; reason: string }[];
} {
  const rules: PerpTpslRule[] = [];
  for (const side of ['takeProfit', 'stopLoss'] as const) {
    const leg = input.rules[side];
    if (!leg) continue;
    const { trailingRatio, trailingCallbackAbs, trailingTail, ...plain } = leg;
    const tailAbs = trailingTail?.callbackAbs;
    const raised = raiseOrThrow(
      {
        [side]: {
          ...plain,
          // A spread callback stands in for the ratio one through the raise;
          // patched back to `cbMode: 'spread'` below
          ...(plain.trailingOffset === undefined && trailingCallbackAbs
            ? { trailingOffset: trailingCallbackAbs }
            : {}),
          ...(trailingTail
            ? {
                trailingTail: {
                  value: trailingTail.value,
                  trailingOffset: trailingTail.trailingOffset ?? tailAbs ?? '',
                  ratio: trailingTail.ratio,
                },
              }
            : {}),
        } as RaisableLeg,
        breakevenAfterTp: false,
      },
      'perp',
    );
    for (const r of raised) {
      if (r.kind !== 'trailing') {
        rules.push(r);
        continue;
      }
      const isTail = Boolean(trailingTail);
      const abs = isTail ? tailAbs : trailingCallbackAbs;
      rules.push({
        ...r,
        ...(abs !== undefined ? { cbMode: 'spread' as const, cb: abs } : {}),
        ...(!isTail && trailingRatio !== undefined
          ? { ratio: trailingRatio }
          : {}),
      });
    }
  }
  if (input.rules.breakevenAfterTp)
    rules.push({ kind: 'breakeven', side: 'sl' });
  const planned = planRulesToSpecs(
    rules,
    {
      market: 'perp',
      side: input.side,
      anchorPrice: input.anchorPrice,
      ...(input.tickSize !== undefined ? { tickSize: input.tickSize } : {}),
      source: input.triggerSource ?? PERP_SINGLE_LEG_TRIGGER_SOURCE,
    },
    {
      ...(input.baseQty !== undefined ? { baseQty: input.baseQty } : {}),
      ...(input.baseManualClosed !== undefined
        ? { baseManualClosed: input.baseManualClosed }
        : {}),
      ...(input.baseLotId !== undefined ? { baseLotId: input.baseLotId } : {}),
      ...(input.marginMode !== undefined
        ? { marginMode: input.marginMode }
        : {}),
    },
  );
  if (!planned.ok) throw new Error(`rule list rejected: ${planned.reason}`);
  return { specs: planned.specs, skipped: planned.skipped };
}

/**
 * Option legs in single-leg notation → the stored option rule list, raised
 * per side so each side keeps its own source; breakeven travels with the
 * stop side. What `planOptionLegs` plans, for suites that hand the list to
 * something else (a form's initial value, a seeded template row).
 */
export function optionRulesOfLegs(legs: {
  takeProfit?: TpslRule | null | undefined;
  stopLoss?: TpslRule | null | undefined;
  breakevenAfterTp?: boolean | undefined;
}): OptionTpslRule[] {
  const list: OptionTpslRule[] = [];
  for (const side of ['takeProfit', 'stopLoss'] as const) {
    const leg = legs[side];
    if (!leg) continue;
    const source: OptionTriggerPriceSource =
      leg.triggerPriceSource ?? 'premium';
    for (const r of raiseOrThrow(
      {
        [side]: leg as RaisableLeg,
        breakevenAfterTp: side === 'stopLoss' && Boolean(legs.breakevenAfterTp),
      },
      'option',
    ))
      list.push(r.kind === 'breakeven' ? r : { ...r, source });
  }
  if (legs.breakevenAfterTp && !legs.stopLoss)
    list.push({ kind: 'breakeven', side: 'sl' });
  return list;
}

// ---------- The retired single-leg view, rebuilt from the side shapes ----------

/**
 * Until #1619 the package *lowered* a rule list into the single-leg format
 * (`lowerPerpRules` / `lowerOptionRules` / `optionStrategyLegs`) and the
 * runtime read that format; the runtime now reads the side shapes
 * (`rules-shape.ts`) directly and the lowering is gone. Many suites still
 * state their expectations in the lowered notation ("lowers to a staged TP
 * at 30/60%"), which remains a compact, exact description of a shape. These
 * helpers rebuild that notation from the verdict and the side shapes, field
 * for field what the lowering returned, so those suites keep pinning the
 * verdict (reason codes and their order) and the shapes the runtime reads.
 */

export interface LoweredStage {
  value?: string;
  triggerPrice?: string;
  ratio: string;
  execution?: 'limit';
  limitOffset?: string;
}

export interface LoweredLeg {
  triggerType: 'market_trigger';
  execution: 'market' | 'limit' | 'staged' | 'trailing';
  value?: string;
  triggerPrice?: string;
  limitOffset?: string;
  stages?: LoweredStage[];
  trailingOffset?: string;
  trailingTail?: {
    value: string;
    trailingOffset?: string;
    callbackAbs?: string;
    ratio: string;
  };
  trailingRatio?: string;
  trailingCallbackAbs?: string;
}

export interface LoweredOptionLeg
  extends Omit<
    LoweredLeg,
    'trailingTail' | 'trailingRatio' | 'trailingCallbackAbs'
  > {
  triggerPriceSource: OptionTriggerPriceSource;
  trailingTail?: { value: string; trailingOffset: string; ratio: string };
}

export interface LoweredOptionRules {
  takeProfit?: LoweredOptionLeg;
  stopLoss?: LoweredOptionLeg;
  breakevenAfterTp: boolean;
}

function legOfShape(
  shape: RulesSideShape,
  side: PerpRuleSide,
): LoweredLeg | undefined {
  const fromEntry = side === 'sl';
  const triggerOf = (r: PerpFixedRule) =>
    r.basis === 'price' ? { triggerPrice: r.value } : { value: r.value };
  if (shape.mode === 'none') return undefined;
  if (shape.mode === 'trailing') {
    const t = shape.rule;
    return {
      triggerType: 'market_trigger',
      execution: 'trailing',
      ...(fromEntry || t.act === undefined ? {} : { value: t.act }),
      ...(t.cbMode === 'spread'
        ? { trailingCallbackAbs: t.cb }
        : { trailingOffset: t.cb }),
      ...(shape.partial ? { trailingRatio: t.ratio } : {}),
    };
  }
  if (shape.mode === 'single') {
    const f = shape.rule;
    return {
      triggerType: 'market_trigger',
      execution: f.exec,
      ...triggerOf(f),
      ...(f.exec === 'limit' && f.offsetPct !== undefined
        ? { limitOffset: f.offsetPct }
        : {}),
    };
  }
  const t = shape.tail;
  return {
    triggerType: 'market_trigger',
    execution: 'staged',
    stages: shape.stages.map(
      (r): LoweredStage => ({
        ...triggerOf(r),
        ratio: r.ratio,
        ...(r.exec === 'limit'
          ? {
              execution: 'limit' as const,
              ...(r.offsetPct !== undefined
                ? { limitOffset: r.offsetPct }
                : {}),
            }
          : {}),
      }),
    ),
    ...(t
      ? {
          trailingTail: {
            value: fromEntry ? '' : (t.act ?? ''),
            ...(t.cbMode === 'spread'
              ? { callbackAbs: t.cb }
              : { trailingOffset: t.cb }),
            ratio: t.ratio,
          },
        }
      : {}),
  };
}

/** The retired `lowerPerpRules`, rebuilt from `perpRulesShape` */
export function lowerPerpRules(
  input: {
    rules: readonly PerpTpslRule[];
    triggerPriceType?: PerpTriggerPriceType | undefined;
  } & PerpRulesSizing,
):
  | {
      ok: true;
      rules: {
        takeProfit?: LoweredLeg;
        stopLoss?: LoweredLeg;
        breakevenAfterTp: boolean;
      };
      triggerSource: PerpTriggerPriceType;
    }
  | { ok: false; reason: PerpRulesLowerReason } {
  const shaped = perpRulesShape(input.rules, input);
  if (!shaped.ok) return shaped;
  const tp = legOfShape(shaped.tp, 'tp');
  const sl = legOfShape(shaped.sl, 'sl');
  return {
    ok: true,
    rules: {
      ...(tp ? { takeProfit: tp } : {}),
      ...(sl ? { stopLoss: sl } : {}),
      breakevenAfterTp: shaped.breakeven,
    },
    triggerSource: input.triggerPriceType ?? PERP_RULES_DEFAULT_TRIGGER_SOURCE,
  };
}

function optionLegOf(
  leg: LoweredLeg | undefined,
  source: OptionTriggerPriceSource,
): LoweredOptionLeg | undefined {
  if (!leg) return undefined;
  const {
    trailingTail,
    trailingRatio: _ratio,
    trailingCallbackAbs: _abs,
    ...rest
  } = leg;
  return {
    ...rest,
    ...(trailingTail
      ? {
          trailingTail: {
            value: trailingTail.value,
            trailingOffset: trailingTail.trailingOffset ?? '',
            ratio: trailingTail.ratio,
          },
        }
      : {}),
    triggerPriceSource: source,
  };
}

/** The retired `lowerOptionRuleList`, rebuilt from `optionRuleListVerdict` */
export function lowerOptionRuleList(
  rules: readonly OptionTpslRule[],
  sourceOf?: (rule: OptionTpslRule) => OptionTriggerPriceSource,
):
  | { ok: true; rules: LoweredOptionRules }
  | {
      ok: false;
      side: PerpRuleSide;
      reason: OptionRulesLowerReason | 'mixed_sources';
    } {
  const verdict = optionRuleListVerdict(rules, sourceOf);
  if (!verdict.ok) return verdict;
  const tp = optionLegOf(legOfShape(verdict.tp, 'tp'), verdict.sources.tp);
  const sl = optionLegOf(legOfShape(verdict.sl, 'sl'), verdict.sources.sl);
  return {
    ok: true,
    rules: {
      ...(tp ? { takeProfit: tp } : {}),
      ...(sl ? { stopLoss: sl } : {}),
      breakevenAfterTp: verdict.breakeven,
    },
  };
}

/**
 * The retired `lowerOptionRules`: one source for the whole list (what the
 * template form submits)
 */
export function lowerOptionRules(input: {
  rules: readonly PerpTpslRule[];
  triggerPriceSource: OptionTriggerPriceSource;
}):
  | { ok: true; rules: LoweredOptionRules }
  | { ok: false; reason: OptionRulesLowerReason } {
  const out = lowerOptionRuleList(input.rules, () => input.triggerPriceSource);
  if (out.ok) return out;
  // One source can't disagree with itself
  if (out.reason === 'mixed_sources') throw new Error('unreachable');
  return { ok: false, reason: out.reason };
}

/** The retired `optionStrategyLegs` (a refused list reads as no legs) */
export function optionStrategyLegs(s: {
  breakevenAfterTp?: boolean;
  optionRules?: readonly OptionTpslRule[] | null | undefined;
}): LoweredOptionRules {
  if (!s.optionRules) return { breakevenAfterTp: false };
  const lowered = lowerOptionRuleList(s.optionRules);
  return lowered.ok ? lowered.rules : { breakevenAfterTp: false };
}
