import type {
  ConditionalExecution,
  ConditionalSpec,
  PerpPlanTriggerSource,
  PerpProtectionCarrier,
  PerpProtectionLeg,
  PerpProtectionRemoval,
  PerpProtectionSetRequest,
} from '@hoko/schemas';
import {
  absDistanceWithinBound,
  alignTriggerAwayFromAnchor,
  alignTriggerToGrid,
  formatGridDecimal,
  limitOnFillSide,
  perpProtectionBreakevenBlocker,
  perpProtectionExistingKey,
  perpProtectionLadderBlocker,
  perpProtectionTargetCarrier,
} from '@hoko/schemas';
import {
  decStr,
  type ExistingOrigin,
  type LegOp as SharedLegOp,
  type ProtectionOps as SharedProtectionOps,
  type StepResult,
  sameNum,
} from './protection-set-plan';

// The market-neutral orchestration moved to protection-set-plan.ts (#1492)
// so the option editor reuses it; re-exported so the perp callers and tests
// keep one import site
export {
  type CasCurrent,
  casCheck,
  currentMatchesSeen,
  duplicateLegPrice,
  type ExistingOrigin,
  groupLayout,
  type PlatformWriteResult,
  platformRemovalsWithoutWrite,
  runProtectionPlan,
  type StepResult,
} from './protection-set-plan';

/**
 * The **pure-function part** of the protection set editor (#957, plan "Perp
 * Position Protection Set Plan" §3.3): target carrier decision, leg
 * classification (keep / place new / amend / migrate / regroup / cancel),
 * native amend / quantity rules and the perp platform leg specs. CAS, the
 * group layout and the "add before remove, stop canceling on failure"
 * execution orchestration are in `protection-set-plan.ts`, shared with the
 * option editor.
 *
 * Why split out: orchestration order and failure wrap-up are the parts of
 * this endpoint most easily broken (canceling old before placing new = an
 * unprotected window; continuing to cancel after a failed placement = less
 * protection), so they must be unit-testable without the exchange or
 * database. IO (read current state, place, amend, cancel, persist) is
 * injected by `perp-protection-set.ts`.
 */

/**
 * What a resting leg looks like as read right now (all three carriers
 * unified into one shape for comparison)
 */
export interface CurrentLeg {
  key: string;
  carrier: PerpProtectionCarrier;
  side: 'tp' | 'sl';
  /** exchange = orderId, plan = planOrderId, platform = conditionalId */
  id: string;
  /** Fixed leg = trigger price; platform trailing leg = activation price */
  triggerPrice: string;
  /**
   * Absent = the exchange expresses it as "whole position" (Bitget attached
   * presets)
   */
  quantity?: string;
  orderPrice?: string;
  source?: PerpPlanTriggerSource;
  execution: 'market' | 'limit';
  /** Platform legs */
  revision?: number;
  trailing?: boolean;
  callback?: { type: 'pct' | 'abs'; value: string };
  /**
   * Price concession (absolute) for limit execution of platform legs;
   * legacy legs with percentage concession don't carry it
   */
  limitOffsetAbs?: string;
  limitOffsetPct?: string;
}

// ---------- Target carrier (decision D2) ----------
// The check lives in schemas, shared with the frontend preview

export const decideTargetCarrier = perpProtectionTargetCarrier;

// ---------- Classification ----------

export type LegOp = SharedLegOp<PerpProtectionLeg>;
export type ProtectionOps = SharedProtectionOps<PerpProtectionLeg>;

