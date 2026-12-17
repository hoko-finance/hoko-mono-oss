import type {
  PerpProtectionExistingOrigin,
  ProtectionReceiptItem,
} from '@hoko/schemas';
import { perpProtectionExistingKey } from '@hoko/schemas';

/**
 * The market-neutral part of the protection set editor's orchestration
 * (#1492): leg operations, CAS, the position group layout and the "add
 * before remove, stop canceling on failure" execution order.
 *
 * Why split out of `perp-protection-set-plan.ts`: the option editor
 * (`PUT /options/positions/protection`, platform carrier only) needs the same
 * ordering and failure wrap-up, and those are exactly the parts most easily
 * broken (canceling old before placing new = an unprotected window;
 * continuing to cancel after a failed placement = less protection). A second
 * copy for options would drift. What stays perp-only: the target carrier
 * decision, leg classification, native amend / quantity rules and the
 * platform spec builders (`newLegSpec` / `regroupSpec`), which read perp
 * trigger sources, trailing callbacks and contract grids.
 *
 * Generic over the leg type: the orchestration only reads a leg's `ref`,
 * `side` and `qty` and hands the leg back to the injected IO unchanged.
 * Origins keep the perp three-carrier union: a platform-only caller just
 * never builds a native origin, so the native branches stay dead for it.
 */

/** What the orchestration reads from a leg; everything else is the IO's */
export interface ProtectionPlanLeg {
  ref: string;
  side: 'tp' | 'sl';
  /** Close quantity (base); compared to see whether a native amend shrinks */
  qty: string;
}

/**
 * Identity of an existing leg. The perp union covers all three carriers; the
 * platform member is the shared `protectionPlatformOrigin`
 */
export type ExistingOrigin = PerpProtectionExistingOrigin;

export type NativeOrigin = Extract<
  ExistingOrigin,
  { carrier: 'exchange' | 'plan' }
>;

/** An existing leg named for removal (the request's `remove` entries) */
export interface ProtectionPlanRemoval {
  ref: string;
  side: 'tp' | 'sl';
  origin: ExistingOrigin;
}

/**
 * Relative tolerance for numeric comparison: decimal strings round-tripped
 * through Number have residual errors far below any tick / lot
 */
export function sameNum(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  const x = Number(a);
  const y = Number(b);
  return Math.abs(x - y) <= Math.max(1e-12, Math.abs(y) * 1e-9);
}

export type LegOp<L extends ProtectionPlanLeg> =
  /** New leg: lands on the target carrier */
  | { op: 'place'; leg: L }
  /** Resting native leg: target equals seen, carrier unchanged → untouched */
  | { op: 'keep'; leg: L; origin: ExistingOrigin }
  /**
   * Resting native leg: target differs from seen, carrier unchanged → amend
   * via the carrier's existing path
   */
  | { op: 'amend'; leg: L; origin: ExistingOrigin }
  /** Resting native leg → platform (place stand-in, then cancel original) */
  | { op: 'migrate'; leg: L; origin: ExistingOrigin }
  /**
   * Resting platform leg: merged into the position group (decision D4).
   * `changed` = the user changed its visible fields; such legs must pass the
   * revision CAS; unchanged ones are merely regrouped by the system (group
   * id / base / tiers / breakeven flag).
   */
  | {
      op: 'regroup';
      leg: L;
      origin: Extract<ExistingOrigin, { carrier: 'platform' }>;
      changed: boolean;
    };

// ---------- CAS (plan §3.3 step 1) ----------

/**
 * The fields of a resting leg's current state the CAS compares (the perp
 * `CurrentLeg` satisfies it). Native legs compare by value; platform legs
 * by revision
 */
export interface CasCurrent {
  triggerPrice: string;
  quantity?: string;
  orderPrice?: string;
  source?: string;
  revision?: number;
}

/**
 * Does the current state match seen (native legs compare by value; platform
 * legs by revision)
 */
