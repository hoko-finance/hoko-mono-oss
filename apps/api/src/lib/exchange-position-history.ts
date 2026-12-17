import { schema } from '@hoko/db';
import type {
  PositionHistoryRecord,
  PrivateTradingClient,
} from '@hoko/exchange-adapters';
import { eq, sql } from 'drizzle-orm';
import { db } from './db';

const { exchangePositionHistory } = schema;

/**
 * Exchange-side position lifecycles (#1284): backfill into
 * `exchange_position_history`, the per-position funding source the review
 * page pairs local positions with (#1285).
 *
 * Same sync shape as funding-payments (capability gate, per-account
 * in-process throttle, failures only warn), with two differences:
 * - **Lookback**: until a pull succeeds in this process, the exchange's
 *   whole retention (OKX 3 months, Bitget 90 days — the adapter clamps);
 *   after that, back to the last **successful** pull (minus a margin), and
 *   at least a recent window. Not a fixed 7 days: the scheduled sync only
 *   visits accounts with something open, so an account whose last position
 *   closed on a TP/SL can go unvisited for weeks, and a fixed window would
 *   then skip that close. Both endpoints filter on update time, so starting
 *   at the last success catches long-lived positions that just closed. No
 *   cursor column: a restart re-pulls the retention once, a handful of
 *   requests per account, and that also heals any window missed while the
 *   process was down. A read that hit the adapter's page cap throws and
 *   leaves "last success" untouched, so the next round asks for the whole
 *   window again.
 * - **Upsert, not insert-ignore**: records change after they first appear
 *   (see the table comment).
 */

/**
 * Minimum lookback after a successful pull. Generous relative to the
 * throttle so a few failed rounds in a row (upstream outage) still leave no
 * gap.
 */
const RECENT_LOOKBACK_MS = 7 * 86_400_000;
/** Lookback until a pull succeeds: the adapters clamp to retention */
const FULL_LOOKBACK_MS = 90 * 86_400_000;
/**
 * Overlap with the last successful pull: covers clock skew between us and
 * the exchange's update stamps
 */
const SUCCESS_OVERLAP_MS = 60 * 60_000;

/**
 * Per-account throttle (in-process). Shorter than funding's hour: a closed
 * position's record carries its funding the moment it closes, and until it
 * is stored the review page falls back to bill sums or "funding unknown".
 */
export const POSITION_HISTORY_SYNC_MIN_INTERVAL_MS = 15 * 60_000;

/**
 * Read timeouts. A full retention pull can page up to the adapters' caps
 * (OKX 10 requests / 2s), so it gets far more than the sync path's usual
 * 8s; a recent pull is a page or two.
 */
const FULL_READ_TIMEOUT_MS = 90_000;
const RECENT_READ_TIMEOUT_MS = 20_000;

/** Rows per INSERT (≈25 params each, well under PG's 65535) */
const BATCH = 500;

/**
 * Per-account attempt time (success or failure) and the start time of the
 * last pull that succeeded, in this process
 */
const lastAttemptAt = new Map<string, number>();
const lastSuccessAt = new Map<string, number>();
/**
 * Bumped by every reset. A pull records its success only if the generation
 * it started under is still current: the rebind's reset runs inside its
 * transaction, which can only take the account row lock once an in-flight
 * pull has committed — and that pull's "record success" continuation then
 * races the reset in this process. Whichever runs second, the stale success
 * must not survive: reset after record deletes it; record after reset sees
 * the bump and skips.
 */
const syncGeneration = new Map<string, number>();

/** Current reset generation of an account (0 = never reset) */
export function positionHistorySyncGeneration(accountId: string): number {
  return syncGeneration.get(accountId) ?? 0;
}

/**
 * Forget an account's sync state (rebind to another environment / Key):
 * the table was just emptied, so the next pull must cover the whole
 * retention again rather than "since the last success" of the old Key.
 */
export function resetPositionHistorySync(accountId: string): void {
  lastAttemptAt.delete(accountId);
  lastSuccessAt.delete(accountId);
  syncGeneration.set(accountId, positionHistorySyncGeneration(accountId) + 1);
}