/** Native leg: what the user changed in the target vs the value seen at open */
export function nativeTargetDiff(
  leg: PerpProtectionLeg,
  seen: Extract<ExistingOrigin, { carrier: 'exchange' | 'plan' }>['seen'],
): {
  trigger: boolean;
  quantity: boolean;
  execution: boolean;
  orderPrice: boolean;
  source: boolean;
} {
  const targetPrice = leg.exec.type === 'limit' ? leg.exec.price : undefined;
  const seenExec = seen.orderPrice !== undefined ? 'limit' : 'market';
  const targetExec = leg.exec.type === 'market' ? 'market' : 'limit';
  return {
    trigger: !sameNum(leg.trigger, seen.triggerPrice),
    // Legs the exchange expresses as "whole position" (seen.quantity absent)
    // have no readable size to compare: treated as unchanged
    quantity: seen.quantity !== undefined && !sameNum(leg.qty, seen.quantity),
    execution: targetExec !== seenExec,
    orderPrice:
      targetExec === 'limit' &&
      seenExec === 'limit' &&
      !sameNum(targetPrice, seen.orderPrice),
    source: seen.source !== undefined && leg.src !== seen.source,
  };
}

function anyDiff(d: ReturnType<typeof nativeTargetDiff>): boolean {
  return d.trigger || d.quantity || d.execution || d.orderPrice || d.source;
}

/**
 * Platform leg: did the user change visible fields in the target vs what's
 * in the DB right now
 */
export function platformTargetChanged(
  leg: PerpProtectionLeg,
  cur: CurrentLeg,
): boolean {
  // Attached legs (base = source order's filled size) have no readable coin
  // amount to compare: treated as unchanged
  if (cur.quantity !== undefined && !sameNum(leg.qty, cur.quantity)) {
    return true;
  }
  if (cur.source !== undefined && leg.src !== cur.source) return true;
  if ((leg.kind === 'trailing') !== Boolean(cur.trailing)) return true;
  if (leg.kind === 'trailing') {
    if (
      leg.callback &&
      (leg.callback.type !== cur.callback?.type ||
        !sameNum(leg.callback.value, cur.callback?.value))
    ) {
      return true;
    }
    // New trailing SL legs carry no activation price (trail from entry);
    // compare only if the resting one has it
    if (leg.trigger !== undefined && !sameNum(leg.trigger, cur.triggerPrice)) {
      return true;
    }
    if (leg.exec.type === 'market') return cur.execution !== 'market';
    if (leg.exec.type === 'limit_offset') {
      return (
        cur.execution !== 'limit' ||
        !sameNum(leg.exec.offsetAbs, cur.limitOffsetAbs)
      );
    }
    return true;
  }
  if (!sameNum(leg.trigger, cur.triggerPrice)) return true;
  if (leg.exec.type === 'market') return cur.execution !== 'market';
  if (leg.exec.type !== 'limit' || cur.execution !== 'limit') return true;
  // Platform legs store the concession: fold the target order price back into
  // a concession before comparing (absent concession = place at trigger price)
  const offset = Math.abs(Number(leg.trigger) - Number(leg.exec.price));
  const curOffset =
    cur.limitOffsetAbs !== undefined
      ? Number(cur.limitOffsetAbs)
      : cur.limitOffsetPct !== undefined
        ? Number.NaN
        : 0;
  return !sameNum(String(offset), String(curOffset));
}

export function classifyLegs(
  legs: readonly PerpProtectionLeg[],
  target: 'plan' | 'platform',
  current: ReadonlyMap<string, CurrentLeg>,
): LegOp[] {
  return legs.map((leg): LegOp => {
    const o = leg.origin;
    if (o.type === 'new') return { op: 'place', leg };
    if (o.carrier === 'platform') {
      const cur = current.get(perpProtectionExistingKey(o, leg.side));
      return {
        op: 'regroup',
        leg,
        origin: o,
        // Legs whose current state can't be read are reported gone at the CAS
        // step; treated as changed here (they won't be executed)
        changed: cur ? platformTargetChanged(leg, cur) : true,
      };
    }
    if (target === 'platform') return { op: 'migrate', leg, origin: o };
    return anyDiff(nativeTargetDiff(leg, o.seen))
      ? { op: 'amend', leg, origin: o }
      : { op: 'keep', leg, origin: o };
  });
}

// ---------- Request-level validation ----------
// The carrier-independent part that can run outside the lock

