import type { Db, Tx } from '@hoko/db';
import { schema } from '@hoko/db';
import {
  BREAKEVEN_BACKSTOP_ROLE,
  breakevenBackstopArmed,
  breakevenBackstopKept,
  breakevenBackstopRetired,
  formatDecimal,
  isBreakevenBackstop,
  ladderRungsOf,
} from '@hoko/schemas';
import {
  childOrdersForLegs,
  closedSoFarForLegs,
  isLiveLegStatus,
  LIVE_LEG_STATUSES,
} from '@hoko/tpsl-domain';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from './db';

const { conditionalOrders } = schema;

/**
 * Housekeeping of a position's **breakeven backstop** legs (#1488; what the
 * leg is: `@hoko/schemas` breakeven-backstop.ts). Perp positions first; the
 * option protection set (#1492) uses the same functions through
 * `PositionScope.marketType`, and the in-transaction reconcile both editors
 * run is `reconcileProtectionBackstop` (protection-set-write.ts).
 *
 * The backstop belongs to its group — it closes "group base − group closed".
 * So when the api moves or cancels a group's user legs (protection-set
 * regroup, cancel-all), a backstop left behind in a group with no user leg
 * any more is wrong in two ways: its "group closed" no longer includes the
 * fills of legs that moved away (an armed one would close more than it
 * should, up to the whole position), and the user can't see or seed it as
 * part of the protection they just edited. Those are found and cancelled
 * here. Dormant ones that can never arm are also reaped by engine
 * (`backstopOrphaned`); this is the api side doing it at the moment it
 * causes it, inside the same lock.
 */

export type BackstopRow = typeof conditionalOrders.$inferSelect;

export interface PositionScope {
  userId: string;
  accountId: string;
  symbol: string;
  side: 'long' | 'short';
  /** Absent = any (legacy legs without a mode match both, as elsewhere) */
  marginMode?: 'cross' | 'isolated' | undefined;
  /**
   * Which market's position (#1492; absent = perp, every caller before the
   * option protection set). An option position is a buyer's long with no
   * margin mode: its legs carry neither `positionSide` nor `marginMode`, so
   * the side filter below reads them as long and the mode filter passes —
   * the same rules select its backstops without an option-specific copy.
   */
  marketType?: 'perp' | 'option';
}

/** Live (pending / active) backstops of this position */
export async function positionBackstops(
  handle: Db | Tx,
  scope: PositionScope,
): Promise<BackstopRow[]> {
  const rows = await handle.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.userId, scope.userId),
      eq(conditionalOrders.exchangeAccountId, scope.accountId),
      eq(conditionalOrders.symbol, scope.symbol),
      eq(conditionalOrders.marketType, scope.marketType ?? 'perp'),
      eq(conditionalOrders.kind, 'sl'),
      inArray(conditionalOrders.status, ['pending', 'active']),
      sql`${conditionalOrders.spec}->>'role' = ${BREAKEVEN_BACKSTOP_ROLE}`,
    ),
  });
  return rows.filter((r) => {
    const spec = r.spec as {
      positionSide?: string;
      marginMode?: string;
    };
    if ((spec.positionSide ?? 'long') !== scope.side) return false;
    return (
      scope.marginMode === undefined ||
      spec.marginMode === undefined ||
      spec.marginMode === scope.marginMode
    );
  });
}

/**
 * The backstops whose group keeps **no live user leg** once the legs in
 * `leaving` are gone (moved to another group or about to be cancelled).
 * Triggered user legs count as staying: their close is still running.
 */
export async function orphanedBackstops(
  handle: Db | Tx,
  backstops: readonly BackstopRow[],
  leaving: ReadonlySet<string>,
): Promise<BackstopRow[]> {
  const groups = [
    ...new Set(backstops.flatMap((b) => (b.groupId ? [b.groupId] : []))),
  ];
  const legs = groups.length
    ? await handle.query.conditionalOrders.findMany({
        where: and(
          inArray(conditionalOrders.groupId, groups),
          inArray(conditionalOrders.kind, ['tp', 'sl']),
          inArray(conditionalOrders.status, [...LIVE_LEG_STATUSES]),
        ),
        columns: { id: true, groupId: true, spec: true },
      })
    : [];
  const staying = new Set(
    legs
      .filter((l) => !isBreakevenBackstop(l.spec) && !leaving.has(l.id))
      .map((l) => l.groupId),
  );
  return backstops.filter((b) => !b.groupId || !staying.has(b.groupId));
}

