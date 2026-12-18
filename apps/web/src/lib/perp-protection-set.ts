import type {
  ConditionalOrderView,
  PerpPanelPosition,
  PerpPlanOrder,
  PerpProtectionCarrier,
  PerpProtectionExistingOrigin,
  PerpProtectionLeg,
  PerpProtectionRemoval,
  PerpProtectionSetRequestInput,
} from '@hoko/schemas';
import {
  breakevenOnBy,
  formatDecimal,
  perpBreakevenFeePct,
  perpBreakevenHold,
  perpBreakevenLine,
  perpProtectionBreakevenBlocker,
  perpProtectionLadderBlocker,
  perpProtectionTargetCarrier,
  stopLineCrossed,
  withHeldFloor,
} from '@hoko/schemas';
import {
  armedLineOf,
  backstopFate,
  backstopPlanned,
} from './breakeven-backstop';
import {
  type BreakevenFloor,
  breakevenFloorOf,
  floorHeldAt,
  userPriceUnderFloor,
} from './breakeven-floor-hint';
import {
  draftOf,
  exchangeLegPatch,
  type LegGrid,
  type PerpLegAmendTarget,
  planLegPatch,
} from './perp-leg-drafts';
import {
  limitOrderPrice,
  type PositionCtx,
  type PositionRuleDraft,
  perpRuleSource,
  pnum,
  ruleQty,
  triggerFromPct,
} from './position-tpsl-rules';
import { decimalsOf } from './price-format';

/**
 * "修改止盈止损 › 清单" (Modify TP/SL › List) — pure computation for the perp
 * position **protection set editor** (#958, epic #954, plan "Perp Position
 * Protection Set Plan" §3.2): attached legs → card drafts (with CAS
 * baseline), drafts → the `PUT /perps/positions/protection` request,
 * classification of preview changes, breakeven conditions. No React; tests
 * live alongside.
 *
 * Basis (this is exactly the difference from the replaced "自定义规则" (custom
 * rules), #715): attached to an **already existing** position, the trigger
 * price is an absolute price, close size is a coin amount, and the limit is
 * an absolute order price — type 68 000 and it rests at 68 000, no longer
 * converted into a distance relative to the average price and then back per
 * lot cost.
 */

/**
 * An attached leg's identity and what it looked like when opened (CAS
 * baseline + the baseline for "changed or not")
 */
export interface ExistingLeg {
  carrier: PerpProtectionCarrier;
  origin: PerpProtectionExistingOrigin;
  side: 'tp' | 'sl';
  /**
   * Draft at seeding time (for comparison; stored apart from the edited
   * one)
   */
  seed: PositionRuleDraft;
  /**
   * Effective trigger price raised by breakeven (platform legs, #743): the
   * collapsed row prints this, not the original price on the spec
   */
  effectiveTriggerPrice?: string | undefined;
  /**
   * Breakeven floor under a fixed platform SL (#1511): the row note names
   * it, warns when the edited stop is held at it, and the change preview
   * prints it as the line in effect
   */
  breakevenFloor?: BreakevenFloor | undefined;
  /**
   * The user's own stop price when the floor (= the seeded trigger) is the
   * line in effect (#1511): the seed shows the floor, so this is the only
   * place the user's number survives
   */
  floorUserPrice?: string | undefined;
  /**
   * Activation price of a platform trailing leg (the draft stores only ROE;
   * submission needs the original price)
   */
  activationPrice?: string | undefined;
  /**
   * A platform stop's breakeven as stored (#1580): the preview lists a
   * submit that switches it as a change
   */
  breakevenAfterTp?: boolean | undefined;
  /**
   * A platform stop's breakeven mode is the ladder (#2232,
   * `breakevenMode: 'ladder'`): like `breakevenAfterTp`, the submit restates
   * it on every regrouped stop, so switching the ladder alone is a write the
   * preview lists (2026-12-18: it wasn't, and with breakeven already on the
   * footer read "确认 0 项变更" and stayed disabled)
   */
  breakevenLadder?: boolean | undefined;
  /**
   * A platform leg's group (#1539 third review L3): removing a stop speaks
   * for the backstop of its own group only, as on the server
   */
  groupId?: string | undefined;
  /**
   * Exchange attached order id: the other leg of the same order (Bitget's two
   * legs are one order)
   */
  orderId?: string | undefined;
}

export interface ProtectionSeed {
  drafts: PositionRuleDraft[];
  existing: Record<string, ExistingLeg>;
}

type Triggers = {
  exchangeSide: readonly PerpPlanOrder[];
  platformSide: readonly ConditionalOrderView[];
};

/**
 * An order price computed from other prices (trigger ∓ offset, a limit moved
 * with its trigger), printed with **as many decimals as its sources carry**,
 * never fewer than 8.
 *
 * A fixed 8 loses the tail on contracts whose tick is below 1e-8 (OKX
 * SHIB-USDT-SWAP ticks at 1e-9, Bitget PEPEUSDT prints 10 decimals): a short's
 * limit resting at its 0.000007123 trigger became 0.00000712 — **below** the
 * trigger, the hard-to-fill side for a buy. That was a silent 3-tick
 * difference until every leg's limit got judged against its trigger (#2041
 * review): then an untouched leg blocked the whole set, here and on the
 * server (`limit_price_beyond_trigger`), naming a price nobody typed.
 *
 * Rounding at the sources' own precision can't cross the trigger: the trigger
 * is on that grid, and rounding to a grid is monotone. `formatDecimal` still
 * trims binary noise (`69797.729999999996` → `69797.73`).
 */
