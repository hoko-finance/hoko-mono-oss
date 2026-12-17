import type { AttachedTpSl } from '@hoko/exchange-adapters';
import type {
  ConditionalSpec,
  PerpFixedRule,
  PerpRulesSizing,
  PerpRuleTriggerSources,
  PerpTpslLeg,
  PerpTpslRule,
  PerpTriggerPriceType,
  RulesStrategyShape,
} from '@hoko/schemas';
import {
  alignTriggerAwayFromAnchor,
  isRetiredSingleLegStrategy,
  isValidLimitOffset,
  legActivationPrice,
  limitPriceFromOffsetPct,
  PERP_SINGLE_LEG_TRIGGER_SOURCE,
  perpLegTriggerSource,
  perpLegUp,
  perpRulesNeedLeverage,
  perpRulesShape,
  perpRuleTriggerSources,
  perpTpslCarrier,
  planStoredPerpStrategy,
  warnRetiredStrategy,
} from '@hoko/schemas';
import { tpslLeverage } from './perp-tpsl-leverage';

/**
 * The "template → executable rules" resolution all three order entry points
 * need: the rule list's verdict and side shapes at this order's sizing
 * (`perpRulesShape`; the shapes' rules are converted to change %).
 */
export type ResolvedPerpTemplate =
  | {
      ok: true;
      shape: RulesStrategyShape;
      /** Trigger price type: the rule list's strategy-level setting */
      triggerSource: PerpTriggerPriceType;
      /**
       * Per-side types of the fixed rules (#1627; `perpRuleTriggerSources`):
       * what the carriers plan each leg on
       */
      triggerSources: PerpRuleTriggerSources;
    }
  | {
      ok: false;
      reason:
        | 'template_rules_unsupported'
        | 'tpsl_leverage_unavailable'
        | 'tpsl_anchor_unavailable';
    };

/**
 * Template row → the verdict and side shapes the carriers read.
 *
 * The rule list (tpsl_templates.rules) goes through @hoko/schemas'
 * `perpRulesShape`: placeable shapes proceed, anything else rejects the whole
 * order (template_rules_unsupported, fail-closed). A row with legs but no
 * rule list is in the retired single-leg format (#1491 phase ④): it is
 * refused the same way — placing it as "no TP/SL" would leave an order the
 * user meant to protect silently unprotected. All three entry points
 * (regular order / plan order / position attach) and the frontend preview
 * use the same verdict, so a strategy grayed out on the frontend is always
 * rejected by the server, and one the frontend allows can always be computed
 * by the server.
 *
 * `sizing`: this order's parameters. ROE basis needs leverage (#924; see
 * perp-tpsl-leverage.ts for how it's fetched), PnL-amount basis needs
 * notional = size × anchor price (#927; for attach it's Σ batch remaining ×
 * entry price). Needed but not provided → fail-closed: missing leverage →
 * `tpsl_leverage_unavailable`, missing notional → `tpsl_anchor_unavailable`
 * (notional is only ever missing because the anchor couldn't be fetched).
 * Reaching that means the caller skipped the fetch step.
 */
export function resolvePerpTemplate(
  template: {
    id?: string;
    takeProfit?: unknown;
    stopLoss?: unknown;
    breakevenAfterTp: boolean;
    rules?: PerpTpslRule[] | null;
    triggerPriceType?: string | null;
    tpTriggerPriceType?: string | null;
    slTriggerPriceType?: string | null;
  },
  sizing: PerpRulesSizing = {},
): ResolvedPerpTemplate {
  if (isRetiredSingleLegStrategy(template)) {
    warnRetiredStrategy(`template ${template.id ?? '(no id)'}`);
    return { ok: false, reason: 'template_rules_unsupported' };
  }
  // Neither format (never written by any route): nothing to place
  if (!template.rules) {
    return {
      ok: true,
      shape: { tp: { mode: 'none' }, sl: { mode: 'none' }, breakeven: false },
      triggerSource: TRIGGER_SOURCE,
      triggerSources: perpRuleTriggerSources({
        triggerPriceType: TRIGGER_SOURCE,
      }),
    };
  }
  const shaped = perpRulesShape(template.rules, sizing);
  if (!shaped.ok)
    return {
      ok: false,
      reason:
        shaped.reason !== 'sizing_required'
          ? 'template_rules_unsupported'
          : perpRulesNeedLeverage(template.rules) &&
              !(Number(sizing.leverage) > 0)
            ? 'tpsl_leverage_unavailable'
            : 'tpsl_anchor_unavailable',
    };
  const triggerSources = perpRuleTriggerSources(template);
  return {
    ok: true,
    shape: { tp: shaped.tp, sl: shaped.sl, breakeven: shaped.breakeven },
    triggerSource: triggerSources.strategy,
    triggerSources,
  };
}