export type ValidationError =
  | 'breakeven_without_tp'
  | 'breakeven_tp_closes_all'
  | 'qty_exceeds_position'
  /**
   * The exchange can't change the size of exchange attached legs (amend
   * only, no increase or decrease, §2.1)
   */
  | 'exchange_leg_qty_not_amendable'
  /**
   * Bitget's two attached preset legs are one order; canceling / migrating
   * one takes the other with it (re-placing is P2). P1 rejects "touch only
   * one, leave the other on the native carrier" instead of silently
   * canceling the one the user wants to keep.
   */
  | 'attached_pair_split_unsupported'
  /**
   * A fixed leg's limit order price on the hard-to-fill side of its trigger
   * (`limitOnFillSide`, #2041). Judged on **every** leg in the request, kept
   * ones included: unlike "trigger vs current price" (which drifts and would
   * lock the screen), it's a fact of the leg itself — a leg in this state
   * never takes profit / stops out, and a migration to the platform refuses
   * it anyway. Naming it here, before anything is sent, beats half-applying
   * the set and failing at the migration step.
   */
  | 'limit_price_beyond_trigger'
  /** Breakeven ladder (#2232) on a set it can't climb: `ladderBlocker` */
  | 'breakeven_ladder_tp_not_fixed'
  | 'breakeven_ladder_too_few_rungs';

const LADDER_ERROR = {
  ladder_tp_not_fixed: 'breakeven_ladder_tp_not_fixed',
  ladder_too_few_rungs: 'breakeven_ladder_too_few_rungs',
} as const;

const BREAKEVEN_ERROR = {
  no_take_profit: 'breakeven_without_tp',
  tp_closes_all: 'breakeven_tp_closes_all',
} as const;

/**
 * The breakeven this request actually asks for (#1596). `breakeven` is the
 * value written onto the stops the request sends (`newLegSpec` /
 * `regroupSpec`); a request with no legs only takes legs away and writes it
 * onto nothing, so it is ignored there: the backstop is recomputed from each
 * remaining stop's own flag (`reconcileBackstopsAfterRemovals`, #1548).
 *
 * Read as sent, `true` was refused (the blocker saw an empty set, whatever
 * stops the group kept; a stop was required before #1645), and the client had to send
 * `false` — which was ignored anyway. Acting on that `false` would be worse:
 * a client's default would switch off breakeven on stops the user never
 * unticked. The option endpoint never read it on this path (no position read
 * with no legs), so both now agree.
 */
export function breakevenInEffect(
  req: Pick<PerpProtectionSetRequest, 'legs' | 'breakeven'>,
): boolean {
  return req.legs.length > 0 && req.breakeven;
}