export function derivedPriceString(
  px: number,
  ...sources: readonly (string | undefined)[]
): string {
  return formatDecimal(px, Math.max(8, ...sources.map((s) => decimalsOf(s))));
}

/**
 * Platform legs store an **offset**, while this screen takes an **absolute
 * order price**: seeding converts back to the order price (the offset always
 * points toward "easier to fill": closing long sells downward, closing short
 * buys upward). Offset absent = rest at the trigger price. Precision follows
 * the leg's own strings (`derivedPriceString`).
 */
export function platformLimitPrice(
  item: ConditionalOrderView,
  long: boolean,
): string | undefined {
  const exec = item.execution;
  if (exec?.type !== 'limit') return undefined;
  const trigger = item.trigger?.price;
  const trig = Number(trigger);
  if (!(trig > 0)) return undefined;
  const off =
    exec.limitOffsetAbs !== undefined
      ? Number(exec.limitOffsetAbs)
      : exec.limitOffsetPct !== undefined
        ? (trig * Number(exec.limitOffsetPct)) / 100
        : 0;
  const px = long ? trig - off : trig + off;
  return px > 0
    ? derivedPriceString(px, trigger, exec.limitOffsetAbs)
    : undefined;
}

/**
 * The position's live breakeven backstops that still have a job (#1539
 * re-review A/B): listed in `platformBackstops`, with the conditional-order
 * view at hand and not `backstopRetired`. The server answers "has a job"
 * with the one rule in @hoko/schemas; this only looks the answer up. Views
 * not read yet → none (callers that must not guess wait for `triggers`).
 */
export function liveBackstopsOf(
  p: Pick<PerpPanelPosition, 'platformBackstops'>,
  triggers: Pick<Triggers, 'platformSide'> | undefined,
): ConditionalOrderView[] {
  if (!triggers) return [];
  return (p.platformBackstops ?? []).flatMap((b) => {
    const v = triggers.platformSide.find((o) => o.id === b.conditionalId);
    return v && v.backstopRetired !== true ? [v] : [];
  });
}

/**
 * Has a TP of this position already filled — the breakeven blocker's
 * `tpFilled` (#1539 re-review B). The server's answer per leg
 * (`breakevenTpFilled` on the views of the position's platform legs and
 * backstops), OR-ed the way the server ORs the legs a submit names; never
 * inferred here. Views not read yet → false (the blocker then behaves as
 * before TP1, the conservative side).
 */
export function tpFilledOf(
  p: Pick<PerpPanelPosition, 'platformTpsl' | 'platformBackstops'>,
  triggers: Pick<Triggers, 'platformSide'> | undefined,
): boolean {
  if (!triggers) return false;
  const ids = new Set([
    ...(p.platformTpsl ?? []).map((l) => l.conditionalId),
    ...(p.platformBackstops ?? []).map((b) => b.conditionalId),
  ]);
  return triggers.platformSide.some(
    (v) => ids.has(v.id) && v.breakevenTpFilled === true,
  );
}

/**
 * Whether the position's breakeven is on. Every submit of the protection
 * set must send it back (left out, an active breakeven is turned off) — the
 * editor and the chart hosts each computed it inline (2026-10-21 review),
 * now one place, and the rule itself is `breakevenOnBy` in @hoko/schemas:
 * a platform stop's `breakevenAfterTp` decides; with no platform stop, a
 * backstop that still has a job means on (#1539 re-review B). Native stops
 * can't carry breakeven and don't count either way (#1539 third review 3).
 */
export function breakevenOnOf(
  p: Pick<PerpPanelPosition, 'platformTpsl' | 'platformBackstops'>,
  triggers: Pick<Triggers, 'platformSide'> | undefined,
): boolean {
  return breakevenOnBy({
    platformStops: (p.platformTpsl ?? [])
      .filter((l) => l.leg === 'stopLoss')
      .map((l) => ({
        breakevenAfterTp: triggers?.platformSide.find(
          (o) => o.id === l.conditionalId,
        )?.breakevenAfterTp,
      })),
    backstopLive: liveBackstopsOf(p, triggers).length > 0,
  });
}

/**
 * Whether the position's breakeven is the ladder (#2232): any of its live
 * platform stops or backstops says so (`breakevenMode` on the view, the
 * submit writes one mode on all of them). Every submit sends it back next
 * to `breakeven`, like `breakevenOnOf`: left out, the server's regroup
 * restates the stops as plain breakeven and the ladder is gone after any
 * chart edit.
 */
export function ladderOnOf(
  p: Pick<PerpPanelPosition, 'platformTpsl' | 'platformBackstops'>,
  triggers: Pick<Triggers, 'platformSide'> | undefined,
): boolean {
  if (!triggers) return false;
  const ids = new Set([
    ...(p.platformTpsl ?? [])
      .filter((l) => l.leg === 'stopLoss')
      .map((l) => l.conditionalId),
    ...(p.platformBackstops ?? []).map((b) => b.conditionalId),
  ]);
  return triggers.platformSide.some(
    (v) => ids.has(v.id) && v.breakevenMode === 'ladder',
  );
}

/**
 * Attached legs of the three carriers → card drafts. The full objects of plan
 * order legs and platform legs are in the conditional-order query (list rows
 * only have ids); the ones that can't be read are reported in `missing` — the
 * caller refreshes the read source before seeding, rather than opening the
 * editor with an incomplete draft (that draft would be submitted back as the
 * user's target).
 */