/**
 * Cancel these backstops (revision + live-status CAS; a row engine just
 * moved is skipped, not overwritten). Returns the ids actually cancelled.
 */
export async function cancelBackstops(
  handle: Db | Tx,
  rows: readonly BackstopRow[],
  reason: string,
): Promise<string[]> {
  const out: string[] = [];
  for (const r of rows) {
    const [gone] = await handle
      .update(conditionalOrders)
      .set({
        status: 'canceled',
        error: reason,
        revision: r.revision + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(conditionalOrders.id, r.id),
          eq(conditionalOrders.revision, r.revision),
          inArray(conditionalOrders.status, ['pending', 'active']),
        ),
      )
      .returning({ id: conditionalOrders.id });
    if (gone) out.push(gone.id);
  }
  if (out.length) {
    console.log(
      `[audit] breakeven backstop canceled reason=${reason} legs=${out.join(',')} role=backstop`,
    );
  }
  return out;
}

/** The TP facts `breakevenBackstopRetired` / `breakevenBackstopKept` read */
export interface BackstopTpFacts {
  tpLive: boolean;
  tpChildInFlight: boolean;
  tpClosed: number;
}

/**
 * The TP facts of these groups (live TP leg, a TP child still in flight,
 * total the TPs filled), as the shared rules in @hoko/schemas read them.
 * Read on the shared handle, outside any caller's transaction: child orders
 * and fills are engine's writes, not the caller's.
 */
export async function backstopTpFacts(
  groupIds: readonly string[],
): Promise<BackstopTpFacts> {
  if (!groupIds.length) {
    return { tpLive: false, tpChildInFlight: false, tpClosed: 0 };
  }
  const tps = await db.query.conditionalOrders.findMany({
    where: and(
      inArray(conditionalOrders.groupId, [...groupIds]),
      eq(conditionalOrders.kind, 'tp'),
    ),
    columns: { id: true, status: true },
  });
  const ids = tps.map((t) => t.id);
  const [children, closed] = await Promise.all([
    childOrdersForLegs(db, ids),
    closedSoFarForLegs(db, ids),
  ]);
  let tpClosed = 0;
  for (const n of closed.values()) tpClosed += n;
  return {
    tpLive: tps.some((t) => isLiveLegStatus(t.status)),
    tpChildInFlight: children.length > 0,
    tpClosed,
  };
}

/**
 * Does this live backstop still have a job — armed, or still able to be
 * armed (#1539 re-review A/B)? `breakevenBackstopRetired` in @hoko/schemas
 * is the rule; the TP facts are only read when the leg isn't armed and
 * carries no TP-filled marker (the rule answers "useful" for those without
 * them), so listing an armed one costs nothing.
 */
export async function backstopUseful(
  b: Pick<BackstopRow, 'groupId' | 'spec' | 'state'>,
): Promise<boolean> {
  const backstop = { spec: b.spec, state: b.state };
  if (
    breakevenBackstopArmed(b.spec, b.state) ||
    b.state?.breakevenTpFilled === true
  ) {
    return true;
  }
  return !breakevenBackstopRetired({
    backstop,
    ...(await backstopTpFacts(b.groupId ? [b.groupId] : [])),
  });
}

/**
 * Does this position carry a live backstop that still has a job? Then its
 * protection is on the platform carrier: the protection-set target carrier
 * stays platform (`perpProtectionTargetCarrier`'s `backstopLive`), so a new
 * leg never lands natively next to it — a native leg there would mix
 * carriers, and (before #1539 re-review A) the post-run cleanup took the
 * backstop for an orphan and cancelled it.
 */
export async function usefulBackstopLive(
  scope: PositionScope,
): Promise<boolean> {
  for (const b of await positionBackstops(db, scope)) {
    if (await backstopUseful(b)) return true;
  }
  return false;
}

