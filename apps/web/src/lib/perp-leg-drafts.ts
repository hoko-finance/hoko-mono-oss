import type {
  ConditionalAmendRequest,
  ConditionalOrderView,
  PerpPanelPosition,
  PerpPlanOrder,
  PositionTpslLeg,
} from '@hoko/schemas';
import { perpLegTriggerSource } from '@hoko/schemas';
import { decStr, planTriggerPriceStr } from './perp-format';
import {
  conditionalExecutionPatch,
  newRule,
  type PerpRuleSource,
  type PositionCtx,
  type PositionRuleDraft,
  pctFromTrigger,
  perpRuleSource,
  pnum,
  triggerFromPct,
} from './position-tpsl-rules';

/**
 * Pure computation for "amend a leg that's already placed"
 * (perp-row-tpsl-amend-dialog): the three carriers' amend targets → card drafts,
 * plus the check "only a change if it differs from the original after tick
 * alignment". No React; the repo-root tests/ imports it directly — these
 * checks (cbAbs track follows the leg, compare numbers not strings) used to
 * be guarded only by human review (4c review #17 / round two #11).
 */

/**
 * Each carrier's amend target (the caller provides one per carrier when a
 * list row's "改价" (Edit price) is clicked)
 */
export type PerpLegAmendTarget =
  | { carrier: 'exchange'; leg: PositionTpslLeg }
  | {
      carrier: 'plan';
      order: PerpPlanOrder;
      /**
       * The TP/SL classification **is given by the caller (the list row)**,
       * not recomputed here from the entry price: plan orders have no such
       * field, and the server (planLegsFor in perp-activity) already judged
       * it once by "which side of the average entry the trigger price falls
       * on" and wrote it into the list row. Judging again here wouldn't be
       * more accurate, only contradict the label in the list — the same leg
       * called "止盈" (TP) in the list but "止损" (SL) when opened.
       */
      leg: 'takeProfit' | 'stopLoss';
    }
  | {
      carrier: 'platform';
      item: ConditionalOrderView;
      leg: 'takeProfit' | 'stopLoss';
    };

/**
 * Position → 4c conversion context (average entry / leverage / position size
 * / direction)
 */
export function positionCtxOf(p: PerpPanelPosition): PositionCtx {
  return {
    entry: Number(p.entryPrice) || 0,
    lev: p.leverage && p.leverage > 0 ? p.leverage : 1,
    qty: Number(p.quantity) || 0,
    long: p.side === 'long',
  };
}

/**
 * ⚠️ The leg → `PositionRuleDraft` mapping exists twice in the repo, with
 * different input shapes (carrier target / order-frozen leg); when changing
 * one, check the other: `perp-leg-drafts.draftOf` and the seeding in
 * `perp-order-tpsl-dialog`. Only the conversions (position-tpsl-rules) are
 * shared. The protection-set editor's (#958)
 * `perp-protection-set.seedProtection` reuses `draftOf` here rather than
 * writing another copy.
 */
/**
 * How many coins a platform leg closes right now (same definition as the
 * engine executor's target size: base × ratioPct% − what was closed):
 * - `baseQty` (attached / standalone tracking orders / legs re-tiered by the
 *   protection set);
 * - otherwise it's an order-attached leg, base = the source order's filled
 *   size (`sourceFilledQty` in the conditional order view);
 * - only when neither is readable (source order not yet claimed back) fall
 *   back to estimating from the current position.
 *
 * Previously, without baseQty it took the whole position without even
 * applying the ratio: the protection-set editor seeded "close all", and any
 * submit (even just cancelling another leg, the #1045 incident) made the
 * server re-tier by that size, turning a 50% TP into closing the whole
 * position.
 *
 * **What the leg / its group already closed is deducted** (#1679), with the
 * engine executor's shapes (close-sizing.ts `computeCloseTarget`):
 * - ratio-100 leg in a group (whole leg): `base − group closed`;
 * - other legs: `base × ratio − own closed`, and in a group no more than
 *   `base − group closed` (capToGroupRemaining, #695). The engine applies
 *   that cap to staged legs only; the view has no stage index, and for a
 *   non-staged ratio leg the cap can only bind after a whole leg of its group
 *   closed the rest — which reaps the group anyway.
 * Before, a staged group's SL (baseQty 0.02, 100%) still read 0.02 after
 * TP1 closed 0.01: the list and the chart printed more than the position,
 * and with two groups on one position the position cap below didn't catch it
 * — seeding that size re-tiered the SL to cover the other group's share too.
 * The closed sizes come from the conditional order view (`closedQty` /
 * `groupClosedQty`, api `liveLegClosedQty`); absent = nothing closed (also
 * on an api that predates them: the old reading).
 * Not deducted when the base falls back to the position: that already went
 * down by whatever was closed.
 *
 * **Capped at the current position** (#1080): the base is the size at
 * open, and at execution engine also deducts manual reductions
 * (ledgerShrunkBase), which the frontend can't read. Without the cap,
 * opening 1 BTC with "TP1 50% + SL 100%" and closing half by hand, the SL
 * seeds as 1.0 on a 0.5 position, and any protection-set submit (editor,
 * dragging the SL / cancelling the TP / dragging out on the chart) is
 * rejected by the server with `qty_exceeds_position`. A leg closes at most
 * the whole position, so capping loses no information.
 */
