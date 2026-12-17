import { schema } from '@hoko/db';
import { and, eq, ne } from 'drizzle-orm';
import { fetchAccountEquity } from '../routes/exchange-accounts';
import { db } from './db';
import { withLock } from './lock';
import { runPool } from './option-activity';
import { utcDay } from './utc-day';

const { equitySnapshots, exchangeAccounts } = schema;
type EquitySnapshotAccount = schema.EquitySnapshotAccount;

/**
 * Daily equity snapshot: the baseline for the equity curve and "今日盈亏"
 * (Today's PnL).
 *
 * ## Why it runs in the api process rather than an external scheduled task
 * The plan originally gave it to an external scheduled-task platform. On
 * implementation it moved to api: capturing equity requires **decrypting the
 * API Key** (envelope encryption; KMS decrypt permission is granted only to
 * the api/engine runtime roles), and the external scheduled task's process
 * has neither `lib/crypto.ts` nor that KMS grant. Extending decryption to a
 * third process just to swap schedulers is wildly out of proportion in risk
 * vs. benefit.
 * The scheduling shape matches `expiry-reminder` (in-process timer + Redis
 * leader election), on par with an external cron in reliability.
 *
 * ## One row a day, converged by a unique constraint
 * The timer runs a round every hour; writes go through the `(user_id, day)`
 * unique constraint + `onConflictDoNothing` — **the first fully successful
 * round of the day is the daily cut**, and every round after is a no-op. A
 * process restart around 00:00 doesn't matter: there's a retry every hour, so
 * the day's row still gets filled in.
 *
 * **A round where any account fails to fetch doesn't write**: a partial,
 * too-low net value, once stored, is locked by the unique constraint for the
 * whole day (denominator too low → leverage overestimated all day, wrong
 * today's-PnL baseline), and a total failure would write a row of 0. Better
 * the day's baseline shows up a few hours late than have a wrong number
 * vouch for the whole day.
 *
 * ## Live only
 * Both the equity curve and the total-leverage denominator count only live
 * accounts (same criterion as portfolioRisk rule 2 and PR #38's "stats count
 * live only"): demo trading test funds would inflate the denominator by
 * orders of magnitude, and jump as demo accounts are bound/unbound.
 */

/**
 * Scan cadence. The daily cut only needs one success a day; one round an
 * hour is enough and gives plenty of retry chances
 */
const SCAN_INTERVAL_MS = 60 * 60_000;

/**
 * Concurrency for per-account equity capture (same as the two sync
 * pipelines' scheduled scans)
 */
const CAPTURE_CONCURRENCY = 6;

const SCHEDULER_LOCK_KEY = 'lock:equity-snapshot:scheduler';
const SCHEDULER_LOCK_TTL_MS = SCAN_INTERVAL_MS * 2;

let timer: ReturnType<typeof setInterval> | null = null;

/**
 * A user's equity for the day (sum over successful accounts + per-account
 * breakdown + failed account count)
 */
export async function captureUserEquity(userId: string): Promise<{
  equityUsd: number;
  accounts: EquitySnapshotAccount[];
  incompleteAccounts: number;
} | null> {
  const rows = await db.query.exchangeAccounts.findMany({
    where: and(
      eq(exchangeAccounts.userId, userId),
      ne(exchangeAccounts.status, 'unbound'),
      // Live only (see the file header). invalid accounts are still counted:
      // a dead Key means "can't fetch", not "doesn't exist"; dropping it from
      // the denominator would silently knock a chunk off the equity curve —
      // it goes through the incompleteAccounts counting path below, voiding
      // this round honestly
      eq(exchangeAccounts.simulated, false),
    ),
  });
  if (rows.length === 0) return null;

  let equityUsd = 0;
  let incompleteAccounts = 0;
  const accounts: EquitySnapshotAccount[] = [];
  await runPool(rows, CAPTURE_CONCURRENCY, async (row) => {
    const r = await fetchAccountEquity(row).catch(() => undefined);
    // Failed accounts are **not added to the total but are counted**:
    // silently omitting an account would make the equity curve drop out of
    // nowhere one day, which looks exactly as if the user really lost that
    // much
    if (!r || r.equityUsd === undefined) {
      incompleteAccounts += 1;
      return;
    }
    const n = Number(r.equityUsd);
    if (!Number.isFinite(n)) {
      incompleteAccounts += 1;
      return;
    }
    equityUsd += n;
    // Per-account breakdown (#230): today's PnL subtracts per account; the
    // currency list is for querying transfers per currency
    accounts.push({
      accountId: row.id,
      equityUsd: n.toFixed(2),
      currencies: (r.balances ?? []).map((b) => b.currency),
    });
  });
  return { equityUsd, accounts, incompleteAccounts };
}