export function seedProtection(
  p: PerpPanelPosition,
  triggers: Triggers | undefined,
  ctx: PositionCtx,
): ProtectionSeed & { missing: string[] } {
  const drafts: PositionRuleDraft[] = [];
  const existing: Record<string, ExistingLeg> = {};
  const missing: string[] = [];
  const add = (draft: PositionRuleDraft, leg: Omit<ExistingLeg, 'seed'>) => {
    const d = { ...draft, open: false };
    drafts.push(d);
    existing[d.id] = { ...leg, seed: d };
  };
  for (const l of p.tpsl ?? []) {
    const target = { carrier: 'exchange', leg: l } as const;
    add(draftOf(target, ctx), {
      carrier: 'exchange',
      side: l.leg === 'takeProfit' ? 'tp' : 'sl',
      orderId: l.orderId,
      origin: nativeExistingOrigin(target),
    });
  }
  for (const l of p.planTpsl ?? []) {
    const order = triggers?.exchangeSide.find(
      (o) => o.planOrderId === l.planOrderId,
    );
    if (!order) {
      missing.push(l.planOrderId);
      continue;
    }
    const target = { carrier: 'plan', order, leg: l.leg } as const;
    add(draftOf(target, ctx), {
      carrier: 'plan',
      side: l.leg === 'takeProfit' ? 'tp' : 'sl',
      origin: nativeExistingOrigin(target),
    });
  }
  for (const l of p.platformTpsl ?? []) {
    const item = triggers?.platformSide.find((o) => o.id === l.conditionalId);
    if (!item || item.revision === undefined) {
      missing.push(l.conditionalId);
      continue;
    }
    const base = draftOf({ carrier: 'platform', item, leg: l.leg }, ctx);
    const limit = platformLimitPrice(item, ctx.long);
    const draft: PositionRuleDraft = {
      ...base,
      // Limits on this screen are always absolute order prices (trailing legs
      // are market only, see locksOf)
      ...(base.kind === 'fixed' ? { limit: limit ?? '', limitAbs: false } : {}),
    };
    add(draft, {
      carrier: 'platform',
      side: l.leg === 'takeProfit' ? 'tp' : 'sl',
      origin: {
        type: 'existing',
        carrier: 'platform',
        conditionalId: l.conditionalId,
        seen: { revision: item.revision },
      },
      ...(l.effectiveTriggerPrice
        ? { effectiveTriggerPrice: l.effectiveTriggerPrice }
        : {}),
      ...floorFactsOf(item),
      ...(item.trailing
        ? { activationPrice: item.trailing.activationPrice }
        : {}),
      ...(item.breakevenAfterTp ? { breakevenAfterTp: true } : {}),
      ...(item.breakevenMode === 'ladder' ? { breakevenLadder: true } : {}),
      ...(item.groupId ? { groupId: item.groupId } : {}),
    });
  }
  return { drafts, existing, missing };
}

/** #1511: the floor facts an existing platform leg carries (see ExistingLeg) */
function floorFactsOf(
  item: ConditionalOrderView,
): Pick<ExistingLeg, 'breakevenFloor' | 'floorUserPrice'> {
  const floor = breakevenFloorOf(item);
  if (!floor) return {};
  const user = userPriceUnderFloor(item);
  return { breakevenFloor: floor, ...(user ? { floorUserPrice: user } : {}) };
}

type NativeTarget = Extract<
  PerpLegAmendTarget,
  { carrier: 'exchange' | 'plan' }
>;

/**
 * A resting native leg's identity and CAS baseline as the protection set
 * names it. One definition for the editor's seeding and the order tab's row
 * amend (#1489): two copies of `seen` drift, and a baseline that disagrees
 * with what the server reads is a 409 `protection_stale` on every submit.
 */
export function nativeExistingOrigin(
  target: NativeTarget,
): Extract<PerpProtectionExistingOrigin, { carrier: 'exchange' | 'plan' }> {
  if (target.carrier === 'exchange') {
    const l = target.leg;
    return {
      type: 'existing',
      carrier: 'exchange',
      orderId: l.orderId,
      seen: {
        triggerPrice: l.triggerPrice,
        ...(l.quantity ? { quantity: l.quantity } : {}),
        ...(l.orderPrice ? { orderPrice: l.orderPrice } : {}),
        source: l.source,
      },
    };
  }
  const o = target.order;
  return {
    type: 'existing',
    carrier: 'plan',
    planOrderId: o.planOrderId,
    seen: {
      triggerPrice: o.triggerPrice,
      quantity: o.quantity,
      ...(o.price ? { orderPrice: o.price } : {}),
      source: o.triggerSource,
    },
  };
}

/**
 * Can the order tab's row amend send this position's native row through the
 * protection set (#1489)? Only when the position's breakeven is **known to
 * be off**.
 *
 * The row request names only that row's legs and must say `breakeven`.
 * Saying `true` makes the server's target carrier the platform
 * (`perpProtectionTargetCarrier`), so the named native leg is **migrated** to
 * Hoko monitoring instead of amended — not what "change this price" means
 * (and a TP-only row would get a breakeven backstop it never asked for).
 * Saying `false` while breakeven is on would amend in place today (the flag
 * only reaches platform legs a request writes, and this one writes none), but
 * it tells the server the set has no breakeven when it does; one server
 * change that reads the flag set-wide would then quietly switch it off. So a
 * breakeven-on position, or one whose platform legs aren't read yet, keeps
 * the row's own native amend — the behaviour these rows had before #1489.
 */
