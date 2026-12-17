import { schema, type Tx } from '@hoko/db';
import type {
  ConditionalSpec,
  ConditionalState,
  ExchangeId,
  InstrumentRef,
} from '@hoko/schemas';
import {
  breakevenBackstopArmed,
  breakevenBackstopKept,
  breakevenBackstopRebased,
  breakevenBackstopSpec,
  isBreakevenBackstop,
} from '@hoko/schemas';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { insertTpslLegs } from './conditional-orders';
import { db } from './db';
import {
  backstopTpFacts,
  cancelBackstops,
  cancelOrphanedBackstops,
  ladderFilledRungs,
  orphanedBackstops,
  type PositionScope,
  positionBackstops,
  tpFilledRows,
} from './perp-backstop';

const { conditionalOrders } = schema;

/**
 * The DB half of a protection-set submit that both editors share (#1492):
 * the perp editor (`perp-protection-set.ts`) and the option editor
 * (`option-protection-set.ts`) write their legs in one transaction each, and
 * these are the parts of that transaction that don't depend on the market —
 * the "TP already filled" evidence (#1474), the breakeven backstop
 * reconcile (#1488) and the conflict that rolls the whole write back.
 *
 * Moved out of the perp editor rather than copied: both are about the
 * group's own rows, and a second copy would drift exactly where the two
 * editors must agree with engine (which backstop is taken over, which state
 * survives the move).
 */

/**
 * One named row of the write failed (CAS miss, gone, not adoptable): the
 * transaction rolls back and the receipt names this ref with `reason`
 */
export class ProtectionWriteConflict extends Error {
  constructor(
    readonly ref: string,
    readonly reason: string,
  ) {
    super(`${ref}: ${reason}`);
  }
}

/**
 * Key-order-independent serialization: jsonb storage reorders keys, so a
 * plain stringify can't detect "unchanged"
 */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map(
        (k) =>
          `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`,
      )
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/**
 * Dotted paths where `prev` and `next` differ: descends into plain objects,
 * compares arrays and scalars as a whole (canonically: jsonb reorders keys).
 * A key that is absent and one that is `undefined` are the same
 */
export function changedPaths(
  prev: unknown,
  next: unknown,
  prefix = '',
): string[] {
  const isObj = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  if (isObj(prev) && isObj(next)) {
    return [...new Set([...Object.keys(prev), ...Object.keys(next)])]
      .sort()
      .flatMap((k) =>
        changedPaths(prev[k], next[k], prefix ? `${prefix}.${k}` : k),
      );
  }
  if (canonical(prev) === canonical(next)) return [];
  return [prefix];
}

/**
 * `spec_history[].fields` of a protection-set rewrite (#1597): what this
 * write actually changed, worked out from the rows rather than listed by
 * hand. A regroup rewrites more than the user's patch — `regroupSpec` /
 * `optionRegroupSpec` restate `breakevenAfterTp`, `ratioPct`, `baseQty`,
 * the stage — and a hand-made list recorded only `["groupId"]` for those, so
 * audit and incident work filtering by `fields` missed them (`prevSpec`
 * still showed the change).
 *
 * In order: the columns the write changed (`groupId`, `scope` — not in the
 * spec), the planner's own paths (`planLegAmend`: it names some changes its
 * own way, e.g. a trailing leg's `triggerPrice` patch as
 * `trailing.activationPrice`), then every other changed
 * spec path and `state.*` path. A diff path already covered by a listed one
 * (equal, or under it: `execution.type` under `execution`) isn't repeated.
 *
 * Read by nobody but people: the template-propagation fingerprint counts
 * `actor: 'user'` entries, the ad-hoc template reaper searches the text for
 * template ids; neither looks at `fields`.
 */