export function validateRequest(args: {
  req: PerpProtectionSetRequest;
  /** Live position size (base) */
  positionQty: number;
  exchange: string;
  target: 'plan' | 'platform';
  /** A TP of this position already filled (`positionTpFilledFor`, #1539) */
  tpFilled: boolean;
  positionSide: 'long' | 'short';
}): ValidationError | undefined {
  const { req } = args;
  if (
    req.legs.some(
      (l) =>
        l.kind === 'fixed' &&
        l.exec.type === 'limit' &&
        l.trigger !== undefined &&
        !limitOnFillSide(
          args.positionSide,
          Number(l.trigger),
          Number(l.exec.price),
        ),
    )
  ) {
    return 'limit_price_beyond_trigger';
  }
  if (breakevenInEffect(req)) {
    const blocker = perpProtectionBreakevenBlocker(
      req.legs,
      String(args.positionQty),
      { tpFilled: args.tpFilled },
    );
    if (blocker) return BREAKEVEN_ERROR[blocker];
    if (req.breakevenMode === 'ladder') {
      const ladder = perpProtectionLadderBlocker(
        req.legs,
        String(args.positionQty),
        // Any filled TP means the climb has begun (#2232): the same fact
        // the web reads off the views' `breakevenTpFilled`, so editor and
        // server offer the ladder on the same sets
        { filledRungs: args.tpFilled ? 1 : 0 },
      );
      if (ladder) return LADDER_ERROR[ladder];
    }
  }
  const tol = Math.max(1e-12, args.positionQty * 1e-9);
  /**
   * A native leg this request leaves on its own carrier at the size it has
   * (kept, or amended in trigger / price only) adds no new size: it isn't
   * held to the live position. After a manual partial close an untouched
   * plan / exchange leg can exceed it (0.02 TP on a 0.01 position), and
   * checking it made every other edit to the set fail with
   * `qty_exceeds_position` — cancelling the SL with the chart's × included;
   * only cancelling that leg itself went through (2026-10-21 review). Not
   * abusable: the CAS step right after compares `seen.quantity` with the live
   * leg (a made-up seen is `protection_stale`). A migration to the platform
   * places a new leg and is checked like one
   */
  const sizeUntouched = (l: PerpProtectionSetRequest['legs'][number]) =>
    args.target === 'plan' &&
    l.origin.type === 'existing' &&
    l.origin.carrier !== 'platform' &&
    l.origin.seen.quantity !== undefined &&
    !nativeTargetDiff(l, l.origin.seen).quantity;
  if (
    req.legs.some(
      (l) => !sizeUntouched(l) && Number(l.qty) > args.positionQty + tol,
    )
  ) {
    return 'qty_exceeds_position';
  }
  if (args.target === 'plan') {
    for (const l of req.legs) {
      if (
        l.origin.type === 'existing' &&
        l.origin.carrier === 'exchange' &&
        nativeTargetDiff(l, l.origin.seen).quantity
      ) {
        return 'exchange_leg_qty_not_amendable';
      }
    }
  }
  if (args.exchange === 'bitget') {
    // For each attached order: which legs leave the native carrier (cancel /
    // migrate) and which stay
    const leaving = new Map<string, number>();
    const staying = new Map<string, number>();
    const bump = (m: Map<string, number>, id: string) =>
      m.set(id, (m.get(id) ?? 0) + 1);
    for (const r of req.remove) {
      if (r.origin.carrier === 'exchange') bump(leaving, r.origin.orderId);
    }
    for (const l of req.legs) {
      if (l.origin.type !== 'existing' || l.origin.carrier !== 'exchange') {
        continue;
      }
      bump(args.target === 'platform' ? leaving : staying, l.origin.orderId);
    }
    for (const id of leaving.keys()) {
      if (staying.has(id)) return 'attached_pair_split_unsupported';
    }
  }
  return undefined;
}

// ---------- Leg size vs the contract grid (#1427) ----------

export type LegQtyError = 'qty_below_min_size' | 'qty_off_grid';

/**
 * One size against the contract's `minTradeSize` / `lotSize` (both in base).
 * A meta value ≤ 0 means "unknown" and that half of the check is skipped
 * rather than guessed. Below-min is reported first: snapping to the grid
 * can't fix it, so it's the more useful thing to tell the user.
 *
 * A **new whole-position leg on a position already below the minimum** is
 * refused too, on purpose (PR #1444 review question, checked 2026-11-10):
 * only contracts whose minimum is above the lot can have such a position —
 * none on OKX (543 swaps, minSz = lotSz), 3 of 884 on live Bitget (ENJ / KNC
 * / CHZ USDT), none on either demo exchange, so it can't be probed there
 * (`scripts/probe-perp-dust-min-size.ts`). Hoko couldn't carry the leg out
 * anyway: the plan-order path refuses below-min sizes (`placePerpPlanOrder`)
 * and a platform leg that fires on such a position is `nothing_closable` in
 * the engine (`alignCloseQty`). Refusing up front says so instead of
 * resting a leg that can never close anything.
 */
export function legQtyGridError(
  qty: number,
  meta: { lotSize: number; minTradeSize: number },
): LegQtyError | undefined {
  if (meta.minTradeSize > 0 && qty < meta.minTradeSize * (1 - 1e-9)) {
    return 'qty_below_min_size';
  }
  if (meta.lotSize > 0) {
    const steps = qty / meta.lotSize;
    if (Math.abs(steps - Math.round(steps)) > 1e-6) return 'qty_off_grid';
  }
  return undefined;
}