export function rowAmendViaProtectionSet(
  p: Pick<PerpPanelPosition, 'platformTpsl' | 'platformBackstops'>,
  triggers: Pick<Triggers, 'platformSide'> | undefined,
): boolean {
  // A backstop counts as a platform leg here (#1539 third review 3): with no
  // platform stop it is what keeps breakeven on
  if (!p.platformTpsl?.length && !p.platformBackstops?.length) return true;
  return triggers !== undefined && !breakevenOnOf(p, triggers);
}

/**
 * One native leg of an order-tab row → its protection-set target (#1489).
 *
 * The target values come from the row's own amend patches
 * (`exchangeLegPatch` / `planLegPatch`), not from `legOfDraft`: those carry
 * the alignment this dialog always had (exchange legs snap to the nearest
 * tick; plan triggers go out unaligned for the server's directional
 * alignment, #404), and the change check (`legChanged`) is built on them —
 * a second conversion here could call a leg changed that the patch says
 * isn't, or the reverse. Untouched fields go back as the seed read them, so
 * the server's diff against `seen` sends the exchange only what the user
 * changed.
 */
export function nativeRowLeg(args: {
  ref: string;
  target: NativeTarget;
  rule: PositionRuleDraft;
  grid: LegGrid;
  /**
   * Position size (base): an exchange leg the exchange states as "whole
   * position" has no size of its own to send back
   */
  positionQty: string;
}): PerpProtectionLeg {
  const { target, rule, grid } = args;
  let cur: {
    trigger: string;
    qty: string;
    execution: 'market' | 'limit';
    orderPrice: string | undefined;
    src: PerpProtectionLeg['src'];
  };
  let patch: {
    triggerPrice?: string;
    quantity?: string;
    execution?: 'market' | 'limit';
    orderPrice?: string;
    triggerSource?: PerpProtectionLeg['src'];
  };
  if (target.carrier === 'exchange') {
    const l = target.leg;
    cur = {
      trigger: l.triggerPrice,
      qty: l.quantity ?? args.positionQty,
      execution: l.execution,
      orderPrice: l.orderPrice,
      src: l.source,
    };
    patch = exchangeLegPatch(l, rule, grid);
  } else {
    const o = target.order;
    cur = {
      trigger: o.triggerPrice,
      qty: o.quantity,
      execution: o.execution,
      orderPrice: o.price,
      src: o.triggerSource,
    };
    const { price, ...rest } = planLegPatch(o, rule, grid);
    patch = { ...rest, ...(price !== undefined ? { orderPrice: price } : {}) };
  }
  const execution = patch.execution ?? cur.execution;
  const orderPrice = patch.orderPrice ?? cur.orderPrice;
  let exec: PerpProtectionLeg['exec'] = { type: 'market' };
  if (execution === 'limit') {
    // The dialog's gate (`nativeLimitMissing`) stops this; reaching here
    // would send a limit leg without the price the schema requires
    if (orderPrice === undefined) {
      throw new Error('nativeRowLeg: limit execution without an order price');
    }
    exec = { type: 'limit', price: orderPrice };
  }
  return {
    ref: args.ref,
    side: rule.side,
    kind: 'fixed',
    trigger: patch.triggerPrice ?? cur.trigger,
    qty: patch.quantity ?? cur.qty,
    exec,
    src: patch.triggerSource ?? cur.src,
    origin: nativeExistingOrigin(target),
  };
}

/**
 * The order tab's row amend as one protection-set request (#1489): only the
 * row's changed native legs, nothing removed, breakeven off (the caller
 * asked `rowAmendViaProtectionSet` first; why off in its comment). Legs the
 * request doesn't name are left as they are by the endpoint's contract, so
 * the position's other TP/SL — same side included — aren't touched.
 */
export function rowProtectionRequest(args: {
  p: PerpPanelPosition;
  legs: PerpProtectionLeg[];
  idempotencyKey: string;
}): PerpProtectionSetRequestInput & { accountId: string } {
  const { p } = args;
  return {
    exchange: p.ref.exchange,
    accountId: p.accountId,
    symbol: p.ref.symbol,
    positionSide: p.side,
    ...(p.marginMode ? { marginMode: p.marginMode } : {}),
    legs: args.legs,
    remove: [],
    breakeven: false,
    idempotencyKey: args.idempotencyKey,
  };
}

/**
 * The contract's size grid, both in base coin (`usePerpPriceGrid`):
 * `lotSize` the step every size must be a whole multiple of, `qtyDp` its
 * decimals. `lotSize` ≤ 0 = unknown, truncate by decimals only
 */
export interface QtyGrid {
  qtyDp: number;
  lotSize: number;
}

/**
 * Floor to a whole number of lots (truncate, not round: the extra bit closes
 * nothing; same basis as `snapToStep` / the engine flooring at trigger).
 *
 * By decimals alone isn't enough (#1430): a lot of 10 (qtyDp 0) or 0.05
 * (qtyDp 2) leaves 17 / 0.07 standing, and since #1427 the server answers
 * 422 `qty_off_grid` for any size this request sets off the lot grid
 * (`legQtyGridError`) — before, platform legs took it and floored at
 * trigger, plan orders failed at the exchange
 */
export function truncQty(v: number, grid: QtyGrid): string {
  if (!Number.isFinite(v) || v <= 0) return '';
  const { qtyDp, lotSize } = grid;
  if (lotSize > 0) {
    // Tolerance in lots, the same as the server's grid check
    // (`legQtyGridError`, 1e-6 of a lot): an absolute 1e-9 drops a whole lot
    // to float noise once v / lotSize passes ~1.7e7 (PR #1444 review:
    // 16777.314 on a 0.001 lot came out 16777.313)
    const lots = Math.floor(v / lotSize + 1e-6);
    return lots > 0 ? formatDecimal(lots * lotSize, qtyDp) : '';
  }
  const f = 10 ** qtyDp;
  return formatDecimal(Math.floor(v * f + 1e-9) / f, qtyDp);
}

