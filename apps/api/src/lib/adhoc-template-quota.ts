import { schema } from '@hoko/db';
import { and, count, eq, gte, isNull, sql } from 'drizzle-orm';
import type { db } from './db';

const { tpslTemplates } = schema;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Per-user cap on ad-hoc strategy rows **created** within 24h (Issue #468).
 *
 * Why it exists: an ad-hoc strategy row referenced by an order is never
 * deleted (orders are attributed by template_id; deleting the row breaks
 * attribution), orphans are only soft-deleted by the reaper after idling the
 * full grace period (adhoc-template-reaper, #471), and dedup only hits
 * byte-identical rules — a market order's anchor changes every tick, so
 * normal use is one row per order; under the route rate limit of 30
 * POST/min, deliberate spamming can reach ~43k rows/day/user, and
 * `MAX_TEMPLATES` doesn't count these rows, so the table would grow without
 * bound.
 *
 * Why 200: one row corresponds to one order with "自定义…" (Custom…) TP/SL;
 * 200 a day is far beyond normal manual trading volume; hitting the cap only
 * costs not being able to use "自定义…" (Custom…) for that day — saved
 * strategies and orders without TP/SL are unaffected. Submissions that hit
 * dedup don't create rows and don't count.
 *
 * Why a rolling 24h and not a calendar day: a calendar day resets at
 * midnight, so a spammer can max out one round just before and another just
 * after midnight; a rolling window never exceeds this number in any 24h.
 */
export const MAX_ADHOC_TEMPLATES_PER_24H = 200;

/**
 * Query (unexecuted) for the number of ad-hoc strategies the user created in
 * the rolling 24h.
 *
 * The predicate matches `tpsl_templates_user_adhoc_created_idx` column for
 * column (user_id, adhoc equality, created_at range, deleted_at IS NULL being
 * the index's WHERE), making it a pure index range scan — it runs inside the
 * lock, and the lock is held as long as the scan takes. Exported separately
 * so tests can run EXPLAIN on it: a skewed predicate (e.g. dropping the
 * deleted_at condition, so the partial index can't be used) still returns
 * the right result; only the plan shows it.
 *
 * Uses the DB's now(): created_at is also written by the DB clock, and mixing
 * in the process clock would make the window edge drift with the clock skew
 * between the two.
 */
export function recentAdhocCountQuery(tx: Tx, userId: string) {
  return tx
    .select({ n: count() })
    .from(tpslTemplates)
    .where(
      and(
        eq(tpslTemplates.userId, userId),
        eq(tpslTemplates.adhoc, true),
        gte(tpslTemplates.createdAt, sql`now() - interval '24 hours'`),
        isNull(tpslTemplates.deletedAt),
      ),
    );
}

/**
 * Whether the user's ad-hoc strategies created in the rolling 24h have hit
 * the cap.
 *
 * **Must be called inside the per-user advisory lock the caller already
 * holds** (same transaction as dedup and insert): with the count outside the
 * lock, concurrent submissions each read 199 and then all insert, making the
 * cap meaningless (the same pitfall as MAX_TEMPLATES' audit L16).
 */
export async function adhocQuotaExhausted(
  tx: Tx,
  userId: string,
  limit: number = MAX_ADHOC_TEMPLATES_PER_24H,
): Promise<boolean> {
  const [row] = await recentAdhocCountQuery(tx, userId);
  return (row?.n ?? 0) >= limit;
}
