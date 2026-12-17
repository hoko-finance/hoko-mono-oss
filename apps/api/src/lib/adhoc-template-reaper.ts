import type { Db } from '@hoko/db';
import type { AdhocTemplateReapResult } from '@hoko/schemas';
import { type SQL, sql } from 'drizzle-orm';

/**
 * Reap ad-hoc strategy rows with **no references at all** (Issue #471).
 *
 * An ad-hoc strategy (`tpsl_templates.adhoc`, #444) gets its row when the
 * "自定义…" (Custom…) dialog is confirmed; if the user then doesn't place the
 * order, or the order is rejected before the row is built, the row becomes
 * an orphan. #468's quota only limits the growth rate; existing rows must be
 * reaped here.
 *
 * ## Reap = soft delete, not physical delete
 * After `deleted_at` is set the row still exists: if some reference was
 * missed, that attribution merely "disappears from dedup and quota", while
 * order foreign keys and name lookup by id (option-activity doesn't filter
 * soft deletes) work as usual. A physical delete with one miss is a broken
 * attribution, plus a foreign key collision.
 *
 * ## The full set of "references" (#471 required grepping the whole repo
 * for `template_id` before settling the criterion)
 * Foreign key columns (visible at the DB level;
 * `tests/adhoc-template-reaper.test.ts` does a full comparison against
 * pg_constraint, and a new foreign key pointing at this table without being
 * registered in {@link FK_REFERENCES} turns the test red):
 * - `orders.template_id`: place / re-attach / rebind / entry trigger
 *   placement;
 * - `position_lots.template_id`: strategy attribution of a lot's frozen open
 *   order;
 * - `template_propagations.template_id`: ad-hoc strategies aren't propagated
 *   (`mine()` blocks them); registered only to match the foreign key set
 *   exactly.
 *
 * Ids inside jsonb (invisible to foreign keys, judged only by content; see
 * {@link JSONB_REFERENCES}):
 * - `orders.tpsl`: the frozen `templateId`, current state
 *   `currentTemplate.id`, history `amendments[].templateId / to` — after
 *   rebinding to custom the foreign key column is set NULL and the original
 *   template id survives only here; `orders.raw` counts too (acks and replay
 *   both read it);
 * - `conditional_orders.spec / spec_history / state`: an entry trigger's
 *   `spec.order.template` — **an untriggered entry order has no order row at
 *   all**, the template id lives only here, and when price is reached engine
 *   writes `orders.template_id` from it;
 * - `perp_plan_order_requests.request / result`, `perp_plan_orders.data`: the
 *   ack `tpsl.templateId` of a plan order's attached TP/SL (idempotent replay
 *   returns it as is).
 *
 * jsonb is always judged by "this uuid appears in the whole column's text",
 * not by specific paths: hardcoded paths would silently miss the next time
 * someone stuffs a template id at another level; a uuid won't collide with
 * other values, so better to keep a few extra rows.
 *
 * ## References that can't be detected: only the grace period helps
 * A few places store only a **hash** of the template id, which can't be
 * reversed — the OCO group id of a position re-attach (`ocoGroupIdFor` in
 * `perp-position-tpsl`), the re-attach idempotency key and the clOrdId
 * derived from it. An ad-hoc strategy re-attached to a position via
 * "自定义规则" (Custom rules) is therefore **an orphan by definition**, and
 * the attached legs work as usual (legs carry no template id; execution
 * doesn't read the template row). The only consequence of reaping it: a
 * re-attach of the same lot with the same rules gets a new row id from the
 * dialog, so it's no longer treated as a "replay" but stacks another set —
 * the same semantics as re-attaching with a different strategy (re-attach
 * stacks anyway). That idempotency guards against double clicks and timeout
 * retries, on the order of seconds; a grace of
 * {@link ADHOC_TEMPLATE_REAP_GRACE_DAYS} days covers it by far.
 *
 * Grace is computed from `coalesce(last_used_at, created_at)`: a dedup hit
 * (confirming the same rules again) refreshes `last_used_at` (see `/adhoc`
 * in routes/templates), so "an id the frontend just got" is never within
 * reaping range; the frontend keeps it only in React state, never in
 * localStorage.
 *
 * ## Relation to the quota
 * The quota (adhoc-template-quota) only counts non-soft-deleted rows. Grace
 * must be > 24h, otherwise a freshly built row stops counting once reaped,
 * and the quota could be bypassed by "create → wait for reap → create
 * again" — a test guards this.
 *
 * ## Concurrency
 * The criterion and the soft delete are in the same UPDATE; the grace
 * condition is repeated in the UPDATE's WHERE, so when a dedup hit and a reap
 * collide on the same row, the later one re-evaluates against the row's new
 * version (READ COMMITTED's EvalPlanQual): dedup commits first → grace no
 * longer holds, no reap; reap commits first → dedup's `deleted_at is null`
 * fails and it creates a new row instead.
 * The remaining window is "the order path just read the undeleted row, the
 * foreign key isn't yet written into orders, and the reap commits": the row
 * is only selected after idling the full grace period, and soft delete
 * doesn't affect foreign keys or attribution, so the result is just an order
 * pointing at a soft-deleted row — the same state as a user deleting a
 * strategy in use.
 */