export function platformLegQty(
  c: Pick<
    ConditionalOrderView,
    | 'baseQty'
    | 'sourceFilledQty'
    | 'quantity'
    | 'groupId'
    | 'closedQty'
    | 'groupClosedQty'
  >,
  positionQty: number,
): number {
  const ratio = Number(c.quantity ?? '100') / 100;
  const frozen = c.baseQty
    ? Number(c.baseQty)
    : c.sourceFilledQty
      ? Number(c.sourceFilledQty)
      : undefined;
  let qty: number;
  if (frozen === undefined) {
    qty = positionQty * ratio;
  } else {
    const groupClosed = c.groupId ? Number(c.groupClosedQty ?? 0) || 0 : 0;
    const groupLeft = frozen - groupClosed;
    qty =
      c.groupId && ratio >= 1
        ? frozen * ratio - groupClosed
        : Math.min(
            frozen * ratio - (Number(c.closedQty ?? 0) || 0),
            c.groupId ? groupLeft : Number.POSITIVE_INFINITY,
          );
    qty = Math.max(0, qty);
  }
  // Don't cap when the position size is unreadable (NaN / 0): capping to 0
  // is worse than leaving it
  return positionQty > 0 ? Math.min(qty, positionQty) : qty;
}

/** Turns a placed leg into a 4c card rule draft (expanded) */
export function draftOf(
  target: PerpLegAmendTarget,
  ctx: PositionCtx,
): PositionRuleDraft {
  if (target.carrier === 'exchange') {
    const l = target.leg;
    return newRule(l.leg === 'takeProfit' ? 'tp' : 'sl', 'fixed', {
      src: l.source,
      trigger: l.triggerPrice,
      pct: pctFromTrigger(ctx, 'roi', l.triggerPrice),
      qty: l.quantity ?? String(ctx.qty),
      exec: l.execution,
      limit: l.orderPrice ?? '',
      open: true,
    });
  }
  if (target.carrier === 'plan') {
    const o = target.order;
    return newRule(target.leg === 'takeProfit' ? 'tp' : 'sl', 'fixed', {
      src: o.triggerSource,
      trigger: o.triggerPrice,
      pct: pctFromTrigger(ctx, 'roi', o.triggerPrice),
      qty: o.quantity,
      exec: o.execution,
      limit: o.price ?? '',
      open: true,
    });
  }
  const c = target.item;
  const side = target.leg === 'takeProfit' ? 'tp' : 'sl';
  const qty = decStr(platformLegQty(c, ctx.qty), 8);
  if (c.trailing) {
    return newRule(side, 'trailing', {
      src: perpLegTriggerSource(c.trigger?.source),
      pct: pctFromTrigger(ctx, 'roi', c.trailing.activationPrice),
      cb: c.trailing.callbackPct ?? c.trailing.callbackAbs ?? '',
      // The track follows the leg: on the absolute-spread track the callback
      // unit is the quote currency, so the `< 100` check doesn't apply
      ...(c.trailing.callbackAbs !== undefined ? { cbAbs: true } : {}),
      // The hard stop line (#225) is seeded with the same basis as the
      // activation value (ROE); for the comparison baseline see hardStopPatch
      ...(c.trailing.hardStopPrice
        ? {
            hardStopPct: pctFromTrigger(ctx, 'roi', c.trailing.hardStopPrice),
          }
        : {}),
      qty,
      // Execution as for fixed legs (a trailing leg also sends an order on
      // trigger); seeding rationale in the comment below
      exec: c.execution?.type ?? 'market',
      ...limitSeed(c.execution),
      open: true,
    });
  }
  return newRule(side, 'fixed', {
    src: perpLegTriggerSource(c.trigger?.source),
    trigger: c.trigger?.price ?? '',
    pct: pctFromTrigger(ctx, 'roi', c.trigger?.price ?? ''),
    qty,
    // Execution is seeded from the leg's facts. When unreadable (rows that
    // predate the column) newRule's default is market, but that's just a
    // placeholder — the caller locks the cell on it, so users can't edit on
    // top of a guessed value (same as the panel column printing "—" rather
    // than "市价" (Market)).
    exec: c.execution?.type ?? 'market',
    // A platform leg's limit stores the offset, not the order price; see
    // PositionRuleDraft.limit
    ...limitSeed(c.execution),
    open: true,
  });
}