/**
 * Sizes this request newly puts on a carrier must be orderable on the
 * contract grid. Measured on demo trading (2026-11-10, probe-perp-tp-split
 * P3): half an OKX lot (0.0005 ETH) on a platform leg was accepted and stored
 * as a 6.25% ratio, then floored to 0 by the engine when it fired — a TP that
 * can never close anything; on Bitget the plan order was rejected by the
 * exchange (MIN_SIZE_NOT_MET) and the set came back half-applied (new tier
 * failed, old tier `no_changes`). Splitting TP tiers on the chart produces
 * such sizes all the time, so they're rejected here, before any write.
 *
 * Only legs whose size this request sets are checked (new, or an existing
 * leg whose qty differs from what it is now): a resting leg left at its size
 * — e.g. a platform leg stored as a ratio, whose base size is off-grid by
 * construction — must not block every other edit to the set (same reasoning
 * as `qty_exceeds_position` skipping untouched native legs). Carrier-
 * independent: plan and platform targets share the same rule.
 */
export function legQtyViolation(
  ops: readonly LegOp[],
  current: ReadonlyMap<string, CurrentLeg>,
  meta: { lotSize: number; minTradeSize: number },
): LegQtyError | undefined {
  for (const op of ops) {
    if (legQtySetByRequest(op, current)) {
      const err = legQtyGridError(Number(op.leg.qty), meta);
      if (err) return err;
      continue;
    }
    // A whole-position native leg (no readable size, e.g. a Bitget attached
    // preset) migrating to the platform: its "unchanged" size is the one the
    // request states, and that becomes the new platform leg's base
    // (groupLayout reads `leg.qty`) — so it must be on the grid (PR #1444
    // review: 0.0005 on a 0.001 lot passed). Grid only, not the minimum: a
    // whole-position leg on a position already partly closed below the
    // minimum order size is still the user's existing protection, and
    // refusing it would block every edit to the set
    if (
      op.op === 'migrate' &&
      op.origin.carrier !== 'platform' &&
      op.origin.seen.quantity === undefined
    ) {
      const err = legQtyGridError(Number(op.leg.qty), {
        lotSize: meta.lotSize,
        minTradeSize: 0,
      });
      if (err) return err;
    }
  }
  return undefined;
}

function legQtySetByRequest(
  op: LegOp,
  current: ReadonlyMap<string, CurrentLeg>,
): boolean {
  switch (op.op) {
    case 'place':
      return true;
    case 'keep':
      return false;
    case 'amend':
    case 'migrate':
      // classifyLegs only migrates native legs; the guard narrows the type
      return (
        op.origin.carrier !== 'platform' &&
        nativeTargetDiff(op.leg, op.origin.seen).quantity
      );
    case 'regroup': {
      const cur = current.get(
        perpProtectionExistingKey(op.origin, op.leg.side),
      );
      // Attached platform legs (no readable base size) and legs that can't
      // be read (already reported gone by CAS) count as unchanged
      return cur?.quantity !== undefined && !sameNum(op.leg.qty, cur.quantity);
    }
  }
}

// ---------- Platform leg specs (position-level, §3.3 step 4) ----------

export interface PositionFrame {
  side: 'long' | 'short';
  /**
   * Position average price: anchor for breakeven, starting point for a
   * trailing SL that trails from entry
   */
  avgPrice: number;
  /** Live position size (base): the base shared by all legs in the group */
  qty: number;
  marginMode?: 'cross' | 'isolated' | undefined;
  tickSize: number;
}

/**
 * Concession direction: closing a long sells conceding downward, closing a
 * short buys conceding upward; an order price on the other side of the
 * trigger is not expressible
 */
export function limitOffsetFor(
  side: 'long' | 'short',
  trigger: number,
  price: number,
): number | undefined {
  const offset = side === 'long' ? trigger - price : price - trigger;
  return offset >= 0 ? offset : undefined;
}