/**
 * Reap only after idling this many days (counted from row creation or the
 * latest dedup hit). Must be > 1 (see quota)
 */
export const ADHOC_TEMPLATE_REAP_GRACE_DAYS = 7;

/**
 * Per-batch soft delete cap: commits between batches, so one UPDATE doesn't
 * hold many row locks for long
 */
export const ADHOC_TEMPLATE_REAP_BATCH = 500;

/**
 * Max batches per round. The scheduled trigger's client has a 60s timeout and
 * each batch re-evaluates its candidates; existing rows not cleared in one go
 * are left to the next round (`more: true` in the ack).
 */
export const ADHOC_TEMPLATE_REAP_MAX_BATCHES = 20;

/**
 * Wall-clock budget per round. A batch cap can't stop "one batch is already
 * slow": the jsonb criterion scans all of the user's orders /
 * conditional_orders for each candidate, and with a big account + tens of
 * thousands of existing orphans, 20 batches won't fit in the trigger
 * client's 60s; once the client times out the trigger retries while api's
 * previous round is still running, stacking up to three concurrent
 * transactions within the rate limit (3 / minute / path). Stop when the
 * budget is spent and report `more: true`, so api closes the round before
 * the client does (PR #824 review item 2).
 */
export const ADHOC_TEMPLATE_REAP_TIME_BUDGET_MS = 45_000;

/**
 * DB-side timeout for one batch UPDATE (`set local statement_timeout`). The
 * wall-clock budget is only checked between batches, and a batch itself has
 * no upper bound — the whole criterion is in one statement, so if it's slow
 * only the DB can kill it. A kill throws, the round fails and the trigger
 * retries; repeated failures mean the criterion is too expensive and the
 * criterion must change, not the params.
 */
export const ADHOC_TEMPLATE_REAP_STATEMENT_TIMEOUT_MS = 20_000;

/**
 * Foreign key columns pointing to `tpsl_templates.id` (`table.column`), fully
 * compared against pg_constraint
 */
export const FK_REFERENCES = [
  'orders.template_id',
  'position_lots.template_id',
  'template_propagations.template_id',
] as const;

/**
 * jsonb columns that may hold template ids (`table.column`), judged by whole
 * column text
 */
export const JSONB_REFERENCES = [
  'orders.tpsl',
  'orders.raw',
  'conditional_orders.spec',
  'conditional_orders.spec_history',
  'conditional_orders.state',
  'perp_plan_order_requests.request',
  'perp_plan_order_requests.result',
  'perp_plan_orders.data',
] as const;

/**
 * "The candidate row's id appears in this column's text"; NULL columns concat
 * to an empty string, so no false positives
 */
function mentions(alias: string, cols: readonly string[]): SQL {
  const text = cols.map((c) => `coalesce(${alias}.${c}::text, '')`).join(', ');
  return sql.raw(`strpos(concat(${text}), c.id::text) > 0`);
}