export function specHistoryFields(args: {
  columns?: readonly string[];
  planned?: readonly string[];
  prevSpec: unknown;
  nextSpec: unknown;
  prevState?: unknown;
  nextState?: unknown;
}): string[] {
  const out: string[] = [];
  const covered = (p: string) =>
    out.some((f) => f === p || p.startsWith(`${f}.`));
  const add = (p: string) => {
    if (!covered(p)) out.push(p);
  };
  for (const c of args.columns ?? []) add(c);
  for (const f of args.planned ?? []) add(f);
  for (const p of changedPaths(args.prevSpec, args.nextSpec)) add(p);
  for (const p of changedPaths(args.prevState ?? {}, args.nextState ?? {})) {
    add(`state.${p}`);
  }
  return out;
}

/**
 * Did a TP of this position's protection already fill before this submit
 * (#1474)? Read from the platform legs the request names (regrouped **and**
 * removed — removals are canceled only after this write, see
 * runProtectionPlan, and a removed stop may be the only thing left that
 * remembers TP1), in two ways:
 *
 * - a leg already carries the fact: `breakevenApplied` (the ratchet only
 *   runs after a TP fill) or `breakevenTpFilled` (written by an earlier
 *   submit — the chain case, where the group TP1 filled in is no longer
 *   referenced by any live leg);
 * - a TP leg in any of those legs' current groups has real child fills
 *   (the same check, and the same leg ↔ child linkage, as engine's
 *   breakevenSweep; terminal TPs included — the filled TP1 is usually `done`).
 *
 * Why the editor records it instead of engine finding it: engine only sees
 * the new group, and a group id has no link back to the one before it.
 * Why it's a fact and not the ratchet itself: the breakeven line needs the
 * account's taker rate, an exchange read that belongs to engine (#697).
 *
 * Unknown on a read error → throws, and the whole platform write fails like
 * any other DB error: writing the legs without the fact would silently bring
 * the bug back for this position.
 */
export async function positionTpAlreadyFilled(
  userId: string,
  priorIds: readonly string[],
): Promise<boolean> {
  return (await tpFilledRows(userId, priorIds)).size > 0;
}

/**
 * Has a TP of this position already filled — the fact the breakeven
 * blocker reads (#1539 re-review B; `breakevenBlocker`'s `tpFilled`):
 * `positionTpAlreadyFilled` over the legs a submit names (`priorIds`: the
 * existing platform legs it keeps, changes or removes) plus the position's
 * live backstops (an armed one only exists because a TP filled). Web reads
 * the same answer per row off the views' `breakevenTpFilled` (that same
 * function, one row at a time), so editor and server can't disagree.
 */
export async function positionTpFilledFor(
  userId: string,
  scope: PositionScope,
  priorIds: readonly string[],
): Promise<boolean> {
  const backstops = await positionBackstops(db, scope);
  return positionTpAlreadyFilled(userId, [
    ...priorIds,
    ...backstops.map((b) => b.id),
  ]);
}

/**
 * The ladder rungs this position already filled (#2232, `ladderFilledRungs`)
 * over the same legs `positionTpFilledFor` reads — the submit's legs plus
 * the position's live backstops (they carry the facts across earlier
 * submits too).
 */
export async function positionLadderRungsFor(
  userId: string,
  scope: PositionScope,
  priorIds: readonly string[],
): Promise<string[]> {
  const backstops = await positionBackstops(db, scope);
  return ladderFilledRungs(userId, [
    ...priorIds,
    ...backstops.map((b) => b.id),
  ]);
}

/**
 * The TP-fill facts a write carries onto a leg's state: the regroup marker
 * (#1474) and the ladder's filled rungs (#2232), unioned with what the leg
 * already holds — a fact is never dropped. No TP filled = the state as is.
 */