/**
 * This round's lookback start, or undefined to skip (pure, exported for unit
 * tests). Throttle semantics are funding's: the attempt time counts, so a
 * broken upstream isn't hit by every 10s poll.
 */
export function positionHistorySyncSince(
  attemptedAt: number | undefined,
  succeededAt: number | undefined,
  now: number,
): number | undefined {
  if (
    attemptedAt !== undefined &&
    now - attemptedAt < POSITION_HISTORY_SYNC_MIN_INTERVAL_MS
  ) {
    return undefined;
  }
  if (succeededAt === undefined) return now - FULL_LOOKBACK_MS;
  return Math.min(now - RECENT_LOOKBACK_MS, succeededAt - SUCCESS_OVERLAP_MS);
}

type AccountRow = typeof schema.exchangeAccounts.$inferSelect;

/** Adapter record → row (pure, exported for unit tests); null = skip */
export function positionHistoryRow(
  account: Pick<AccountRow, 'id' | 'userId' | 'exchange' | 'simulated'>,
  r: PositionHistoryRecord,
): typeof exchangePositionHistory.$inferInsert | null {
  const num = (v: string | undefined) =>
    v !== undefined && v !== '' && Number.isFinite(Number(v));
  if (
    !r.recordKey ||
    !Number.isFinite(r.openedAt) ||
    !Number.isFinite(r.updatedAt) ||
    !num(r.pnl) ||
    !num(r.fee) ||
    !num(r.funding)
  ) {
    return null;
  }
  return {
    userId: account.userId,
    exchangeAccountId: account.id,
    exchange: account.exchange,
    // Frozen at write time, same as funding_payments
    simulated: account.simulated,
    symbol: r.ref.symbol,
    recordKey: r.recordKey,
    side: r.side,
    marginMode: r.marginMode,
    closed: r.closed,
    openedAt: new Date(r.openedAt),
    exchangeUpdatedAt: new Date(r.updatedAt),
    openQuantity: num(r.openQuantity) ? r.openQuantity : null,
    closedQuantity: num(r.closedQuantity) ? r.closedQuantity : null,
    openAvgPrice: num(r.openAvgPrice) ? r.openAvgPrice : null,
    closeAvgPrice: num(r.closeAvgPrice) ? r.closeAvgPrice : null,
    // Signed raw values; never abs
    pnl: r.pnl,
    fee: r.fee,
    funding: r.funding,
    liquidationPenalty: num(r.liquidationPenalty) ? r.liquidationPenalty : null,
    netPnl: num(r.netPnl) ? r.netPnl : null,
    currency: r.currency,
  };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Upsert rows. The exchange's update time decides: an older reading never
 * overwrites a newer one; an **equal** one does, so a fixed adapter mapping
 * corrects already-stored rows on the next sync (#1280's zeros could never
 * be corrected under insert-ignore).
 */
export async function upsertPositionHistory(
  rows: (typeof exchangePositionHistory.$inferInsert)[],
  conn: Tx | typeof db = db,
): Promise<void> {
  const t = exchangePositionHistory;
  const excluded = (col: string) => sql.raw(`excluded.${col}`);
  for (let i = 0; i < rows.length; i += BATCH) {
    await conn
      .insert(t)
      .values(rows.slice(i, i + BATCH))
      .onConflictDoUpdate({
        target: [t.exchangeAccountId, t.recordKey],
        set: {
          closed: excluded('closed'),
          exchangeUpdatedAt: excluded('exchange_updated_at'),
          openQuantity: excluded('open_quantity'),
          closedQuantity: excluded('closed_quantity'),
          openAvgPrice: excluded('open_avg_price'),
          closeAvgPrice: excluded('close_avg_price'),
          pnl: excluded('pnl'),
          fee: excluded('fee'),
          funding: excluded('funding'),
          liquidationPenalty: excluded('liquidation_penalty'),
          netPnl: excluded('net_pnl'),
          currency: excluded('currency'),
          updatedAt: sql`now()`,
        },
        setWhere: sql`excluded.exchange_updated_at >= ${t.exchangeUpdatedAt}`,
      });
  }
}

/**
 * Store a batch read with `account`'s credentials — **unless the account
 * was rebound meanwhile**. The pull runs unawaited for up to a minute and a
 * half; a rebind in that window empties the table (clearExchangeOrderData)
 * and then this batch, read with the old Key / environment, would land
 * under the new one. The row is read `for share` in the same transaction as
 * the write: a rebind's update of the row waits for us, or we wait for it
 * and then see the new ciphertext and drop the batch.
 *
 * @returns false when the batch was dropped
 */
export async function storePositionHistoryIfUnchanged(
  account: Pick<AccountRow, 'id' | 'simulated' | 'credentialsCiphertext'>,
  rows: (typeof exchangePositionHistory.$inferInsert)[],
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [now] = await tx
      .select({
        simulated: schema.exchangeAccounts.simulated,
        credentialsCiphertext: schema.exchangeAccounts.credentialsCiphertext,
      })
      .from(schema.exchangeAccounts)
      .where(eq(schema.exchangeAccounts.id, account.id))
      .for('share');
    if (
      !now ||
      now.simulated !== account.simulated ||
      now.credentialsCiphertext !== account.credentialsCiphertext
    ) {
      return false;
    }
    if (rows.length > 0) await upsertPositionHistory(rows, tx);
    return true;
  });
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Timeout that also **stops the pull**. `withTimeout` (option-order) only
 * races a rejection: the adapter would keep paging — up to a hundred
 * requests on a full-retention read — with the result discarded, burning
 * the account's rate-limit budget for nothing. The adapters check the
 * signal before every page.
 */
