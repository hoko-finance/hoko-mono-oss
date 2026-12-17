import { schema } from '@hoko/db';
import { and, inArray, type SQL } from 'drizzle-orm';
import { db } from './db';
import { type FillProgress, notifyInlineFill } from './notify-events';

const { orders } = schema;

/**
 * Final-state close-out with an in-flight CAS (post-cancel read-back / order
 * lookup after order_gone), sending the fill notification afterwards.
 *
 * These DB writes have only a WHERE condition, no rows in hand, while the
 * fill notification needs the row as it was **before** the write (to compute
 * the fill delta and PnL; see notifyInlineFill). So read first, then write
 * with the same condition plus the ids read, and notify only for **rows this
 * write actually advanced** — a CAS miss means reconciliation / IOC read-back
 * already wrote the final state first, and that path sent the notification.
 *
 * Between read and write, reconciliation can only push the filled qty a bit
 * further (in-flight → in-flight): `before` is then slightly stale and the
 * notification's PnL uses a slightly larger delta; the final-state dedupe key
 * is unchanged, so nothing is sent twice. Not worth a lock.
 *
 * DB write errors are still thrown to the caller (each call site has its own
 * "leave it to the reconciliation fallback" handling).
 */
export async function settleOrdersWithFillNotify(
  target: SQL | undefined,
  set: Partial<typeof orders.$inferInsert>,
  next: FillProgress,
): Promise<void> {
  const before = await db.select().from(orders).where(target);
  if (before.length === 0) return;
  const updated = await db
    .update(orders)
    .set(set)
    .where(
      and(
        target,
        inArray(
          orders.id,
          before.map((r) => r.id),
        ),
      ),
    )
    .returning({ id: orders.id });
  const advanced = new Set(updated.map((r) => r.id));
  for (const row of before) {
    if (advanced.has(row.id)) notifyInlineFill(row, next);
  }
}