/**
 * After the api removed user legs of this position (a protection-set
 * submit, a per-leg cancel, cancel-all): cancel the backstops left with no
 * user leg in their group **that have no job any more**.
 *
 * "No user leg left" alone isn't that (#1539 re-review A): once the user's
 * own partial stop filled and TP1 armed the backstop, it is the stop of the
 * remaining position, and removing the last TP left it with no user leg
 * beside it — cancelling it there left the rest of the position with no
 * stop, while engine's sweep keeps the very same leg. So each orphan asks
 * `breakevenBackstopKept` with an empty user-leg set — the rule the
 * in-transaction reconcile applies:
 * - this removal took a user **stop** out of its group → the user took stop
 *   protection off: cancelled (#1548);
 * - otherwise kept unless `breakevenBackstopRetired` (dormant with no TP
 *   that can still fill).
 *
 * `all`: the user asked to cancel all of this position's protection
 * (cancel-all): every orphan goes, armed or not — "cancel all protection"
 * must not leave a stop behind.
 *
 * Never throws — the engine's orphan reaper is the fallback for dormant
 * ones, and failing the caller's (already applied) change over this would be
 * worse.
 */
export async function cancelOrphanedBackstops(
  scope: PositionScope,
  opts: {
    /** User legs this change cancelled (a stop among them = stop removed) */
    removedIds?: readonly string[];
    all?: boolean;
  } = {},
): Promise<string[]> {
  try {
    const orphans = await orphanedBackstops(
      db,
      await positionBackstops(db, scope),
      new Set(),
    );
    if (!orphans.length) return [];
    const doomed = opts.all
      ? orphans
      : await notKept(orphans, opts.removedIds ?? []);
    return doomed.length
      ? await cancelBackstops(db, doomed, 'backstop_orphaned')
      : [];
  } catch (e) {
    console.warn(
      `[perp-backstop] orphan cleanup failed account=${scope.accountId} symbol=${scope.symbol}: ${e instanceof Error ? e.message : e}`,
    );
    return [];
  }
}

/** The orphans `breakevenBackstopKept` lets go (see cancelOrphanedBackstops) */
async function notKept(
  orphans: readonly BackstopRow[],
  removedIds: readonly string[],
): Promise<BackstopRow[]> {
  const removedStops = removedIds.length
    ? await db.query.conditionalOrders.findMany({
        where: and(
          inArray(conditionalOrders.id, [...removedIds]),
          eq(conditionalOrders.kind, 'sl'),
        ),
        columns: { groupId: true, spec: true },
      })
    : [];
  const stopRemovedFrom = new Set(
    removedStops.flatMap((r) =>
      r.groupId && !isBreakevenBackstop(r.spec) ? [r.groupId] : [],
    ),
  );
  const out: BackstopRow[] = [];
  for (const b of orphans) {
    const kept = breakevenBackstopKept({
      userSpecs: [],
      backstop: { spec: b.spec, state: b.state },
      stopRemoved: b.groupId !== null && stopRemovedFrom.has(b.groupId),
      ...(await backstopTpFacts(b.groupId ? [b.groupId] : [])),
    });
    if (!kept) out.push(b);
  }
  return out;
}

/**
 * Which of these legs say "a TP of this position already filled" (#1474;
 * the rule behind `positionTpAlreadyFilled` and the views'
 * `breakevenTpFilled`, #1539 re-review B): the leg carries the evidence
 * itself (`breakevenApplied` — the ratchet ran; `breakevenTpFilled` — an
 * earlier group's TP filled before a regroup), or a TP leg of its group has
 * closed something. One row at a time on purpose: a submit's answer is "any
 * of the legs it names", so web asking the same question per view row and
 * OR-ing them over the position's legs gets the server's answer.
 */
export async function tpFilledRows(
  userId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  const out = new Set<string>();
  if (!ids.length) return out;
  const rows = await db.query.conditionalOrders.findMany({
    where: and(
      inArray(conditionalOrders.id, [...ids]),
      eq(conditionalOrders.userId, userId),
    ),
    columns: { id: true, groupId: true, state: true },
  });
  const byGroup = new Map<string, string[]>();
  for (const r of rows) {
    if (
      r.state?.breakevenApplied === true ||
      r.state?.breakevenTpFilled === true
    ) {
      out.add(r.id);
    } else if (r.groupId) {
      byGroup.set(r.groupId, [...(byGroup.get(r.groupId) ?? []), r.id]);
    }
  }
  if (!byGroup.size) return out;
  const tps = await db.query.conditionalOrders.findMany({
    where: and(
      inArray(conditionalOrders.groupId, [...byGroup.keys()]),
      eq(conditionalOrders.userId, userId),
      eq(conditionalOrders.kind, 'tp'),
    ),
    columns: { id: true, groupId: true },
  });
  const closed = await closedSoFarForLegs(
    db,
    tps.map((t) => t.id),
  );
  for (const t of tps) {
    if (!((closed.get(t.id) ?? 0) > 0) || !t.groupId) continue;
    for (const id of byGroup.get(t.groupId) ?? []) out.add(id);
  }
  return out;
}

