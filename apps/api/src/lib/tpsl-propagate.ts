import { schema } from '@hoko/db';
import {
  optionStrategyOfTemplateRow,
  type TpslTemplateUpsert,
} from '@hoko/schemas';
import {
  AMENDABLE_STATUSES,
  childOrdersForLegs,
  hasExchangeAttachedLegs,
  isProtectable,
  isSameShape,
  protectableOrderSql,
  specHashOf,
} from '@hoko/tpsl-domain';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { db } from './db';
import {
  LockUnavailableError,
  tpslPropagateLockKey,
  withRequiredLock,
} from './lock';
import { templateStrategyColumns } from './tpsl-strategy-write';

const {
  conditionalOrders,
  orders,
  templatePropagationItems,
  templatePropagations,
  tpslTemplates,
} = schema;

/**
 * The **api side** of template edit propagation: determine in-flight orders,
 * create runs (in a transaction), retry / abandon / query progress.
 * **Execution isn't here** — api only creates the run and returns 202 right
 * away; per-order execution is claimed by engine's long-running worker (see
 * apps/engine/src/conditional-orders/propagation-worker.ts).
 *
 * Putting a long operation inside a stateless api request lifecycle is wrong:
 * 50 orders × two Redis locks + a transaction each would hit the reverse
 * proxy timeout, and "run synchronously + frontend polling + heartbeat
 * takeover" contradict each other — the heartbeat would just patch over
 * "the executor is in the wrong place".
 */

export type PropagateFail = {
  ok: false;
  status: 404 | 409 | 422 | 428 | 500 | 503;
  error: string;
  /**
   * The current version on 409 template_version_conflict; the frontend
   * refreshes and retries
   */
  currentVersion?: number;
  /** The running run on 409 propagation_in_progress */
  runId?: string;
};

const fail = (
  status: PropagateFail['status'],
  error: string,
  extra?: Omit<PropagateFail, 'ok' | 'status' | 'error'>,
): PropagateFail => ({ ok: false, status, error, ...extra });

/**
 * The dialog shows the first 50 by default, but **propagation isn't
 * truncated** — rejecting at 50 would make heavy users' templates permanently
 * unpropagatable
 */
export const INFLIGHT_PAGE_SIZE = 50;

export interface InflightOrder {
  localOrderId: string;
  symbol: string;
  exchange: string;
  legs: number;
}

export interface InflightResult {
  count: number;
  /**
   * The **start** localOrderId of the next page (the one after this page's
   * last), omitted when there are no more. Pass it back as is to
   * `GET /{id}/inflight?cursor=` to continue — a pagination field in the
   * response must have a matching request parameter, or it's a dead field
   * nobody ever consumes.
   */
  cursor?: string;
  orders: InflightOrder[];
  /**
   * How many of each excluded kind (the dialog shows them; otherwise the user
   * only sees an "N orders" that doesn't add up)
   */
  excluded: {
    triggered: number;
    tpslCanceled: number;
    noLegs: number;
    exchangeAttached: number;
    /**
     * Audit W-L3 (2026-09-02): **perp** in-flight orders — they'd pass the
     * four checks above for the list, but the propagation worker only plans
     * options (planTpslLegs); recomputing perp legs needs the perp planner and
     * direction matrix, not done this phase. The query used to be
     * `marketType='option'` outright, so editing a perp template always showed
     * 0 in-flight and PUT directly; the user assumed in-flight protection was
     * updated too, while not one changed. Now counted truthfully and listed
     * separately, and the frontend uses it to say "在途永续委托不会同步更新"
     * (In-flight perp orders won't be updated).
     */
    perpUnsupported: number;
  };
}

/**
 * Input row for in-flight classification (structural subset of an orders
 * row; pure function so it can be tested without a DB)
 */
export interface InflightCandidate {
  id: string;
  symbol: string;
  exchange: string;
  marketType: string;
  tpsl?: {
    attached?: unknown[];
    amendments?: { kind: string }[];
  } | null;
}
export interface InflightLegRow {
  id: string;
  sourceOrderId: string | null;
  status: string;
}