/**
 * How a platform-monitored leg's limit-offset cell is seeded: **value and
 * track together**, the track following the leg (same as `cbAbs`).
 *
 * The two tracks have different units (% / quote currency) and different
 * upper bounds; seeding the value without the track would print "最大滑点 300
 * USDT" (offset 300 USDT) as "300%". The abs track used to not be seeded at
 * all, locking the cell — at the cost of that cell being always gray in the
 * standalone tracking order's amend dialog: users could see the entry but
 * not use it.
 */
function limitSeed(
  execution: ConditionalOrderView['execution'],
): Pick<PositionRuleDraft, 'limit'> & { limitAbs?: boolean } {
  const abs = execution?.limitOffsetAbs;
  if (abs !== undefined) return { limit: abs, limitAbs: true };
  return { limit: execution?.limitOffsetPct ?? '' };
}

/**
 * Amend patch for a platform-monitored leg (without `expectedRevision`,
 * which the caller adds): **only the fields actually changed this time**.
 *
 * Always sending them is the subtlest pitfall on this path. The server
 * judges "did this field change" by **string**, while trigger prices engine
 * computes from percentages often carry binary noise
 * (`69797.729999999996`), which after tick alignment is `69797.73` — the
 * same price, a different string, so a submit that "only changes execution"
 * would make `trigger.price` appear in `fields` out of nowhere,
 * `state.manualOverrideFields` would record it, and **fill-driven
 * re-anchoring of that leg's trigger price is blocked forever**. execution
 * is even costlier, likewise.
 *
 * Always sending used to be safe: a platform leg had only the trigger price
 * as an editable field, so with no change there was nothing to submit. Once
 * execution became editable, "only change execution" became a reachable
 * path, and this existing behavior surfaced for the first time (observed on
 * OKX demo trading: changing execution once quietly normalized the trigger
 * price).
 */
export function platformLegPatch(
  item: ConditionalOrderView,
  rule: PositionRuleDraft,
  grid: {
    snapPx: (v: string) => number;
    priceDp: number;
    /**
     * Needed for the hard stop's (#225) ROE ↔ price conversion; absent =
     * this entry point doesn't change the hard stop
     */
    ctx?: PositionCtx | undefined;
    seedCtx?: PositionCtx | undefined;
  },
): Omit<ConditionalAmendRequest, 'expectedRevision'> {
  const execution = conditionalExecutionPatch(item.execution, rule);
  if (rule.kind === 'trailing') {
    const cb = pnum(rule.cb);
    const cur = pnum(item.trailing?.callbackPct ?? item.trailing?.callbackAbs);
    const hardStop = grid.ctx
      ? hardStopPatch(item, rule, { ...grid, ctx: grid.ctx })
      : undefined;
    const trailing = {
      // The track is a given (switching tracks isn't allowed); pick the field
      // by the cbAbs seeded from the leg
      ...(cb > 0 && cb !== cur
        ? rule.cbAbs
          ? { callbackAbs: rule.cb }
          : { callbackPct: rule.cb }
        : {}),
      ...(hardStop ?? {}),
    };
    return {
      ...(Object.keys(trailing).length ? { trailing } : {}),
      ...(execution ? { execution } : {}),
    };
  }
  const trig = grid.snapPx(rule.trigger);
  const curSrc = perpLegTriggerSource(item.trigger?.source);
  return {
    ...(trig > 0 && trig !== Number(item.trigger?.price ?? 0)
      ? { triggerPrice: decStr(trig, grid.priceDp || 8) }
      : {}),
    /**
     * Platform legs send last / mark / index — the three engine's perp
     * branch actually evaluates (index price was added later, see
     * perpIndexPrice in monitor). This is still the second gate: only what
     * the dropdown offers passes here; missing one of the two places costs a
     * dead leg that lands in the spec with no matching price feed, showing
     * "监控中" (Monitoring) in the panel while providing zero protection.
     */
    ...(rule.src !== curSrc ? { triggerSource: perpRuleSource(rule.src) } : {}),
    ...(execution ? { execution } : {}),
  };
}

