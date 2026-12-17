import { schema } from '@hoko/db';
import { and, count, eq, ne, notInArray, sql } from 'drizzle-orm';
import type { db } from './db';

const { exchangeAccounts } = schema;

type Conn = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Per-user advisory lock for the binding transaction (#831): bindings for the
 * same user are serialized; the lock is released when the transaction ends.
 *
 * Why it's needed: after the unique index changed from (user_id, exchange) to
 * per-account dedup, the DB no longer guards two things for us: (1) the row
 * cap — two concurrent requests each count 4 rows and each insert one, giving
 * 6; (2) in single-Key mode "at most one row per exchange" — two concurrent
 * bindings with different uids each insert a row. Only a recheck inside the
 * lock counts correctly. The lock is per user rather than per (user,
 * exchange): the total cap spans exchanges.
 */
export async function lockUserBinding(tx: DbTx, userId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`exchange-accounts:bind:${userId}`}, 0))`,
  );
}

/**
 * Number of non-unbound binding rows: for this exchange + across all
 * exchanges. `excludeIds` are the rows this call will overwrite or displace —
 * they shouldn't count themselves in "would one more row exceed the cap" /
 * "is there any other active row".
 */
export async function countBoundAccounts(
  conn: Conn,
  args: {
    userId: string;
    exchange: string;
    excludeIds?: readonly (string | undefined)[];
  },
): Promise<{ sameExchange: number; total: number }> {
  const exclude = (args.excludeIds ?? []).filter(
    (id): id is string => id !== undefined,
  );
  const rows = await conn
    .select({ exchange: exchangeAccounts.exchange, n: count() })
    .from(exchangeAccounts)
    .where(
      and(
        eq(exchangeAccounts.userId, args.userId),
        ne(exchangeAccounts.status, 'unbound'),
        ...(exclude.length ? [notInArray(exchangeAccounts.id, exclude)] : []),
      ),
    )
    .groupBy(exchangeAccounts.exchange);
  return {
    sameExchange: rows.find((r) => r.exchange === args.exchange)?.n ?? 0,
    total: rows.reduce((s, r) => s + r.n, 0),
  };
}