export async function withAbortTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  ms: number,
): Promise<T> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Reject first: abort listeners run synchronously inside abort(), and
      // the caller should see "timeout", not the adapter's AbortError
      reject(new Error(`timeout after ${ms}ms`));
      ctl.abort();
    }, ms);
  });
  try {
    return await Promise.race([run(ctl.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch one round and store it. **Never throws** — the caller (perp-activity's
 * doSync) doesn't change the sync result because of it.
 */
export async function syncExchangePositionHistory(
  account: AccountRow,
  client: PrivateTradingClient,
): Promise<void> {
  // Capability gate: not implemented = no such endpoint; skip silently
  // (relying on catch would warn every round for those accounts)
  if (!client.getPositionHistory) return;
  const now = Date.now();
  const succeededAt = lastSuccessAt.get(account.id);
  const since = positionHistorySyncSince(
    lastAttemptAt.get(account.id),
    succeededAt,
    now,
  );
  if (since === undefined) return;
  lastAttemptAt.set(account.id, now);
  const generation = positionHistorySyncGeneration(account.id);
  try {
    const read = client.getPositionHistory.bind(client);
    const records = await withAbortTimeout(
      (signal) => read({ since, signal }),
      succeededAt === undefined ? FULL_READ_TIMEOUT_MS : RECENT_READ_TIMEOUT_MS,
    );
    const rows = records.flatMap((r) => {
      const row = positionHistoryRow(account, r);
      if (!row) {
        console.warn(
          `[position-history] malformed record skipped account=${account.id} symbol=${r.ref.symbol}`,
        );
        return [];
      }
      return [row];
    });
    if (!(await storePositionHistoryIfUnchanged(account, rows))) {
      console.warn(
        `[position-history] account rebound during pull, batch dropped account=${account.id}`,
      );
      return;
    }
    // Only a read that came back whole moves the window forward: the
    // adapters throw on a page cap, landing in the catch below. And only
    // under the generation it started in: a rebind that reset the account
    // while this batch was committing must not inherit the old Key's window
    // (see syncGeneration)
    if (positionHistorySyncGeneration(account.id) !== generation) {
      console.warn(
        `[position-history] account reset during pull, success not recorded account=${account.id}`,
      );
      return;
    }
    lastSuccessAt.set(account.id, now);
  } catch (e) {
    console.warn(
      `[position-history] sync failed account=${account.id}: ${errMsg(e)}`,
    );
  }
}