export async function reapOrphanAdhocTemplates(
  db: Db,
  opts: {
    graceDays?: number;
    batchSize?: number;
    maxBatches?: number;
    /**
     * Wall-clock budget per round (ms); see
     * ADHOC_TEMPLATE_REAP_TIME_BUDGET_MS
     */
    budgetMs?: number;
    /**
     * DB-side timeout per batch (ms); see
     * ADHOC_TEMPLATE_REAP_STATEMENT_TIMEOUT_MS
     */
    statementTimeoutMs?: number;
    /** Wall-clock source, tests only */
    now?: () => number;
    /**
     * **Tests only**: restrict candidates to these users. Tests hit the
     * shared local dev DB, and unrestricted they'd soft-delete other orphans
     * in the DB along the way, with batch size making results depend on what
     * the DB contains.
     * The internal endpoint takes no business params; api-side callers never
     * pass this.
     */
    onlyUserIds?: readonly string[];
  } = {},
): Promise<AdhocTemplateReapResult> {
  const graceDays = opts.graceDays ?? ADHOC_TEMPLATE_REAP_GRACE_DAYS;
  const batchSize = opts.batchSize ?? ADHOC_TEMPLATE_REAP_BATCH;
  const maxBatches = opts.maxBatches ?? ADHOC_TEMPLATE_REAP_MAX_BATCHES;
  const budgetMs = opts.budgetMs ?? ADHOC_TEMPLATE_REAP_TIME_BUDGET_MS;
  const statementTimeoutMs =
    opts.statementTimeoutMs ?? ADHOC_TEMPLATE_REAP_STATEMENT_TIMEOUT_MS;
  const now = opts.now ?? Date.now;
  const startedAt = now();
  const idle = sql`coalesce(t.last_used_at, t.created_at) < now() - ${graceDays}::int * interval '1 day'`;
  const scope = opts.onlyUserIds
    ? sql`and t.user_id in (${sql.join(
        opts.onlyUserIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`
    : sql``;

  const ids: string[] = [];
  let more = false;
  for (let batch = 0; batch < maxBatches; batch++) {
    // The first batch always runs (otherwise a budget of 0 would never make
    // progress); after that, check the budget before each batch
    if (batch > 0 && now() - startedAt >= budgetMs) {
      more = true;
      break;
    }
    /**
     * Two stages: filter by foreign key columns first (`orders.template_id`
     * has a partial index; the vast majority of ad-hoc strategies from normal
     * orders are excluded at this step), and only the rest scan jsonb text
     * per user — the text criterion is expensive, so only true orphan
     * candidates pay for it. `materialized` pins this order so the planner
     * doesn't hoist the text criterion ahead and run it over all old rows.
     *
     * LIMIT comes **after all criteria**: if rows referenced only by jsonb
     * took slots before LIMIT, every batch would select them and then exclude
     * them again, and reaping would never make progress.
     */
    const rows = (await db.transaction(async (tx) => {
      // SET doesn't take bound params; the value has been through Number(),
      // so nothing else can be spliced in; transaction-scoped, gone on commit
      await tx.execute(
        sql.raw(`set local statement_timeout = ${Number(statementTimeoutMs)}`),
      );
      return tx.execute(sql`
      with candidates as materialized (
        select t.id, t.user_id
          from hoko.tpsl_templates t
         where t.adhoc
           and t.deleted_at is null
           and ${idle}
           ${scope}
           and not exists (select 1 from hoko.orders o where o.template_id = t.id)
           and not exists (select 1 from hoko.position_lots l where l.template_id = t.id)
           and not exists (select 1 from hoko.template_propagations p where p.template_id = t.id)
      ),
      orphans as (
        select c.id
          from candidates c
         where not exists (
                 select 1 from hoko.orders o
                  where o.user_id = c.user_id and ${mentions('o', ['tpsl', 'raw'])})
           and not exists (
                 select 1 from hoko.conditional_orders co
                  where co.user_id = c.user_id
                    and ${mentions('co', ['spec', 'spec_history', 'state'])})
           and not exists (
                 select 1 from hoko.perp_plan_order_requests r
                  where r.user_id = c.user_id and ${mentions('r', ['request', 'result'])})
           and not exists (
                 select 1 from hoko.perp_plan_orders po
                  where po.user_id = c.user_id and ${mentions('po', ['data'])})
         order by c.id
         limit ${batchSize}
      )
      update hoko.tpsl_templates t
         set deleted_at = now()
        from orphans
       where t.id = orphans.id
         and t.deleted_at is null
         and ${idle}
      returning t.id, t.user_id
    `);
    })) as unknown as { id: string; user_id: string }[];
    if (rows.length > 0) {
      ids.push(...rows.map((r) => r.id));
      // One line per batch: the first round over existing rows may be tens of
      // thousands; logging per row would flood; the full id list is in the
      // ack
      console.log(
        `[audit] tpsl-template adhoc reaped n=${rows.length} ids=${rows.map((r) => `${r.user_id}/${r.id}`).join(',')}`,
      );
    }
    if (rows.length < batchSize) break;
    more = batch === maxBatches - 1;
  }
  return { reaped: ids.length, ids, more };
}
