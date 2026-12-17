import type {
  ActivityOrder,
  AmendPerpOrderTpslRequest,
  ExchangeId,
} from '@hoko/schemas';
import { t } from '@/i18n';
import { snapToStep } from '@/lib/grid';
import {
  type AttachedLegPatchDraft,
  attachedLegPatch,
  limitSideProblem,
  newRule,
  type PositionCtx,
  type PositionRuleDraft,
  type PriceGrid,
  pctFromTrigger,
  ruleComplete,
  sameAsSeed,
  triggerSideError,
} from '@/lib/position-tpsl-rules';
import { decimalsOf } from '@/lib/price-format';
import type { AccountScoped } from '@/lib/trade-account';
import { shiftedLimit } from '@/lib/vela/tpsl-amend';

/**
 * The submit computation of an in-flight order's attached TP/SL (4c),
 * shared by `PerpOrderTpslDialog` and the chart's direct submit (#1664):
 * seed the live legs → replace / add / drop one side → `attachedLegPatch`
 * snapped to the grid → `triggerSideError` against the order price → the
 * request body. One copy on purpose: before #1664 the chart always opened
 * the dialog because this lived only inside it, and a second hand-written
 * copy on the chart would be a second submission path that drifts (which
 * legs count as present, how the grid snaps, which anchor judges direction).
 */

export type OrderTpslSide = 'tp' | 'sl';
type AttachedLeg = NonNullable<ActivityOrder['perpTpsl']>[number];
type LegName = AttachedLeg['leg'];

const legOf = (side: OrderTpslSide): LegName =>
  side === 'tp' ? 'takeProfit' : 'stopLoss';
const sideOf = (leg: LegName): OrderTpslSide =>
  leg === 'takeProfit' ? 'tp' : 'sl';

/**
 * The anchor legs are judged against: the order price (legs only exist once
 * it fills, so "fires immediately once placed" is relative to it)
 */
export function orderTpslEntry(
  order: Pick<ActivityOrder, 'price' | 'avgFillPrice'>,
): number {
  return Number(order.price) || Number(order.avgFillPrice) || 0;
}

/**
 * `leverage` = the fallback when the order froze none (same source as the
 * panel's orderLeverageBadge)
 */
export function orderTpslCtx(
  order: Pick<
    ActivityOrder,
    'price' | 'avgFillPrice' | 'leverage' | 'quantity' | 'side'
  >,
  leverage?: number | undefined,
): PositionCtx {
  return {
    entry: orderTpslEntry(order),
    lev: order.leverage ?? leverage ?? 1,
    qty: Number(order.quantity) || 0,
    long: order.side === 'buy',
  };
}

/**
 * "Is a leg really resting on this side right now" — `registered === false`
 * **doesn't count**, nor do platform legs (amended in the conditional-order
 * tabs, never through this request).
 *
 * The tri-state definition (schemas/perp.ts) is fixed: `false` = main order
 * accepted but this leg not registered, **protection missing**. Treating it
 * like `true` has two consequences: the panel shows the gap as "已设" (Set),
 * and the most natural remedy (resubmitting as is) is judged "no change"
 * since the values didn't change, so the confirm button stays gray (4c
 * review #4). Absent (unverified) still counts as "present" — that's
 * unknown, not absent.
 */
export function orderTpslLiveLegs(
  order: Pick<ActivityOrder, 'perpTpsl'>,
): AttachedLeg[] {
  return (order.perpTpsl ?? []).filter(
    (l) => l.carrier !== 'platform' && l.registered !== false,
  );
}

/** Any leg on the platform carrier: the request can't touch this order's legs */
export function orderTpslPlatformCarrier(
  order: Pick<ActivityOrder, 'perpTpsl'>,
): boolean {
  return (order.perpTpsl ?? []).some((l) => l.carrier === 'platform');
}

/**
 * The fields compared to tell "changed elsewhere since the seed": the
 * dialog refuses to submit over a seed that no longer matches the list
 */
export function orderTpslLegsKey(legs: readonly AttachedLeg[]): string {
  return JSON.stringify(
    legs.map((l) => [l.leg, l.triggerPrice, l.source, l.orderPrice]),
  );
}