/**
 * The line a leg's "triggers as soon as placed" check compares against.
 * Fixed leg = the trigger price itself; a trailing leg's trigger price is the
 * activation price (crossing it only starts trailing), so the hard stop line
 * is compared, on the opposite side of activation (activation is always on
 * the favorable side, the hard stop line always on the adverse side).
 * Returns undefined when there is no line to compare.
 */
export function legCrossLevel(
  spec: ConditionalSpec,
): { level: number; direction: 'risesTo' | 'fallsTo' } | undefined {
  if (!('trigger' in spec) || !spec.trigger) return undefined;
  if ('trailing' in spec && spec.trailing) {
    const hs = Number(spec.trailing.hardStopPrice);
    if (!(hs > 0)) return undefined;
    return {
      level: hs,
      direction: spec.trigger.direction === 'risesTo' ? 'fallsTo' : 'risesTo',
    };
  }
  const level = Number(spec.trigger.price);
  return level > 0 ? { level, direction: spec.trigger.direction } : undefined;
}

/**
 * Platform-side conditional order spec → ack/frozen display leg (same
 * structure as native legs, carrier marked platform). A trailing leg's
 * triggerPrice is the **activation price** (the trailing field explains
 * itself); the display layer renders by carrier + trailing.
 */
export function platformTpslViewLegs(specs: ConditionalSpec[]): PerpTpslLeg[] {
  const legs: PerpTpslLeg[] = [];
  for (const spec of specs) {
    if (spec.kind !== 'tp' && spec.kind !== 'sl') continue;
    if (!spec.trigger) continue;
    // Trailing legs: the activation price, stored only under trailing since
    // #1487; fixed legs: the planned trigger price
    const triggerPrice = spec.trailing
      ? legActivationPrice(spec)
      : spec.trigger.price;
    if (triggerPrice === undefined) continue;
    legs.push({
      leg: spec.kind === 'tp' ? 'takeProfit' : 'stopLoss',
      triggerPrice,
      source: perpLegTriggerSource(spec.trigger.source),
      carrier: 'platform',
      ...(spec.stageIndex !== undefined ? { stageIndex: spec.stageIndex } : {}),
      ratioPct: spec.ratioPct,
      ...(spec.trailing ? { trailing: spec.trailing } : {}),
    });
  }
  return legs;
}

import { gridDecimalString } from './decimal';

/**
 * TP/SL strategy (scope='perp') → exchange-native attached orders (OKX SWAP
 * attachAlgoOrds).
 *
 * The fundamental differences from the option path (lib/tpsl-attach.ts),
 * which are also why this file exists separately:
 *
 * 1. **Different anchor**. Options anchor on the premium (the trigger value
 *    is a premium move percentage); perps anchor on the contract price. The
 *    same "-30%" is a completely different magnitude of risk on each side,
 *    so templates are split by scope to begin with (see @hoko/schemas'
 *    templateScope), and conversion must be split too.
 * 2. **Direction follows the position side**. Options are buy-only, so TP is
 *    always premium going up; when a perp opens short, TP is the price going
 *    **down** and SL the price going up — the sign must flip with side.
 * 3. **Carriers split by shape**. This file serves only the **native
 *    attached order** carrier (single-tier market/limit, attachAlgoOrds
 *    reliable); staged/trailing/breakeven shapes go wholly to engine
 *    platform-side conditional orders under carrier exclusivity
 *    (@hoko/schemas' `perpTpslCarrier` — the one carrier decision for every
 *    path, #1477 — + planRulesToSpecs), and the two carriers are
 *    never mixed. This file's fail-closed principle is unchanged: shapes this
 *    carrier can't place are always rejected, never "place the order now, add
 *    protection later". Since every path routes through `perpTpslCarrier`,
 *    such a shape reaching here means routing broke; the trailing-tail and
 *    breakeven assertions at the top of planPerpTpsl log [ALERT] for it.
 */