export function currentMatchesSeen(
  origin: ExistingOrigin,
  cur: CasCurrent,
): boolean {
  if (origin.carrier === 'platform') {
    return cur.revision === origin.seen.revision;
  }
  const seen = origin.seen;
  if (!sameNum(cur.triggerPrice, seen.triggerPrice)) return false;
  if (seen.quantity !== undefined && !sameNum(cur.quantity, seen.quantity)) {
    return false;
  }
  if (!sameNum(cur.orderPrice, seen.orderPrice)) return false;
  if (
    seen.source !== undefined &&
    cur.source !== undefined &&
    cur.source !== seen.source
  ) {
    return false;
  }
  return true;
}

/**
 * Compares only legs the user **explicitly asked to amend / cancel /
 * migrate** (risk table "CAS too strict"): native legs kept untouched and
 * platform legs merely regrouped by the system aren't compared by value. But
 * **existence** is checked for every resting leg: if a leg the client thinks
 * is still there has actually triggered / been canceled, this submission is
 * no longer editing the protection set they saw.
 */
export function casCheck<L extends ProtectionPlanLeg>(
  ops: readonly LegOp<L>[],
  removals: readonly ProtectionPlanRemoval[],
  current: ReadonlyMap<string, CasCurrent>,
): { stale: string[]; gone: string[] } {
  const stale: string[] = [];
  const gone: string[] = [];
  const check = (
    ref: string,
    side: 'tp' | 'sl',
    origin: ExistingOrigin,
    named: boolean,
  ) => {
    const cur = current.get(perpProtectionExistingKey(origin, side));
    if (!cur) {
      gone.push(ref);
      return;
    }
    if (named && !currentMatchesSeen(origin, cur)) stale.push(ref);
  };
  for (const op of ops) {
    if (op.op === 'place') continue;
    const named =
      op.op === 'amend' ||
      op.op === 'migrate' ||
      (op.op === 'regroup' && op.changed);
    check(op.leg.ref, op.leg.side, op.origin, named);
  }
  for (const r of removals) check(r.ref, r.side, r.origin, true);
  return { stale, gone };
}

// ---------- Two legs at one price (2026-11-13) ----------

/** What the duplicate check reads from a leg (perp and option legs both fit) */
export interface DuplicateCheckLeg extends ProtectionPlanLeg {
  kind: 'fixed' | 'trailing';
  trigger?: string | undefined;
  origin: { type: 'new' } | ExistingOrigin;
}

/** A live leg the request doesn't name, as the duplicate check sees it */
export interface DuplicateCheckOther {
  key: string;
  side: 'tp' | 'sl';
  triggerPrice: string;
  trailing?: boolean | undefined;
}

/**
 * A position ended up with two stop-losses at the same price, each closing
 * the whole position (2026-11-13, live: QQQ on Bitget, found after dragging
 * one of them off the other). Nothing on the write path stopped a second leg
 * from being placed where the same side already had one: each leg was only
 * held to the position size on its own. Execution doesn't over-close (the
 * engine clamps every close to what's left), but the set is wrong — the
 * second one is noise that reads as extra protection, the editor shows it
 * twice, and both carry "100%".
 *
 * Rule: in the set as it stands after this request, two **fixed** legs on the
 * same side at the same trigger price are rejected, **when this request set
 * at least one of those prices** — a new leg, a migration's stand-in, or an
 * amend / regroup that changed the trigger. Two tiers at one price never mean
 * anything (the chart's merge, #1433, folds them into one), so this holds for
 * TP as well as SL. Pairs that already exist and are left as they are don't
 * block the request: otherwise the position above could not even delete one
 * of its two copies, or touch anything else.
 *
 * Checked here rather than as a unique key on the rows: legs live on three
 * carriers and only the platform one is in our DB; a price key changes with
 * every amend and with the breakeven lift; and a migration places its stand-in
 * before the original is gone.
 *
 * `others`: live fixed legs on this position the request doesn't name
 * (platform rows read for this check, the exchange's position-level legs);
 * plan-carrier orders aren't included — their TP / SL side isn't readable.
 * Trailing legs are left out on both sides: their price is an activation
 * price, not where they close.
 *
 * Market-neutral since #1492 (the option editor runs the same rule): it only
 * compares prices on one side, and an option set keeps one trigger source per
 * side, so "same price" means the same line there too.
 */
