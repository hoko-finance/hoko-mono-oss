import { schema } from '@hoko/db';
import type { PrivateTradingClient } from '@hoko/exchange-adapters';
import type { ExchangeId } from '@hoko/schemas';
import { and, desc, eq, lt, or, type SQL } from 'drizzle-orm';
import { db } from './db';
import {
  decodeCursor,
  encodeCursor,
  pageSize,
  type TimeRange,
  timeRange,
} from './keyset';
import { withTimeout } from './option-order';

const { optionSettlements } = schema;

/**
 * Settlement records for option expiry delivery/exercise: backfill from the
 * exchange + local reads (TODO "到期交割结算入账" (book settlements at
 * expiry)).
 *
 * Why a separate record table rather than deriving from orders/positions: at
 * expiry the exchange cancels all resting orders and positions are delivered
 * at the settlement price, while all three local flows only "close out" —
 * the actual PnL of the delivery is recorded nowhere on our side (see the
 * option_settlements table comment). Data follows the **exchange settlement
 * records**, with no local derivation.
 *
 * Sync design (unlike fills' incremental cursor, deliberately no cursor
 * column):
 * - **Fixed 7-day window backfill + converge via unique-key dedupe**.
 *   Settlement happens once a day (08:00 UTC) and the upstream retention
 *   window is only 7 days (OKX bills); the duplicate rows a cursor would save
 *   can be counted on one hand, yet it would cost an extra account-state
 *   column and advancing logic. Overlap is dropped in place by
 *   UNIQUE(exchange_account_id, exchange_record_id) + onConflictDoNothing
 *   (same as fills).
 * - **Per-account in-process throttle to at most once an hour**: syncs
 *   triggered by panel polling run every 10s, and pulling settlement records
 *   that often is pointless. An in-process Map is enough (the single-instance
 *   assumption is documented in this repo, see
 *   api-single-instance-assumptions); with multiple instances each just pulls
 *   once, and the unique key backs it up.
 * - **Failures only warn and don't affect the success verdict of this
 *   round's order/position sync**: settlement is historical booking; if it
 *   can't be pulled, try next hour — it shouldn't drag the panel's main path
 *   into "sync failed".
 */

/**
 * Backfill window = OKX bill retention window (7 days); Deribit has no such
 * limit, so the same window is used
 */
const SETTLEMENT_LOOKBACK_MS = 7 * 86_400_000;

/**
 * Per-account fetch throttle (in-process): settlement only happens daily at
 * 08:00 UTC, so pulling often is pointless
 */
export const SETTLEMENT_SYNC_MIN_INTERVAL_MS = 60 * 60_000;

/**
 * Exchange read timeout, same tier as the other reads in the sync flow (see
 * option-activity)
 */
const READ_TIMEOUT_MS = 8_000;

/**
 * Whether this account should pull settlement records this round (pure
 * function, exported for unit tests). `lastAttemptAt` records the **attempt**
 * time (success or failure): failures also hold off an hour — when upstream is
 * broken, a sync running every 10s shouldn't keep hitting the wall for it;
 * it retries naturally after an hour.
 */
export function shouldSyncOptionSettlements(
  attemptedAt: number | undefined,
  now: number,
): boolean {
  return (
    attemptedAt === undefined ||
    now - attemptedAt >= SETTLEMENT_SYNC_MIN_INTERVAL_MS
  );
}

/**
 * Last attempt time per account (in-process; recorded on success or failure,
 * see shouldSyncOptionSettlements for why)
 */
const lastAttemptAt = new Map<string, number>();

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type AccountRow = typeof schema.exchangeAccounts.$inferSelect;

/**
 * Pull one round of settlement records and persist. **Never throws** — any
 * failure only warns; the caller (option-activity's doSync) doesn't change
 * its sync result based on it.
 *
 * Ordering doesn't depend on the position snapshot (the pitfall named at
 * TODO:159): the snapshot is delete-then-insert, so rows of expired contracts
 * simply vanish after the rebuild — this backfills independently by time
 * window, regardless of what's left in the snapshot.
 *
 * simulated freezes the account's **current** value (the environment at
 * booking time): same as orders.simulated, a rebind flipping the account
 * environment must not retroactively rewrite history (see table comment).
 */