/**
 * Amend patch for the hard stop line (#225): `{ hardStopPrice: <price> }` =
 * set / change, `null` = remove, `undefined` = untouched.
 *
 * **Compare strings first, then prices**: the draft's ROE is converted from
 * the leg's price (two decimals), and converting back to a price is off by
 * rounding — with the user never touching that cell, comparing by price
 * would produce a phantom "hard stop changed", recorded in
 * manualOverrideFields, possibly even rejected because the converted price
 * crosses the current price. The user's cell matching the seeded value
 * character for character means untouched (same rule as legChanged's
 * "empty patch = no change").
 */
export function hardStopPatch(
  item: ConditionalOrderView,
  rule: Pick<PositionRuleDraft, 'kind' | 'hardStopPct'>,
  grid: {
    snapPx: (v: string) => number;
    priceDp: number;
    ctx: PositionCtx;
    /**
     * The ctx used **when the draft was seeded**. The comparison baseline
     * must be converted with it: while the dialog is open the panel polls
     * every 10s, and adding to the position / changing leverage changes the
     * live ctx's average entry or leverage, so a "seeded value" reconverted
     * with the live ctx no longer matches the draft's cell character for
     * character — with the hard stop untouched, any submit (even just
     * changing the callback) would move the line (long average 100 → 102,
     * the line at 95 moved to 96.9).
     * When the user really changes that cell, the price is converted back
     * with the live ctx, the same basis as the card's preview.
     */
    seedCtx?: PositionCtx | undefined;
  },
): { hardStopPrice: string | null } | undefined {
  if (rule.kind !== 'trailing') return undefined;
  const cur = item.trailing?.hardStopPrice;
  const seed = cur ? pctFromTrigger(grid.seedCtx ?? grid.ctx, 'roi', cur) : '';
  const want = (rule.hardStopPct ?? '').trim();
  if (want === seed) return undefined;
  if (want === '') return cur ? { hardStopPrice: null } : undefined;
  const px = grid.snapPx(triggerFromPct(grid.ctx, 'roi', want, grid.priceDp));
  if (!(px > 0) || (cur !== undefined && px === Number(cur))) return undefined;
  return { hardStopPrice: decStr(px, grid.priceDp || 8) };
}

/**
 * The grid all three carriers' amend patches need (usePerpPriceGrid provides
 * it directly)
 */
export interface LegGrid {
  snapPx: (v: string) => number;
  snapQty: (v: string) => number;
  priceDp?: number | undefined;
  qtyDp?: number | undefined;
  /**
   * Needed when a platform trailing leg changes its hard stop (#225): the
   * ROE ↔ price conversion baseline. Absent = don't change it
   */
  ctx?: PositionCtx | undefined;
  /**
   * The ctx at draft seeding time (see "comparison baseline" in
   * hardStopPatch); absent = ctx
   */
  seedCtx?: PositionCtx | undefined;
}