/**
 * The ladder rungs (#2232) of this position that already filled, as trigger
 * price strings — the ladder's counterpart of `tpFilledRows` over the same
 * legs and groups. Two sources, unioned:
 * - `state.ladderFilledRungs` a leg already carries (an earlier submit
 *   wrote it; the group those TPs filled in is no longer referenced);
 * - fixed TP legs in those legs' current groups with real child fills (the
 *   ratchet's own test, engine `ladderRungsOf`; trailing TPs have no price
 *   and are no rung).
 *
 * Read for every position with a filled TP, whatever the breakeven mode:
 * the fact belongs to the position, and a user who switches to the ladder
 * after TP1 must not have it start over.
 */
export async function ladderFilledRungs(
  userId: string,
  ids: readonly string[],
): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await db.query.conditionalOrders.findMany({
    where: and(
      inArray(conditionalOrders.id, [...ids]),
      eq(conditionalOrders.userId, userId),
    ),
    columns: { groupId: true, state: true },
  });
  const out = new Set<string>();
  for (const r of rows)
    for (const p of r.state?.ladderFilledRungs ?? []) out.add(p);
  const groups = [
    ...new Set(rows.flatMap((r) => (r.groupId ? [r.groupId] : []))),
  ];
  if (groups.length) {
    const tps = await db.query.conditionalOrders.findMany({
      where: and(
        inArray(conditionalOrders.groupId, groups),
        eq(conditionalOrders.userId, userId),
        eq(conditionalOrders.kind, 'tp'),
      ),
      columns: { id: true, spec: true },
    });
    const closed = await closedSoFarForLegs(
      db,
      tps.map((t) => t.id),
    );
    for (const t of tps) {
      if (t.spec.kind !== 'tp' || t.spec.trailing) continue;
      const price = t.spec.trigger?.price;
      if (price && (closed.get(t.id) ?? 0) > 0) out.add(price);
    }
  }
  return [...out].sort((a, b) => Number(a) - Number(b));
}

/**
 * Every ladder rung of each group (#2244), filled or not, as the ratchet
 * reads them (`ladderRungsOf`, engine `groupLadderRungs`): the group's fixed
 * TP legs of any status with "filled" = real child fills, plus the rungs
 * carried on the group's legs from earlier groups. The chart's preview of
 * "after the next TP, the stop moves to X" asks this, so it can't count a
 * rung engine won't (a trailing TP) or miss one engine does (a TP that just
 * filled in this group — the gap #2236 left the preview line out for).
 * Prices as decimal strings, nearest first is left to `ladderTarget`.
 * Batched over groups: the conditional-order list is paginated.
 */
export async function ladderRungsByGroup(
  userId: string,
  groupIds: readonly string[],
): Promise<Map<string, { price: string; filled: boolean }[]>> {
  const out = new Map<string, { price: string; filled: boolean }[]>();
  if (!groupIds.length) return out;
  const rows = await db.query.conditionalOrders.findMany({
    where: and(
      inArray(conditionalOrders.groupId, [...groupIds]),
      eq(conditionalOrders.userId, userId),
      inArray(conditionalOrders.kind, ['tp', 'sl']),
    ),
    columns: { id: true, groupId: true, kind: true, spec: true, state: true },
  });
  const tps = rows.filter((r) => r.kind === 'tp');
  const closed = await closedSoFarForLegs(
    db,
    tps.map((t) => t.id),
  );
  for (const g of new Set(groupIds)) {
    const inGroup = rows.filter((r) => r.groupId === g);
    const rungs = ladderRungsOf({
      tpRows: inGroup.filter((r) => r.kind === 'tp'),
      closedByTp: closed,
      carried: inGroup.map((r) => r.state?.ladderFilledRungs),
    });
    out.set(
      g,
      rungs.map((r) => ({
        price: formatDecimal(r.price, 12),
        filled: r.filled,
      })),
    );
  }
  return out;
}
