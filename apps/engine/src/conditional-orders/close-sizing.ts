import { schema } from '@hoko/db';
import { isLiveLegStatus } from '@hoko/tpsl-domain';
import { eq } from 'drizzle-orm';
import { db } from '../lib/db';
import type { ConditionalRow } from './executor';

const { orders } = schema;

/**
 * Close sizing (split out of executor.ts, #1483): the pure arithmetic behind
 * a close leg's target qty (closeTarget's compute half, the staged-TP
 * helpers, grid alignment, foreign reservations) and the one definition of
 * the close base shared by the executor and monitor's staged reaping. The
 * DB / exchange reads that feed it stay with the executor (closeTargetReads,
 * closeQtyGrid, scanForeignSellReserved).
 */

/** In-flight status set, same definition as api option-order */
export const OPEN_STATUSES = ['pending', 'open', 'partiallyFilled'] as const;

/**
 * Floor to the step; ×(1+1e-9) absorbs float noise (same definition as
 * clampBaseQtyToBalance)
 */
export function floorToStep(value: number, step: number): number {
  if (!(step > 0)) return value;
  return Math.floor((value / step) * (1 + 1e-9)) * step;
}

/**
 * Pre-launch audit #1: align the close trigger qty to the contract grid (pure
 * arithmetic; lot/min are fetched in closeQtyGrid).
 *
 * A staged leg's target qty = srcFilled × ratio%, which almost never lands on
 * the contract's lot grid (OKX 1-contract position with 50/50 → 0.5
 * contracts), and both exchanges' adapters are fail-closed on
 * unrepresentable qty, throwing `QTY_NOT_REPRESENTABLE` (InvalidOrderError →
 * retriable:false) — the protection leg would go to final state failed at the
 * moment it's most needed. Rules:
 * - Align closable qty first (floor); below the **minimum executable qty**
 *   after alignment → 'nothing_closable' (the exchange can't accept such an
 *   order at all; soft close-out per the existing "nothing to close" path,
 *   keep monitoring);
 * - Floor the target qty to the grid; if below the minimum, **round up to the
 *   minimum executable qty** — better to close a bit more on this stage
 *   (never above the aligned closable qty) than to declare the protection leg
 *   dead over an unrepresentable qty;
 * - Invariant: the return value is always on the grid and always ≤ the
 *   aligned closable qty → stage executions never sum to more than the
 *   position.
 */
export interface StageClosed {
  stageIndex: number;
  ratioPct: number;
  /** Cumulative filled qty of this stage's placed child orders (base) */
  closed: number;
  /**
   * Unfilled remainder (base) of this stage's **still in-flight** child
   * orders: the resting unfilled part of a GTC limit TP (review batch 5,
   * item 2). The last stage's cumulative target must deduct it too — it is
   * deducted once from closable qty via reservedCloseQty but not from the
   * target: two stages 30/30, stage 0's 30% limit order still resting, last
   * stage target 60%, closable 70% → places 60%, and once stage 0 fills, 90%
   * is closed in total (eating into other batches when there are several).
   * Staged legs don't cancel sibling legs before executing (only ratio-100
   * whole legs do), so this is the only place to deduct it.
   */
  pending?: number;
  /**
   * Whether this stage is still **live** (pending / active / triggered). The
   * last stage absorbs the remainder only after all other stages of the same
   * kind have settled (#695); see lastStageTarget. Absent counts as "settled"
   * (existing callers).
   */
  live?: boolean;
}

/**
 * The **last stage** of a staged TP absorbs the remainder (2026-09-25 review
 * item 7).
 *
 * Each stage's target = base × ratio − this stage's closed qty, floored to
 * the lot step: 0.005 BTC split 30/30/40 with lot 0.001 → 0.001 / 0.001 /
 * 0.002, leaving 0.001 on the position outside any TP; with no SL in the
 * template that dust stays unprotected forever. The last stage instead uses
 * the **cumulative** amount: base × Σratio − total closed across same-kind
 * stages, so whatever earlier stages floored away lands on the last stage.
 * With a single stage (or when this leg isn't the last) returns undefined
 * and the original per-stage calculation applies.
 *
 * **No absorption while other same-kind stages are still live** (#695): the
 * "last stage" is ordered by distance from the anchor, not by trigger order —
 * a trailing tail with a lower activation than a fixed stage can trigger
 * first. Computing cumulatively then, `base × Σratio − closed` would also
 * close the shares of stages that haven't triggered: fixed 50% + tail 50%,
 * tail triggers first, 100% closed at once. Whoever comes first takes only
 * its own share; absorbing the dust is left to whichever truly settles last.
 */