export interface PerpTpslPlan {
  attached: { takeProfit?: AttachedTpSl; stopLoss?: AttachedTpSl };
  /** For ack display (same basis as the parameters sent to the exchange) */
  legs: PerpTpslLeg[];
}

/**
 * Conversion result: either the whole set can be placed natively, or the
 * whole set is rejected with a reason code
 */
export type PerpTpslResult =
  | { ok: true; plan: PerpTpslPlan }
  | { ok: false; reason: PerpTpslUnsupported };

/**
 * Rejection reason codes (returned straight to the frontend for copy
 * mapping). The first three mean "the shape itself can't be placed
 * natively", the last two "the parameters yield no valid price".
 */
export type PerpTpslUnsupported =
  | 'staged_execution'
  | 'trailing_execution'
  | 'breakeven_requires_platform'
  | 'template_invalid'
  | 'sl_beyond_max_loss';

/**
 * Trigger price type when the caller names none (a template without a rule
 * list, places nothing): the single-leg format's mark — why mark, and the
 * other formats' defaults, are on `PERP_SINGLE_LEG_TRIGGER_SOURCE` in
 * @hoko/schemas (#1480)
 */
const TRIGGER_SOURCE = PERP_SINGLE_LEG_TRIGGER_SOURCE;

/**
 * Direction (perpLegUp) and directional trigger rounding
 * (alignTriggerAwayFromAnchor) have moved to @hoko/schemas' perp-leg-math —
 * platform-side conditional order conversion (planRulesToSpecs) and
 * this file must share one copy; separate direction formulas drift sooner or
 * later.
 */
const alignAway = alignTriggerAwayFromAnchor;

/**
 * The order price (not trigger price) only needs to sit on the tick grid,
 * with no directional constraint; nearest rounding is enough
 */
function alignNearest(raw: number, tick: number): number {
  if (!(tick > 0)) return raw;
  return Math.round(raw / tick) * tick;
}

/**
 * What an exchange-native attached leg needs from a whole-leg fixed rule:
 * the trigger distance (change % off the anchor, already converted from ROE
 * / PnL by `perpRulesShape`), the execution and a limit order's concession.
 * A price-basis rule has no distance (perp templates refuse it, #492) and
 * fails as an invalid value.
 */
function nativeAttachParams(rule: PerpFixedRule): {
  pct: number;
  execution: 'market' | 'limit';
  limitOffset?: string;
} {
  return {
    pct: rule.basis === 'price' ? Number.NaN : Number(rule.value),
    execution: rule.exec,
    ...(rule.exec === 'limit' && rule.offsetPct !== undefined
      ? { limitOffset: rule.offsetPct }
      : {}),
  };
}