export interface CarriedTpFill {
  tpFilled: boolean;
  ladderRungs?: readonly string[] | undefined;
}
export function withCarriedTpFill(
  state: ConditionalState | null | undefined,
  facts: CarriedTpFill,
): ConditionalState {
  const base: ConditionalState = { ...(state ?? {}) };
  if (!facts.tpFilled) return base;
  const rungs = [
    ...new Set([
      ...(base.ladderFilledRungs ?? []),
      ...(facts.ladderRungs ?? []),
    ]),
  ].sort((a, b) => Number(a) - Number(b));
  return {
    ...base,
    breakevenTpFilled: true,
    ...(rungs.length ? { ladderFilledRungs: rungs } : {}),
  };
}

/**
 * The breakeven backstop of the group this submit just wrote (#1488; what
 * it is: `@hoko/schemas` breakeven-backstop.ts), reconciled **in the same
 * transaction** as the user legs:
 *
 * 1. What the new group needs: `breakevenBackstopSpec` over the group's live
 *    user legs as just written (their `breakevenAfterTp` follows the
 *    request's breakeven, their base is the live position) — breakeven on and
 *    stops < 100%, or nothing.
 * 2. Which existing backstops this submit takes over: the one already in the
 *    new group (a replay) and those whose group keeps no user leg once the
 *    regrouped / removed legs leave (`orphanedBackstops`). Backstops of a
 *    group the request didn't touch (a stale client that didn't see some
 *    legs) stay with their legs.
 * 3. Needed → the taken-over backstop that is already armed (else any) moves
 *    into the new group with the new spec and **keeps its state**, so an
 *    armed floor survives the edit the way the user stops' floors do (they
 *    are regrouped, not re-created); none to take over → a new one, carrying
 *    the TP-already-filled marker like every leg this write stores, so
 *    engine's sweep arms it right away (#1474). The rest are cancelled.
 *    Not built (`breakevenBackstopSpec` undefined) → each taken backstop
 *    asks `breakevenBackstopKept` (#1544): the group builds none both when
 *    breakeven was switched off / stops now cover 100% (cancelled, as
 *    before) and when the user stop it was copied from is simply gone — the
 *    user's own partial stop filled. In that last case cancelling it left
 *    the rest of the position with no stop after TP1 (armed or not), while
 *    engine's sweep kept the very same leg; both now ask the one rule in
 *    @hoko/schemas. A kept backstop moves into the new group as it is (spec
 *    and state; only the TP-filled marker added), since the ratchet and its
 *    whole-leg sizing follow the group's TPs.
 *
 * A CAS miss (engine ratcheting the backstop this instant) rolls the whole
 * write back like any regroup conflict; the user retries.
 */