/** What the chart (or the order table) asks the draft to start from */
export interface OrderTpslEdit {
  /**
   * This side gets the focus: an existing leg is expanded (its trigger
   * replaced by `trigger` when given), a missing one is added as a new
   * fixed rule with the new-rule defaults (`newRule` →
   * `PERP_NEW_RULE_DEFAULTS`), quantity = the whole order
   */
  focusSide?: OrderTpslSide | undefined;
  trigger?: string | undefined;
  /** This side's leg is dropped (the × on its chart line) */
  removeSide?: OrderTpslSide | undefined;
  /**
   * A limit leg's order price moves with its trigger (`shiftedLimit`, same
   * as dragging a position's leg, #1049): a limit left where it was can end
   * up past the new trigger. Both the chart's direct amend and the dialog
   * set it. The dialog used to leave it off ("the cell is on screen, the
   * user moves it") — in practice nobody looked at the limit cell after
   * dragging the trigger, and a TP moved from 39.33 to 37.65 kept a 39.33
   * sell limit (#2041). Typing a new trigger in the card follows too
   * (`limitFollowingTrigger`)
   */
  shiftLimit?: boolean | undefined;
}

// ⚠️ There's another copy of this same-shaped leg → draft mapping
// (perp-leg-drafts' draftOf); check it when changing this one (the third
// copy, in the position's "自定义规则" (Custom rules), was removed with #715:
// that screen no longer puts placed legs into the editor)
export function orderTpslSeedRules(
  seed: readonly AttachedLeg[],
  ctx: PositionCtx,
  edit: OrderTpslEdit = {},
): PositionRuleDraft[] {
  const { focusSide, trigger: moved, removeSide, shiftLimit } = edit;
  const dragged = (side: OrderTpslSide) =>
    side === focusSide && moved !== undefined ? moved : undefined;
  const seeded = seed
    .filter((l) => sideOf(l.leg) !== removeSide)
    .map((l) => {
      const side = sideOf(l.leg);
      const trigger = dragged(side) ?? l.triggerPrice;
      const exec = l.orderPrice ? 'limit' : 'market';
      const limit = l.orderPrice ?? '';
      return newRule(side, 'fixed', {
        id: `orig:${l.leg}`,
        src: l.source,
        trigger,
        pct: pctFromTrigger(ctx, 'roi', trigger),
        qty: String(ctx.qty),
        exec,
        limit:
          shiftLimit && trigger !== l.triggerPrice
            ? shiftedLimit(
                { kind: 'fixed', exec, limit },
                l.triggerPrice,
                trigger,
              )
            : limit,
        open: side === focusSide,
      });
    });
  // The focused side has no leg yet: add an empty one (an incomplete new leg
  // isn't included in the patch; the dialog's submit stays gray as
  // "incomplete")
  if (!focusSide || seeded.some((r) => r.side === focusSide)) return seeded;
  const trigger = dragged(focusSide);
  return [
    ...seeded,
    newRule(focusSide, 'fixed', {
      qty: String(ctx.qty),
      ...(trigger === undefined
        ? {}
        : { trigger, pct: pctFromTrigger(ctx, 'roi', trigger) }),
    }),
  ];
}

export interface OrderTpslPatches {
  takeProfit: AttachedLegPatchDraft | undefined;
  stopLoss: AttachedLegPatchDraft | undefined;
}

/** Each side's submit patch: spec / delete / unchanged (undefined) */
export function orderTpslPatches(
  rules: readonly PositionRuleDraft[],
  seed: readonly AttachedLeg[],
  grid: PriceGrid,
): OrderTpslPatches {
  const patchOf = (leg: LegName) =>
    attachedLegPatch(
      rules.find((r) => r.side === sideOf(leg)),
      seed.find((l) => l.leg === leg),
      grid,
    );
  return {
    takeProfit: patchOf('takeProfit'),
    stopLoss: patchOf('stopLoss'),
  };
}