export function duplicateLegPrice<
  L extends DuplicateCheckLeg,
  O extends DuplicateCheckOther,
>(args: {
  ops: readonly LegOp<L>[];
  removals: readonly ProtectionPlanRemoval[];
  current: ReadonlyMap<string, { triggerPrice: string }>;
  others: readonly O[];
}): { side: 'tp' | 'sl'; price: string } | undefined {
  const named = new Set<string>();
  const legs: { side: 'tp' | 'sl'; price: string; touched: boolean }[] = [];
  for (const op of args.ops) {
    if (op.leg.origin.type === 'existing') {
      named.add(perpProtectionExistingKey(op.leg.origin, op.leg.side));
    }
    if (op.leg.kind !== 'fixed' || op.leg.trigger === undefined) continue;
    const price = op.leg.trigger;
    let touched: boolean;
    switch (op.op) {
      case 'place':
      case 'migrate':
        touched = true;
        break;
      case 'keep':
        touched = false;
        break;
      case 'amend':
        touched =
          op.origin.carrier !== 'platform' &&
          !sameNum(price, op.origin.seen.triggerPrice);
        break;
      case 'regroup': {
        const cur = args.current.get(
          perpProtectionExistingKey(op.origin, op.leg.side),
        );
        touched = !cur || !sameNum(price, cur.triggerPrice);
        break;
      }
    }
    legs.push({ side: op.leg.side, price, touched });
  }
  for (const r of args.removals) {
    named.add(perpProtectionExistingKey(r.origin, r.side));
  }
  for (const o of args.others) {
    if (o.trailing || named.has(o.key)) continue;
    legs.push({ side: o.side, price: o.triggerPrice, touched: false });
  }
  for (const [i, a] of legs.entries()) {
    for (const b of legs.slice(i + 1)) {
      if (
        a.side === b.side &&
        (a.touched || b.touched) &&
        sameNum(a.price, b.price)
      ) {
        return { side: a.side, price: a.price };
      }
    }
  }
  return undefined;
}

// ---------- Position group layout (§3.3 step 4) ----------

export function decStr(n: number, dp = 12): string {
  return Number(n.toFixed(dp)).toString();
}

/**
 * Ratio and tier index of each leg in the group. Same-kind legs that don't
 * close fully are numbered 0..n-1 from nearest to farthest from the anchor
 * (the last tier absorbing dust is ordered by distance; see the executor's
 * lastStageTarget); trailing SLs have no fixed trigger line and go last.
 */
export function groupLayout(
  legs: readonly {
    ref: string;
    side: 'tp' | 'sl';
    qty: string;
    trigger?: string;
  }[],
  pos: { qty: number; avgPrice: number },
): Map<string, { ratioPct: string; stageIndex?: number }> {
  const out = new Map<string, { ratioPct: string; stageIndex?: number }>();
  const ratioOf = (qty: string) => {
    const r = (Number(qty) / pos.qty) * 100;
    // Within tolerance counts as full: coin amounts come from the position
    // size quick buttons, and 0.30000000000000004 must not become a tier
    return r >= 100 - 1e-9 ? 100 : r;
  };
  for (const kind of ['tp', 'sl'] as const) {
    const same = legs.filter((l) => l.side === kind);
    const partial = same
      .filter((l) => ratioOf(l.qty) < 100)
      .sort((a, b) => {
        const da =
          a.trigger === undefined
            ? Number.POSITIVE_INFINITY
            : Math.abs(Number(a.trigger) - pos.avgPrice);
        const dbb =
          b.trigger === undefined
            ? Number.POSITIVE_INFINITY
            : Math.abs(Number(b.trigger) - pos.avgPrice);
        return da - dbb;
      });
    for (const l of same) {
      const r = ratioOf(l.qty);
      const idx = partial.indexOf(l);
      out.set(l.ref, {
        ratioPct: r === 100 ? '100' : decStr(r, 12),
        ...(idx >= 0 ? { stageIndex: idx } : {}),
      });
    }
  }
  return out;
}