/**
 * Write the day's snapshot. If the day's row exists, skip in place
 * (`onConflictDoNothing`) — the daily cut is the moment of the **first fully
 * successful** capture of the day; later rounds must not overwrite it with an
 * intraday value.
 *
 * Any account failing to fetch means the whole round doesn't write (see the
 * file header): the unique constraint locks the first row for the whole day,
 * and an incomplete baseline is far worse than one that's a few hours late.
 */
export async function writeDailySnapshot(
  userId: string,
  day: string,
): Promise<boolean> {
  const captured = await captureUserEquity(userId);
  if (!captured) return false;
  if (captured.incompleteAccounts > 0) return false;
  const inserted = await db
    .insert(equitySnapshots)
    .values({
      userId,
      day,
      equityUsd: captured.equityUsd.toFixed(2),
      accounts: captured.accounts,
      // Net deposits are now read live at query time (lib/today-pnl.ts); this
      // column is no longer written; **left null rather than 0** — 0 would be
      // read as "there really were no deposits/withdrawals that day"
      netDepositUsd: null,
      incompleteAccounts: String(captured.incompleteAccounts),
    })
    .onConflictDoNothing()
    .returning({ id: equitySnapshots.id });
  return inserted.length > 0;
}

/**
 * One daily-cut round: add a row for every user who "has no snapshot yet
 * today"
 */
async function runPass(): Promise<void> {
  const day = utcDay();
  const users = await db
    .selectDistinct({ userId: exchangeAccounts.userId })
    .from(exchangeAccounts)
    .where(
      and(
        ne(exchangeAccounts.status, 'unbound'),
        // Same account definition as captureUserEquity: a user with only demo
        // accounts bound has no baseline to write
        eq(exchangeAccounts.simulated, false),
      ),
    );

  let written = 0;
  await runPool(users, CAPTURE_CONCURRENCY, async (u) => {
    const existing = await db.query.equitySnapshots.findFirst({
      where: and(
        eq(equitySnapshots.userId, u.userId),
        eq(equitySnapshots.day, day),
      ),
    });
    // Checking before writing only saves a round of exchange requests; real
    // idempotency comes from the unique constraint (see writeDailySnapshot)
    if (existing) return;
    const ok = await writeDailySnapshot(u.userId, day).catch((e) => {
      console.warn(
        `[equity-snapshot] capture failed user=${u.userId}: ${e instanceof Error ? e.message : e}`,
      );
      return false;
    });
    if (ok) written += 1;
  });
  if (written > 0) {
    console.log(`[equity-snapshot] wrote ${written} snapshot(s) for ${day}`);
  }
}

export function startEquitySnapshotScheduler(): void {
  timer = setInterval(() => {
    void withLock(SCHEDULER_LOCK_KEY, SCHEDULER_LOCK_TTL_MS, runPass).catch(
      (e) => {
        console.warn(
          `[equity-snapshot] pass failed: ${e instanceof Error ? e.message : e}`,
        );
      },
    );
  }, SCAN_INTERVAL_MS);
  console.log(
    `[equity-snapshot] scheduler started interval=${SCAN_INTERVAL_MS}ms`,
  );
}

export function stopEquitySnapshotScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
