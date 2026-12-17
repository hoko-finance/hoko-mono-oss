import type { Db, Tx } from '@hoko/db';
import { schema } from '@hoko/db';
import {
  type ConditionalSpec,
  copyStoredOptionStrategy,
  isBreakevenBackstop,
  type OptionTpslRule,
  type OrderTpslAmendment,
  optionRuleListVerdict,
  type RulesSideShape,
  type TpslRule,
} from '@hoko/schemas';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { hasInFlightChildOrders } from './child-orders';
import { hasExchangeAttachedLegs } from './coverage';
import { LegCasConflict, rebindLegsInTx } from './rebind';
import { optionExpiryTsFromSymbol } from './symbol';

const { conditionalOrders, orders, templatePropagationItems } = schema;

/**
 * **Propagation** after a template edit: the execution body for a single
 * item.
 *
 * api's routes and engine's worker **share this one copy** (engine can't
 * import apps/api), so db, locks, and the "rules → new leg specs" planner
 * are all injected as parameters — planning hits market data, and the two
 * sides' market-data clients come from different sources.
 */

/**
 * The run's target strategy, frozen on `template_propagations.target_rules`
 * by api and read by engine's worker: a stored option strategy (the rule
 * list in `optionRules`, #1491) plus display fields. The single-leg fields
 * only appear on runs stored before the phase ③ backfill; since phase ④
 * they read as an empty strategy (plans nothing, every item fails as
 * `template_invalid`).
 */
export interface PropagationRules {
  name?: string;
  takeProfit?: TpslRule | null;
  stopLoss?: TpslRule | null;
  breakevenAfterTp: boolean;
  optionRules?: readonly OptionTpslRule[] | null;
}

/**
 * "Same shape" check — only same-shape changes are amended leg by leg;
 * everything else goes through the rebind body (all or nothing).
 *
 * Same shape = per side the same kind of leg (whole-leg market / limit,
 * staged, trailing), the same trigger source, the same ratioPct vector of
 * the fixed stages (near → far), and the same breakeven switch, i.e.
 * differing only in trigger magnitude / limit offset / trailing activation
 * params. The criterion aligns with the non-amendable fields of "Tpsl
 * Amend" Phase 1 (not this plan's Phase 1): those fields can't be changed
 * by a single-leg CAS (ladder ratios are a cross-row invariant,
 * breakevenAfterTp is in-group linkage).
 *
 * Read off the rule lists' side shapes (`optionRuleListVerdict`, #1619;
 * before that off their single-leg view, with the same answers). A list the
 * verdict refuses compares as an empty strategy. A trailing tail behind
 * staged stages isn't part of the comparison — it never was.
 */
export function isSameShape(
  fromRules: PropagationRules,
  toRules: PropagationRules,
): boolean {
  const from = comparableShape(fromRules);
  const to = comparableShape(toRules);
  if (from.breakeven !== to.breakeven) return false;
  for (const side of ['tp', 'sl'] as const) {
    const a = from.sides[side];
    const b = to.sides[side];
    if (!a !== !b) return false; // present on one side only = reshape
    if (!a || !b) continue;
    if (a.kind !== b.kind) return false;
    if (a.source !== b.source) return false;
    // The ratioPct vector (ratio of each ladder stage) must match stage by
    // stage — a changed ratio is a reshape
    if (a.ratios.length !== b.ratios.length) return false;
    for (let i = 0; i < a.ratios.length; i++) {
      if (a.ratios[i] !== b.ratios[i]) return false;
    }
  }
  return true;
}

/** What `isSameShape` compares per side */
interface ComparableSide {
  /** `market` / `limit` for a whole-leg fixed rule, else the shape's mode */
  kind: string;
  source: string;
  /** Fixed stages' ratios, near → far; empty unless staged */
  ratios: string[];
}

function comparableShape(s: PropagationRules): {
  breakeven: boolean;
  sides: Partial<Record<'tp' | 'sl', ComparableSide>>;
} {
  const verdict = s.optionRules
    ? optionRuleListVerdict(s.optionRules)
    : undefined;
  if (!verdict?.ok) return { breakeven: false, sides: {} };
  const sideOf = (
    shape: RulesSideShape,
    source: string,
  ): ComparableSide | undefined =>
    shape.mode === 'none'
      ? undefined
      : {
          kind: shape.mode === 'single' ? shape.rule.exec : shape.mode,
          source,
          ratios:
            shape.mode === 'staged' ? shape.stages.map((st) => st.ratio) : [],
        };
  const tp = sideOf(verdict.tp, verdict.sources.tp);
  const sl = sideOf(verdict.sl, verdict.sources.sl);
  return {
    breakeven: verdict.breakeven,
    sides: { ...(tp ? { tp } : {}), ...(sl ? { sl } : {}) },
  };
}

/**
 * A leg's "shape": kind + stage index + trailing or not + execution +
 * ratio. Only when shapes match leg by leg can amend go leg by leg
 * (replacing the whole spec); otherwise stage count / ratio / form don't line
 * up, and a half-amended group is more dangerous than none (see
 * legsMatchSpecs).
 */
interface LegShape {
  kind: 'tp' | 'sl';
  stageIndex?: number;
  /**
   * The breakeven backstop (#1488): part of the key, so a backstop only ever
   * pairs with a backstop — never with a user stop that also lacks a stage
   * index
   */
  backstop: boolean;
  trailing: boolean;
  execution?: string;
  ratioPct?: number;
}