function planLeg(
  leg: 'takeProfit' | 'stopLoss',
  rule: PerpFixedRule,
  anchorPrice: number,
  side: 'buy' | 'sell',
  tickSize: number,
  source: PerpTriggerPriceType,
): { attached: AttachedTpSl; view: PerpTpslLeg } | PerpTpslUnsupported {
  const params = nativeAttachParams(rule);
  const pct = params.pct;
  if (!(pct > 0)) return 'template_invalid';

  // SL distance ≥100%: trigger ≤0, which can't be placed and would never
  // trigger. A 100% adverse move liquidates a perp at any leverage long
  // before, so such templates are meaningless for perps; reject rather than
  // silently skip
  if (leg === 'stopLoss' && pct >= 100) return 'sl_beyond_max_loss';

  const up = perpLegUp(leg, side);
  const rawTrigger = anchorPrice * (1 + (up ? pct : -pct) / 100);
  if (!(rawTrigger > 0)) return 'template_invalid';
  // Tick alignment happens at **this layer** rather than in the adapter: only
  // here is the anchor known, and only knowing the anchor can tell "rounding
  // pushed it to the other side of the anchor" (see alignAway)
  const trigger = alignAway(rawTrigger, anchorPrice, up, tickSize);
  if (trigger === undefined || !(trigger > 0)) return 'template_invalid';

  if (params.execution === 'market') {
    // Market execution: OKX ordPx=-1 (converted inside the adapter on
    // execution==='market'). Perps have real market orders, so there's no
    // option-style "downgrade to a never-filling limit" problem
    // Stringified at the tick's decimal places (#399): 12-digit fixed point
    // would print the grid value as 84471.130000000005, frozen as is into
    // orders.raw.tpsl and the ack
    const triggerPrice = gridDecimalString(trigger, tickSize);
    return {
      attached: {
        triggerPrice,
        source,
        execution: 'market',
      },
      view: { leg, triggerPrice, source },
    };
  }

  /**
   * Limit execution: order price = trigger price **conceding** limitOffset%
   * (audit H3). The concession always goes toward the easier-to-fill side,
   * set by the close side (closing a long is a sell → concede downward); see
   * the comment on limitPriceFromOffsetPct. It used to be a direction-blind
   * `×(1 + offset/100)`: a long limit stop-loss with +1 rested above the
   * trigger price, couldn't fill in a falling market, and protection
   * evaporated when the TTL expired.
   * An out-of-range offset (legacy templates from before schema tightening)
   * falls back to placing at the trigger price (same basis as audit L18)
   */
  const closeSide = side === 'buy' ? ('sell' as const) : ('buy' as const);
  const price = alignNearest(
    params.limitOffset !== undefined && isValidLimitOffset(params.limitOffset)
      ? limitPriceFromOffsetPct({
          triggerPrice: trigger,
          offsetPct: Number(params.limitOffset),
          closeSide,
        })
      : trigger,
    tickSize,
  );
  if (!(price > 0)) return 'template_invalid';

  const triggerPrice = gridDecimalString(trigger, tickSize);
  const orderPrice = gridDecimalString(price, tickSize);
  return {
    attached: {
      triggerPrice,
      source,
      execution: 'limit',
      price: orderPrice,
    },
    view: { leg, triggerPrice, orderPrice, source },
  };
}

/**
 * @param shape      the strategy's side shapes at this order's sizing
 *   (`resolvePerpTemplate`); only whole-leg fixed sides can be attached
 * @param anchorPrice conversion anchor: the order price for limit orders,
 *   the mark price at order time for market orders
 * @param side       opening side (buy = open long)
 * @param tickSize   contract minimum price increment; when absent (0) no grid
 *   alignment is done and the adapter rounds to nearest
 * @param triggerSource trigger price type: the rule list's strategy-level
 *   setting (native attached orders on both exchanges accept last / mark /
 *   index)
 */