// ---------- Execution orchestration (§3.3 step 3) ----------

export interface StepResult {
  ok: boolean;
  error?: string;
  ackUnknown?: boolean;
  /** Order id after landing */
  id?: string;
}

/**
 * Result of one platform-side transaction write: one entry per ref (new /
 * stand-in / regroup)
 */
export type PlatformWriteResult = Map<string, StepResult>;

/**
 * IO the orchestration depends on. All injected by the caller inside the
 * close lock; this only decides **order and failure wrap-up**. A
 * platform-only caller (target always `platform`, no native origins) never
 * has the native methods called and can make them refuse.
 */
export interface ProtectionOps<L extends ProtectionPlanLeg> {
  /** Native placement (target = plan order); one at a time */
  placeNative(leg: L, index: number): Promise<StepResult>;
  /**
   * One platform-side transaction: new + migration stand-ins + regroup
   * (target = platform). Succeeds or fails as a whole — any row failing in
   * the single transaction rolls back the whole batch and every ref returns
   * failure.
   */
  writePlatform(args: {
    places: readonly L[];
    replacements: readonly L[];
    regroups: readonly Extract<LegOp<L>, { op: 'regroup' }>[];
  }): Promise<PlatformWriteResult>;
  /**
   * Cancel native legs; several legs of the same attached order are canceled
   * at once (OKX can cancel one leg, Bitget the whole order)
   */
  cancelNative(
    origin: NativeOrigin,
    sides: readonly ('tp' | 'sl')[],
  ): Promise<StepResult>;
  cancelPlatform(conditionalId: string): Promise<StepResult>;
  amendNative(leg: L, origin: NativeOrigin): Promise<StepResult>;
  /**
   * Read back which of these sides of a native carrier are **still on the
   * exchange** (#1553), after a migration's cancel came back with an unknown
   * outcome (`ackUnknown`). `undefined` = the read failed too. A plan order
   * that is no longer open counts as gone for all its sides. Absent (a
   * platform-only caller) = can't tell.
   */
  nativeStillLive?(
    origin: NativeOrigin,
    sides: readonly ('tp' | 'sl')[],
  ): Promise<ReadonlySet<'tp' | 'sl'> | undefined>;
}

/**
 * A native amend that makes the leg smaller than it is now. Whole-position
 * legs (no readable size) can't be resized by an amend at all
 * (`exchange_leg_qty_not_amendable`), so they never count
 */
function amendShrinks<L extends ProtectionPlanLeg>(
  op: Extract<LegOp<L>, { op: 'amend' }>,
): boolean {
  if (op.origin.carrier === 'platform') return false;
  const seen = op.origin.seen.quantity;
  if (seen === undefined) return false;
  return Number(op.leg.qty) < Number(seen) && !sameNum(op.leg.qty, seen);
}

function nativeCancelKey(o: NativeOrigin): string {
  return o.carrier === 'exchange'
    ? `exchange:${o.orderId}`
    : `plan:${o.planOrderId}`;
}

/**
 * Executes "add before remove": place new (+ platform-side migration
 * stand-ins and regroup, one transaction) → migration cancels original legs
 * (if that fails, withdraw the stand-in and record `migrate_failed`) →
 * amend → cancel.
 *
 * Any failed step **stops the subsequent cancel steps** (and native amends
 * that shrink a leg, see step 3); successes are kept
 * (protection isn't rolled back, same basis as attach's per-batch acks), and
 * cancel entries are recorded as `skipped_after_failure` — continuing to
 * cancel old after failing to place new turns "change protection" into
 * "remove protection". Migration's cancel of original legs isn't part of
 * "cancel": the stand-in is already placed, so canceling the original folds
 * two copies into one; not canceling would leave two same-price protections
 * that each close once.
 */
