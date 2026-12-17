import type { Db } from '@hoko/db';
import { sql } from 'drizzle-orm';
import { closeGroupKeyRefreshSql } from './close-group-key';

/**
 * Finds and rewrites `position_lot_closes.close_group_key` rows that no
 * longer match the key recomputed from their own evidence columns.
 *
 * Why rows drift at all: two paths change evidence after the row is written
 * (settlement upgrade of a reconcile write-off, and the "unattributable"
 * repair that fills `close_order_id`). Both now refresh the key in the same
 * UPDATE (closeGroupKeyRefreshSql); this is for what they left behind before
 * that — `db:smoke:prod` found 5 such rows on 2026-11-05 — and for any future
 * one-off repair that forgets. The rewrite is the same expression `db:smoke`
 * recomputes, so a clean run here is exactly what makes that check green.
 *
 * Safe to run while api is up: a row's key only ever follows its evidence
 * columns, and every writer of those columns now sets the key in the same
 * statement, so there's no window where this and a projection disagree on
 * what the key should be.
 */

export interface CloseGroupKeyDriftBucket {
  /** First two characters of the stored key ('o:', 'x:', 's:', 'f:', 'r:') */
  storedTier: string;
  recomputedTier: string;
  closeKind: string;
  n: number;
}

export interface CloseGroupKeyDriftRow {
  id: string;
  exchangeAccountId: string;
  symbol: string;
  closeKind: string;
  closedAt: string;
  stored: string;
  recomputed: string;
}

const recomputed = closeGroupKeyRefreshSql();

/** Per (stored tier, recomputed tier, close_kind) counts; empty = no drift */
export async function closeGroupKeyDrift(
  conn: Db,
): Promise<CloseGroupKeyDriftBucket[]> {
  const rows = (await conn.execute(sql`
    select left(close_group_key, 2) as stored_tier,
           left(${recomputed}, 2) as recomputed_tier,
           close_kind,
           count(*)::int as n
      from hoko.position_lot_closes
     where close_group_key is distinct from ${recomputed}
     group by 1, 2, 3
     order by 4 desc, 1, 2
  `)) as unknown as {
    stored_tier: string;
    recomputed_tier: string;
    close_kind: string;
    n: number;
  }[];
  return rows.map((r) => ({
    storedTier: r.stored_tier,
    recomputedTier: r.recomputed_tier,
    closeKind: r.close_kind,
    n: r.n,
  }));
}

/** The drifted rows themselves (for the script's dry-run listing) */
export async function closeGroupKeyDriftRows(
  conn: Db,
  limit = 200,
): Promise<CloseGroupKeyDriftRow[]> {
  const rows = (await conn.execute(sql`
    select id, exchange_account_id, symbol, close_kind, closed_at,
           close_group_key as stored, ${recomputed} as recomputed
      from hoko.position_lot_closes
     where close_group_key is distinct from ${recomputed}
     order by closed_at
     limit ${limit}
  `)) as unknown as {
    id: string;
    exchange_account_id: string;
    symbol: string;
    close_kind: string;
    closed_at: string | Date;
    stored: string;
    recomputed: string;
  }[];
  return rows.map((r) => ({
    id: r.id,
    exchangeAccountId: r.exchange_account_id,
    symbol: r.symbol,
    closeKind: r.close_kind,
    closedAt: new Date(r.closed_at).toISOString(),
    stored: r.stored,
    recomputed: r.recomputed,
  }));
}

/**
 * Rewrites every drifted key to the recomputed one. Returns the number of
 * rows changed; a second run returns 0.
 */
export async function repairCloseGroupKeys(conn: Db): Promise<number> {
  const rows = (await conn.execute(sql`
    update hoko.position_lot_closes
       set close_group_key = ${recomputed}
     where close_group_key is distinct from ${recomputed}
    returning id
  `)) as unknown as { id: string }[];
  return rows.length;
}