/**
 * The **execution** part of exchange legs and plan-order legs (market ↔
 * limit + the order price when limit).
 *
 * Separate from the platform legs' `conditionalExecutionPatch` because for
 * these two carriers the limit cell holds an **absolute order price** rather
 * than an offset (`limitMode='price'`), and execution has its own fields in
 * each exchange's amend API (see the adapter's AmendPositionTpslLeg).
 *
 * Two rules, from the same source as `platformLegPatch`:
 * - **send only fields actually changed**: if the order price aligns to the
 *   same tick as the original, don't send it. The cost of always sending is,
 *   for platform legs, permanently blocking automatic re-anchoring (see the
 *   section below), and for these two carriers, "overwriting a value just
 *   changed elsewhere with a reading from ten seconds ago" — for unsent
 *   fields the server sends back the exchange's live reading, and sending
 *   one preempts that;
 * - **always send the order price when switching to limit**: the leg is
 *   currently market and has no order price to compare, so "same as the
 *   original" doesn't apply here. The server must receive it too (the
 *   schema's refine blocks it otherwise), and not sending it is a submit
 *   doomed to fail.
 */
function nativeExecPatch(
  cur: { execution: 'market' | 'limit'; orderPrice?: string | undefined },
  rule: PositionRuleDraft,
  grid: LegGrid,
): { execution?: 'market' | 'limit'; orderPrice?: string } {
  const dp = grid.priceDp || 8;
  const execChanged = rule.exec !== cur.execution;
  if (rule.exec === 'market') {
    // In market mode that cell is hidden, so stale draft values are never
    // sent (the server would reject them anyway)
    return execChanged ? { execution: 'market' } : {};
  }
  const px = grid.snapPx(rule.limit);
  const priceChanged =
    px > 0 && (execChanged || px !== Number(cur.orderPrice ?? 0));
  return {
    ...(execChanged ? { execution: 'limit' as const } : {}),
    ...(priceChanged ? { orderPrice: decStr(px, dp) } : {}),
  };
}

/**
 * For the two native carriers, "switched to limit but without a usable order
 * price" — **the submit gate must use this**, not a separate copy in the
 * dialog (review #2).
 *
 * The check must use **the same number** as `nativeExecPatch`: that one
 * accepts only after `snapPx` aligns to tick (`px > 0`), while the dialog
 * used `pnum(rule.limit) > 0`. The two predicates diverge on one kind of
 * input — a price smaller than half a step (0.000004 on a contract with
 * tick 0.00001): `pnum` says there's a value, `snapPx` aligns it to 0. So
 * the confirm button is enabled while the patch has no orderPrice, and
 * what's sent is a `{execution:'limit'}` the schema always rejects. It hides
 * especially well on shorts: `limitBound`'s 5% tolerance band only blocks
 * "above the upper bound", not a price approaching 0.
 *
 * Doesn't apply to platform-monitored legs: that cell is an offset, and
 * empty = no offset, a legitimate choice.
 */
export function nativeLimitMissing(
  rule: Pick<PositionRuleDraft, 'exec' | 'limit'>,
  grid: Pick<LegGrid, 'snapPx'>,
): boolean {
  return rule.exec === 'limit' && !(grid.snapPx(rule.limit) > 0);
}

/**
 * Amend patch for an exchange leg (leg-neutral field names, mapped to
 * endpoint params by the caller with a `takeProfit` / `stopLoss` prefix).
 * Same source of truth as `legChanged`.
 */
export function exchangeLegPatch(
  leg: PositionTpslLeg,
  rule: PositionRuleDraft,
  grid: LegGrid,
): {
  triggerPrice?: string;
  execution?: 'market' | 'limit';
  orderPrice?: string;
  triggerSource?: PerpRuleSource;
} {
  const trig = grid.snapPx(rule.trigger);
  return {
    ...(trig > 0 && trig !== Number(leg.triggerPrice)
      ? { triggerPrice: decStr(trig, grid.priceDp || 8) }
      : {}),
    ...(rule.src !== leg.source
      ? { triggerSource: perpRuleSource(rule.src) }
      : {}),
    ...nativeExecPatch(
      { execution: leg.execution, orderPrice: leg.orderPrice },
      rule,
      grid,
    ),
  };
}

/**
 * Amend patch for a plan-order leg (field names are those of
 * amendPerpPlanOrderRequest).
 */
