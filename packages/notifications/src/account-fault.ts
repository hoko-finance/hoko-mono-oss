import { type Db, schema } from '@hoko/db';
import { LIVE_LEG_STATUSES } from '@hoko/tpsl-domain';
import { and, eq, gte, inArray, isNull, ne, sql } from 'drizzle-orm';
import { emitNotification } from './emit';
import { accountLine, bodyLines } from './format';
import { nt } from './i18n';

const { exchangeAccounts, conditionalOrders } = schema;

/**
 * Account auth-fault episodes: backoff + notify the user to act (Issue #416).
 *
 * Background: a key rejected by the exchange (`invalid_key`) or an egress IP
 * missing from the allowlist (`ip_rejected`) won't heal on its own. The
 * scheduled sync used to hit the exchange every 60s for such accounts anyway
 * (one account in production kept at it for over two weeks), yet the user
 * was never told — invisible unless they opened the panel, and engine uses
 * the same key and the same egress IPs, so with a broken key platform-managed
 * stop-losses won't trigger.
 *
 * All state lives in the five `exchange_accounts.auth_fault_*` columns
 * (semantics in the schema comments); api's sync path and engine's
 * conditional-order execution share this one implementation — don't write
 * one per app.
 *
 * **Notify only from background paths**: on binding-page checks and failed
 * user-initiated place / amend / sync, the error is already shown in place to
 * the user who's there, so call recordAccountFault with `background: false`.
 */

export type AccountFaultCode = 'invalid_key' | 'ip_rejected';

/**
 * Auto-sync backoff base and cap: after n consecutive failures, retry after
 * min(1m × 2^(n-1), 1h)
 */
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;

/**
 * Criterion for "our egress IP changed": this many accounts **newly** turning
 * `ip_rejected` within this short a time most likely means we changed egress
 * (machine migration / VM swap) — our fault, and a batch of users shouldn't
 * be asked to change config they didn't get wrong. In that case user
 * notifications are held back and an ops alert is raised instead.
 *
 * The threshold is conservative (better to occasionally misjudge a real user
 * fault as our change and skip one notification than to wake dozens of users
 * on one migration): held-back accounts are still notified normally in their
 * next episode (broken again after recovering).
 */
const EGRESS_STORM_WINDOW_MS = 10 * 60_000;
const EGRESS_STORM_THRESHOLD = 5;

export function faultBackoffMs(count: number): number {
  if (count <= 0) return 0;
  return Math.min(BACKOFF_BASE_MS * 2 ** (count - 1), BACKOFF_MAX_MS);
}

/**
 * Whether **automatic** sync should be skipped right now (manual sync / user
 * actions ignore it)
 */
export function inFaultBackoff(
  row: {
    authFaultCode: string | null;
    authFaultLastAt: Date | null;
    authFaultCount: number;
  },
  nowMs: number,
): boolean {
  if (!row.authFaultCode || !row.authFaultLastAt) return false;
  return (
    nowMs < row.authFaultLastAt.getTime() + faultBackoffMs(row.authFaultCount)
  );
}

/**
 * Records one auth-type failure. A different fault code starts a new episode
 * (what the user needs to do has changed); the same code increments the count
 * and advances the backoff. When `background` is true and this episode has no
 * outcome yet, decides and sends the notification.
 *
 * Never throws: it hangs off failure-handling paths, and its own errors must
 * never take the caller's error handling down with it.
 */
export async function recordAccountFault(
  db: Db,
  params: { accountId: string; code: AccountFaultCode; background: boolean },
): Promise<void> {
  try {
    const now = new Date();
    // One UPDATE does "start a new episode or increment": expressions in SET
    // all read the row **before** the update, so CASE tests the old code and
    // isn't affected by the new value in the same statement.
    // Timestamps in raw sql templates must be ISO + explicit ::timestamptz:
    // the driver serializes Date only where it has a column type to go by,
    // and a bare Date inside a CASE branch is sent as a string parameter and
    // errors
    const newEpisode = sql`${exchangeAccounts.authFaultCode} is distinct from ${params.code}`;
    const [row] = await db
      .update(exchangeAccounts)
      .set({
        authFaultCode: params.code,
        authFaultSince: sql`case when ${newEpisode} then ${now.toISOString()}::timestamptz else ${exchangeAccounts.authFaultSince} end`,
        authFaultCount: sql`case when ${newEpisode} then 1 else ${exchangeAccounts.authFaultCount} + 1 end`,
        authFaultNotice: sql`case when ${newEpisode} then null else ${exchangeAccounts.authFaultNotice} end`,
        authFaultLastAt: now,
      })
      .where(
        and(
          eq(exchangeAccounts.id, params.accountId),
          ne(exchangeAccounts.status, 'unbound'),
        ),
      )
      .returning();
    if (!row || !params.background || row.authFaultNotice !== null) return;
    if (!row.authFaultSince) return;
    await settleNotice(db, row, row.authFaultSince);
  } catch (e) {
    console.warn(
      `[account-fault] record failed account=${params.accountId}: ${errText(e)}`,
    );
  }
}

/**
 * One success proves auth has recovered: end this episode (clear all five
 * columns). A no-op on healthy accounts — the WHERE includes
 * `auth_fault_code is not null`, so not every sync round writes a row for
 * nothing.
 */