function shapeOf(kind: 'tp' | 'sl', spec: unknown): LegShape {
  const s = (spec ?? {}) as {
    stageIndex?: number;
    trailing?: unknown;
    execution?: { type?: string };
    ratioPct?: string | number;
  };
  return {
    kind,
    ...(s.stageIndex !== undefined ? { stageIndex: s.stageIndex } : {}),
    backstop: isBreakevenBackstop(spec),
    trailing: Boolean(s.trailing),
    ...(s.execution?.type !== undefined ? { execution: s.execution.type } : {}),
    ...(s.ratioPct !== undefined && Number.isFinite(Number(s.ratioPct))
      ? { ratioPct: Number(s.ratioPct) }
      : {}),
  };
}

/**
 * **Do the live legs and the newly planned specs have the same shape** — the
 * real criterion for the amend branch (Issue #501).
 *
 * The run-level `frozenMode` is judged by "template's current version vs
 * target version", but in-flight orders often sit on an even older version
 * (template PUT only affects new orders), and `POST /propagate` has
 * from == to and always judges amend. Previously the amend branch replaced
 * the whole spec when it found a leg by (kind, stageIndex) and, when not
 * found, just recorded `leg_missing` while still counting success: v2
 * single-stage tp(100%) → v4 two stages [50,50] changed the order's
 * stageIndex=0 leg to ratio 50 with stage 1 missing, quietly halving
 * protection; conversely two stages → one changed stage 0 to 100 while
 * stage 1 stayed 50, totaling 150%.
 *
 * Here (kind, stageIndex) must **correspond one to one**, and each pair must
 * match on trailing presence / execution / ratio; otherwise it should go
 * through rebind (cancel old, create new, all or nothing). Ratio and
 * execution are compared only when the live leg's spec has them (legacy rows
 * / test doubles may lack them).
 */