/**
 * Why the draft can't be submitted, one entry per offending rule.
 * Completeness/direction are validated only for **changed** rules (same
 * basis as OptionLegsEditor's #6): a leg identical to the seed isn't
 * submitted this time, so validating it is pointless — and it may well
 * already sit on the wrong side (the main order's price was amended past the
 * existing tp); validating it too would leave the user unable even to delete
 * it (second review round #4).
 */
export function orderTpslProblems(
  rules: readonly PositionRuleDraft[],
  seed: readonly AttachedLeg[],
  ctx: PositionCtx,
  grid: PriceGrid,
): string[] {
  return rules
    .filter(
      (r) =>
        !sameAsSeed(
          r,
          seed.find((l) => l.leg === legOf(r.side)),
          grid,
        ),
    )
    .flatMap((r) => {
      if (!ruleComplete(r)) return [t('tpsl-incomplete')];
      if (triggerSideError(ctx, r, ctx.entry)) {
        return [t('tpsl-trigger-price-wrong-side')];
      }
      const limit = limitSideProblem(ctx, r);
      return limit ? [limit] : [];
    });
}

export function orderTpslDirty(p: OrderTpslPatches): boolean {
  return p.takeProfit !== undefined || p.stopLoss !== undefined;
}

export function orderTpslRequest(
  order: Pick<ActivityOrder, 'accountId' | 'orderId' | 'ref'>,
  exchange: ExchangeId,
  p: OrderTpslPatches,
): AccountScoped<AmendPerpOrderTpslRequest> {
  return {
    exchange,
    accountId: order.accountId,
    symbol: order.ref.symbol,
    orderId: order.orderId,
    ...(p.takeProfit ? { takeProfit: p.takeProfit } : {}),
    ...(p.stopLoss ? { stopLoss: p.stopLoss } : {}),
  };
}

/**
 * The price grid from a contract tick: usePerpPriceGrid's formula without
 * the instrument query. The chart's `tick` *is* the instrument's tickSize
 * (the perps page reads it from the same query), so the chart snaps where
 * the dialog would
 */
export function orderTpslGrid(tick: string | undefined): PriceGrid {
  const step = Number(tick) || 0;
  const priceDp = decimalsOf(tick);
  return {
    priceDp,
    snapPx: (v) => {
      const n = Number(v);
      return n > 0 && step > 0 ? snapToStep(n, step, priceDp) : n;
    },
  };
}

/**
 * The chart's direct submit (#1664, with the #1039 switch off): the same
 * seed → patch → check as the dialog, on the order as the list has it at
 * release.
 *
 * - `dialog`: this order's legs aren't editable by this request at all
 *   (reduce-only, platform carrier, no order price) — the dialog says why;
 * - `refused`: the draft fails the dialog's own checks (toast the reason);
 * - `unchanged`: nothing to send (dragged back onto the same grid price).
 */
export type OrderTpslDirectPlan =
  | { kind: 'submit'; req: AccountScoped<AmendPerpOrderTpslRequest> }
  | { kind: 'unchanged' }
  | { kind: 'refused'; reason: string }
  | { kind: 'dialog' };

export function planOrderTpslDirect(args: {
  order: ActivityOrder;
  exchange: ExchangeId;
  edit: OrderTpslEdit;
  grid: PriceGrid;
  leverage?: number | undefined;
}): OrderTpslDirectPlan {
  const { order, exchange, edit, grid } = args;
  const ctx = orderTpslCtx(order, args.leverage);
  if (order.reduceOnly || orderTpslPlatformCarrier(order) || !(ctx.entry > 0))
    return { kind: 'dialog' };
  const seed = orderTpslLiveLegs(order);
  const rules = orderTpslSeedRules(seed, ctx, edit);
  const problems = orderTpslProblems(rules, seed, ctx, grid);
  if (problems[0] !== undefined)
    return { kind: 'refused', reason: problems[0] };
  const patches = orderTpslPatches(rules, seed, grid);
  if (!orderTpslDirty(patches)) return { kind: 'unchanged' };
  return { kind: 'submit', req: orderTpslRequest(order, exchange, patches) };
}