export async function runProtectionPlan<L extends ProtectionPlanLeg>(args: {
  target: 'plan' | 'platform';
  ops: readonly LegOp<L>[];
  removals: readonly ProtectionPlanRemoval[];
  io: ProtectionOps<L>;
}): Promise<ProtectionReceiptItem[]> {
  const { target, ops, removals, io } = args;
  const items = new Map<string, ProtectionReceiptItem>();
  let failed = false;
  const note = (item: ProtectionReceiptItem) => {
    items.set(item.ref, item);
    if (!item.ok) failed = true;
  };

  // — Keep: don't touch the exchange —
  for (const op of ops) {
    if (op.op !== 'keep') continue;
    note({
      ref: op.leg.ref,
      action: 'kept',
      ok: true,
      carrier: op.origin.carrier,
      id:
        op.origin.carrier === 'exchange'
          ? op.origin.orderId
          : op.origin.carrier === 'plan'
            ? op.origin.planOrderId
            : op.origin.conditionalId,
    });
  }

  // — 1. Place new (+ platform-side stand-ins and regroup) —
  const places = ops.filter(
    (o): o is Extract<LegOp<L>, { op: 'place' }> => o.op === 'place',
  );
  const migrates = ops.filter(
    (o): o is Extract<LegOp<L>, { op: 'migrate' }> => o.op === 'migrate',
  );
  const regroups = ops.filter(
    (o): o is Extract<LegOp<L>, { op: 'regroup' }> => o.op === 'regroup',
  );
  /** Migration stand-ins placed successfully (ref → stand-in conditional id) */
  const replaced = new Map<string, string>();
  if (target === 'platform') {
    if (places.length || migrates.length || regroups.length) {
      const res = await io.writePlatform({
        places: places.map((p) => p.leg),
        replacements: migrates.map((m) => m.leg),
        regroups,
      });
      for (const p of places) {
        const r = res.get(p.leg.ref) ?? { ok: false, error: 'not_written' };
        note({
          ref: p.leg.ref,
          action: 'placed',
          ok: r.ok,
          carrier: 'platform',
          ...(r.id ? { id: r.id } : {}),
          ...(r.error ? { error: r.error } : {}),
        });
      }
      for (const g of regroups) {
        const r = res.get(g.leg.ref) ?? { ok: false, error: 'not_written' };
        note({
          ref: g.leg.ref,
          action: g.changed ? 'amended' : 'kept',
          ok: r.ok,
          carrier: 'platform',
          id: g.origin.conditionalId,
          ...(r.error ? { error: r.error } : {}),
        });
      }
      for (const m of migrates) {
        const r = res.get(m.leg.ref);
        if (r?.ok && r.id) replaced.set(m.leg.ref, r.id);
        else {
          note({
            ref: m.leg.ref,
            action: 'migrated',
            ok: false,
            error: r?.error ?? 'not_written',
          });
        }
      }
    }
  } else {
    for (const [i, p] of places.entries()) {
      const r = await io.placeNative(p.leg, i);
      note({
        ref: p.leg.ref,
        action: 'placed',
        ok: r.ok,
        carrier: 'plan',
        ...(r.id ? { id: r.id } : {}),
        ...(r.error ? { error: r.error } : {}),
        ...(r.ackUnknown ? { ackUnknown: true } : {}),
      });
    }
  }

  // — 2. Migrate: stand-ins in place, cancel originals; several legs of the
  // same attached order are canceled at once —
  const byOrder = new Map<
    string,
    { origin: NativeOrigin; legs: Extract<LegOp<L>, { op: 'migrate' }>[] }
  >();
  for (const m of migrates) {
    if (!replaced.has(m.leg.ref)) continue;
    const o = m.origin as NativeOrigin;
    const k = nativeCancelKey(o);
    const g = byOrder.get(k) ?? { origin: o, legs: [] };
    g.legs.push(m);
    byOrder.set(k, g);
  }
  for (const g of byOrder.values()) {
    const r = await io.cancelNative(
      g.origin,
      g.legs.map((l) => l.leg.side),
    );
    // order_gone: the original leg already triggered / was canceled — keeping
    // the stand-in is exactly the protection the user wants
    if (r.ok || r.error === 'order_gone') {
      for (const m of g.legs) {
        note({
          ref: m.leg.ref,
          action: 'migrated',
          ok: true,
          carrier: 'platform',
          id: replaced.get(m.leg.ref) as string,
        });
      }
      continue;
    }
    /**
     * The cancel's outcome is unknown (a timeout / network error after the
     * request went out, #1553): read the original back before deciding about
     * the stand-in. Treating it as "not canceled" withdrew the stand-in even
     * when the exchange had in fact canceled the original — that leg was
     * left with **no protection**, while the receipt said the original was
     * still there.
     * - gone after all → keep the stand-in, report the migration done;
     * - still there → cancel once more (#1569, below): done / gone → done,
     *   otherwise as "can't tell" — never withdrawn after an unknown cancel;
     * - can't tell → keep the stand-in and report `migrate_unknown`
     *   (accepted ≠ done): two reduce-only protections side by side is the
     *   lesser harm — engine clamps a close to the live position, so the
     *   second one is refused or clamped to 0 — against none at all.
     * A refused cancel (definite) skips the read: the original is there.
     */
    let stillLive: ReadonlySet<'tp' | 'sl'> | undefined = new Set(
      g.legs.map((l) => l.leg.side),
    );
    if (r.ackUnknown) {
      stillLive = io.nativeStillLive
        ? await io.nativeStillLive(
            g.origin,
            g.legs.map((l) => l.leg.side),
          )
        : undefined;
      /**
       * Read back still there after an unknown cancel (#1569): that's not a
       * refusal. The local timeout doesn't abort the request already sent,
       * so "still there" may only mean the cancel is still on its way — the
       * stand-in withdrawn now and the cancel landing next left the leg with
       * **no protection**. Send the cancel once more: done or gone → the
       * migration is done; anything else → keep the stand-in and report
       * `migrate_unknown` (accepted ≠ done: two reduce-only protections side
       * by side is the lesser harm, see below). The stand-in is only
       * withdrawn after a cancel the exchange definitely refused.
       */
      if (stillLive && stillLive.size > 0) {
        const live = stillLive;
        const again = await io.cancelNative(
          g.origin,
          g.legs.flatMap((l) => (live.has(l.leg.side) ? [l.leg.side] : [])),
        );
        stillLive =
          again.ok || again.error === 'order_gone' ? new Set() : undefined;
      }
    }
    for (const m of g.legs) {
      const rid = replaced.get(m.leg.ref) as string;
      if (stillLive === undefined) {
        note({
          ref: m.leg.ref,
          action: 'migrated',
          ok: false,
          error: 'migrate_unknown',
          ackUnknown: true,
          carrier: 'platform',
          id: rid,
        });
        continue;
      }
      if (!stillLive.has(m.leg.side)) {
        note({
          ref: m.leg.ref,
          action: 'migrated',
          ok: true,
          carrier: 'platform',
          id: rid,
        });
        continue;
      }
      // Original leg can't be canceled: withdraw the stand-in, the original
      // stays (don't leave two same-price protections that each close once)
      const back = await io.cancelPlatform(rid);
      note({
        ref: m.leg.ref,
        action: 'migrated',
        ok: false,
        error: back.ok ? 'migrate_failed' : 'migrate_failed_replacement_live',
        ...(back.ok ? {} : { id: rid }),
      });
    }
  }

  // — 3. Amend (native; platform-leg amends were written with the regroup).
  // After an earlier failure, an amend that **shrinks** a leg is skipped like
  // a cancel: splitting a plan-order TP tier is "place x, then amend Q → Q−x"
  // (#1435), and if placing x failed (exchange rejected / timed out after
  // the #1427 pre-check), shrinking the original would leave x of the
  // position with no TP and nothing covering it (PR #1444 review). Amends
  // that don't shrink (trigger / price, or a merge growing its target) still
  // go through — they don't take coverage away —
  for (const op of ops) {
    if (op.op !== 'amend') continue;
    if (failed && amendShrinks(op)) {
      note({
        ref: op.leg.ref,
        action: 'amended',
        ok: false,
        carrier: op.origin.carrier,
        error: 'skipped_after_failure',
      });
      continue;
    }
    const r = await io.amendNative(op.leg, op.origin as NativeOrigin);
    note({
      ref: op.leg.ref,
      action: 'amended',
      ok: r.ok,
      carrier: op.origin.carrier,
      ...(r.error ? { error: r.error } : {}),
      ...(r.ackUnknown ? { ackUnknown: true } : {}),
    });
  }

  // — 4. Cancel: skipped if any earlier step failed —
  const nativeRemovals = new Map<
    string,
    { origin: NativeOrigin; refs: ProtectionPlanRemoval[] }
  >();
  for (const r of removals) {
    if (failed) {
      note({
        ref: r.ref,
        action: 'canceled',
        ok: false,
        error: 'skipped_after_failure',
      });
      // note sets failed to true; this is the failure branch anyway, no effect
      continue;
    }
    if (r.origin.carrier === 'platform') {
      const res = await io.cancelPlatform(r.origin.conditionalId);
      note({
        ref: r.ref,
        action: 'canceled',
        ok: res.ok,
        carrier: 'platform',
        ...(res.error ? { error: res.error } : {}),
      });
      continue;
    }
    const o = r.origin as NativeOrigin;
    const k = nativeCancelKey(o);
    const g = nativeRemovals.get(k) ?? { origin: o, refs: [] };
    g.refs.push(r);
    nativeRemovals.set(k, g);
  }
  for (const g of nativeRemovals.values()) {
    const res = await io.cancelNative(
      g.origin,
      g.refs.map((r) => r.side),
    );
    const ok = res.ok || res.error === 'order_gone';
    for (const r of g.refs) {
      note({
        ref: r.ref,
        action: 'canceled',
        ok,
        carrier: r.origin.carrier,
        ...(!ok && res.error ? { error: res.error } : {}),
      });
    }
  }

  // Acks follow request order (legs, then remove); the frontend labels per
  // row
  const order = [...ops.map((o) => o.leg.ref), ...removals.map((r) => r.ref)];
  return order.flatMap((ref) => {
    const it = items.get(ref);
    return it ? [it] : [];
  });
}

/**
 * The platform legs a plan run cancelled **when it wrote nothing on the
 * platform** (#1548): a removal-only submit, or one whose kept legs were all
 * left as they are. These are the submits whose backstops still need the
 * reconcile (`reconcileBackstopsAfterRemovals`) — when the platform write
 * ran, its own transaction already reconciled the new group with the
 * removals as `leaving`. Only removals that landed count.
 */
export function platformRemovalsWithoutWrite<
  L extends ProtectionPlanLeg,
>(args: {
  target: 'plan' | 'platform';
  ops: readonly LegOp<L>[];
  removals: readonly ProtectionPlanRemoval[];
  items: readonly ProtectionReceiptItem[];
}): string[] {
  const wrote =
    args.target === 'platform' &&
    args.ops.some(
      (o) => o.op === 'place' || o.op === 'migrate' || o.op === 'regroup',
    );
  if (wrote) return [];
  const done = new Set(
    args.items.filter((i) => i.ok && i.action === 'canceled').map((i) => i.ref),
  );
  return args.removals.flatMap((r) =>
    r.origin.carrier === 'platform' && done.has(r.ref)
      ? [r.origin.conditionalId]
      : [],
  );
}
