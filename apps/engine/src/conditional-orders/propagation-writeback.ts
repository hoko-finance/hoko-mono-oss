import type { Db } from '@hoko/db';
import { schema } from '@hoko/db';
import { type ItemOutcome, nextRunStatus } from '@hoko/tpsl-domain';
import { and, eq, sql } from 'drizzle-orm';

const { templatePropagationItems, templatePropagations } = schema;

/**
 * **Final writes** of a propagation run: backfilling item final states +
 * computing the run's final state.
 *
 * It's a separate module (rather than private methods of
 * `PropagationWorker`) for two reasons, neither of them fastidiousness:
 * (1) These two pieces hold the entire judgement of "will the propagation slot
 *     get stuck" — miss writing `skipped` once and the item stays pending
 *     forever, the run always counts as partial, and the template's
 *     propagation slot is stuck on the unique index; such judgement must be
 *     directly callable and assertable by **real-DB integration tests**,
 *     not only reachable by running the whole polling loop (which would
 *     make tests claim other people's runs);
 * (2) Both carry fencing conditions (`lease_token` + `epoch` +
 *     `status='running'`); missing one condition raises no error, it just
 *     lets the old owner keep rewriting a run that was taken over/abandoned.
 */

/**
 * Outcome → **whether to backfill, and with what**.
 *
 * - Already persisted by the domain layer in the in-lock transaction
 *   (`persisted`) → no backfill (it would rewrite the same value);
 * - `lease_lost` is **not final**: reset to `pending` for the taker-over to
 *   rerun, and clear error;
 * - Every other final state (succeeded / skipped / failed) is **always
 *   backfilled** — especially `skipped` rejected by pre-validation
 *   (exchange-side attached, leg already in flight), which never entered a
 *   transaction.
 */
export function itemWriteback(outcome: ItemOutcome):
  | {
      status: 'pending' | 'succeeded' | 'skipped' | 'failed';
      error: string | null;
    }
  | undefined {
  if (outcome.error === 'lease_lost') return { status: 'pending', error: null };
  if (outcome.persisted) return undefined;
  return { status: outcome.status, error: outcome.error ?? null };
}

/**
 * Backfill one item's final state, **with fencing**: the run must still be
 * held by this token + epoch.
 * Returns whether a row was actually changed (false = taken over / abandoned,
 * this write was blocked).
 */
export async function persistItemOutcome(
  db: Db,
  args: {
    itemId: string;
    leaseToken: string;
    epoch: number;
    outcome: ItemOutcome;
  },
): Promise<boolean> {
  const write = itemWriteback(args.outcome);
  if (!write) return false;
  const rows = await db.execute(sql`
    update hoko.template_propagation_items i
       set status = ${write.status},
           error = ${write.error},
           updated_at = now()
      from hoko.template_propagations r
     where i.id = ${args.itemId}::uuid
       and r.id = i.run_id
       and r.lease_token = ${args.leaseToken}
       and r.epoch = ${args.epoch}
    returning i.id`);
  return [...rows].length > 0;
}

/**
 * Run final state: **no pending and no failed → done, otherwise partial**
 * (judged by the domain layer's `nextRunStatus`, the same one api uses).
 *
 * A run whose items all end skipped must also converge to done — otherwise
 * retry has nothing to do yet the template's propagation slot stays held
 * forever (slot-holding set = retryable set).
 *
 * The `status='running'` fencing condition can't be dropped: without it,
 * finalize pushes an abandoned run back to partial — re-occupying the unique
 * index slot and becoming retryable again (or hitting 23505 outright).

 */
export async function finalizeRun(
  db: Db,
  args: { runId: string; leaseToken: string; epoch: number },
): Promise<
  { status: 'done' | 'partial'; counts: Record<string, number> } | undefined
> {
  const rows = await db
    .select({
      status: templatePropagationItems.status,
      n: sql<number>`count(*)::int`,
    })
    .from(templatePropagationItems)
    .where(eq(templatePropagationItems.runId, args.runId))
    .groupBy(templatePropagationItems.status);
  const counts = Object.fromEntries(rows.map((c) => [c.status, c.n]));
  const status = nextRunStatus({
    pending: counts.pending ?? 0,
    failed: counts.failed ?? 0,
  });
  const [updated] = await db
    .update(templatePropagations)
    .set({
      status,
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(templatePropagations.id, args.runId),
        eq(templatePropagations.leaseToken, args.leaseToken),
        eq(templatePropagations.epoch, args.epoch),
        eq(templatePropagations.status, 'running'),
      ),
    )
    .returning({ id: templatePropagations.id });
  return updated ? { status, counts } : undefined;
}