export type SpecBuildError =
  | 'limit_price_beyond_trigger'
  | 'hard_stop_beyond_zero'
  | 'callback_beyond_zero'
  /**
   * A trailing leg's absolute concession ≥ activation price (#975): for a
   * long, at the moment of triggering `trigger − concession` ≤ 0, the
   * executor returns the non-retryable `invalid_limit_price`, the leg ends
   * failed and the position is unprotected, while the panel kept saying
   * "监控中" (Monitoring). Only longs are bounded: a short closes by buying,
   * `trigger + concession` is always positive. The bound is the shared
   * `absDistanceWithinBound` (#1476), so create and amend agree by
   * construction — before #1476 this was "regardless of long/short" to match
   * amend's both-sides copy, which wrongly rejected shorts on both ends.
   */
  | 'limit_offset_beyond_zero';

/**
 * Platform spec of one leg (for new legs and migration stand-ins; existing
 * legs being regrouped go through `regroupSpec`).
 *
 * The encoding is **isomorphic** to staged groups attached per batch, so
 * engine's tier / reap / breakeven logic stays untouched:
 * - `baseQty` = live position size (one base shared by all legs in the
 *   group), `ratioPct` = leg coin amount ÷ base;
 * - legs that don't close fully (ratio < 100) are encoded as tiers
 *   (`stageIndex`), so the executor caps at "no more than what's left in the
 *   group" (capToGroupRemaining, #695); legs that close fully are whole legs
 *   (minus what the group already closed).
 *
 * **The difference from the original text of plan §3.3 step 4, "baseQty =
 * the leg's coin amount, ratio 100", is deliberate**: engine treats ratio 100
 * + a group as a whole leg — once it fills fully it reaps all sibling legs in
 * the group (shouldReapOcoSiblings), so a TP closing 50% would, on filling,
 * cancel the SL and the remaining TPs, and breakeven would be impossible.
 * Encoding as "shared base + ratio" takes the same execution path as staged
 * templates.
 */