export function legsMatchSpecs(
  legs: { kind: 'tp' | 'sl'; spec: unknown }[],
  specs: ConditionalSpec[],
): boolean {
  /**
   * The breakeven backstop (#1488) is left out of the shape: it follows from
   * the user legs (`breakevenBackstopSpec`), and the amend path reconciles it
   * on its own (`reconcileBackstopInTx`). Counting it would send every order
   * placed before the backstop existed into a rebind on its next template
   * edit — and a rebind starts a fresh group, losing the TP fill breakeven
   * was waiting on.
   */
  const live = legs
    .filter((l) => !isBreakevenBackstop(l.spec))
    .map((l) => shapeOf(l.kind, l.spec));
  const planned = specs
    .filter(
      (s) => (s.kind === 'tp' || s.kind === 'sl') && !isBreakevenBackstop(s),
    )
    .map((s) => shapeOf(s.kind as 'tp' | 'sl', s));
  if (live.length !== planned.length) return false;
  const key = (s: LegShape) =>
    `${s.kind}:${s.stageIndex ?? ''}:${s.backstop ? 'backstop' : ''}`;
  const byKey = new Map(planned.map((s) => [key(s), s]));
  if (byKey.size !== planned.length) return false;
  for (const l of live) {
    const p = byKey.get(key(l));
    if (!p) return false;
    if (l.trailing !== p.trailing) return false;
    if (
      l.execution !== undefined &&
      p.execution !== undefined &&
      l.execution !== p.execution
    ) {
      return false;
    }
    if (
      l.ratioPct !== undefined &&
      p.ratioPct !== undefined &&
      Math.abs(l.ratioPct - p.ratioPct) > 1e-9
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Carry the live legs' frozen `baseQty` (the fixed base written by attach
 * from the ledger lot remainder, review item 16) into the newly planned
 * specs (batch-five review item 4). The planner only converts from rules
 * and doesn't know this order's lot remainder; if propagation/rebind drops
 * it when replacing the whole spec, the executor falls back to the source
 * order's full filled quantity, and item 16's "order A's stop over-closes
 * order B" comes back. All legs of one order share the value, so any leg
 * will do.
 *
 * The ledger-shrink starting point `baseManualClosed` and lot `baseLotId`
 * (Issue #521) are part of this base and are taken **as a set** from the
 * same leg and carried together: carrying baseQty without the starting
 * point turns the new legs into "legacy rows" that no longer shrink;
 * pairing a starting point with another leg's base deducts the wrong
 * increment.
 */
export function inheritBaseQty(
  legs: { spec: unknown }[],
  specs: ConditionalSpec[],
): ConditionalSpec[] {
  const from = legs
    .map(
      (l) =>
        l.spec as {
          baseQty?: string;
          baseManualClosed?: string;
          baseLotId?: string;
        } | null,
    )
    .find(
      (s): s is { baseQty: string } =>
        typeof s?.baseQty === 'string' && Number(s.baseQty) > 0,
    ) as
    | { baseQty: string; baseManualClosed?: string; baseLotId?: string }
    | undefined;
  if (from === undefined) return specs;
  const basis = {
    baseQty: from.baseQty,
    ...(from.baseManualClosed !== undefined
      ? { baseManualClosed: from.baseManualClosed }
      : {}),
    ...(from.baseLotId !== undefined ? { baseLotId: from.baseLotId } : {}),
  };
  return specs.map((s) =>
    (s.kind === 'tp' || s.kind === 'sl') && s.baseQty === undefined
      ? { ...s, ...basis }
      : s,
  );
}

/**
 * Fingerprint of the live leg set: frozen when the item is created,
 * recomputed and compared **under lock / in the transaction** at execution.
 *
 * It judges "has the **user** touched this order's legs since the run was
 * created", so (Issue #503):
 * - **No revision**: engine's pure runtime writes (pending→active, trailing
 *   extreme once every ≥5s, fill-driven re-anchoring, breakeven ratchet) all
 *   bump revision; including it would almost certainly make orders with
 *   trailing or still filling in batches `skipped(source_changed)`, and
 *   skipped is terminal and not retryable — the user changed nothing yet sees
 *   "source changed";
 * - **No fields that fill-driven re-anchoring rewrites** (anchorPremium,
 *   trigger.price/refPrice, trailing.activationPrice): those are the
 *   system's proportional conversion to the new average price, which
 *   propagation recomputes from the current avgFillPrice anyway — not a
 *   "user change";
 * - **Includes the count of actor='user' entries in specHistory**: each user
 *   amend (including trigger price changes) appends one, and that's exactly
 *   the kind of change to block; system re-anchoring doesn't write
 *   specHistory, and propagation itself writes actor='system'.
 * Adding / canceling legs / rebinding changes ids, and ids remain in the
 * fingerprint.
 */
export function specHashOf(
  legs: {
    id: string;
    spec: unknown;
    revision?: number;
    specHistory?: unknown;
  }[],
): string {
  const canonical = legs
    .map(
      (l) =>
        `${l.id}:${userAmendCount(l.specHistory)}:${JSON.stringify(stripRescaledFields(l.spec))}`,
    )
    .sort()
    .join('|');
  let h = 0;
  for (let i = 0; i < canonical.length; i++) {
    h = (h * 31 + canonical.charCodeAt(i)) | 0;
  }
  return `${canonical.length}:${h >>> 0}`;
}

function userAmendCount(history: unknown): number {
  if (!Array.isArray(history)) return 0;
  return history.filter(
    (h) => (h as { actor?: string } | null)?.actor === 'user',
  ).length;
}

/** Strip fields that fill-driven re-anchoring rewrites (see specHashOf) */
function stripRescaledFields(spec: unknown): unknown {
  if (!spec || typeof spec !== 'object') return spec;
  const {
    anchorPremium: _a,
    trigger,
    trailing,
    ...rest
  } = spec as Record<string, unknown>;
  const t = trigger as Record<string, unknown> | undefined;
  const tr = trailing as Record<string, unknown> | undefined;
  return {
    ...rest,
    ...(t
      ? {
          trigger: (() => {
            const { price: _p, refPrice: _r, ...tRest } = t;
            return tRest;
          })(),
        }
      : {}),
    ...(tr
      ? {
          trailing: (() => {
            const { activationPrice: _ap, ...trRest } = tr;
            return trRest;
          })(),
        }
      : {}),
  };
}

export type ItemOutcome = {
  status: 'succeeded' | 'failed' | 'skipped';
  error?: string;
  /**
   * Legs skipped on the amend path: recording only succeeded would leave the
   * audit unable to tell "only half was changed"
   */
  skippedLegs?: { conditionalOrderId: string; reason: string }[];
  /**
   * This terminal state **was already written to the item row in the
   * domain layer's transaction** (committed in the same transaction as the
   * leg changes).
   *
   * The caller (worker) uses it to decide whether to write it itself:
   * `false`/absent = this terminal state never entered a transaction
   * (rejected by pre-checks, lock not acquired, exception thrown), so the
   * caller must add an UPDATE with the fencing condition. **Every terminal
   * state must be persisted** — if skipped weren't persisted the item would
   * stay pending forever, the run could never close as done, the template's
   * propagation slot would be held permanently by the unique index (holding
   * the slot = retryable), and every retry would skip the same orders again,
   * never converging.
   */
  persisted?: boolean;
};

export interface PropagationDeps {
  /**
   * Lock order `lock:close` → `lock:tpsl-order`, **fail-closed**.
   * If the lock can't be acquired, record `failed(close_locked)` for retry
   * without blocking other items.
   */
  withLocks<T>(
    args: { accountId: string; symbol: string; localOrderId: string },
    fn: () => Promise<T>,
  ): Promise<{ acquired: boolean; value?: T }>;
  /**
   * Rules → new leg specs (hits market data for reference prices, hence
   * injected).
   *
   * **Must report skipped honestly**: legs that can't be converted (reference
   * price fetch failed, magnitude out of range) must not be silently dropped
   * — rebind "cancels all old legs then creates new ones", so one fewer
   * returned leg silently deletes the user's stop-loss while the item is
   * still recorded as a success.
   */
  planLegs(args: {
    order: typeof orders.$inferSelect;
    rules: PropagationRules;
    anchorPremium: string;
  }): Promise<{
    specs: ConditionalSpec[];
    skipped?: { leg: 'takeProfit' | 'stopLoss'; reason: string }[];
    /**
     * Specs that were planned but **must not replace the live leg** (Issue
     * #734): after recomputing a trailing stop tracked from entry from the
     * historical fill average, the hard-stop line has already been crossed by
     * the current price (or the current price is unavailable, so not
     * crossing can't be confirmed). The user decided: keep this leg's
     * original spec unswitched and alert, no immediate close. The amend path
     * skips it and records the reason; rebind is all or nothing, so any such
     * leg fails the whole order and the old legs stay as they are.
     * Legs are identified by `kind` + `stageIndex` (the same key as
     * legsMatchSpecs).
     */
    keepExisting?: {
      kind: 'tp' | 'sl';
      stageIndex?: number;
      reason: string;
    }[];
  }>;
  /**
   * Placement idempotency key for new legs (both sides pass the same
   * generateClientOrderId from @hoko/exchange-adapters)
   */
  newClientOrderId(): string;
}

/**
 * Execute one item.
 *
 * On success **four things commit in one transaction**: ① leg changes
 * (amend, or cancel old + create new); ② `orders.templateVersion =
 * toVersion`; ③ append `template_edited_sync{runId,...}` and the
 * current-state attribution to `orders.tpsl.amendments`; ④ set the item to
 * succeeded. Committing any one separately means a crash in between leaves
 * "legs changed but attribution not" or "item recorded succeeded but legs
 * untouched", and retry only looks at item status, so it can't recover.
 *
 * **The sourceSpecHash comparison happens inside the transaction, after
 * row-locking the legs**: compare-then-update is TOCTOU, and both the first
 * run and retries have that window. Here `SELECT ... FOR UPDATE` locks the
 * legs before recomputing the fingerprint, so nobody can slip in between
 * comparison and write; a mismatch atomically turns into
 * `skipped(source_changed)`, with no retry and no alert escalation.
 */
export async function applyPropagationItem(
  db: Db,
  deps: PropagationDeps,
  args: {
    runId: string;
    localOrderId: string;
    toVersion: number;
    targetRules: PropagationRules;
    /** Handling mode frozen when the item was created */
    frozenMode: 'amend' | 'rebind';
    sourceSpecHash?: string | null;
    /**
     * Item row id: set it to a terminal state **in the same transaction**.
     * Committing any of the four (leg changes, the two attribution columns,
     * history, item status) separately means a crash in between leaves "legs
     * changed but item still pending" — retry only looks at item status and
     * would amend this order again.
     */
    itemId?: string;
    /**
     * Lease fencing: the write takes effect only if the run is still held by
     * **this** owner (token + epoch both match) and still running. When an
     * old owner wakes up the epoch has already changed, and the EXISTS
     * subquery here keeps its entire write out of the transaction.
     */
    fence?: { leaseToken: string; epoch: number };
  },
): Promise<ItemOutcome> {
  const order = await db.query.orders.findFirst({
    where: eq(orders.id, args.localOrderId),
  });
  if (!order) return { status: 'failed', error: 'order_not_found' };
  // Exchange-side attached orders should be excluded at the entry; finding
  // one at execution means the list and current state came from different
  // sources
  if (hasExchangeAttachedLegs(order)) {
    return { status: 'skipped', error: 'exchange_attached_tpsl' };
  }
  // Order-level idempotency: if the same run already changed this order,
  // count it as success (replays don't re-append history)
  if (
    order.tpsl?.amendments?.some(
      (a) => a.kind === 'template_edited_sync' && a.runId === args.runId,
    )
  ) {
    return { status: 'succeeded' };
  }
  if (await hasInFlightChildOrders(db, args.localOrderId)) {
    // The legs have already fired: changing the trigger price can't affect
    // them, and propagation would only stack another order on top
    return { status: 'skipped', error: 'tpsl_legs_in_flight' };
  }

  const anchorPremium =
    Number(order.filledQuantity) > 0 && Number(order.avgFillPrice) > 0
      ? (order.avgFillPrice as string)
      : (order.price ?? '');
  if (!(Number(anchorPremium) > 0)) {
    return { status: 'failed', error: 'anchor_unavailable' };
  }
  const plannedRaw = await deps.planLegs({
    order,
    rules: args.targetRules,
    anchorPremium,
  });
  if (!plannedRaw.specs.length) {
    return { status: 'failed', error: 'template_invalid' };
  }
  // The plan missed a leg: rebind first cancels **all** old legs, so building
  // one fewer silently deletes protection → fail the whole order for retry
  // (fine once the reference price is available next round). The amend path
  // leaves old legs alone and records the missing one in skippedLegs, so
  // the audit can tell "only half was changed".
  const planSkipped = plannedRaw.skipped ?? [];
  if (args.frozenMode === 'rebind' && planSkipped.length) {
    return {
      status: 'failed',
      error: `leg_unplannable:${planSkipped.map((s) => s.leg).join(',')}`,
    };
  }
  /**
   * keepExisting does **not** exit early here (Issue #744): it first needs
   * filtering against the live legs (see effectiveKeepExisting), which are
   * only readable inside the locked transaction below. rebind's
   * all-or-nothing check moved into the transaction, at the same spot as the
   * re-run of the leg_unplannable gate.
   */
  const locked = await deps.withLocks(
    {
      accountId: order.exchangeAccountId,
      symbol: order.symbol,
      localOrderId: order.id,
    },
    () =>
      db.transaction(async (tx) => {
        // Fencing: if the lease has been taken over (or the user abandoned
        // the run), give up the whole thing — an old owner must never keep
        // changing legs
        if (args.fence) {
          /**
           * `for share` **is not decoration**: a plain SELECT only proves "the
           * lease was still held at the instant of the check", and a takeover
           * (claim's `epoch + 1`) or abandon can commit right after, letting
           * the old owner's whole leg change land anyway. The shared row lock
           * pins the run row until this transaction ends — the taker's UPDATE
           * blocks until we commit or roll back, leaving no window between
           * "check passed" and "write took effect".
           */
          const alive = await tx.execute(sql`
            select 1 from hoko.template_propagations
             where id = ${args.runId}::uuid
               and lease_token = ${args.fence.leaseToken}
               and epoch = ${args.fence.epoch}
               and status = 'running'
             limit 1
               for share`);
          if (![...alive].length) {
            return { status: 'skipped', error: 'lease_lost' } as ItemOutcome;
          }
        }
        // Lock the live legs, then recompute the fingerprint: no window
        // between comparison and write
        const live = await tx.execute(sql`
          select id, spec, state, spec_history, revision, status, kind,
                 group_id
            from hoko.conditional_orders
           where source_order_id = ${order.id}::uuid
             and kind in ('tp','sl')
             and status in ('pending','active')
           for update`);
        const legs = [...live].map((r) => {
          const row = r as Record<string, unknown>;
          return {
            id: String(row.id),
            spec: row.spec,
            state: (row.state ?? null) as LegRuntimeState | null,
            specHistory: row.spec_history,
            revision: Number(row.revision),
            kind: String(row.kind) as 'tp' | 'sl',
            status: String(row.status),
            groupId: row.group_id ? String(row.group_id) : null,
          };
        });
        // The frozen lot base carries over (batch-five review item 4), on
        // both the amend and rebind paths
        const planned = {
          ...plannedRaw,
          specs: inheritBaseQty(legs, plannedRaw.specs),
        };
        const keepExisting = effectiveKeepExisting(
          plannedRaw.keepExisting ?? [],
          legs,
          planned.specs,
        );
        const keepReasonOf = (spec: ConditionalSpec): string | undefined =>
          keepExisting.find(
            (k) =>
              k.kind === spec.kind &&
              (k.stageIndex ?? -1) === (stageIndexOf(spec) ?? -1),
          )?.reason;
        /**
         * `triggered` legs: the executor has already CASed the status and is
         * blocked on **the very** `lock:close` we hold, with its child order
         * not yet persisted. The `for update` above only covers
         * pending/active and misses it — amend can't change it (it's already
         * executing with the old spec), and rebind would "cancel live legs and
         * create a new set", so after the lock is released the old and new
         * sets would each close once.
         * Recorded as `failed` rather than `skipped`: the outcome isn't
         * settled yet, and by retry time it has most likely wrapped up.
         */
        const triggering = await tx.execute(sql`
          select 1 from hoko.conditional_orders
           where source_order_id = ${order.id}::uuid
             and kind in ('tp','sl')
             and status = 'triggered'
           limit 1`);
        if ([...triggering].length) {
          return {
            status: 'failed',
            error: 'tpsl_legs_triggering',
          } as ItemOutcome;
        }
        if (args.sourceSpecHash && specHashOf(legs) !== args.sourceSpecHash) {
          // The user changed this order's legs after the run was created:
          // forcing the old decision would override the user's intent.
          // **The terminal state is persisted in the locked transaction just
          // like succeeded** (fencing was checked at the start of the
          // transaction) — returning it to the caller without writing the
          // item row would leave this one pending forever.
          if (args.itemId) {
            await tx
              .update(templatePropagationItems)
              .set({
                status: 'skipped',
                error: 'source_changed',
                updatedAt: new Date(),
              })
              .where(eq(templatePropagationItems.id, args.itemId));
          }
          return {
            status: 'skipped',
            error: 'source_changed',
            persisted: Boolean(args.itemId),
          } as ItemOutcome;
        }

        /**
         * The handling mode is decided **by this order's actual live-leg
         * shape**; the run-level frozenMode is only a hint (Issue #501,
         * reasoning in legsMatchSpecs): orders frozen as amend whose legs
         * don't match the new specs switch to rebind. rebind cancels old and
         * creates new, so a planner-missed leg means silently deleting
         * protection, and this path must pass the leg_unplannable gate above
         * too — it only learns it's a rebind now, so the gate re-runs here
         * (nothing has been written in the transaction yet, so returning
         * directly is fine).
         */
        const mode: 'amend' | 'rebind' =
          args.frozenMode === 'rebind' || !legsMatchSpecs(legs, planned.specs)
            ? 'rebind'
            : 'amend';
        if (mode === 'rebind' && planSkipped.length) {
          return {
            status: 'failed',
            error: `leg_unplannable:${planSkipped.map((s) => s.leg).join(',')}`,
          } as ItemOutcome;
        }
        // rebind cancels old and creates new, all or nothing: if any leg must
        // not switch, the whole order stays untouched (see keepExisting)
        if (mode === 'rebind' && keepExisting.length) {
          return {
            status: 'failed',
            error: `keep_existing:${keepExisting.map((k) => k.reason).join(',')}`,
          } as ItemOutcome;
        }
        const skippedLegs: { conditionalOrderId: string; reason: string }[] =
          [];
        if (mode === 'amend') {
          // Legs the planner couldn't convert (cross-contract reference
          // price unavailable, magnitude out of range) are also "only half
          // changed": the rebind branch already fails the whole order for
          // this; if the amend branch didn't merge them, the other leg would
          // change while this one keeps the old rules, and the item would be
          // recorded succeeded without a trace
          for (const s of planSkipped) {
            skippedLegs.push({
              conditionalOrderId: s.leg === 'takeProfit' ? 'tp' : 'sl',
              reason: `unplannable:${s.reason}`,
            });
          }
          // Same shape: change trigger params leg by leg. Skip legs that
          // have terminated and change the rest (the two treatments —
          // this and rebind's all-or-nothing — are **mutually exclusive**;
          // don't mix them)
          for (const spec of planned.specs) {
            // Reconciled after this loop (reconcileBackstopInTx)
            if (isBreakevenBackstop(spec)) continue;
            const target = legs.find(
              (l) =>
                l.kind === spec.kind &&
                stageIndexOf(l.spec) === stageIndexOf(spec) &&
                isBreakevenBackstop(l.spec) === isBreakevenBackstop(spec),
            );
            if (!target) {
              // legsMatchSpecs already guarantees one-to-one; reaching here
              // can only be a data race within the same transaction; record
              // it honestly rather than pretend success
              skippedLegs.push({
                conditionalOrderId: `${spec.kind}${stageIndexOf(spec) ?? ''}`,
                reason: 'leg_missing',
              });
              continue;
            }
            /**
             * Runtime state follows the spec (the second half of Issue #501,
             * aligned with planLegAmend):
             * - **Activated trailing legs aren't changed**: the extreme is a
             *   fact collected against the old activation price, and
             *   replacing the whole spec would move the activation price to
             *   the other side of the extreme; planLegAmend returns
             *   `trailing_activated` for such legs, so this skips them too
             *   and leaves a trace;
             * - **The breakeven state is not touched** (#1487): the ratchet's
             *   floor lives in the engine-owned `state.breakevenFloor`, and
             *   engine combines it with the new `trigger.price` on read
             *   (`legEffectiveTriggerPrice`: the line that exits earlier). A
             *   template edit that loosens the stop below the floor keeps the
             *   floor — same rule as a user amend. Before #1487 the floor
             *   shared `effectiveTriggerPrice` with the trigger line, so this
             *   path had to clear breakevenApplied and let the sweep
             *   re-ratchet.
             */
            const specTrailing = Boolean(
              (spec as { trailing?: unknown }).trailing,
            );
            if (target.state?.trailingActivated && specTrailing) {
              skippedLegs.push({
                conditionalOrderId: target.id,
                reason: 'trailing_activated',
              });
              continue;
            }
            // New hard-stop line already crossed by the current price (or
            // unverifiable): keep the original leg unswitched (#734, see
            // keepExisting)
            const keepReason = keepReasonOf(spec);
            if (keepReason) {
              skippedLegs.push({
                conditionalOrderId: target.id,
                reason: keepReason,
              });
              continue;
            }
            const [updated] = await tx
              .update(conditionalOrders)
              .set({
                spec,
                revision: target.revision + 1,
                amendedAt: new Date(),
                specHistory: sql`coalesce(${conditionalOrders.specHistory}, '[]'::jsonb) || ${JSON.stringify(
                  [
                    {
                      at: Date.now(),
                      actor: 'system',
                      reason: 'template_edited',
                      fromRevision: target.revision,
                      prevSpec: target.spec,
                      runId: args.runId,
                    },
                  ],
                )}::jsonb`,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(conditionalOrders.id, target.id),
                  eq(conditionalOrders.revision, target.revision),
                  inArray(conditionalOrders.status, ['pending', 'active']),
                ),
              )
              .returning({ id: conditionalOrders.id });
            if (!updated) {
              skippedLegs.push({
                conditionalOrderId: target.id,
                reason: 'revision_moved',
              });
            }
          }
          await reconcileBackstopInTx(tx, {
            order,
            legs,
            next: planned.specs.find((sp) => isBreakevenBackstop(sp)),
            runId: args.runId,
            newClientOrderId: deps.newClientOrderId,
            skippedLegs,
          });
        } else {
          // Reshape: cancel old, create new, **all or nothing** (Phase 4's
          // rebind never had an intermediate state of "skip one leg, rebind
          // the rest"). The transaction body is **the same** `rebindLegsInTx`
          // that api's rebindOrderTpsl shared until #1492 stage 7 — one copy
          // of the CAS conditions.
          const expiryTs = optionExpiryTsFromSymbol(order.symbol);
          try {
            await rebindLegsInTx(tx, {
              order,
              legs,
              specs: planned.specs,
              groupId: crypto.randomUUID(),
              cancelReason: 'template_edited_sync',
              legStatus:
                Number(order.filledQuantity) > 0 ? 'active' : 'pending',
              // Expiry cleanup relies on expires_at (monitor reads it to
              // close untriggered rows as expired)
              ...(expiryTs ? { expiresAt: new Date(expiryTs) } : {}),
              newClientOrderId: deps.newClientOrderId,
            });
          } catch (e) {
            if (e instanceof LegCasConflict) {
              throw new PropagationConflict('legs_in_flight');
            }
            throw e;
          }
        }

        // Attribution: the two columns + current state + history, in the
        // same transaction as the leg changes
        const amendment: OrderTpslAmendment = {
          at: Date.now(),
          kind: 'template_edited_sync',
          actor: 'system',
          runId: args.runId,
          ...(order.templateVersion !== null
            ? { fromVersion: order.templateVersion }
            : {}),
          toVersion: args.toVersion,
          ...(skippedLegs.length ? { reason: 'partial_legs' } : {}),
        };
        // **Append in SQL** rather than reading the whole snapshot back and
        // spreading it: a concurrent PATCH also writes this column (it
        // doesn't hold the order lock), and a JS-side overwrite would erase
        // the history it just appended, yielding "orders.template_version is
        // already v4, but the sync history and currentTemplate are gone"
        const currentTemplate = order.templateId
          ? JSON.stringify({ id: order.templateId, version: args.toVersion })
          : undefined;
        /**
         * Legacy template orders with `tpsl IS NULL` (placed before the
         * migration): the original `case when tpsl is null then tpsl` left
         * them empty while the item was recorded succeeded — the legs really
         * changed, yet the order had no history and no currentTemplate, so it
         * was impossible to tell afterwards that it had been propagated.
         * Here a snapshot is backfilled in place (**written in the null
         * branch of the same UPDATE**, no extra read-back, to avoid racing a
         * concurrent PATCH on this column). origin is `post_attach` +
         * anchorSource: this snapshot really is backfilled after the fact and
         * mustn't pretend to be the original frozen at order time.
         */
        const backfill =
          !order.tpsl && order.templateId
            ? JSON.stringify({
                templateId: order.templateId,
                templateVersion: args.toVersion,
                ...(args.targetRules.name
                  ? { name: args.targetRules.name }
                  : {}),
                rules: copyStoredOptionStrategy(args.targetRules),
                anchorPremium,
                origin: 'post_attach',
                anchorSource:
                  Number(order.filledQuantity) > 0 &&
                  Number(order.avgFillPrice) > 0
                    ? 'avg_fill'
                    : 'order_price',
                currentTemplate: {
                  id: order.templateId,
                  version: args.toVersion,
                },
                attached: [],
                deferred: planned.specs
                  .filter((sp) => !isBreakevenBackstop(sp))
                  .map((sp) => ({
                    leg: sp.kind === 'tp' ? 'takeProfit' : 'stopLoss',
                    reason: 'post_attach',
                  })),
                amendments: [amendment],
              })
            : undefined;
        await tx.execute(sql`
          update hoko.orders
             set template_version = ${args.toVersion},
                 tpsl = case when tpsl is null then ${backfill ? sql`${backfill}::jsonb` : sql`tpsl`} else
                   jsonb_set(
                     ${currentTemplate ? sql`jsonb_set(tpsl, '{currentTemplate}', ${currentTemplate}::jsonb, true)` : sql`tpsl`},
                     '{amendments}',
                     coalesce(tpsl->'amendments', '[]'::jsonb) || ${JSON.stringify([amendment])}::jsonb,
                     true
                   )
                 end,
                 updated_at = now()
           where id = ${order.id}::uuid`);

        const outcome = {
          status: 'succeeded' as const,
          ...(skippedLegs.length ? { skippedLegs } : {}),
          persisted: Boolean(args.itemId),
        };
        // ④ Item terminal state persisted **in the same transaction**
        if (args.itemId) {
          await tx
            .update(templatePropagationItems)
            .set({
              status: 'succeeded',
              ...(skippedLegs.length ? { skippedLegs } : {}),
              error: null,
              updatedAt: new Date(),
            })
            .where(eq(templatePropagationItems.id, args.itemId));
        }
        return outcome as ItemOutcome;
      }),
  );
  if (!locked.acquired) {
    // A close / another orchestration is in flight on the same contract:
    // leave it for retry without blocking other items
    return { status: 'failed', error: 'close_locked' };
  }
  return locked.value as ItemOutcome;
}

/**
 * Propagation only reads `trailingActivated` and never writes the runtime
 * state: everything in it is owned by engine (the breakeven floor included,
 * #1487)
 */
type LegRuntimeState = {
  trailingActivated?: boolean;
  [k: string]: unknown;
};

/**
 * Of the keepExisting entries flagged by planLegs, those that **would really
 * move the line** (Issue #744).
 *
 * Engine's crossed-line check (propagation-worker `crossedHardStops`) looks
 * only at the new spec: every premium-axis trailing leg with a hard-stop line
 * fetches market data; crossed → `hard_stop_crossed`, unavailable →
 * `hard_stop_unverified`. But if the live leg with the same kind + stageIndex
 * **already carries the same hard-stop line** (already tracked from entry,
 * and this edit only touched other legs), this propagation doesn't move its
 * stop at all:
 * - Crossed: engine is already monitoring on this line, so keeping it or not
 *   is the same, and blocking saves nothing;
 * - Market data unavailable: blocking would let one data blip fail the whole
 *   rebind, the TP-side change wouldn't take effect, and the user would have
 *   to retry manually.
 * So both are removed. Those whose lines differ (or the live leg has no line
 * = old semantics needs switching, or there's no matching live leg = rebind
 * must create it) are kept. Lines compare numerically ("0.018" and "0.0180"
 * are the same line).
 */
export function effectiveKeepExisting<
  K extends { kind: 'tp' | 'sl'; stageIndex?: number; reason: string },
>(
  keep: readonly K[],
  legs: readonly { kind: 'tp' | 'sl'; spec: unknown }[],
  specs: readonly ConditionalSpec[],
): K[] {
  const lineOf = (spec: unknown): number | undefined => {
    const hs = (spec as { trailing?: { hardStopPrice?: string } } | null)
      ?.trailing?.hardStopPrice;
    return hs === undefined ? undefined : Number(hs);
  };
  return keep.filter((k) => {
    const at = k.stageIndex ?? -1;
    const spec = specs.find(
      (s) => s.kind === k.kind && (stageIndexOf(s) ?? -1) === at,
    );
    const leg = legs.find(
      (l) => l.kind === k.kind && (stageIndexOf(l.spec) ?? -1) === at,
    );
    const next = lineOf(spec);
    const prev = lineOf(leg?.spec);
    return !(next !== undefined && prev !== undefined && prev === next);
  });
}

/**
 * Amend-path reconcile of the breakeven backstop (#1488): the user legs were
 * just amended leg by leg, and the template may have turned breakeven on/off
 * or the order may predate the backstop. Inside the item's transaction, with
 * the live legs already row-locked:
 * - planned and live → the live leg takes the new spec (its state, and so
 *   the ratchet's floor, is kept — same rule as the user legs above);
 * - planned, none live → inserted into the order's group, with the user
 *   legs' status (pending until the source fills);
 * - live, none planned → cancelled (breakeven turned off, or the stops now
 *   cover 100%).
 * A CAS miss on the live one is recorded like the user legs' (`revision_moved`).
 */
async function reconcileBackstopInTx(
  tx: Tx,
  args: {
    order: typeof orders.$inferSelect;
    legs: readonly {
      id: string;
      spec: unknown;
      revision: number;
      status: string;
      groupId: string | null;
    }[];
    next: ConditionalSpec | undefined;
    runId: string;
    newClientOrderId: () => string;
    skippedLegs: { conditionalOrderId: string; reason: string }[];
  },
): Promise<void> {
  const live = args.legs.filter((l) => isBreakevenBackstop(l.spec));
  const [keep, ...extra] = args.next ? live : [];
  const drop = args.next ? extra : live;
  for (const l of drop) {
    const [gone] = await tx
      .update(conditionalOrders)
      .set({
        status: 'canceled',
        error: 'template_edited_sync',
        revision: l.revision + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(conditionalOrders.id, l.id),
          eq(conditionalOrders.revision, l.revision),
          inArray(conditionalOrders.status, ['pending', 'active']),
        ),
      )
      .returning({ id: conditionalOrders.id });
    if (!gone) {
      args.skippedLegs.push({
        conditionalOrderId: l.id,
        reason: 'revision_moved',
      });
    }
  }
  if (!args.next) return;
  if (keep) {
    const [updated] = await tx
      .update(conditionalOrders)
      .set({
        spec: args.next,
        revision: keep.revision + 1,
        amendedAt: new Date(),
        specHistory: sql`coalesce(${conditionalOrders.specHistory}, '[]'::jsonb) || ${JSON.stringify(
          [
            {
              at: Date.now(),
              actor: 'system',
              reason: 'template_edited',
              fromRevision: keep.revision,
              prevSpec: keep.spec,
              runId: args.runId,
            },
          ],
        )}::jsonb`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(conditionalOrders.id, keep.id),
          eq(conditionalOrders.revision, keep.revision),
          inArray(conditionalOrders.status, ['pending', 'active']),
        ),
      )
      .returning({ id: conditionalOrders.id });
    if (!updated) {
      args.skippedLegs.push({
        conditionalOrderId: keep.id,
        reason: 'revision_moved',
      });
    }
    return;
  }
  const user = args.legs.filter((l) => !isBreakevenBackstop(l.spec));
  const expiryTs = optionExpiryTsFromSymbol(args.order.symbol);
  await tx.insert(conditionalOrders).values({
    userId: args.order.userId,
    exchangeAccountId: args.order.exchangeAccountId,
    exchange: args.order.exchange,
    marketType: 'option',
    symbol: args.order.symbol,
    kind: 'sl',
    status: user.some((l) => l.status === 'active') ? 'active' : 'pending',
    sourceOrderId: args.order.id,
    groupId: user.find((l) => l.groupId)?.groupId ?? args.order.id,
    clientOrderId: args.newClientOrderId(),
    spec: args.next,
    ...(expiryTs ? { expiresAt: new Date(expiryTs) } : {}),
  });
}

/** Ladder stage index (aligns old and new legs when a kind has stages) */
function stageIndexOf(spec: unknown): number | undefined {
  const s = spec as { stageIndex?: number } | null;
  return s?.stageIndex;
}

export class PropagationConflict extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'PropagationConflict';
  }
}

/**
 * Terminal status of a run: **no pending and no failed → `done`, otherwise
 * `partial`**.
 *
 * Not hard-coding it this way would get stuck when "every item lands in
 * skipped(source_changed)" — such a run has neither successes nor replayable
 * failures, and under the literal reading "done only if all succeeded" it
 * would stay partial forever, while retry has nothing to do yet
 * **permanently holds the template's propagation slot** (holding the slot =
 * retryable). `skipped` counts as terminated just like succeeded.
 */
export function nextRunStatus(counts: {
  pending: number;
  failed: number;
}): 'done' | 'partial' {
  return counts.pending === 0 && counts.failed === 0 ? 'done' : 'partial';
}