export function lastStageTarget(args: {
  baseFilled: number;
  stageIndex: number;
  ratioPct: number;
  stages: StageClosed[];
}): number | undefined {
  if (args.stages.length < 2) return undefined;
  const maxIdx = Math.max(...args.stages.map((s) => s.stageIndex));
  if (args.stageIndex !== maxIdx) return undefined;
  if (args.stages.some((s) => s.stageIndex !== args.stageIndex && s.live))
    return undefined;
  const ratioSum = args.stages.reduce((n, s) => n + s.ratioPct, 0);
  const spoken = args.stages.reduce(
    (n, s) => n + s.closed + (s.pending ?? 0),
    0,
  );
  return (args.baseFilled * Math.min(ratioSum, 100)) / 100 - spoken;
}

/**
 * A staged leg's target qty **never exceeds the group's remainder** (#695,
 * first come first served).
 *
 * The perp rule list allows same-side ratios summing to > 100% ("fixed 90% +
 * trailing tail 100%", "60% + 60%"), meaning whichever triggers first closes
 * its own ratio until nothing is left. Staged legs used to deduct only **this
 * stage's** closed qty (audit M2: each stage is an independent slice of the
 * base), so with a sum > 100 they overrun the group's share; and the final
 * fallback `closable` is the **whole position** minus in-flight reservations,
 * not this batch's remainder — when attach fans out per batch, the excess
 * gets closed out of other batches (the shape described in the M2 comment).
 * Hence the cap uses the group remainder:
 * base − closed qty of the group's tp/sl legs − unfilled remainder of
 * in-flight child orders of the group's other **same-kind** legs (why only
 * same kind: see groupSpokenQty).
 *
 * With a sum ≤ 100 the slices never exceed the base, so the cap only kicks in
 * after a whole leg in the group has already closed the remainder: a still
 * live staged leg gets 0 → already_done instead of hitting the whole-position
 * closable qty.
 */
export function capToGroupRemaining(args: {
  target: number;
  baseFilled: number;
  /** See groupSpokenQty */
  groupSpoken: number;
}): number {
  return Math.min(args.target, args.baseFilled - args.groupSpoken);
}

/**
 * The group's "already spoken for" qty (groupSpoken for capToGroupRemaining):
 * sum of **closed** qty across the group's tp/sl legs, plus the unfilled
 * remainder of in-flight child orders of **same-kind** legs.
 *
 * In-flight remainder of the other kind is **not counted** (release #721
 * review): a whole-leg TP's GTC limit order is done on acceptance and rests
 * unfilled during its 30-minute TTL window; if a staged SL in the same group
 * triggers then and counted that limit order's remainder, the SL stage's
 * target would be capped to 0 → already_done → leg closes as done (staged
 * legs have no sourceStillOpen way back), the SL disappears for good, and
 * when the limit order expires the position is left with only a TP. The OCO
 * reaping check (monitor's settle done branch) deliberately **keeps** the SL
 * leg during that window; this must not turn around and close it.
 * Other-kind in-flight reservations are covered by the whole-position
 * closable qty: target > closable gives a nothing_closable soft retry, and
 * once the limit order is cancelled / expires the SL gets its turn instead of
 * being done forever — exactly the pre-cap behavior.
 * Same kind still counts: the second 60% stage of 60% + 60% must be capped by
 * the first stage's resting limit order; that is what first come first served
 * means.
 */
export function groupSpokenQty(args: {
  legs: readonly { id: string; kind: string }[];
  closed: ReadonlyMap<string, number>;
  pending: ReadonlyMap<string, number>;
  kind: string;
}): number {
  let sum = 0;
  for (const s of args.legs) {
    sum += args.closed.get(s.id) ?? 0;
    if (s.kind === args.kind) sum += args.pending.get(s.id) ?? 0;
  }
  return sum;
}