export async function reconcileProtectionBackstop(
  tx: Tx,
  args: {
    userId: string;
    accountId: string;
    ref: Pick<InstrumentRef, 'marketType' | 'symbol'> & {
      exchange: ExchangeId;
    };
    groupId: string;
    scope: PositionScope;
    tpFilled: boolean;
    /** Filled ladder rungs carried with `tpFilled` (#2232) */
    ladderRungs?: readonly string[] | undefined;
    leaving: ReadonlySet<string>;
    /**
     * The legs in `leaving` this submit **cancels** (its `remove`), as
     * opposed to regrouping: a stop among them is the user taking it away,
     * which `breakevenBackstopKept` must not read as "the stop filled"
     * (#1548)
     */
    removed: ReadonlySet<string>;
    /**
     * Which backstops this reconcile may decide on. `'emptied'` (a placing
     * submit, which writes the whole position's protection into one new
     * group): its own group's and those of groups left with no user leg —
     * see step 2 above. `'own'` (a submit or per-leg cancel that only took
     * legs out of `groupId`): its own group's only (#1539 third review 1).
     * Another group's backstop isn't this group's to decide: the orphan
     * sweep that runs right before (`cancelOrphanedBackstops`) already asked
     * the shared rule about it **on its own group's facts**. Taken here, an
     * armed backstop of the old position was cancelled because the add
     * order's stop was removed (`stopRemoved` of the wrong group), or moved
     * into the add order's group with the old position's line.
     */
    take: 'emptied' | 'own';
    /**
     * The submit's breakeven, when it wrote legs (#1645): a group with no
     * user stop has no `breakevenAfterTp` to read it from, so on → the
     * backstop is built off a TP, off → an existing one is cancelled.
     * Absent (a removal-only submit or a per-leg cancel, which carry no
     * breakeven) = read from the legs, and a stop-less group keeps the
     * backstop it has.
     */
    breakeven?: boolean | undefined;
    /**
     * With `breakeven`: the submit asked for the ladder (#2232). Like
     * `breakeven`, only read for a group with no user stop (a stop's own
     * `breakevenMode` is the answer otherwise).
     */
    ladder?: boolean | undefined;
    /** Idempotent identity of a newly placed backstop (the editor's) */
    clientRef: string;
    /** Contract expiry (option legs close out with it); absent on perps */
    expiryTs?: number | undefined;
    /**
     * Who a newly placed backstop belongs to, when the group isn't the
     * position's (a removal-only submit reconciles the group the removed leg
     * was in, which can be an order's, #1548): the same owner columns and
     * status as its user legs, so it propagates and activates with them.
     * Absent = a position group (no owner, active).
     */
    owner?: OwnerOfGroup | undefined;
  },
): Promise<void> {
  const groupLegs = await tx.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.groupId, args.groupId),
      inArray(conditionalOrders.kind, ['tp', 'sl']),
      inArray(conditionalOrders.status, ['pending', 'active']),
    ),
    columns: { spec: true },
  });
  const live = await positionBackstops(tx, args.scope);
  const orphans = new Set(
    args.take === 'emptied'
      ? (await orphanedBackstops(tx, live, args.leaving)).map((b) => b.id)
      : [],
  );
  const taken = live
    .filter((b) => b.groupId === args.groupId || orphans.has(b.id))
    // Armed first: its floor is the one worth keeping
    .sort(
      (a, b) =>
        Number(breakevenBackstopArmed(b.spec, b.state)) -
        Number(breakevenBackstopArmed(a.spec, a.state)),
    );
  // A TP that already filled counts as "the group has a TP" (#1579): the
  // same fact the editors' breakeven blocker reads (#1574). Templated off a
  // TP (no user stop, #1645), a taken-over backstop keeps the price type it
  // watched — e.g. the one left after the user's own stop filled (#1544)
  const takenSource = taken[0]?.spec;
  const desired = breakevenBackstopSpec(
    groupLegs.map((l) => l.spec),
    {
      tpFilled: args.tpFilled,
      breakeven: args.breakeven === true,
      ladder: args.ladder === true,
      ...(takenSource?.kind === 'sl' && takenSource.trigger
        ? { source: takenSource.trigger.source }
        : {}),
    },
  );
  // Every cancel must land: a backstop engine moved this instant (CAS miss)
  // would otherwise stay live next to the new set — e.g. at breakeven after
  // the user turned breakeven off
  const cancelAll = async (rows: typeof taken, reason: string) => {
    const done = await cancelBackstops(tx, rows, reason);
    if (done.length !== rows.length) {
      throw new ProtectionWriteConflict(
        'breakevenBackstop',
        'revision_conflict',
      );
    }
  };
  if (!desired) {
    const userSpecs = groupLegs.map((l) => l.spec);
    const removedStops = args.removed.size
      ? await tx.query.conditionalOrders.findMany({
          where: and(
            inArray(conditionalOrders.id, [...args.removed]),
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
    const kept: typeof taken = [];
    for (const b of taken) {
      const state = withCarriedTpFill(b.state, args);
      if (
        breakevenBackstopKept({
          userSpecs,
          backstop: { spec: b.spec, state },
          // The backstop's own group only: a stop removed from another
          // group says nothing about this one (#1539 third review 1)
          stopRemoved: b.groupId !== null && stopRemovedFrom.has(b.groupId),
          breakevenOff: args.breakeven === false,
          // Over the groups the backstop belongs to before and after this
          // write: live TPs were just regrouped, filled / terminal ones stay
          // behind
          ...(await backstopTpFacts([
            ...new Set([args.groupId, ...(b.groupId ? [b.groupId] : [])]),
          ])),
        })
      ) {
        kept.push(b);
      }
    }
    const [stay, ...others] = kept;
    await cancelAll(
      taken.filter((b) => !kept.includes(b)),
      'backstop_not_needed',
    );
    await cancelAll(others, 'backstop_superseded');
    if (stay) {
      await moveBackstop(tx, {
        keep: stay,
        groupId: args.groupId,
        // On the new group's base when it changes group (#1570)
        spec:
          stay.groupId === args.groupId
            ? stay.spec
            : breakevenBackstopRebased(stay.spec, userSpecs),
        tpFilled: args.tpFilled,
        ladderRungs: args.ladderRungs,
      });
    }
    return;
  }
  const [keep, ...rest] = taken;
  await cancelAll(rest, 'backstop_superseded');
  if (!keep) {
    await insertTpslLegs(
      tx,
      {
        userId: args.userId,
        account: { id: args.accountId },
        ref: args.ref,
        legStatus: args.owner?.legStatus ?? 'active',
        groupId: args.groupId,
        ...(args.owner?.orderId ? { orderId: args.owner.orderId } : {}),
        ...(args.owner?.planRequestId
          ? { planRequestId: args.owner.planRequestId }
          : {}),
        audit: false,
        ...(args.expiryTs !== undefined ? { expiryTs: args.expiryTs } : {}),
      },
      [
        {
          spec: desired,
          clientRef: args.clientRef,
          ...(args.tpFilled ? { state: withCarriedTpFill({}, args) } : {}),
        },
      ],
    );
    console.log(
      `[audit] breakeven backstop placed group=${args.groupId} account=${args.accountId} symbol=${args.ref.symbol} role=backstop`,
    );
    return;
  }
  await moveBackstop(tx, {
    keep,
    groupId: args.groupId,
    spec: desired,
    tpFilled: args.tpFilled,
    ladderRungs: args.ladderRungs,
  });
}

/** Owner columns and status a group's user legs share (see `owner`) */
interface OwnerOfGroup {
  orderId?: string | undefined;
  planRequestId?: string | undefined;
  legStatus: 'pending' | 'active';
}

/**
 * The backstop reconcile for a submit that **only took legs away** (#1548):
 * no leg was placed or regrouped, so the write transaction that runs
 * `reconcileProtectionBackstop` never happened, and only the orphan sweep
 * (`cancelOrphanedBackstops`: "no user leg left in the group") looked at the
 * backstops. That rule doesn't recompute coverage, so:
 * - removing the only breakeven stop of a group that still has TPs left its
 *   backstop live — after TP1 engine lifted it to breakeven and closed the
 *   rest: the stop the user deleted came back as a breakeven stop;
 * - removing one of two 50% stops left 50% uncovered with no backstop.
 *
 * Here each group a removed leg was in is reconciled by the same entry as a
 * placing submit, one transaction per group, after the removals and after the
 * orphan sweep (a group with no user leg left keeps its `backstop_orphaned`
 * reason). A group whose remaining legs belong to an order (or a plan) gets a
 * new backstop with that owner and status, like the planner writes it.
 *
 * Never throws: the removals already happened and the receipt says so. A CAS
 * miss (engine moving the backstop this instant) is retried once, then
 * logged as an ALERT.
 */
export async function reconcileBackstopsAfterRemovals(args: {
  userId: string;
  accountId: string;
  ref: Pick<InstrumentRef, 'marketType' | 'symbol'> & {
    exchange: ExchangeId;
  };
  scope: PositionScope;
  /** Platform legs this submit cancelled */
  removedIds: readonly string[];
  /** Idempotent identity of a backstop placed for `groupId` */
  clientRef: (groupId: string) => string;
  expiryTs?: number | undefined;
}): Promise<void> {
  if (!args.removedIds.length) return;
  let groupIds: string[];
  try {
    const removed = await db.query.conditionalOrders.findMany({
      where: and(
        inArray(conditionalOrders.id, [...args.removedIds]),
        eq(conditionalOrders.userId, args.userId),
      ),
      columns: { groupId: true },
    });
    groupIds = [
      ...new Set(removed.flatMap((r) => (r.groupId ? [r.groupId] : []))),
    ];
  } catch (e) {
    console.error(
      `[ALERT][protection-set] backstop reconcile after removal: group read failed account=${args.accountId} symbol=${args.ref.symbol}: ${e instanceof Error ? e.message : e}`,
    );
    return;
  }
  for (const groupId of groupIds) {
    for (let attempt = 0; ; attempt++) {
      try {
        const legs = await db.query.conditionalOrders.findMany({
          where: and(
            eq(conditionalOrders.groupId, groupId),
            eq(conditionalOrders.userId, args.userId),
            inArray(conditionalOrders.kind, ['tp', 'sl']),
          ),
          columns: {
            id: true,
            status: true,
            spec: true,
            sourceOrderId: true,
            planRequestId: true,
          },
        });
        const user = legs.filter(
          (l) =>
            !isBreakevenBackstop(l.spec) &&
            (l.status === 'pending' || l.status === 'active'),
        );
        const head = user[0];
        const owner: OwnerOfGroup | undefined =
          head && (head.sourceOrderId || head.planRequestId)
            ? {
                ...(head.sourceOrderId ? { orderId: head.sourceOrderId } : {}),
                ...(head.planRequestId
                  ? { planRequestId: head.planRequestId }
                  : {}),
                legStatus: user.some((l) => l.status === 'pending')
                  ? 'pending'
                  : 'active',
              }
            : undefined;
        const tpFilled = await positionTpAlreadyFilled(
          args.userId,
          legs.map((l) => l.id),
        );
        await db.transaction((tx) =>
          reconcileProtectionBackstop(tx, {
            userId: args.userId,
            accountId: args.accountId,
            ref: args.ref,
            groupId,
            scope: args.scope,
            tpFilled,
            leaving: new Set(),
            removed: new Set(args.removedIds),
            take: 'own',
            clientRef: args.clientRef(groupId),
            expiryTs: args.expiryTs,
            owner,
          }),
        );
        break;
      } catch (e) {
        if (attempt === 0 && e instanceof ProtectionWriteConflict) continue;
        console.error(
          `[ALERT][protection-set] backstop reconcile after removal failed account=${args.accountId} symbol=${args.ref.symbol} group=${groupId}: ${e instanceof Error ? e.message : e}`,
        );
        break;
      }
    }
  }
}

/**
 * The backstop reconcile after the user cancelled **one** leg from the order
 * tab (`POST /positions/trigger-orders/{id}/cancel`; #1539 re-review C).
 *
 * That route only flipped the row, so the coverage its group's backstop
 * follows changed with nothing reconciling it: cancelling the only breakeven
 * stop left the backstop to close the rest at breakeven after TP1 (the stop
 * the user deleted came back, #1548 (a) through another door), and
 * cancelling one of two 50% stops left half the position with no backstop.
 * The protection set's removal-only submit had the same hole (#1548); this
 * runs the very same two steps it does, for the leg's group:
 * `cancelOrphanedBackstops` with the leg as the removal, then
 * `reconcileBackstopsAfterRemovals`.
 *
 * Not under the close lock (the per-leg route never took it): every write
 * here is a revision CAS, and a miss is retried once inside
 * `reconcileBackstopsAfterRemovals`. Never throws: the cancel already
 * happened and its answer stands.
 */
export async function reconcileBackstopAfterLegCancel(args: {
  userId: string;
  legId: string;
}): Promise<void> {
  try {
    const row = await db.query.conditionalOrders.findFirst({
      where: and(
        eq(conditionalOrders.id, args.legId),
        eq(conditionalOrders.userId, args.userId),
      ),
      columns: {
        exchangeAccountId: true,
        exchange: true,
        marketType: true,
        symbol: true,
        kind: true,
        groupId: true,
        spec: true,
        expiresAt: true,
      },
    });
    if (
      !row?.groupId ||
      (row.kind !== 'tp' && row.kind !== 'sl') ||
      isBreakevenBackstop(row.spec)
    ) {
      return;
    }
    const spec = row.spec as {
      positionSide?: 'long' | 'short';
      marginMode?: 'cross' | 'isolated';
    };
    const marketType = row.marketType === 'option' ? 'option' : 'perp';
    const scope: PositionScope = {
      userId: args.userId,
      accountId: row.exchangeAccountId,
      symbol: row.symbol,
      side: spec.positionSide ?? 'long',
      ...(spec.marginMode ? { marginMode: spec.marginMode } : {}),
      marketType,
    };
    await cancelOrphanedBackstops(scope, { removedIds: [args.legId] });
    await reconcileBackstopsAfterRemovals({
      userId: args.userId,
      accountId: row.exchangeAccountId,
      ref: { exchange: row.exchange, marketType, symbol: row.symbol },
      scope,
      removedIds: [args.legId],
      // One cancel of one leg places at most one backstop per group
      clientRef: (g) => `leg-cancel:${args.legId}:breakevenBackstop:${g}`,
      ...(row.expiresAt ? { expiryTs: row.expiresAt.getTime() } : {}),
    });
  } catch (e) {
    console.error(
      `[ALERT][protection-set] backstop reconcile after leg cancel failed leg=${args.legId}: ${e instanceof Error ? e.message : e}`,
    );
  }
}

/**
 * Move a taken-over backstop into the new group with `spec`, **keeping its
 * state** (an armed floor survives the edit), adding the TP-filled marker
 * when this write carries one. A no-op when nothing changes; a CAS miss
 * rolls the write back.
 */
async function moveBackstop(
  tx: Tx,
  args: {
    keep: Awaited<ReturnType<typeof positionBackstops>>[number];
    groupId: string;
    spec: ConditionalSpec;
    tpFilled: boolean;
    ladderRungs?: readonly string[] | undefined;
  },
): Promise<void> {
  const { keep } = args;
  const desired = args.spec;
  const state = withCarriedTpFill(keep.state, args);
  if (
    keep.groupId === args.groupId &&
    canonical(keep.spec) === canonical(desired) &&
    canonical(keep.state ?? {}) === canonical(state)
  ) {
    return;
  }
  const updated = await tx.execute(sql`
    update hoko.conditional_orders
       set spec = ${JSON.stringify(desired)}::jsonb,
           state = ${JSON.stringify(state)}::jsonb,
           group_id = ${args.groupId}::uuid,
           revision = revision + 1,
           spec_history = coalesce(spec_history, '[]'::jsonb) || ${JSON.stringify(
             [
               {
                 at: Date.now(),
                 actor: 'system',
                 reason: 'manual_amend',
                 fromRevision: keep.revision,
                 fields: specHistoryFields({
                   columns: keep.groupId === args.groupId ? [] : ['groupId'],
                   prevSpec: keep.spec,
                   nextSpec: desired,
                   prevState: keep.state ?? {},
                   nextState: state,
                 }),
                 prevSpec: keep.spec,
               },
             ],
           )}::jsonb,
           updated_at = now()
     where id = ${keep.id}::uuid
       and revision = ${keep.revision}
       and status in ('pending','active')
    returning id`);
  if ([...updated].length === 0) {
    throw new ProtectionWriteConflict('breakevenBackstop', 'revision_conflict');
  }
  console.log(
    `[audit] breakeven backstop regrouped id=${keep.id} group=${args.groupId} armed=${breakevenBackstopArmed(desired, state)} role=backstop`,
  );
}