/**
 * "In flight" = templateId matches **and** there's a pending/active tp/sl leg
 * (AND, not OR).
 *
 * Four kinds explicitly **don't count** as in flight:
 * - protection cancelled (tpsl_canceled with no managed leg): protection the
 *   user explicitly cancelled must not be revived by propagation;
 * - gap orders (legs never built / leg build failed): restoring protection
 *   goes through the re-attach entry, not propagation;
 * - orders with in-flight child orders placed on their behalf: the leg is
 *   already fired, changing the trigger price can't affect it, and
 *   propagation would only stack another;
 * - exchange-side attached: can't be taken over this phase (no algo
 *   reconciliation); if not excluded they'd all enter the list and fail one
 *   by one at execution, showing the user a string of baffling errors.
 *
 * The fifth kind is **perps**: even after passing all four checks they don't
 * enter the list but are counted in excluded.perpUnsupported (the
 * propagation worker only plans options; see that field's comment).
 *
 * Orders whose ladder TP has triggered only some steps are **excluded
 * entirely** — a deliberately conservative choice: the remaining steps could
 * be amended but fired steps can't, and a half-propagated ladder is harder to
 * explain than none. To change the remaining steps, use the single-order
 * entry.
 */
export async function listInflightOrders(
  userId: string,
  templateId: string,
  opts?: { limit?: number; cursor?: string },
): Promise<InflightResult> {
  const rowsRaw = await db.query.orders.findMany({
    where: and(
      eq(orders.userId, userId),
      eq(orders.templateId, templateId),
      // Perps must be scanned too: not scanning would be the lie "0 in
      // flight" (see excluded.perpUnsupported)
      inArray(orders.marketType, ['option', 'perp']),
      // Same rule as re-attach/gate (order-eligibility's isProtectable): an
      // IOC/FOK order that ended canceled after a partial fill still holds a
      // position with managed legs; filtering by status alone misses it
      // entirely — live legs that never propagate and enter no excluded count
      // (review item 6)
      protectableOrderSql(),
    ),
    orderBy: (t, { asc }) => asc(t.createdAt),
  });
  const rows = rowsRaw.filter((r) =>
    isProtectable({ status: r.status, filledBaseQty: r.filledQuantity }),
  );
  const legs = rows.length
    ? await db.query.conditionalOrders.findMany({
        where: and(
          inArray(
            conditionalOrders.sourceOrderId,
            rows.map((r) => r.id),
          ),
          inArray(conditionalOrders.kind, ['tp', 'sl']),
        ),
      })
    : [];
  const inFlightLegIds = new Set(
    (
      await childOrdersForLegs(
        db,
        legs.map((l) => l.id),
      )
    ).map((c) => c.conditionalOrderId),
  );

  const { eligible, excluded } = classifyInflight(rows, legs, inFlightLegIds);
  return { ...pageInflight(eligible, opts), excluded };
}

/**
 * In-flight classification itself (pure function): candidate rows × their
 * tp/sl legs × leg ids with child orders placed → list + per-kind exclusion
 * counts. Rules in the listInflightOrders comment.
 */
export function classifyInflight(
  rows: InflightCandidate[],
  legs: InflightLegRow[],
  inFlightLegIds: Set<string>,
): { eligible: InflightOrder[]; excluded: InflightResult['excluded'] } {
  const excluded: InflightResult['excluded'] = {
    triggered: 0,
    tpslCanceled: 0,
    noLegs: 0,
    exchangeAttached: 0,
    perpUnsupported: 0,
  };
  const eligible: InflightOrder[] = [];
  for (const row of rows) {
    if (hasExchangeAttachedLegs(row)) {
      excluded.exchangeAttached += 1;
      continue;
    }
    const mine = legs.filter((l) => l.sourceOrderId === row.id);
    // Legs with in-flight child orders, **and** legs just triggered whose
    // child order isn't persisted yet (review item 6): the latter used to
    // count as neither triggered nor managed, landing in noLegs/tpslCanceled;
    // the dialog's numbers then disagreed with hasTriggeringLegs, and a user
    // re-attaching it as a "gap order" would hit 409
    if (
      mine.some((l) => inFlightLegIds.has(l.id) || l.status === 'triggered')
    ) {
      excluded.triggered += 1;
      continue;
    }
    const managed = mine.filter(
      (l) => l.status === 'pending' || l.status === 'active',
    );
    if (!managed.length) {
      if (row.tpsl?.amendments?.some((a) => a.kind === 'tpsl_canceled')) {
        excluded.tpslCanceled += 1;
      } else {
        excluded.noLegs += 1;
      }
      continue;
    }
    if (row.marketType === 'perp') {
      // Passed all four checks and really has managed legs — but the worker
      // can't change it; list it truthfully rather than a silent 0
      excluded.perpUnsupported += 1;
      continue;
    }
    eligible.push({
      localOrderId: row.id,
      symbol: row.symbol,
      exchange: row.exchange,
      legs: managed.length,
    });
  }
  return { eligible, excluded };
}