/**
 * Close size on the draft (coin amount, truncated to the lot grid); the
 * percentage track converts once by position size
 */
export function draftQty(
  rule: PositionRuleDraft,
  ctx: PositionCtx,
  grid: QtyGrid,
): string {
  return truncQty(ruleQty(ctx, rule), grid);
}

const sameNum = (a: string | undefined, b: string | undefined) => {
  const x = pnum(a);
  const y = pnum(b);
  if (Number.isNaN(x) || Number.isNaN(y))
    return Number.isNaN(x) === Number.isNaN(y);
  return Math.abs(x - y) <= Math.max(1e-12, Math.abs(y) * 1e-9);
};

/**
 * Whether the user changed an attached leg's draft compared to when opened
 * (compares numbers, not strings)
 */
export function draftChanged(
  seed: PositionRuleDraft,
  rule: PositionRuleDraft,
  ctx: PositionCtx,
  grid: QtyGrid,
): boolean {
  if (rule.src !== seed.src) return true;
  if (rule.exec !== seed.exec) return true;
  if (rule.exec === 'limit' && !sameNum(rule.limit, seed.limit)) return true;
  if (draftQty(rule, ctx, grid) !== draftQty(seed, ctx, grid)) return true;
  if (rule.kind === 'trailing') return !sameNum(rule.cb, seed.cb);
  return !sameNum(rule.trigger, seed.trigger);
}

/** Draft → one leg in the request */
export function legOfDraft(
  rule: PositionRuleDraft,
  ex: ExistingLeg | undefined,
  ctx: PositionCtx,
  grid: QtyGrid & { priceDp: number },
): PerpProtectionLeg {
  const exec: PerpProtectionLeg['exec'] =
    rule.exec === 'limit' && rule.kind === 'fixed'
      ? { type: 'limit', price: limitOrderPrice(rule) }
      : { type: 'market' };
  const trigger =
    rule.kind === 'fixed'
      ? rule.trigger
      : ex?.activationPrice !== undefined
        ? // Attached trailing leg: the activation price is an established
          // fact (the amend rule locks it), carried back as is
          ex.activationPrice
        : rule.side === 'tp'
          ? triggerFromPct(ctx, 'roi', rule.pct, grid.priceDp)
          : // A new trailing stop tracks from entry (#698): no activation
            // price
            undefined;
  return {
    ref: rule.id,
    side: rule.side,
    kind: rule.kind,
    ...(trigger ? { trigger } : {}),
    ...(rule.kind === 'trailing'
      ? {
          callback: {
            type: rule.cbAbs ? ('abs' as const) : ('pct' as const),
            value: rule.cb,
          },
        }
      : {}),
    qty: draftQty(rule, ctx, grid),
    exec,
    src: perpRuleSource(rule.src),
    origin: ex?.origin ?? { type: 'new' },
  };
}

export function protectionRequest(args: {
  p: PerpPanelPosition;
  drafts: readonly PositionRuleDraft[];
  existing: Readonly<Record<string, ExistingLeg>>;
  /** Attached legs the user deleted (the delete icon on the card = cancel) */
  removed: readonly string[];
  breakeven: boolean;
  /**
   * The breakeven ladder (#2232, `ladderOnOf` for a submit that doesn't
   * change it). Required so no caller drops it: the server restates the mode
   * on every stop it regroups
   */
  ladder: boolean;
  /** `tpFilledOf` (#1539): what the set can carry depends on it */
  tpFilled: boolean;
  idempotencyKey: string;
  ctx: PositionCtx;
  grid: QtyGrid & { priceDp: number };
}): PerpProtectionSetRequestInput & { accountId: string } {
  const { p } = args;
  const breakeven = breakevenCarried(
    args.breakeven,
    args.drafts,
    args.ctx,
    args.grid,
    args.tpFilled,
  );
  return {
    exchange: p.ref.exchange,
    accountId: p.accountId,
    symbol: p.ref.symbol,
    positionSide: p.side,
    ...(p.marginMode ? { marginMode: p.marginMode } : {}),
    legs: args.drafts.map((d) =>
      legOfDraft(d, args.existing[d.id], args.ctx, args.grid),
    ),
    remove: args.removed.flatMap((id): PerpProtectionRemoval[] => {
      const ex = args.existing[id];
      if (!ex) return [];
      return [{ ref: id, side: ex.side, origin: ex.origin }];
    }),
    // What the set carries: a set with no stop (the user's own filled)
    // can't, but the tick stays the user's for when one comes back
    breakeven,
    // The ladder rides on breakeven, and only where it can climb (#2232):
    // a set that no longer qualifies (a TP removed on the chart) falls back
    // to plain breakeven rather than being refused
    ...(breakeven &&
    args.ladder &&
    ladderBlockerOf(args.drafts, args.ctx, args.grid, args.tpFilled) === null
      ? { breakevenMode: 'ladder' as const }
      : {}),
    idempotencyKey: args.idempotencyKey,
  };
}

/**
 * Breakeven as the set **carries** it: on, and its condition holds for these
 * drafts (#1539 re-review B). `breakevenOnOf` is the position's breakeven,
 * which stays on while a backstop guards it after the user's own stop filled
 * — a set with no stop carries it too since #1645 (the backstop is then
 * built off a TP, keeping the line it holds). "Breakeven lost by this edit"
 * compares this before and after, never `breakevenOnOf` alone.
 */
