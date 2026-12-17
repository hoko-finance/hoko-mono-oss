import { type SQL, sql } from 'drizzle-orm';

/**
 * `position_lot_closes.close_group_key` — grouping key for "one close action"
 * (#781 / #785).
 *
 * A row in the table is "one close fill × one lot": a 100 SOL market order
 * filled in three parts across two lots is six rows. Listing them row by row
 * in the review counts one stop-loss as six trades — win rate, win/loss
 * counts and average PnL all computed over six samples. What the user calls
 * "one trade" is that single close order, so the grouping key takes evidence
 * in order of strength:
 * 1. `o:<close_order_id>` — local close order, the most precise;
 * 2. `x:<account>:<fills.exchange_order_id>` — a close from elsewhere (order
 *    placed in the exchange app) has no local order row, but multiple fills
 *    of one exchange order are still one action;
 * 3. `s:<settlement_id>` — all lots covered by one expiry settlement;
 * 4. `f:<close_fill_id>` — fills without even an exchange order id fall back
 *    to per fill;
 * 5. `r:<account>:<symbol>:<side>:<closed_at ms>` — reconciliation
 *    offsetting: the lots written off on the same account, contract, side
 *    and instant.
 *
 * This returns a **SQL expression** rather than a computed string: tier 2
 * needs `fills.exchange_order_id`, which isn't in the projection result;
 * rather than threading that field all the way through ProjectionFill /
 * ProjectionClose, a subquery in the INSERT itself does it (primary-key point
 * lookup, negligible cost). The write side (applyProjection in
 * position-lots.ts) and test fixtures both use this one function; migration
 * 0052's backfill SQL is a verbatim copy, and `db:smoke` recomputes to check
 * the two haven't drifted.
 *
 * Every parameter is cast explicitly: bound params in a bare `sql` template
 * don't get the column's type mapping (see keyset.ts), and a uuid column
 * against a text param blows up at runtime. null falls through to the next
 * tier naturally via `coalesce`.
 */
/** One SQL fragment per evidence column; null = "no evidence" (falls through) */
interface CloseGroupKeyParts {
  closeOrderId: SQL;
  exchangeAccountId: SQL;
  settlementId: SQL;
  closeFillId: SQL;
  symbol: SQL;
  side: SQL;
  closedAtMs: SQL;
}

/**
 * The five tiers, once. Both public builders below render through this so a
 * tier can't be edited in one and forgotten in the other (that drift is the
 * one thing `db:smoke`'s 0052 check exists to catch — it recomputes with its
 * own verbatim copy, which stays verbatim on purpose: packages/db can't
 * import api).
 */
function tiers(p: CloseGroupKeyParts): SQL {
  return sql`coalesce(
    'o:' || ${p.closeOrderId},
    'x:' || ${p.exchangeAccountId} || ':' || (
      select f.exchange_order_id from hoko.fills f where f.id = ${p.closeFillId}
    ),
    's:' || ${p.settlementId},
    'f:' || ${p.closeFillId},
    'r:' || ${p.exchangeAccountId} || ':' || ${p.symbol} || ':'
      || ${p.side} || ':' || ${p.closedAtMs}
  )`;
}

export function closeGroupKeySql(v: {
  closeOrderId: string | null;
  exchangeAccountId: string;
  settlementId: string | null;
  closeFillId: string | null;
  symbol: string;
  side: 'long' | 'short';
  /** Millisecond timestamp (matches closed_at's (3) precision) */
  closedAtMs: number;
}): SQL {
  return tiers({
    closeOrderId: sql`${v.closeOrderId}::uuid::text`,
    exchangeAccountId: sql`${v.exchangeAccountId}::uuid::text`,
    settlementId: sql`${v.settlementId}::uuid::text`,
    // Both the 'x:' subquery (uuid) and the 'f:' tier (text) read this one
    closeFillId: sql`${v.closeFillId}::uuid`,
    symbol: sql`${v.symbol}::text`,
    side: sql`${v.side}::text`,
    closedAtMs: sql`${Math.trunc(v.closedAtMs)}::bigint::text`,
  });
}

/**
 * The same key computed from the row's **own columns**, for UPDATEs that
 * change evidence after the fact: the settlement upgrade of a reconcile
 * write-off (adds `settlement_id`, tier 5 → 3) and the "unattributable"
 * repair (adds `close_order_id`, tier 2 → 1). Inside `UPDATE … SET` a column
 * reference still reads the OLD value, so the column being changed in the
 * same statement must be passed in `next`; everything else comes from the
 * row. Without this both paths left the stored key on its old tier — found
 * by `db:smoke:prod` on 2026-11-05 (5 rows, `x:` stored vs `o:` recomputed,
 * from the 10-28 attribution repairs).
 *
 * `undefined` = read the column, `null` = that evidence is gone.
 */
export function closeGroupKeyRefreshSql(
  next: { closeOrderId?: string | null; settlementId?: string | null } = {},
): SQL {
  const col = (name: string, override: string | null | undefined): SQL =>
    override === undefined
      ? sql.raw(`${name}::text`)
      : sql`${override}::uuid::text`;
  return tiers({
    closeOrderId: col('close_order_id', next.closeOrderId),
    exchangeAccountId: sql.raw('exchange_account_id::text'),
    settlementId: col('settlement_id', next.settlementId),
    closeFillId: sql.raw('close_fill_id'),
    symbol: sql.raw('symbol'),
    side: sql.raw('side'),
    closedAtMs: sql.raw('(extract(epoch from closed_at) * 1000)::bigint::text'),
  });
}
