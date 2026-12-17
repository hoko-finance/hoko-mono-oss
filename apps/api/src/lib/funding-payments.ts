import { schema } from '@hoko/db';
import type { PrivateTradingClient } from '@hoko/exchange-adapters';
import { ExchangeUnavailableError } from '@hoko/exchange-adapters';
import type { ExchangeId } from '@hoko/schemas';
import { and, desc, eq } from 'drizzle-orm';
import { db } from './db';
import {
  decodeCursor,
  encodeCursor,
  keysetAfter,
  pageSize,
  type TimeRange,
  timeRange,
} from './keyset';
import { withTimeout } from './option-order';

const { fundingPayments } = schema;

/**
 * Perp funding fee entries: exchange-side backfill into funding_payments.
 *
 * ## What reads them
 * The review (#1285) attributes funding **per position**: first from the
 * exchange's own per-position record (exchange-position-history.ts), and
 * only when none pairs, from these entries summed over the holding window —
 * and only if no other position on the same account and symbol overlapped
 * it, because a bill carries no position side (rules in position-funding.ts).
 * Before #1285 these only fed an account-level total shown beside the PnL.
 *
 * ## Sync design (isomorphic to option-settlements item by item, for the
 * same reasons)
 * - **Fixed 7-day backfill window + unique-key dedup convergence**, no cursor
 *   column. Funding settles three times a day (every 8h), the upstream bill
 *   retention window is only 7 days anyway, and the duplicate rows a cursor
 *   would save can be counted on one hand, at the cost of an extra account
 *   state column and advancement logic.
 * - **Per-account in-process throttle to at most once an hour**: the panel
 *   polls every 10s, and pulling bills that often is pointless.
 * - **Failures only warn, never throw**: funding is historical bookkeeping;
 *   if it can't be fetched, try again next hour; it shouldn't drag the
 *   panel's main path into "sync failed".
 */

/**
 * Backfill window = upstream bill retention window (OKX 7 days; Bitget's is
 * longer, the same window works)
 */
const FUNDING_LOOKBACK_MS = 7 * 86_400_000;

/**
 * Per-account fetch throttle (in-process): settlement happens every 8 hours;
 * fetching more often is pointless
 */
export const FUNDING_SYNC_MIN_INTERVAL_MS = 60 * 60_000;

/** Exchange read timeout, same tier as the sync path's other reads */
const READ_TIMEOUT_MS = 8_000;

/**
 * Whether this account should fetch funding entries this round (pure
 * function, exported for unit tests).
 * `lastAttemptAt` records the **attempt** time (success or failure): when
 * upstream is broken, the 10s sync shouldn't keep hitting the wall for it;
 * it retries naturally an hour later. Same definition as
 * shouldSyncOptionSettlements.
 */
export function shouldSyncFundingPayments(
  attemptedAt: number | undefined,
  now: number,
): boolean {
  return (
    attemptedAt === undefined ||
    now - attemptedAt >= FUNDING_SYNC_MIN_INTERVAL_MS
  );
}

/**
 * Latest attempt time per account (in-process; recorded on success or
 * failure, reason in shouldSyncFundingPayments)
 */
const lastAttemptAt = new Map<string, number>();

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type AccountRow = typeof schema.exchangeAccounts.$inferSelect;

/**
 * How far behind a read the ledger is trusted to be complete: a settlement
 * is booked a little after its stamp, so a read at `now` vouches only for
 * settlements up to a few minutes before it
 */
export const FUNDING_BOOKING_LAG_MS = 5 * 60_000;

/**
 * New coverage after a **complete** read of `[since, readAt]` (pure,
 * exported for unit tests). Extends the old span when the read reaches back
 * into it; otherwise there may be a hole between the old `to` and `since`
 * (account unvisited for longer than the lookback), so coverage restarts at
 * `since`.
 */
export function nextFundingCoverage(
  old: { from: number | null; to: number | null },
  since: number,
  readAt: number,
): { from: number; to: number } {
  const to = readAt - FUNDING_BOOKING_LAG_MS;
  const contiguous = old.to !== null && old.from !== null && old.to >= since;
  return { from: contiguous ? (old.from as number) : since, to };
}

/**
 * A strict read the adapter refused to pass off as whole: cut short at its
 * page cap (`*_truncated`), or a funding row it couldn't map
 * (`funding_unmappable`). Either way the rows are still worth storing via a
 * lenient re-read; only the coverage claim is off the table.
 */