/**
 * Candidate set → one page + next-page cursor.
 *
 * `cursor` is the **start (inclusive)**, identical to the id given in the
 * previous page's response — a pagination field in the response must have a
 * matching request parameter, or it's a dead field nobody ever consumes.
 *
 * Cursor not found = this page's start is no longer in the candidate set
 * (leg triggered/cancelled, order finished), meaning the list changed between
 * requests: returning an empty page so the frontend reloads from the top is
 * more honest than blindly slicing a misaligned list by old position (the
 * latter would make the user think "there's nothing more").
 */
export function pageInflight(
  eligible: InflightOrder[],
  opts?: { limit?: number; cursor?: string },
): Omit<InflightResult, 'excluded'> {
  const limit = opts?.limit ?? INFLIGHT_PAGE_SIZE;
  const start = opts?.cursor
    ? eligible.findIndex((o) => o.localOrderId === opts.cursor)
    : 0;
  if (start < 0) return { count: eligible.length, orders: [] };
  const next = start + limit;
  return {
    count: eligible.length,
    orders: eligible.slice(start, next),
    ...(eligible.length > next
      ? { cursor: String(eligible[next]?.localOrderId) }
      : {}),
  };
}

export type CreateRunResult =
  | { ok: true; runId: string; templateVersion: number; items: number }
  | PropagateFail;

/**
 * Create a run (**one transaction**): optional template CAS update → freeze
 * targetRules → create run → insert all items → commit → 202. Any step
 * failing rolls back everything; "template changed but no run created" or the
 * reverse can never happen.
 *
 * Transaction size constraint (this repo has a history with Supabase's 6543
 * transaction pooler + prepared statements silently rolling back): items are
 * sent as **batched multi-value INSERTs** (200 per batch) in the same
 * transaction, not inserted one by one — hundreds of round trips are enough
 * to drag the transaction past the proxy/pool timeout.
 */
export async function createPropagationRun(
  userId: string,
  templateId: string,
  args: {
    /**
     * "The old version I saw" (propagate-with-edit) or "the version I want to
     * propagate" (propagate)
     */
    expectedVersion: number;
    /**
     * With edit = edit and sync; without = backfill propagation for an
     * already edited template
     */
    edit?: TpslTemplateUpsert;
  },
): Promise<CreateRunResult> {
  // Creating a run is a read-modify-write over "find the running run → scan
  // in-flight orders → create run + all items", which **must be serialized
  // as a whole**. Relying on `template_propagations_active_uq` alone isn't
  // enough: the unique index only errors on that final INSERT, after the
  // preceding hundreds of ms of scanning (and, on the propagate-with-edit
  // path, the template CAS update) were wasted, and two concurrent requests
  // would each scan the DB. The unique index remains the **cross-process
  // fallback** (multiple api instances, lock TTL expiry), but normal
  // contention is blocked here with 409 propagation_in_progress.
  try {
    const outcome = await withRequiredLock(
      tpslPropagateLockKey(templateId),
      PROPAGATE_LOCK_TTL_MS,
      () => createPropagationRunLocked(userId, templateId, args),
    );
    if (!outcome.acquired) {
      // Someone is already creating a run for this template: return the
      // running runId to the frontend as well
      const current = await db.query.templatePropagations.findFirst({
        where: and(
          eq(templatePropagations.templateId, templateId),
          inArray(templatePropagations.status, [
            'pending',
            'running',
            'partial',
          ]),
        ),
        columns: { id: true },
      });
      return fail(409, 'propagation_in_progress', {
        ...(current ? { runId: current.id } : {}),
      });
    }
    return outcome.value;
  } catch (e) {
    // Redis unavailable **never fails open**: creating runs without the lock
    // lets concurrent requests each scan in-flight orders, and atomicity
    // between the template CAS update and the run is left to the unique index
    // alone
    if (e instanceof LockUnavailableError) return fail(503, 'lock_unavailable');
    throw e;
  }
}