export function planLegPatch(
  o: PerpPlanOrder,
  rule: PositionRuleDraft,
  grid: LegGrid,
): {
  triggerPrice?: string;
  price?: string;
  quantity?: string;
  execution?: 'market' | 'limit';
  triggerSource?: PerpRuleSource;
} {
  /**
   * The trigger price is **not aligned to the nearest tick in the
   * frontend** and is sent as is (#404): the exchange re-infers rises
   * above/falls below from "new trigger price vs current price", and
   * nearest alignment could push an SL hugging the current price to the
   * other side. Directional alignment is done by the server's
   * amendPerpPlanOrder, which returns no_changes if the aligned value equals
   * the original. Definition in planTriggerPriceStr. The other two carriers
   * (exchange position legs, platform legs) take direction from the leg
   * kind, not the current price, so they still align to the nearest tick.
   */
  const trig = Number(rule.trigger);
  /**
   * This reads **coin amounts**: the amend entry point doesn't enable the
   * percent track (`allowQtyPct` is on only for the position's "自定义规则"
   * (Custom rules) entry, which converts in its own submit), so no
   * conversion here.
   *
   * An assertion rather than converting in place: if that prop is ever
   * passed into the amend dialog, a percent-track "50" would be amended as
   * 50 coins — writing dozens of times the whole position into a real
   * order. Better to blow up on the spot.
   */
  if (rule.qtyPct === true) {
    throw new Error('planLegPatch: percent-track qty reached the amend path');
  }
  const qty = grid.snapQty(rule.qty);
  const { execution, orderPrice } = nativeExecPatch(
    { execution: o.execution, orderPrice: o.price },
    rule,
    grid,
  );
  return {
    ...(trig > 0 && trig !== Number(o.triggerPrice)
      ? { triggerPrice: planTriggerPriceStr(rule.trigger, grid.priceDp ?? 0) }
      : {}),
    ...(orderPrice !== undefined ? { price: orderPrice } : {}),
    ...(qty > 0 && qty !== Number(o.quantity)
      ? { quantity: decStr(qty, grid.qtyDp || 8) }
      : {}),
    ...(execution !== undefined ? { execution } : {}),
    ...(rule.src !== o.triggerSource
      ? { triggerSource: perpRuleSource(rule.src) }
      : {}),
  };
}

/**
 * Only a change if it differs from the original after tick alignment
 * (half-step rule same as each amend dialog).
 *
 * Compare **numbers**, not strings (4c review #15): '8800' and '8800.0' are
 * the same price; all three carriers align to tick before comparing, and
 * callbacks compare numerically too.
 *
 * The check is always **derived from the patch itself** (empty patch = no
 * change), never a separate comparison: the lesson of #174 is that "a field
 * is editable but the change check lags" and "the check says changed but
 * the patch lacks that field" are two faces of the same defect, and two
 * separate copies always diverge.
 */
export function legChanged(
  target: PerpLegAmendTarget,
  rule: PositionRuleDraft,
  grid: LegGrid,
): boolean {
  if (target.carrier === 'exchange') {
    return Object.keys(exchangeLegPatch(target.leg, rule, grid)).length > 0;
  }
  if (target.carrier === 'plan') {
    return Object.keys(planLegPatch(target.order, rule, grid)).length > 0;
  }
  const c = target.item;
  if (rule.kind === 'trailing') {
    const cur = pnum(c.trailing?.callbackPct ?? c.trailing?.callbackAbs);
    const next = pnum(rule.cb);
    return (
      (next > 0 && next !== cur) ||
      conditionalExecutionPatch(c.execution, rule) !== undefined ||
      // Hard stop (#225): the check and the patch are the same function
      (grid.ctx !== undefined &&
        hardStopPatch(c, rule, {
          snapPx: grid.snapPx,
          priceDp: grid.priceDp ?? 0,
          ctx: grid.ctx,
          seedCtx: grid.seedCtx,
        }) !== undefined)
    );
  }
  const next = grid.snapPx(rule.trigger);
  return (
    (next > 0 && next !== Number(c.trigger?.price ?? 0)) ||
    // Execution / limit offset count as changes too — comparing only the
    // trigger price would leave the confirm button gray after switching
    // "市价" (Market) to "限价" (Limit) (same class as 4c review #5: field
    // editable but the change check lags = can't submit)
    conditionalExecutionPatch(c.execution, rule) !== undefined
  );
}