export function breakevenCarried(
  on: boolean,
  drafts: readonly PositionRuleDraft[],
  ctx: PositionCtx,
  grid: QtyGrid,
  tpFilled: boolean,
): boolean {
  return on && breakevenBlockerOf(drafts, ctx, grid, tpFilled) === null;
}

/**
 * Can breakeven be checked (D3, same criterion function as the server);
 * returns the disabled reason when not
 */
export function breakevenBlockerOf(
  drafts: readonly PositionRuleDraft[],
  ctx: PositionCtx,
  grid: QtyGrid,
  /** `tpFilledOf` (#1539): a TP already filled leaves only "needs a stop" */
  tpFilled: boolean,
) {
  return perpProtectionBreakevenBlocker(
    drafts.map((d) => ({ side: d.side, qty: draftQty(d, ctx, grid) || '0' })),
    String(ctx.qty),
    { tpFilled },
  );
}

/**
 * Can the breakeven ladder (#2232) be switched on for these drafts (the
 * server's `perpProtectionLadderBlocker`, same sizes as the breakeven
 * blocker above); the reason when not. A TP already filled (`tpFilledOf`)
 * means the climb has begun: one TP left is then enough — the server reads
 * the same fact.
 */
export function ladderBlockerOf(
  drafts: readonly PositionRuleDraft[],
  ctx: PositionCtx,
  grid: QtyGrid,
  tpFilled: boolean,
) {
  return perpProtectionLadderBlocker(
    drafts.map((d) => ({
      side: d.side,
      kind: d.kind,
      qty: draftQty(d, ctx, grid) || '0',
    })),
    String(ctx.qty),
    { filledRungs: tpFilled ? 1 : 0 },
  );
}

/**
 * Will the protection set being edited get a breakeven backstop (#1488):
 * breakeven ticked, a TP, and stops adding up to less than the position. Sizes
 * as the blocker above reads them (`draftQty`), as a % of the position — the
 * same ratio the server writes into the legs before asking the shared
 * schemas predicate.
 */
export function protectionBackstopPlanned(
  drafts: readonly PositionRuleDraft[],
  ctx: PositionCtx,
  grid: QtyGrid,
  breakeven: boolean,
): boolean {
  if (!(ctx.qty > 0)) return false;
  const qty = (d: PositionRuleDraft) => {
    const q = Number(draftQty(d, ctx, grid));
    return Number.isFinite(q) ? q : 0;
  };
  return backstopPlanned({
    breakeven,
    hasTakeProfit: drafts.some((d) => d.side === 'tp' && qty(d) > 0),
    stopCoverPct:
      (drafts.filter((d) => d.side === 'sl').reduce((n, d) => n + qty(d), 0) /
        ctx.qty) *
      100,
  });
}

/**
 * Which carrier new legs and migration replacements land on (same criterion
 * function as the server)
 */
export function targetCarrierOf(args: {
  drafts: readonly PositionRuleDraft[];
  existing: Readonly<Record<string, ExistingLeg>>;
  breakeven: boolean;
  nativeUnavailable: boolean;
  /** `liveBackstopsOf(…).length > 0` (#1539 re-review A) */
  backstopLive: boolean;
}): 'plan' | 'platform' {
  return perpProtectionTargetCarrier({
    legs: args.drafts.map((d) => ({
      kind: d.kind,
      origin: args.existing[d.id]?.origin ?? { type: 'new' as const },
    })),
    breakeven: args.breakeven,
    backstopLive: args.backstopLive,
    nativeUnavailable: args.nativeUnavailable,
  });
}

export interface PreviewItem {
  id: string;
  side: 'tp' | 'sl';
  kind: 'fixed' | 'trailing';
  /**
   * Price printed on the item (fixed leg = trigger price, trailing leg =
   * callback)
   */
  price: string;
  from?: PerpProtectionCarrier;
  to?: PerpProtectionCarrier;
  /**
   * #1511: the line that will actually fire when the edited stop is held at
   * the breakeven floor (the floor's price); absent otherwise
   */
  effective?: string | undefined;
  /**
   * In the cancel section, belongs to the same exchange attached order as
   * another one (Bitget's two legs are one order, #970): the preview puts the
   * two side by side and notes it
   */
  sameOrder?: boolean;
  /**
   * The submit switches this existing stop's breakeven (#1580): the server
   * rewrites every regrouped stop's `breakevenAfterTp` to the set's
   * breakeven, a real write the preview must list (under amended) rather
   * than call it "kept". A migrated stop is written the same way, so its
   * row carries it too (#1595). The new value
   */
  breakevenTo?: boolean;
  /**
   * The submit switches this existing stop's breakeven ladder (#2232), with
   * breakeven on after the submit: the same restated write as `breakevenTo`
   * (the server writes `breakevenMode` on every regrouped stop). The new
   * value; absent when the ladder stays as it is or breakeven goes off
   * (`breakevenTo: false` already says the ladder is gone)
   */
  ladderTo?: boolean;
}