/** TTL of the run-creation lock: same as the other TP/SL orchestration locks */
const PROPAGATE_LOCK_TTL_MS = 30_000;

async function createPropagationRunLocked(
  userId: string,
  templateId: string,
  args: {
    expectedVersion: number;
    edit?: TpslTemplateUpsert;
  },
): Promise<CreateRunResult> {
  const template = await db.query.tpslTemplates.findFirst({
    where: and(
      eq(tpslTemplates.id, templateId),
      eq(tpslTemplates.userId, userId),
    ),
  });
  // One-off strategies (Issue #444) are append-only, with no "edit then sync
  // in-flight orders" — same as the strategy route's mine(), treat it as
  // nonexistent
  if (!template || template.deletedAt || template.adhoc)
    return fail(404, 'not_found');
  if (!args.edit && template.version !== args.expectedVersion) {
    // propagate's expectedVersion is "the version I want to propagate"; a
    // mismatch means the template was changed again
    return fail(409, 'template_version_conflict', {
      currentVersion: template.version,
    });
  }

  const running = await db.query.templatePropagations.findFirst({
    where: and(
      eq(templatePropagations.templateId, templateId),
      inArray(templatePropagations.status, ['pending', 'running', 'partial']),
    ),
  });
  if (running) {
    return fail(409, 'propagation_in_progress', { runId: running.id });
  }

  const inflight = await listInflightOrders(userId, templateId, {
    limit: Number.MAX_SAFE_INTEGER,
  });
  /**
   * Both ends as **stored** option strategies (#1491): the rule list
   * travels as `optionRules` (engine's worker plans it with
   * planStoredOptionStrategy). The edit is normalized exactly as the CAS
   * update below writes it, so the run propagates what the row holds.
   */
  const fromRules = optionStrategyOfTemplateRow(template);
  const editColumns = args.edit
    ? templateStrategyColumns(args.edit)
    : undefined;
  const targetRulesSource = args.edit ?? template;
  const targetRules = {
    name: targetRulesSource.name,
    mode: targetRulesSource.mode,
    scope: targetRulesSource.scope,
    ...optionStrategyOfTemplateRow(
      editColumns && args.edit
        ? { ...editColumns, scope: args.edit.scope }
        : template,
    ),
  };
  // Same shape → per-leg amend; changed shape → rebind the whole. **Decided
  // and frozen when building the list**. This is only a run-level hint:
  // in-flight orders often sit at a version older than `template.version`
  // (PUT only affects new orders), and the executor re-decides in its
  // transaction by **the actual shape of the order's managed legs**; an order
  // of a different shape takes rebind even if frozen as amend (Issue #501,
  // see tpsl-domain's legsMatchSpecs)
  const frozenMode = isSameShape(fromRules, targetRules) ? 'amend' : 'rebind';

  // Fingerprint of each order's managed legs: at execution the legs are
  // locked in the transaction and recomputed for comparison; mismatch means
  // skipped
  const legRows = inflight.orders.length
    ? await db.query.conditionalOrders.findMany({
        where: and(
          inArray(
            conditionalOrders.sourceOrderId,
            inflight.orders.map((o) => o.localOrderId),
          ),
          inArray(conditionalOrders.kind, ['tp', 'sl']),
          inArray(conditionalOrders.status, [...AMENDABLE_STATUSES]),
        ),
      })
    : [];

  try {
    const created = await db.transaction(async (tx) => {
      let toVersion = template.version;
      if (args.edit) {
        const edit = args.edit;
        /**
         * "Edit and sync" writes **the same template row**, so the field set
         * must match `PUT /templates/{id}` exactly — this used to miss
         * isDefault / selectedByDefault and the two derived flags
         * (trailingStop / laddered): after changing a ladder TP to single
         * shot via this path, the rules did change but the list still showed
         * the "阶梯" (Ladder) badge, and an unticked "设为默认" (Set as
         * default) didn't take effect.
         */
        if (edit.isDefault) {
          // Default slots are **per product type** (same as PUT
          // /templates/{id} and the partial unique index
          // `tpsl_templates_user_default_uq`): only release the old default of
          // **the product type this row belongs to after the edit** — clearing
          // all types would unset another panel's default strategy in passing,
          // while not clearing the new type would hit the unique index when
          // scope changes
          await tx
            .update(tpslTemplates)
            .set({ isDefault: false })
            .where(
              and(
                eq(tpslTemplates.userId, userId),
                isNull(tpslTemplates.deletedAt),
                eq(tpslTemplates.isDefault, true),
                eq(tpslTemplates.scope, edit.scope),
                ne(tpslTemplates.id, templateId),
              ),
            );
        }
        // CAS on "the old version I saw": concurrent edits would lose updates,
        // and the run would propagate rules the user never saw
        const [updated] = await tx
          .update(tpslTemplates)
          .set({
            name: edit.name,
            scope: edit.scope,
            mode: edit.mode,
            // Same as PUT: one of two formats; switching formats clears the
            // other entirely; the rule list is the write format (#1491 ②)
            ...(editColumns as NonNullable<typeof editColumns>),
            // Audit A5: merged into isDefault; clear legacy true while editing
            selectedByDefault: false,
            isDefault: edit.isDefault,
            version: sql`${tpslTemplates.version} + 1`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(tpslTemplates.id, templateId),
              eq(tpslTemplates.userId, userId),
              eq(tpslTemplates.version, args.expectedVersion),
            ),
          )
          .returning({ version: tpslTemplates.version });
        // A CAS miss rolls back the whole transaction (the "clear default"
        // above can't commit on its own; see the same comment in PUT)
        if (!updated) throw new VersionConflict();
        toVersion = updated.version;
      }

      const [run] = await tx
        .insert(templatePropagations)
        .values({
          userId,
          templateId,
          fromVersion: template.version,
          toVersion,
          targetRules,
          status: 'pending',
        })
        .returning({ id: templatePropagations.id });
      if (!run) throw new Error('run_persist_failed');

      const values = inflight.orders.map((o) => ({
        runId: run.id,
        localOrderId: o.localOrderId,
        status: 'pending' as const,
        frozenMode,
        fromVersion: template.version,
        fromRules,
        sourceSpecHash: specHashOf(
          legRows
            .filter((l) => l.sourceOrderId === o.localOrderId)
            .map((l) => ({
              id: l.id,
              spec: l.spec,
              specHistory: l.specHistory,
            })),
        ),
      }));
      // Batched multi-value INSERT (200 per batch): hundreds of single-row
      // inserts would drag the transaction past its timeout
      for (let i = 0; i < values.length; i += 200) {
        await tx
          .insert(templatePropagationItems)
          .values(values.slice(i, i + 200));
      }
      return { runId: run.id, toVersion, items: values.length };
    });
    console.log(
      `[audit] propagation run created user=${userId} template=${templateId} run=${created.runId} items=${created.items} mode=${frozenMode} v${template.version}->${created.toVersion}`,
    );
    return {
      ok: true,
      runId: created.runId,
      templateVersion: created.toVersion,
      items: created.items,
    };
  } catch (e) {
    // Concurrent double click: both requests see "no running run", and the
    // second hits template_propagations_active_uq in its transaction.
    // Throwing 500 would roll back **the template update in the same
    // transaction** too — the user sees a system error, the change isn't
    // saved, and they have to redo it
    if (isUniqueViolation(e)) {
      const current = await db.query.templatePropagations.findFirst({
        where: and(
          eq(templatePropagations.templateId, templateId),
          inArray(templatePropagations.status, [
            'pending',
            'running',
            'partial',
          ]),
        ),
        columns: { id: true },
      });
      return fail(409, 'propagation_in_progress', {
        ...(current ? { runId: current.id } : {}),
      });
    }
    if (e instanceof VersionConflict) {
      const fresh = await db.query.tpslTemplates.findFirst({
        where: eq(tpslTemplates.id, templateId),
        columns: { version: true },
      });
      return fail(409, 'template_version_conflict', {
        ...(fresh ? { currentVersion: fresh.version } : {}),
      });
    }
    throw e;
  }
}