export function planPerpTpsl(
  shape: RulesStrategyShape,
  anchorPrice: string,
  side: 'buy' | 'sell',
  tickSize = 0,
  // One type for both legs, or per side (#1627). Only fixed sides reach the
  // native carrier, so the strategy-level type isn't read here
  triggerSource: PerpTriggerPriceType | PerpRuleTriggerSources = TRIGGER_SOURCE,
): PerpTpslResult {
  const anchor = Number(anchorPrice);
  if (!(anchor > 0)) return { ok: false, reason: 'template_invalid' };

  /**
   * Carrier assertion: a trailing tail only follows staged stages, and
   * staged is long since routed platform-side by perpTpslCarrier, so normal
   * routing never gets here. If routing breaks in the future it must blow up here,
   * rather than planLeg below returning `staged_execution` for staged and the
   * caller treating it as an ordinary rejection — that would hide "the tail
   * leg was dropped" inside a seemingly normal rejected order.
   */
  if ([shape.tp, shape.sl].some((s) => s.mode === 'staged' && s.tail)) {
    console.error(
      '[ALERT][perp-tpsl] trailingTail reached the native carrier planner (routing invariant violated)',
    );
    return { ok: false, reason: 'template_invalid' };
  }

  /**
   * Carrier assertion: the breakeven ratchet requires rewriting the SL
   * trigger price after the first TP fills — native attached orders can't do
   * that, so engine's platform side takes it on. Every path routes breakeven
   * platform-side through perpTpslCarrier (#1477; before it, api's own check
   * ignored breakeven and a legacy "breakeven + single-stage TP" template
   * landed here on a normal order and was rejected, while the same template
   * went to platform legs on a plan order). So reaching here means routing
   * broke: alert, and still fail-closed rather than place a stop-loss that
   * "looks present but will never move".
   */
  if (shape.breakeven) {
    console.error(
      '[ALERT][perp-tpsl] breakevenAfterTp reached the native carrier planner (routing invariant violated)',
    );
    return { ok: false, reason: 'breakeven_requires_platform' };
  }

  const plan: PerpTpslPlan = { attached: {}, legs: [] };
  // SL before TP: the first refusal names the stop side when both fail
  for (const leg of ['stopLoss', 'takeProfit'] as const) {
    const sideShape = leg === 'takeProfit' ? shape.tp : shape.sl;
    if (sideShape.mode === 'none') continue;
    if (sideShape.mode === 'staged')
      return { ok: false, reason: 'staged_execution' };
    if (sideShape.mode === 'trailing')
      return { ok: false, reason: 'trailing_execution' };
    const planned = planLeg(
      leg,
      sideShape.rule,
      anchor,
      side,
      tickSize,
      typeof triggerSource === 'object'
        ? triggerSource[leg === 'takeProfit' ? 'tp' : 'sl']
        : triggerSource,
    );
    if (typeof planned === 'string') return { ok: false, reason: planned };
    plan.attached[leg] = planned.attached;
    plan.legs.push(planned.view);
  }
  // Display order is still "TP first", consistent with the order confirm
  // dialog and the strategy management page
  plan.legs.sort((a, b) =>
    a.leg === b.leg ? 0 : a.leg === 'takeProfit' ? -1 : 1,
  );
  return { ok: true, plan };
}

/**
 * Which carrier a template's TP/SL goes on for an **opening order**, and the
 * carrier's payload: the whole "template → perp TP/SL" step shared by regular
 * orders (perp-order.ts) and plan orders (perp-plan.ts). It used to be copied
 * in both (#1486); position attach has its own per-batch flow and doesn't use
 * it.
 *
 * Steps, each fail-closed — "place the order now, add protection later"
 * means the user thinks there's a stop while actually running naked:
 * 1. this order's leverage for ROE-based rules (#924, tpslLeverage);
 * 2. the rule list's verdict and side shapes (resolvePerpTemplate) —
 *    shapes that can't be placed (ROE/PnL-amount basis without sizing,
 *    several trailing rules on one side…) are rejected. The frontend
 *    dropdown grays such strategies out with the same verdict; this blocks
 *    direct API calls. PnL-amount basis converts by this order's notional
 *    (#927): size × the conversion anchor;
 * 3. the one carrier decision for every path (perpTpslCarrier, #1477);
 * 4. platform carrier: every leg must convert into a spec, else the whole
 *    order is rejected; native carrier: planPerpTpsl, same rule.
 *
 * Differences between the callers are parameters, not branches:
 * `nativeAvailable` (each reads it from a different capability field) and
 * `anchorPrice` (each estimates the fill price its own way).
 *
 * The caller has already looked the template up and checked ownership,
 * soft deletion and scope.
 */
export type PerpTemplateTpsl =
  | { ok: false; status: 422 | 502; reason: string }
  | {
      ok: true;
      /**
       * Native carrier: attached TP/SL sent with the order (the main order
       * carries it)
       */
      tpslPlan: Extract<PerpTpslResult, { ok: true }>;
      platformSpecs?: undefined;
      platformLegs?: undefined;
    }
  | {
      ok: true;
      tpslPlan?: undefined;
      /**
       * Platform carrier: the main order carries nothing natively; engine
       * activates these conditional orders after the fill
       */
      platformSpecs: ConditionalSpec[];
      platformLegs: PerpTpslLeg[];
    };