export async function clearAccountFault(
  db: Db,
  accountId: string,
): Promise<void> {
  try {
    const [row] = await db
      .update(exchangeAccounts)
      .set({
        authFaultCode: null,
        authFaultSince: null,
        authFaultLastAt: null,
        authFaultCount: 0,
        authFaultNotice: null,
      })
      .where(
        and(
          eq(exchangeAccounts.id, accountId),
          sql`${exchangeAccounts.authFaultCode} is not null`,
        ),
      )
      .returning({ id: exchangeAccounts.id });
    // Recovery sends no notification (decided in #416), only a log line:
    // debugging needs to show when the episode ended
    if (row) console.info(`[account-fault] recovered account=${accountId}`);
  } catch (e) {
    console.warn(
      `[account-fault] clear failed account=${accountId}: ${errText(e)}`,
    );
  }
}

type AccountRow = typeof exchangeAccounts.$inferSelect;

/**
 * Decides this episode's notification outcome and **claims before sending**:
 * two processes (api sync, engine conditional orders) may hit the same
 * episode at once; the claiming UPDATE includes `notice is null`, so only one
 * wins. The notification itself also has a dedupe key as a fallback
 * (`account:{id}:{code}:{since}`).
 */
async function settleNotice(
  db: Db,
  row: AccountRow,
  since: Date,
): Promise<void> {
  const storm =
    row.authFaultCode === 'ip_rejected' && (await egressStorm(db, since));
  const outcome = storm ? 'suppressed' : 'sent';
  const [claimed] = await db
    .update(exchangeAccounts)
    .set({ authFaultNotice: outcome })
    .where(
      and(
        eq(exchangeAccounts.id, row.id),
        isNull(exchangeAccounts.authFaultNotice),
        eq(exchangeAccounts.authFaultSince, since),
      ),
    )
    .returning({ id: exchangeAccounts.id });
  if (!claimed) return;

  if (storm) {
    // console.error reaches PostHog via the telemetry hook: this one is for
    // **us** to look at
    console.error(
      `[account-fault] egress storm: >=${EGRESS_STORM_THRESHOLD} accounts turned ip_rejected within ${
        EGRESS_STORM_WINDOW_MS / 60_000
      }min — suspect our egress IP changed; user notice suppressed account=${row.id}`,
    );
    return;
  }

  const code = row.authFaultCode as AccountFaultCode;
  const urgent = await hasPlatformProtection(db, row.id);
  await emitNotification(db, {
    userId: row.userId,
    category: 'account',
    render: (lang) => {
      const account = accountLine(
        {
          exchange: row.exchange,
          apiKeyMasked: row.apiKeyMasked,
          simulated: row.simulated,
        },
        lang,
      );
      const protection = urgent
        ? nt(lang, 'fault-account-has-tp-sl-orders-managed')
        : null;
      return code === 'ip_rejected'
        ? {
            title: nt(lang, 'fault-exchange-rejected-hokos-requests-ip-not'),
            body: bodyLines(
              nt(lang, 'fault-api-key-has-ip-allowlist-doesnt'),
              protection,
              account,
            ),
          }
        : {
            title: nt(lang, 'fault-exchange-rejected-hokos-requests-api-key'),
            body: bodyLines(
              nt(lang, 'fault-key-may-have-deleted-expired-may'),
              protection,
              account,
            ),
          };
    },
    url: code === 'ip_rejected' ? '/' : '/exchange-api',
    dedupeKey: `account:${row.id}:${code}:${since.getTime()}`,
    urgent,
  }).catch((e) => {
    console.warn(
      `[account-fault] notify failed account=${row.id}: ${errText(e)}`,
    );
  });
}

/**
 * Whether the number of accounts newly turning ip_rejected within the recent
 * window meets the "our egress changed" criterion
 */
async function egressStorm(db: Db, since: Date): Promise<boolean> {
  const windowStart = new Date(since.getTime() - EGRESS_STORM_WINDOW_MS);
  const [hit] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(exchangeAccounts)
    .where(
      and(
        eq(exchangeAccounts.authFaultCode, 'ip_rejected'),
        gte(exchangeAccounts.authFaultSince, windowStart),
        ne(exchangeAccounts.status, 'unbound'),
      ),
    );
  return (hit?.n ?? 0) >= EGRESS_STORM_THRESHOLD;
}

/**
 * Whether the account has platform-managed (engine-executed) TP/SL. If so →
 * the notification bypasses do-not-disturb (decided in #416): engine
 * executes with the same key, so with the key broken they won't trigger.
 * Exchange-side attached legs don't count — the exchange executes those
 * itself, independent of our key.
 */
async function hasPlatformProtection(
  db: Db,
  accountId: string,
): Promise<boolean> {
  const row = await db.query.conditionalOrders.findFirst({
    columns: { id: true },
    where: and(
      eq(conditionalOrders.exchangeAccountId, accountId),
      inArray(conditionalOrders.status, [...LIVE_LEG_STATUSES]),
    ),
  });
  return row !== undefined;
}

/**
 * drizzle wraps driver errors as `Failed query: <full SQL>`, with the real
 * cause (column type mismatch, constraint violation) in `cause` — logging
 * only the message leaves just a SQL statement in the log, with no clue what
 * went wrong
 */
function errText(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = e.cause instanceof Error ? e.cause.message : undefined;
  return cause ? `${cause} (${e.message.slice(0, 80)}…)` : e.message;
}