export function newLegSpec(args: {
  leg: PerpProtectionLeg;
  pos: PositionFrame;
  ratioPct: string;
  stageIndex?: number | undefined;
  breakeven: boolean;
  /** With `breakeven`: the ladder (#2232) — written on the stop */
  ladder?: boolean | undefined;
}): { ok: true; spec: ConditionalSpec } | { ok: false; error: SpecBuildError } {
  const { leg, pos } = args;
  const favorUp = pos.side === 'long';
  const kind = leg.side;
  // TP on the favorable side, SL on the adverse side
  const up = kind === 'tp' ? favorUp : !favorUp;
  const tick = pos.tickSize;
  const anchor = pos.avgPrice;
  const common = {
    ratioPct: args.ratioPct,
    ...(args.stageIndex !== undefined ? { stageIndex: args.stageIndex } : {}),
    anchorPremium: decStr(anchor),
    positionSide: pos.side,
    ...(pos.marginMode ? { marginMode: pos.marginMode } : {}),
    baseQty: decStr(pos.qty),
  };
  const breakevenFlag: { breakevenAfterTp?: true; breakevenMode?: 'ladder' } =
    kind === 'sl' && args.breakeven
      ? {
          breakevenAfterTp: true,
          ...(args.ladder ? { breakevenMode: 'ladder' as const } : {}),
        }
      : {};

  if (leg.kind === 'trailing') {
    const cb = leg.callback;
    if (!cb) return { ok: false, error: 'callback_beyond_zero' };
    // SL trails from entry (#698): activation price = position average price;
    // TP = the activation price the user gave
    const fromEntry = kind === 'sl' && leg.trigger === undefined;
    const activation = fromEntry ? anchor : Number(leg.trigger);
    // Long retrace line = extreme − distance must stay positive; a short's
    // extreme + distance always is (#928, one definition since #1476)
    if (
      cb.type === 'abs' &&
      !absDistanceWithinBound({
        distance: Number(cb.value),
        reference: activation,
        lineBelow: favorUp,
      })
    ) {
      return { ok: false, error: 'callback_beyond_zero' };
    }
    let hardStop: number | undefined;
    if (fromEntry) {
      const distance =
        cb.type === 'abs'
          ? Number(cb.value)
          : anchor * (Number(cb.value) / 100);
      // Hard stop on the adverse side, rounded farther from the anchor by the
      // shared rule (#1486), the same one the order path's planner uses: if
      // rounding lands it on the (aligned) entry price it's pushed one more
      // tick away. This file's own copy used to stop at directional rounding,
      // so a pullback under a tick from an off-grid average price produced a
      // hard stop sitting right on the entry price
      hardStop = alignTriggerAwayFromAnchor(
        anchor + (favorUp ? -1 : 1) * distance,
        anchor,
        !favorUp,
        tick,
      );
      if (hardStop === undefined) {
        return { ok: false, error: 'hard_stop_beyond_zero' };
      }
    }
    // Closing a long sells at trigger − concession; a short buys at
    // trigger + concession (engine perpLimitClosePrice) — only longs can
    // price at ≤ 0
    if (
      leg.exec.type === 'limit_offset' &&
      !absDistanceWithinBound({
        distance: Number(leg.exec.offsetAbs),
        reference: activation,
        lineBelow: favorUp,
      })
    ) {
      return { ok: false, error: 'limit_offset_beyond_zero' };
    }
    const activationStr = fromEntry
      ? decStr(activation)
      : formatGridDecimal(alignTriggerToGrid(activation, favorUp, tick), tick);
    return {
      ok: true,
      spec: {
        kind,
        trigger: {
          source: leg.src,
          direction: favorUp ? 'risesTo' : 'fallsTo',
          // No price: the activation price lives only in
          // trailing.activationPrice (#1487)
          refPrice: decStr(anchor),
        },
        execution:
          leg.exec.type === 'limit_offset'
            ? { type: 'limit', limitOffsetAbs: leg.exec.offsetAbs }
            : { type: 'market' },
        trailing: {
          activationPrice: activationStr,
          ...(cb.type === 'abs'
            ? { callbackAbs: cb.value }
            : { callbackPct: cb.value }),
          ...(hardStop !== undefined
            ? { hardStopPrice: formatGridDecimal(hardStop, tick) }
            : {}),
        },
        ...common,
        ...breakevenFlag,
      },
    };
  }

  // A user-typed absolute level: directional rounding only, no anchor push
  // (alignTriggerToGrid says why the average price is no anchor here)
  const trigger = alignTriggerToGrid(Number(leg.trigger), up, tick);
  let execution: ConditionalExecution = { type: 'market' };
  if (leg.exec.type === 'limit') {
    const price = Number(leg.exec.price);
    // Judged on the trigger as sent, same as validateRequest. The grid
    // rounding above moves a long's SL down / a short's SL up, i.e. toward
    // the order price: a limit sitting exactly at an off-grid trigger then
    // reads as "past it" though the user's pair was fine (#2041). That case
    // rests at the rounded trigger (no concession), the nearest valid order
    // price to what was asked
    if (!limitOnFillSide(pos.side, Number(leg.trigger), price)) {
      return { ok: false, error: 'limit_price_beyond_trigger' };
    }
    const offset = limitOffsetFor(pos.side, trigger, price) ?? 0;
    execution =
      offset > 0
        ? { type: 'limit', limitOffsetAbs: formatGridDecimal(offset, tick) }
        : { type: 'limit' };
  }
  return {
    ok: true,
    spec: {
      kind,
      trigger: {
        source: leg.src,
        direction: up ? 'risesTo' : 'fallsTo',
        price: formatGridDecimal(trigger, tick),
        refPrice: decStr(anchor),
        // Given by the user as an absolute price: fill-driven re-anchoring
        // doesn't shrink it, and the panel echoes it as a price (#492)
        absolute: true,
      },
      execution,
      ...common,
      ...breakevenFlag,
    },
  };
}