export async function planPerpTemplateTpsl(args: {
  template: Parameters<typeof resolvePerpTemplate>[0];
  /** Opening side (buy = open long) */
  side: 'buy' | 'sell';
  /** Order size (base) for the PnL-amount basis notional */
  qty: number;
  /**
   * Conversion anchor = the best estimate of the fill price (each caller's
   * comment says how it's derived)
   */
  anchorPrice: string;
  tickSize: number;
  /**
   * The margin mode specified at order time goes into the spec: the executor
   * picks the position by it (with cross + isolated coexisting on the same
   * contract and side, taking the first by symbol+side alone would reduce the
   * wrong mode's position)
   */
  marginMode: 'cross' | 'isolated';
  /**
   * Can this exchange's order carry native attached TP/SL here? Exchanges
   * that can't go platform legs rather than send attachment parameters
   * doomed to be dropped
   */
  nativeAvailable: boolean;
  leverage: Omit<Parameters<typeof tpslLeverage>[0], 'rules'>;
}): Promise<PerpTemplateTpsl> {
  const lev = await tpslLeverage({
    rules: args.template.rules,
    ...args.leverage,
  });
  if (!lev.ok) return { ok: false, status: lev.status, reason: lev.reason };
  const sizing = {
    leverage: lev.leverage,
    notional: args.qty * Number(args.anchorPrice),
  };
  const resolved = resolvePerpTemplate(args.template, sizing);
  if (!resolved.ok) return { ok: false, status: 422, reason: resolved.reason };
  if (
    perpTpslCarrier({
      nativeAvailable: args.nativeAvailable,
      breakeven: resolved.shape.breakeven,
      shape: resolved.shape,
    }) === 'platform'
  ) {
    // Carrier exclusivity: the whole rule set goes to engine's platform side
    // (including single-tier legs), and the main order carries nothing
    // natively. The breakeven ratchet is also handled platform-side — the
    // rule-list format only allows breakeven with staged TP (schema's
    // checkBreakeven), but legacy single-leg templates can pair it with a
    // single-stage TP; those used to fall to the native branch on a regular
    // order and be rejected with breakeven_requires_platform, while the same
    // template on a plan order went platform (#1477). The native path never
    // sees it now
    // The rule list is planned straight from the rules by the single
    // planner (#1491; resolvePerpTemplate above already refused a row
    // without one).
    // All three trigger sources pass through as is: engine's perp price feed
    // already includes index price (monitor's perpIndexPrice). This used to
    // squash index into mark because engine couldn't read index price then
    const planned = planStoredPerpStrategy(
      args.template,
      {
        market: 'perp',
        side: args.side,
        anchorPrice: args.anchorPrice,
        tickSize: args.tickSize,
      },
      { sizing, marginMode: args.marginMode },
    );
    // Unreachable: resolvePerpTemplate already accepted the same rules with
    // the same sizing, and the planner reads the same verdict
    if (!planned.ok)
      return { ok: false, status: 422, reason: 'template_rules_unsupported' };
    if (planned.skipped.length || !planned.specs.length) {
      return {
        ok: false,
        status: 422,
        reason: planned.skipped.some((sk) => sk.reason === 'sl_beyond_max_loss')
          ? 'sl_beyond_max_loss'
          : 'template_invalid',
      };
    }
    return {
      ok: true,
      platformSpecs: planned.specs,
      platformLegs: platformTpslViewLegs(planned.specs),
    };
  }
  const tpslPlan = planPerpTpsl(
    resolved.shape,
    args.anchorPrice,
    args.side,
    args.tickSize,
    resolved.triggerSources,
  );
  // Fail-closed: shapes that can't be placed reject the whole order (see this
  // file's header above PerpTpslPlan)
  if (!tpslPlan.ok) return { ok: false, status: 422, reason: tpslPlan.reason };
  return { ok: true, tpslPlan };
}