export function isIncompleteRead(e: unknown): boolean {
  if (!(e instanceof ExchangeUnavailableError)) return false;
  const code = e.raw?.code ?? '';
  return code.endsWith('_truncated') || code === 'funding_unmappable';
}

/**
 * Fetch one round of funding entries and store them. **Never throws** — any
 * failure only warns, and the caller (perp-activity's doSync) doesn't change
 * the sync result because of it.
 *
 * simulated freezes the account's **current** value (the environment at
 * booking time): same as orders.simulated, a rebind flipping the account
 * environment must not retroactively rewrite history.
 */
export async function syncFundingPayments(
  account: AccountRow,
  client: PrivateTradingClient,
): Promise<void> {
  // capability-gated: not implemented = the exchange's funding history isn't
  // integrated yet; skip silently.
  // How this differs from a "try/catch fallback": see option-activity's
  // OPTION_FILLS_EXCHANGES — relying on catch would log a warn for every such
  // account every round, drowning real failures
  if (!client.getFundingHistory) return;
  const now = Date.now();
  if (!shouldSyncFundingPayments(lastAttemptAt.get(account.id), now)) return;
  lastAttemptAt.set(account.id, now);
  const since = now - FUNDING_LOOKBACK_MS;
  try {
    // Strict first: only a whole read may extend the coverage the review
    // trusts. A capped one is re-read leniently so the rows still land —
    // the ledger is useful even where coverage can't be claimed
    let incomplete: string | undefined;
    let records: Awaited<ReturnType<typeof client.getFundingHistory>>;
    try {
      records = await withTimeout(
        client.getFundingHistory({ since, type: 'perp', strict: true }),
        READ_TIMEOUT_MS,
      );
    } catch (e) {
      if (!isIncompleteRead(e)) throw e;
      incomplete = errMsg(e);
      records = await withTimeout(
        client.getFundingHistory({ since, type: 'perp' }),
        READ_TIMEOUT_MS,
      );
    }
    const { skipped } = await storeFundingRows(account, records);
    // Coverage is a claim that every bill in [since, now] is in the ledger:
    // a row this layer skipped as malformed breaks it just as a short read
    // does. Say so: with no coverage every position on the account falls
    // to "funding unknown" each round, and nothing else would point here
    if (skipped > 0) {
      incomplete = `${skipped} malformed row(s) skipped`;
    }
    if (incomplete === undefined) {
      await extendFundingCoverage(account, since, now);
    } else {
      console.warn(
        `[funding] read not whole, coverage not extended account=${account.id}: ${incomplete}`,
      );
    }
  } catch (e) {
    // Failure doesn't change the throttle time (already recorded at the
    // start): retries naturally an hour later
    console.warn(`[funding] sync failed account=${account.id}: ${errMsg(e)}`);
  }
}

/**
 * Record that `[since, readAt]` was read whole. Guarded on the credentials
 * still being the ones the read used: a rebind in between clears the ledger
 * and its coverage, and must not get the old Key's coverage back.
 */
async function extendFundingCoverage(
  account: AccountRow,
  since: number,
  readAt: number,
): Promise<void> {
  const a = schema.exchangeAccounts;
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        from: a.fundingCoveredFrom,
        to: a.fundingCoveredTo,
        cipher: a.credentialsCiphertext,
        simulated: a.simulated,
      })
      .from(a)
      .where(eq(a.id, account.id))
      .for('update');
    if (
      !row ||
      row.cipher !== account.credentialsCiphertext ||
      row.simulated !== account.simulated
    ) {
      return;
    }
    const next = nextFundingCoverage(
      { from: row.from?.getTime() ?? null, to: row.to?.getTime() ?? null },
      since,
      readAt,
    );
    await tx
      .update(a)
      .set({
        fundingCoveredFrom: new Date(next.from),
        fundingCoveredTo: new Date(next.to),
      })
      .where(eq(a.id, account.id));
  });
}

type FundingRecords = Awaited<
  ReturnType<NonNullable<PrivateTradingClient['getFundingHistory']>>
>;

/**
 * Records → rows, counting what was dropped (pure, exported for unit tests).
 * The count matters: the caller refuses to claim ledger coverage over a read
 * with a hole in it.
 */