/**
 * Regroup: rewrite an existing platform leg's spec at position level (the
 * group id is a table column, written by the caller). Only grouping-related
 * fields change — base, ratio, tier, anchor, breakeven flag — and the batch
 * designation is dropped (the base no longer shrinks per batch). Visible
 * fields the user changed (trigger price / source / execution / callback)
 * are computed first by tpsl-domain's planLegAmend and passed in; this
 * doesn't duplicate those runtime rules.
 */
export function regroupSpec(args: {
  spec: ConditionalSpec;
  pos: PositionFrame;
  ratioPct: string;
  stageIndex?: number | undefined;
  breakeven: boolean;
  /** With `breakeven`: the ladder (#2232); otherwise the mode is dropped */
  ladder?: boolean | undefined;
}): ConditionalSpec {
  const s = args.spec;
  if (s.kind !== 'tp' && s.kind !== 'sl') return s;
  const {
    baseLotId: _lot,
    baseManualClosed: _manual,
    stageIndex: _stage,
    ...rest
  } = s;
  const next = {
    ...rest,
    ratioPct: args.ratioPct,
    ...(args.stageIndex !== undefined ? { stageIndex: args.stageIndex } : {}),
    anchorPremium: decStr(args.pos.avgPrice),
    positionSide: args.pos.side,
    ...(args.pos.marginMode ? { marginMode: args.pos.marginMode } : {}),
    baseQty: decStr(args.pos.qty),
  };
  if (next.kind === 'sl') {
    // The submit restates the mode like the flag: switching to plain
    // breakeven (or off) takes the ladder away
    const { breakevenMode: _mode, ...stop } = next;
    return {
      ...stop,
      breakevenAfterTp: args.breakeven,
      ...(args.breakeven && args.ladder
        ? { breakevenMode: 'ladder' as const }
        : {}),
    };
  }
  return next;
}

// ---------- Native amend step ----------

/**
 * A native amend's outcome as one step of the plan. `ackUnknown` has to make
 * it through: both amend paths answer an exchange timeout with "the amend
 * may already have taken" (`amendAckUnknown` / `amendPerpPositionTpsl`), and
 * the order tab's row amend (#1489) now goes through this endpoint — dropped
 * here, its receipt item reads as a plain rejection, and the user retries
 * blind or thinks the old price still holds (the 2026-11-13 Bitget plan
 * amend that timed out after moving the trigger)
 */
export function nativeAmendStep(
  r: { ok: true } | { ok: false; error: string; ackUnknown?: boolean },
): StepResult {
  if (r.ok) return { ok: true };
  return {
    ok: false,
    error: r.error,
    ...(r.ackUnknown ? { ackUnknown: true } : {}),
  };
}

/**
 * Native order ids this plan itself cancels / migrates (the gate's exclusion
 * set, §3.3 step 5)
 */
export function nativeExclusions(
  ops: readonly LegOp[],
  removals: readonly PerpProtectionRemoval[],
  /**
   * All leg sides of each exchange attached order on this position right now
   * (by orderId)
   */
  exchangeLegsByOrder: ReadonlyMap<string, readonly ('tp' | 'sl')[]>,
): Set<string> {
  const leaving = new Map<string, Set<'tp' | 'sl'>>();
  const out = new Set<string>();
  const add = (o: ExistingOrigin, side: 'tp' | 'sl') => {
    if (o.carrier === 'plan') out.add(o.planOrderId);
    if (o.carrier === 'exchange') {
      const s = leaving.get(o.orderId) ?? new Set();
      s.add(side);
      leaving.set(o.orderId, s);
    }
  };
  for (const op of ops) if (op.op === 'migrate') add(op.origin, op.leg.side);
  for (const r of removals) add(r.origin, r.side);
  // Attached orders are excluded **per order**: only when both legs leave (if
  // only one leaves, the other stays on the exchange — a real conflict)
  for (const [orderId, sides] of leaving) {
    const all = exchangeLegsByOrder.get(orderId) ?? [];
    if (all.every((s) => sides.has(s))) out.add(orderId);
  }
  return out;
}