class VersionConflict extends Error {}

/**
 * Unique constraint violation (Postgres 23505): same definition as the
 * same-named check in option-order
 */
function isUniqueViolation(err: unknown): boolean {
  const e = err as {
    code?: string;
    message?: string;
    cause?: { code?: string };
  } | null;
  if (e?.code === '23505' || e?.cause?.code === '23505') return true;
  return (
    typeof e?.message === 'string' &&
    e.message.includes('duplicate key value violates unique constraint')
  );
}

/**
 * retry = **hand this run back to the worker to finish**: run back to
 * pending + failed items back to pending; after reclaiming, the worker
 * consumes **all pending items** — both the just-reset failed ones and those
 * that never got their turn when the circuit broke and stayed pending.
 * Only `partial` is allowed (done/abandoned always 409); state transitions use
 * CAS, not "read then write".
 */
export async function retryPropagationRun(
  userId: string,
  runId: string,
): Promise<{ ok: true } | PropagateFail> {
  const updated = await db.transaction(async (tx) => {
    const [run] = await tx
      .update(templatePropagations)
      .set({
        status: 'pending',
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        attempt: sql`${templatePropagations.attempt} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(templatePropagations.id, runId),
          eq(templatePropagations.userId, userId),
          eq(templatePropagations.status, 'partial'),
        ),
      )
      .returning({ id: templatePropagations.id });
    if (!run) return null;
    await tx
      .update(templatePropagationItems)
      .set({ status: 'pending', error: null, updatedAt: new Date() })
      .where(
        and(
          eq(templatePropagationItems.runId, runId),
          eq(templatePropagationItems.status, 'failed'),
        ),
      );
    return run;
  });
  if (!updated) return fail(409, 'run_not_retryable');
  return { ok: true };
}

/**
 * Explicit abandon: the slot is released immediately, and **retry is
 * forbidden forever after** (the retry endpoint checks status first)
 */
export async function abandonPropagationRun(
  userId: string,
  runId: string,
): Promise<{ ok: true } | PropagateFail> {
  const [run] = await db
    .update(templatePropagations)
    .set({
      status: 'abandoned',
      // **Bump the epoch and clear the lease together**: changing status alone
      // can't stop a running worker — its renewals and item writes are all
      // conditioned on (token, epoch), so an epoch change invalidates them
      // all, and the remaining orders won't be changed (the user has clearly
      // said they don't want it)
      epoch: sql`${templatePropagations.epoch} + 1`,
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(templatePropagations.id, runId),
        eq(templatePropagations.userId, userId),
        inArray(templatePropagations.status, ['pending', 'running', 'partial']),
      ),
    )
    .returning({ id: templatePropagations.id });
  if (!run) return fail(409, 'run_not_abandonable');
  return { ok: true };
}

export interface RunProgress {
  runId: string;
  status: string;
  templateId: string;
  fromVersion: number;
  toVersion: number;
  attempt: number;
  counts: Record<string, number>;
  items: {
    localOrderId: string;
    status: string;
    error?: string;
    partial?: boolean;
  }[];
}

/**
 * Progress query (the frontend polls it — execution really runs
 * asynchronously in another process, which is when polling makes sense)
 */
export async function getPropagationRun(
  userId: string,
  runId: string,
  opts?: { limit?: number; offset?: number },
): Promise<{ ok: true; run: RunProgress } | PropagateFail> {
  const run = await db.query.templatePropagations.findFirst({
    where: and(
      eq(templatePropagations.id, runId),
      eq(templatePropagations.userId, userId),
    ),
  });
  if (!run) return fail(404, 'not_found');
  const items = await db.query.templatePropagationItems.findMany({
    where: eq(templatePropagationItems.runId, runId),
    limit: opts?.limit ?? 50,
    offset: opts?.offset ?? 0,
  });
  const counts = await db
    .select({
      status: templatePropagationItems.status,
      n: sql<number>`count(*)::int`,
    })
    .from(templatePropagationItems)
    .where(eq(templatePropagationItems.runId, runId))
    .groupBy(templatePropagationItems.status);
  return {
    ok: true,
    run: {
      runId: run.id,
      status: run.status,
      templateId: run.templateId,
      fromVersion: run.fromVersion,
      toVersion: run.toVersion,
      attempt: run.attempt,
      counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
      items: items.map((i) => ({
        localOrderId: i.localOrderId,
        status: i.status,
        ...(i.error ? { error: i.error } : {}),
        // "Partially applied": the amend path skipped some legs, which both
        // audit and frontend must be able to see
        ...(i.skippedLegs?.length ? { partial: true } : {}),
      })),
    },
  };
}