export function fundingRows(
  account: Pick<AccountRow, 'id' | 'userId' | 'exchange' | 'simulated'>,
  records: FundingRecords,
): { rows: (typeof fundingPayments.$inferInsert)[]; skipped: number } {
  let skipped = 0;
  const rows = records.flatMap((r) => {
    // Adapters already validate on their own; this adds a minimal
    // integrity layer — dirty rows are skipped with a warn, never letting
    // one bad record take down the whole batch insert
    // Currency is **not** part of this check: when upstream gives no
    // currency, the amount is still known, and once stored it enters the
    // "未折算美元" (not converted to USD) count the user can see; skipping
    // it here would look like "no funding at all", indistinguishable from
    // never having paid any (Bitget's coin field may be an empty string)
    if (
      !r.recordId ||
      !r.amount ||
      !Number.isFinite(Number(r.amount)) ||
      !Number.isFinite(r.ts)
    ) {
      console.warn(
        `[funding] malformed record skipped account=${account.id} symbol=${r.ref.symbol}`,
      );
      skipped += 1;
      return [];
    }
    return [
      {
        userId: account.userId,
        exchangeAccountId: account.id,
        exchange: account.exchange,
        simulated: account.simulated,
        symbol: r.ref.symbol,
        // Store the signed raw value: negative = we pay, positive = we
        // receive. Never abs
        amount: r.amount,
        currency: r.currency,
        exchangeRecordId: r.recordId,
        // Cursor precision contract (same as fills/option_settlements):
        // store the exchange millisecond timestamp; never write now()
        // instead
        settledAt: new Date(r.ts),
      },
    ];
  });
  return { rows, skipped };
}

/** @returns how many records were skipped as malformed */
async function storeFundingRows(
  account: AccountRow,
  records: FundingRecords,
): Promise<{ skipped: number }> {
  const { rows, skipped } = fundingRows(account, records);
  if (rows.length > 0) {
    // Idempotent: the window always overlaps the previous round; hitting the
    // unique key means "already have this one"
    await db.insert(fundingPayments).values(rows).onConflictDoNothing();
  }
  return { skipped };
}

// ---------- Local reads (the agent API's `/funding-payments`, #2183) ----------

/** One stored funding settlement, as the exchange booked it */
export interface FundingPaymentView {
  id: string;
  accountId: string;
  exchange: ExchangeId;
  symbol: string;
  /** Signed as booked: negative = paid, positive = received */
  amount: string;
  /** Empty string when the exchange didn't say (see the column comment) */
  currency: string;
  simulated: boolean;
  settledTs: number;
}

/**
 * The user's funding ledger, newest first (keyset on `(settled_at, id)`,
 * the `funding_payments_user_settled_idx` order). Read-only; the review
 * reads the same rows per position (position-funding.ts), this lists them
 * raw so an assistant can reconcile.
 *
 * Spans **all** accounts, unbound included: history stays visible after
 * unbinding, same as order history. Coverage gaps (an account unvisited for
 * longer than the 7-day upstream window) are missing rows here, not zeros —
 * the review says so per position via `fundingIncluded`.
 */
export async function listFundingPayments(
  userId: string,
  opts: {
    limit?: number;
    cursor?: string;
    exchange?: ExchangeId;
    symbol?: string;
  } & TimeRange = {},
): Promise<{ payments: FundingPaymentView[]; nextCursor?: string }> {
  const limit = pageSize(opts.limit);
  const cursor = decodeCursor(opts.cursor);
  const rows = await db
    .select()
    .from(fundingPayments)
    .where(
      and(
        eq(fundingPayments.userId, userId),
        ...(opts.exchange ? [eq(fundingPayments.exchange, opts.exchange)] : []),
        ...(opts.symbol ? [eq(fundingPayments.symbol, opts.symbol)] : []),
        ...timeRange(fundingPayments.settledAt, opts),
        ...(cursor
          ? [keysetAfter(fundingPayments.settledAt, fundingPayments.id, cursor)]
          : []),
      ),
    )
    .orderBy(desc(fundingPayments.settledAt), desc(fundingPayments.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    payments: page.map((r) => ({
      id: r.id,
      accountId: r.exchangeAccountId,
      exchange: r.exchange,
      symbol: r.symbol,
      amount: r.amount,
      currency: r.currency,
      simulated: r.simulated,
      settledTs: r.settledAt.getTime(),
    })),
    ...(rows.length > limit && last
      ? { nextCursor: encodeCursor(last.settledAt, last.id) }
      : {}),
  };
}