export function alignCloseQty(args: {
  target: number;
  closable: number;
  step: number;
  minBase: number;
}): number | 'nothing_closable' {
  const closableAligned = floorToStep(args.closable, args.step);
  if (!(closableAligned > 1e-12) || closableAligned + 1e-12 < args.minBase) {
    return 'nothing_closable';
  }
  const floored = floorToStep(args.target, args.step);
  if (floored + 1e-12 < args.minBase) {
    return Math.min(args.minBase, closableAligned);
  }
  return Math.min(floored, closableAligned);
}

/**
 * Pre-launch audit #2-R2: qty reserved by **foreign** (no local row)
 * in-flight sell orders (in base; pure arithmetic; IO lives in
 * scanForeignSellReserved).
 *
 * `reservedCloseQty` only counts the local orders table; same-contract sell
 * orders the user placed in the exchange app have no local row and always
 * count as 0 — on a tp trigger (business choice: don't cancel foreign orders)
 * closable is computed from the whole position, and once both this order and
 * the foreign one fill, it's oversold. This folds the remainder of
 * same-contract sell orders in the exchange's open list that "match no local
 * in-flight row" into the reservation.
 *
 * Dedupe against double counting: local in-flight rows are exempted on
 * **both exchangeOrderId and clientOrderId** (in the window where writing back
 * the order id failed, only clientOrderId matches; same definition as
 * CHILD_OF_LEG in child-orders). Stale orders closed out locally (not in
 * flight) but still resting on the exchange are not exempted — they really
 * still reserve qty, and closable must deduct them.
 */
export function foreignSellReservedQty(args: {
  open: {
    symbol: string;
    side: string;
    orderId: string;
    clientOrderId?: string;
    quantity: number;
    filledQuantity: number;
  }[];
  symbol: string;
  localExchangeOrderIds: ReadonlySet<string>;
  localClientOrderIds: ReadonlySet<string>;
}): number {
  let sum = 0;
  for (const o of args.open) {
    if (o.symbol !== args.symbol || o.side !== 'sell') continue;
    if (args.localExchangeOrderIds.has(o.orderId)) continue;
    if (o.clientOrderId && args.localClientOrderIds.has(o.clientOrderId)) {
      continue;
    }
    sum += Math.max(0, o.quantity - o.filledQuantity);
  }
  return sum;
}

/**
 * Where a close leg's base comes from (#1483: one definition for
 * executeCloseIn and monitor's stagedReapBase).
 *
 * `spec.baseQty` (fixed base for perp attached / standalone orders) first;
 * otherwise the source order's filled qty. Either way the result goes
 * through `shrink` (the executor's ledgerShrunkBase, Issue #521) — later
 * manual closes are deducted per the ledger.
 *
 * `requireTerminalSource`: the source-order fallback only counts once the
 * source is terminal (staged reaping, audit H7 gap A — while it's in flight
 * the base can still grow). The executor doesn't require it: it follows the
 * source's fills as they come.
 *
 * The shrunk base may be 0; each caller decides what that means (the
 * executor's target then comes out ≤ 0 → already_done; staged reaping
 * doesn't reap).
 */
export type CloseBase =
  | { ok: true; base: number }
  | {
      ok: false;
      reason: 'no_source_order' | 'source_not_filled' | 'source_in_flight';
    };

export async function loadCloseBase(
  row: ConditionalRow,
  opts: {
    requireTerminalSource: boolean;
    shrink: (row: ConditionalRow, base: number) => Promise<number>;
  },
): Promise<CloseBase> {
  const spec = row.spec;
  const frozenBase =
    (spec.kind === 'tp' || spec.kind === 'sl') && spec.baseQty !== undefined
      ? Number(spec.baseQty)
      : undefined;
  let base: number;
  if (frozenBase !== undefined) {
    if (!(frozenBase > 0)) {
      return { ok: false, reason: 'source_not_filled' };
    }
    base = frozenBase;
  } else {
    if (!row.sourceOrderId) {
      return { ok: false, reason: 'no_source_order' };
    }
    const src = await db.query.orders.findFirst({
      where: eq(orders.id, row.sourceOrderId),
      columns: { status: true, filledQuantity: true },
    });
    if (
      opts.requireTerminalSource &&
      src &&
      (OPEN_STATUSES as readonly string[]).includes(src.status)
    ) {
      return { ok: false, reason: 'source_in_flight' };
    }
    const srcFilled = src ? Number(src.filledQuantity) : 0;
    if (!(srcFilled > 0)) {
      return { ok: false, reason: 'source_not_filled' };
    }
    base = srcFilled;
  }
  return { ok: true, base: await opts.shrink(row, base) };
}