export interface ProtectionPreview {
  target: 'plan' | 'platform';
  kept: PreviewItem[];
  amended: PreviewItem[];
  canceled: PreviewItem[];
  placed: PreviewItem[];
  migrated: PreviewItem[];
  /**
   * What the submit does to the live breakeven backstop (#1539 re-review;
   * `backstopFate`). Absent = the position has none with a job
   */
  backstop?: NonNullable<ReturnType<typeof backstopFate>>;
  /**
   * After a TP filled, the stops this submit stores with breakeven are
   * raised at once to the breakeven of the current average (#1586): set
   * when that line is past the price. `refused` = nothing held yet, the
   * server refuses the submit (`breakeven_line_crossed`); `floorCrossed` =
   * the line the group already holds is itself past the price (that
   * protection is firing), refused too (`breakeven_floor_crossed`); `held`
   * = engine keeps the held line until the price is back (rule C). Absent
   * = nothing to say. `perpBreakevenAhead`'s decision with the shared
   * functions; the fee is the conservative constant (web can't read the
   * account's rates), so the line here can sit a hair above the server's.
   */
  breakevenLine?: {
    line: string;
    held: string;
    action: 'refused' | 'floorCrossed' | 'held';
  };
}

/**
 * The "确认 N 项变更" (Confirm N changes) count: one per line the preview
 * lists, nothing else (#1595). The breakeven tick isn't an item of its own —
 * it is written only through the stops it switches (their amended / migrated
 * rows say "保本：关 → 开") and the backstop it places or cancels (its own
 * line); a tick that lands on neither (every stop deleted) writes nothing,
 * and counting it made N one more than the preview showed.
 *
 * `toggled` (the tick differs from the seed) still counts as a reason to
 * submit, so a backstop line it causes is counted even with no leg row. A
 * backstop line with no reason at all (the seed's own state) isn't — nothing
 * goes out while nothing changed.
 */
export function previewChangeCount(
  preview: Pick<
    ProtectionPreview,
    'amended' | 'canceled' | 'placed' | 'migrated' | 'backstop'
  >,
  toggled: boolean,
): number {
  const legs =
    preview.amended.length +
    preview.canceled.length +
    preview.placed.length +
    preview.migrated.length;
  const backstop =
    preview.backstop && preview.backstop.action !== 'kept' ? 1 : 0;
  return legs > 0 || toggled ? legs + backstop : 0;
}

/**
 * Classification of "预览变更" (Preview changes) — the same rules as the
 * server's classification (target carrier from the same function): when the
 * target is platform, native attached legs are always **migrated** (place the
 * new one first, then cancel the old), not "kept". This is exactly what the
 * user most needs to know before submitting: a stop-loss they never touched
 * will be switched to Hoko monitoring.
 */
export function previewChanges(args: {
  drafts: readonly PositionRuleDraft[];
  existing: Readonly<Record<string, ExistingLeg>>;
  removed: readonly string[];
  breakeven: boolean;
  /**
   * The breakeven ladder as the submit sends it (#2232, the pane's
   * `ladderOn`: already masked by breakeven and `ladderBlockerOf`). Absent =
   * off
   */
  ladder?: boolean | undefined;
  nativeUnavailable: boolean;
  /** The position's backstops with a job (`liveBackstopsOf`) */
  backstops: readonly Pick<ConditionalOrderView, 'trigger' | 'groupId'>[];
  /** `tpFilledOf` (#1539) */
  tpFilled: boolean;
  ctx: PositionCtx;
  grid: QtyGrid;
  /** Current (mark) price and the contract tick, for `breakevenLine` */
  refPrice?: number | undefined;
  priceTick?: number | undefined;
}): ProtectionPreview {
  const target = targetCarrierOf({
    ...args,
    backstopLive: args.backstops.length > 0,
  });
  const qtyPct = (d: PositionRuleDraft) =>
    args.ctx.qty > 0
      ? ((Number(draftQty(d, args.ctx, args.grid)) || 0) / args.ctx.qty) * 100
      : 0;
  const carried = breakevenCarried(
    args.breakeven,
    args.drafts,
    args.ctx,
    args.grid,
    args.tpFilled,
  );
  const ladder = carried && args.ladder === true;
  const backstop = backstopFate({
    backstops: args.backstops,
    armedAt: armedLineOf(args.backstops),
    breakeven: carried,
    tpFilled: args.tpFilled,
    hasTakeProfit: args.drafts.some((d) => d.side === 'tp' && qtyPct(d) > 0),
    stopPcts: args.drafts.filter((d) => d.side === 'sl').map(qtyPct),
    writesLegs: args.drafts.length > 0,
    // As the server reads it (#1539 third review L3): a removed **platform**
    // stop of a backstop's own group. A native stop isn't a row the server
    // can tie to a group, and a stop of another group (an add order's) says
    // nothing about this backstop — counted, the preview said "cancelled"
    // while the server kept it
    stopRemoved: args.removed.some((id) => {
      const ex = args.existing[id];
      return (
        ex?.side === 'sl' &&
        ex.carrier === 'platform' &&
        ex.groupId !== undefined &&
        args.backstops.some((b) => b.groupId === ex.groupId)
      );
    }),
  });
  const line = breakevenLineAhead({
    breakeven: carried,
    tpFilled: args.tpFilled,
    hasStop: args.drafts.some((d) => d.side === 'sl'),
    floors: [
      ...Object.values(args.existing).flatMap((e) =>
        e.side === 'sl' && e.breakevenFloor ? [e.breakevenFloor.price] : [],
      ),
      ...(armedLineOf(args.backstops) ? [armedLineOf(args.backstops)] : []),
    ],
    ctx: args.ctx,
    refPrice: args.refPrice,
    priceTick: args.priceTick,
  });
  const out: ProtectionPreview = {
    target,
    kept: [],
    amended: [],
    canceled: [],
    placed: [],
    migrated: [],
    ...(backstop ? { backstop } : {}),
    ...(line ? { breakevenLine: line } : {}),
  };
  const itemOf = (
    d: PositionRuleDraft,
    carrier?: PerpProtectionCarrier,
  ): PreviewItem => ({
    id: d.id,
    side: d.side,
    kind: d.kind,
    price: d.kind === 'fixed' ? d.trigger : d.cb,
    ...(carrier ? { from: carrier } : {}),
  });
  for (const d of args.drafts) {
    const ex = args.existing[d.id];
    if (!ex) {
      out.placed.push({ ...itemOf(d), to: target });
      continue;
    }
    // A stop the submit writes on the platform carries the set's breakeven
    // (regroupSpec): switching it is a change even when nothing else is
    // (#1580), and a migrated row says so too (#1595)
    const breakevenFlip =
      ex.side === 'sl' && (ex.breakevenAfterTp === true) !== carried;
    // The ladder only means something with breakeven on after the submit;
    // switching breakeven off takes it away, which `breakevenTo` says
    const ladderFlip =
      ex.side === 'sl' && carried && (ex.breakevenLadder === true) !== ladder;
    const flips = {
      ...(breakevenFlip ? { breakevenTo: carried } : {}),
      ...(ladderFlip ? { ladderTo: ladder } : {}),
    };
    if (ex.carrier !== 'platform' && target === 'platform') {
      out.migrated.push({
        ...itemOf(d, ex.carrier),
        to: 'platform',
        ...flips,
      });
      continue;
    }
    if (
      draftChanged(ex.seed, d, args.ctx, args.grid) ||
      (ex.carrier === 'platform' && (breakevenFlip || ladderFlip))
    ) {
      const held =
        d.kind === 'fixed'
          ? floorHeldAt(ex.breakevenFloor, d.trigger)
          : undefined;
      out.amended.push({
        ...itemOf(d, ex.carrier),
        ...(held ? { effective: held } : {}),
        ...(ex.carrier === 'platform' ? flips : {}),
      });
    } else {
      out.kept.push(itemOf(d, ex.carrier));
    }
  }
  // Put the two legs of the same attached order side by side: cancel order
  // follows the order the user clicked delete, and with other legs in between
  // the pair isn't recognizable
  const orderOf = (id: string) => {
    const ex = args.existing[id];
    return ex?.carrier === 'exchange' ? ex.orderId : undefined;
  };
  const listed = new Set<string>();
  for (const id of args.removed) {
    const ex = args.existing[id];
    if (!ex || listed.has(id)) continue;
    const o = orderOf(id);
    const group = [id];
    if (o !== undefined) {
      group.push(...args.removed.filter((k) => k !== id && orderOf(k) === o));
    }
    for (const k of group) {
      const e = args.existing[k];
      if (!e || listed.has(k)) continue;
      listed.add(k);
      out.canceled.push({
        ...itemOf(e.seed, e.carrier),
        ...(group.length > 1 ? { sameOrder: true } : {}),
      });
    }
  }
  return out;
}