export async function syncOptionSettlements(
  account: AccountRow,
  client: PrivateTradingClient,
): Promise<void> {
  // capability-gated: not implemented = the exchange has no options business
  // (e.g. Bitget), skip silently
  if (!client.getOptionSettlements) return;
  const now = Date.now();
  if (!shouldSyncOptionSettlements(lastAttemptAt.get(account.id), now)) return;
  lastAttemptAt.set(account.id, now);
  try {
    const records = await withTimeout(
      client.getOptionSettlements({ since: now - SETTLEMENT_LOOKBACK_MS }),
      READ_TIMEOUT_MS,
    );
    if (records.length === 0) return;
    const rows = records.flatMap((r) => {
      // Adapters already validate on their own; one more minimal completeness
      // guard here — skip dirty rows with a warn, never let one bad record
      // sink the whole batch insert
      if (!r.exchangeRecordId || !r.pnl || !Number.isFinite(r.ts)) {
        console.warn(
          `[option-settlements] malformed record skipped account=${account.id} symbol=${r.symbol}`,
        );
        return [];
      }
      return [
        {
          userId: account.userId,
          exchangeAccountId: account.id,
          exchange: account.exchange,
          simulated: account.simulated,
          symbol: r.symbol,
          side: r.side ?? null,
          quantity: r.quantity ?? null,
          settlementPrice: r.settlementPrice ?? null,
          indexPrice: r.indexPrice ?? null,
          pnl: r.pnl,
          pnlCurrency: r.pnlCurrency,
          exchangeRecordId: r.exchangeRecordId,
          // Cursor precision contract (see the encodeCursor comment): persisted
          // from exchange ms timestamps, naturally whole ms; must not switch to
          // writing now()
          settledAt: new Date(r.ts),
          raw: r.raw ?? null,
        },
      ];
    });
    if (rows.length === 0) return;
    // Idempotent: the window always overlaps the previous round; hitting the
    // unique key means "already have this one" (same as fills)
    await db.insert(optionSettlements).values(rows).onConflictDoNothing();
  } catch (e) {
    // Failure doesn't change the throttle time (already recorded at the
    // start): retries naturally after an hour
    console.warn(
      `[option-settlements] sync failed account=${account.id}: ${errMsg(e)}`,
    );
  }
}

// ---------- Local reads (data source for the panel endpoint) ----------

/** One "已交割" (Settled) panel row (historical record, read-only display) */
export interface OptionSettlementView {
  exchange: ExchangeId;
  /**
   * Account row (`exchange_accounts.id`). Read by the agent API (#2183),
   * which names every record's account; the panel's route drops it so its
   * response shape stays as it was
   */
  accountId: string;
  symbol: string;
  side?: 'long' | 'short';
  /**
   * Quantity in base units; absent when the exchange record gives no
   * multiplier/quantity
   */
  quantity?: string;
  settlementPrice?: string;
  /** Settlement PnL (signed, the exchange's booked raw value) */
  pnl: string;
  pnlCurrency: string;
  /**
   * Environment flag frozen at booking time (per row, not the account's
   * current value)
   */
  simulated: boolean;
  settledTs: number;
}

export interface OptionSettlementListResult {
  settlements: OptionSettlementView[];
  /** Absent = last page reached (not "an error occurred") */
  nextCursor?: string;
}

/**
 * keyset predicate: rows after the cursor in `(settled_at DESC, id DESC)`
 * order. Same shape as perp-activity's keysetAfter, but settled_at is a NOT
 * NULL column with no NULLS LAST segment — a cursor with null ts (which this
 * table can't produce) is treated as no cursor. Likewise uses drizzle
 * operators rather than a raw sql template (column type mapping, see the
 * perp-activity comment).
 */
function settledKeysetAfter(cursor: { ts: Date; id: string }): SQL {
  return or(
    lt(optionSettlements.settledAt, cursor.ts),
    and(
      eq(optionSettlements.settledAt, cursor.ts),
      lt(optionSettlements.id, cursor.id),
    ),
  ) as SQL;
}

/**
 * Settled list: reads local option_settlements (cursor pagination, written
 * like perp-activity). Historical definition same as perp order history:
 * **not cleared just because no account is currently bound** — history
 * should stay visible after unbinding; the environment badge uses the
 * simulated frozen on the row, without joining the account table.
 */
export async function listLocalOptionSettlements(
  userId: string,
  opts: {
    limit?: number;
    cursor?: string;
    /** Absent = every exchange (the agent API's filter, #2183) */
    exchange?: ExchangeId;
  } & TimeRange = {},
): Promise<OptionSettlementListResult> {
  const limit = pageSize(opts.limit);
  const cursor = decodeCursor(opts.cursor);
  const rows = await db
    .select()
    .from(optionSettlements)
    .where(
      and(
        eq(optionSettlements.userId, userId),
        ...(opts.exchange
          ? [eq(optionSettlements.exchange, opts.exchange)]
          : []),
        ...timeRange(optionSettlements.settledAt, opts),
        ...(cursor?.ts
          ? [settledKeysetAfter({ ts: cursor.ts, id: cursor.id })]
          : []),
      ),
    )
    // Fetch one extra row to tell whether there's a next page (same as
    // perp-activity: cheaper than count(*) and doesn't lie)
    .orderBy(desc(optionSettlements.settledAt), desc(optionSettlements.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    settlements: page.map((r) => ({
      exchange: r.exchange as ExchangeId,
      accountId: r.exchangeAccountId,
      symbol: r.symbol,
      ...(r.side ? { side: r.side } : {}),
      ...(r.quantity ? { quantity: r.quantity } : {}),
      ...(r.settlementPrice ? { settlementPrice: r.settlementPrice } : {}),
      pnl: r.pnl,
      pnlCurrency: r.pnlCurrency,
      simulated: r.simulated,
      settledTs: r.settledAt.getTime(),
    })),
    ...(rows.length > limit && last
      ? { nextCursor: encodeCursor(last.settledAt, last.id) }
      : {}),
  };
}