/**
 * Which reads closeTarget needs: a ratio-100 whole leg in a group deducts
 * the whole group's closed qty, a staged leg works off the group's stages,
 * anything else deducts only its own closed qty (audit M2).
 */
export type CloseTargetShape =
  | { shape: 'whole_leg'; groupId: string }
  | { shape: 'staged'; groupId: string; stageIndex: number }
  | { shape: 'single' };

export function closeTargetShape(
  row: Pick<ConditionalRow, 'groupId' | 'spec'>,
  ratioPct: number,
): CloseTargetShape {
  const wholeLeg = ratioPct >= 100 && Boolean(row.groupId);
  if (wholeLeg) {
    return { shape: 'whole_leg', groupId: row.groupId as string };
  }
  const spec = row.spec;
  const stageIndex =
    spec.kind === 'tp' || spec.kind === 'sl' ? spec.stageIndex : undefined;
  if (row.groupId && stageIndex !== undefined) {
    return { shape: 'staged', groupId: row.groupId, stageIndex };
  }
  return { shape: 'single' };
}

/** What closeTarget's load half (the executor's closeTargetReads) fetched */
export type CloseTargetReads =
  | { shape: 'whole_leg'; groupClosed: number }
  | {
      shape: 'staged';
      stageIndex: number;
      groupLegs: readonly {
        id: string;
        kind: string;
        status: string;
        spec: ConditionalRow['spec'];
      }[];
      closed: ReadonlyMap<string, number>;
      children: readonly {
        conditionalOrderId: string;
        clientOrderId: string;
        quantity: string;
        filledQuantity: string | null;
      }[];
      /** clientOrderId of this execution's generation (#544) */
      /** This leg's current generation (with its pre-#1545 alias) */
      ownAttempts: readonly string[];
    }
  | { shape: 'single'; ownClosed: number };

/**
 * Compute half of closeTarget (pure; the method comment on the executor's
 * closeTarget has the rationale): base × ratio − closed qty.
 */
export function computeCloseTarget(args: {
  row: Pick<ConditionalRow, 'id' | 'kind'>;
  ratioPct: number;
  baseFilled: number;
  reads: CloseTargetReads;
}): number {
  const { row, ratioPct, baseFilled, reads } = args;
  if (reads.shape === 'whole_leg') {
    return (baseFilled * ratioPct) / 100 - reads.groupClosed;
  }
  if (reads.shape === 'staged') {
    const { stageIndex, groupLegs, closed, ownAttempts } = reads;
    // Unfilled remainder of each leg's in-flight child orders (see
    // StageClosed.pending); this leg's current-generation order is left to
    // the in-lock reconciliation (see the method comment, #544)
    const pending = new Map<string, number>();
    for (const c of reads.children) {
      if (
        c.conditionalOrderId === row.id &&
        ownAttempts.includes(c.clientOrderId)
      ) {
        continue;
      }
      const rest = Number(c.quantity) - Number(c.filledQuantity ?? 0);
      if (rest > 0) {
        pending.set(
          c.conditionalOrderId,
          (pending.get(c.conditionalOrderId) ?? 0) + rest,
        );
      }
    }
    const stages: StageClosed[] = [];
    const groupSpoken = groupSpokenQty({
      legs: groupLegs,
      closed,
      pending,
      kind: row.kind,
    });
    for (const s of groupLegs) {
      if (s.kind !== row.kind) continue;
      const sp = s.spec;
      if (sp.kind !== 'tp' && sp.kind !== 'sl') continue;
      if (sp.stageIndex === undefined) continue;
      stages.push({
        stageIndex: sp.stageIndex,
        ratioPct: Number(sp.ratioPct),
        closed: closed.get(s.id) ?? 0,
        pending: pending.get(s.id) ?? 0,
        live: s.id !== row.id && isLiveLegStatus(s.status),
      });
    }
    const target =
      lastStageTarget({ baseFilled, stageIndex, ratioPct, stages }) ??
      (baseFilled * ratioPct) / 100 - (closed.get(row.id) ?? 0);
    return capToGroupRemaining({ target, baseFilled, groupSpoken });
  }
  return (baseFilled * ratioPct) / 100 - reads.ownClosed;
}