/**
 * Bitget's preset TP/SL attached to an order is **one order with two legs**
 * on the exchange side; cancelling one makes the other vanish too (#970):
 * returns the id of the other attached leg of the same order. OKX can cancel
 * one leg alone (trigger price set to 0), so it always returns undefined.
 */
export function attachedPartnerOf(
  existing: Readonly<Record<string, ExistingLeg>>,
  id: string,
  exchange: string,
): string | undefined {
  if (exchange !== 'bitget') return undefined;
  const ex = existing[id];
  if (ex?.carrier !== 'exchange' || ex.orderId === undefined) {
    return undefined;
  }
  return Object.entries(existing).find(
    ([k, o]) =>
      k !== id && o.carrier === 'exchange' && o.orderId === ex.orderId,
  )?.[0];
}

/**
 * The preview's `breakevenLine` (#1586): where the sweep will raise the
 * stops this submit stores, and whether that is past the price. The
 * server's decision (`perpBreakevenAhead`) on the facts the editor has:
 * the line the group holds is the highest floor among the position's
 * stops and armed backstop.
 */
export function breakevenLineAhead(args: {
  breakeven: boolean;
  tpFilled: boolean;
  hasStop: boolean;
  floors: readonly (string | undefined)[];
  ctx: PositionCtx;
  refPrice: number | undefined;
  priceTick: number | undefined;
}): ProtectionPreview['breakevenLine'] {
  if (!args.breakeven || !args.tpFilled || !args.hasStop) return undefined;
  if (!(args.refPrice !== undefined && args.refPrice > 0)) return undefined;
  if (!(args.ctx.entry > 0)) return undefined;
  const favorableUp = args.ctx.long;
  const held = args.floors.reduce<number>(
    (n, f) => withHeldFloor(n, Number(f ?? 0) || 0, favorableUp),
    0,
  );
  const line = perpBreakevenLine({
    anchor: args.ctx.entry,
    current: held,
    feePct: perpBreakevenFeePct({}),
    favorableUp,
    tick: args.priceTick,
  });
  const hold = perpBreakevenHold({
    current: held,
    next: Number(line),
    price: args.refPrice,
    favorableUp,
  });
  // The line in effect after the submit, as the server reads it
  const effective = hold ? held : Number(line);
  const out = { line, held: String(held) };
  if (stopLineCrossed({ line: effective, price: args.refPrice, favorableUp })) {
    return { ...out, action: hold ? 'floorCrossed' : 'refused' };
  }
  return hold ? { ...out, action: 'held' } : undefined;
}
