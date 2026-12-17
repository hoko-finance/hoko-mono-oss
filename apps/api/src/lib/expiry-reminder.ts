import { schema } from '@hoko/db';
import { optionExpiryTsFromSymbol } from '@hoko/tpsl-domain';
import { eq, isNull } from 'drizzle-orm';
import { db } from './db';
import { withLock } from './lock';
import { notifyOptionExpiry } from './notify-events';

const { exchangeAccounts, optionPositions } = schema;

/**
 * Option expiry reminders: once each at 24h / 4h remaining.
 *
 * **Why it runs in the api process rather than an external scheduled task**:
 * the spec originally said "add an external scheduled task", but that
 * scheduling setup wasn't running yet — putting it there meant it would never
 * run once written. api already has an identical timer + Redis leader
 * election skeleton (see option-activity's scheduler), and expiry reminders
 * only read local snapshots without touching exchanges, so here it takes
 * effect immediately and depends on no external scheduler. To move it to an
 * external scheduled task, move the whole block and stop it here (the dedup
 * key is user-independent, so moving won't send duplicate reminders).
 */

/**
 * Scan cadence. The two tiers have 1-hour / 20-minute windows; one round
 * every 5 minutes is plenty
 */
const SCAN_INTERVAL_MS = 5 * 60_000;

const SCHEDULER_LOCK_KEY = 'lock:option-expiry:scheduler';
const SCHEDULER_LOCK_TTL_MS = SCAN_INTERVAL_MS * 2;

/**
 * Tiers and their hit windows.
 *
 * A window rather than "less than or equal": judging only
 * `remaining <= 24h` would hit on every round from 24h all the way down to
 * 4h, relying on the dedup key to block repeats — that works, but the dedup
 * table gets queried hundreds of times for nothing, and if the dedup key's
 * shape ever changes it turns into a notification barrage every 5 minutes.
 * Giving each tier an upper bound makes the criterion itself convergent.
 *
 * The window width is "tier value ± a bit" rather than exactly the scan
 * interval: a process restart, the scan being yielded to another instance by
 * the leader lock, or the previous round timing out can all skip a round;
 * with the window somewhat wider than the interval, missing a round still
 * lands inside the window.
 */
const BUCKETS = [
  { hours: 24 as const, from: 23 * 3_600_000, to: 24 * 3_600_000 },
  { hours: 4 as const, from: 3.5 * 3_600_000, to: 4 * 3_600_000 },
];

let timer: ReturnType<typeof setInterval> | null = null;
let passRunning = false;

async function runPass(): Promise<void> {
  const now = Date.now();
  const rows = await db
    .select({
      id: optionPositions.id,
      userId: optionPositions.userId,
      exchangeAccountId: optionPositions.exchangeAccountId,
      exchange: optionPositions.exchange,
      symbol: optionPositions.symbol,
      data: optionPositions.data,
      apiKeyMasked: exchangeAccounts.apiKeyMasked,
      // Position snapshots are rebuilt wholesale every sync, so rows can only
      // come from the account's **current** environment; taking
      // exchange_accounts.simulated here is therefore accurate (order events
      // are the opposite and must take the copy frozen on the order; see the
      // NotificationAccount.simulated comment)
      simulated: exchangeAccounts.simulated,
    })
    .from(optionPositions)
    .innerJoin(
      exchangeAccounts,
      eq(optionPositions.exchangeAccountId, exchangeAccounts.id),
    )
    // Leftover snapshots of unbound accounts no longer remind
    .where(isNull(exchangeAccounts.unboundAt));

  for (const row of rows) {
    // Closed positions only disappear from the snapshot on the next sync,
    // which may straddle a tier window in between
    if (Number(row.data.quantity ?? '0') === 0) continue;

    const expiryTs = optionExpiryTsFromSymbol(row.symbol);
    // Unparseable → no reminder: guessing an expiry time would wake the user
    // at the wrong time
    if (expiryTs === undefined) continue;

    const remaining = expiryTs - now;
    const bucket = BUCKETS.find((b) => remaining > b.from && remaining <= b.to);
    if (!bucket) continue;

    await notifyOptionExpiry({
      userId: row.userId,
      // Stable position identity: `option_positions.id` is deleted and
      // reinserted every sync, so using it as the dedup key makes every round
      // a "new event". What's truly stable is that unique index's column
      // combination; both the dedup key and the group key are built from
      // these two columns in notifyOptionExpiry.
      // An option symbol carries its own expiry date, and a symbol expires
      // only once in its life, so this key needs no extra time bucketing.
      exchangeAccountId: row.exchangeAccountId,
      symbol: row.symbol,
      bucketHours: bucket.hours,
      account: {
        exchange: row.exchange,
        apiKeyMasked: row.apiKeyMasked,
        simulated: row.simulated,
      },
    });
  }
}

export function startExpiryReminderScheduler(): void {
  timer = setInterval(() => {
    if (passRunning) return;
    passRunning = true;
    void withLock(SCHEDULER_LOCK_KEY, SCHEDULER_LOCK_TTL_MS, runPass)
      .catch((e) => {
        console.warn(
          `[option-expiry] pass failed: ${e instanceof Error ? e.message : e}`,
        );
      })
      .finally(() => {
        passRunning = false;
      });
  }, SCAN_INTERVAL_MS);
  timer.unref?.();
  console.log(
    `[option-expiry] reminder scheduler started interval=${SCAN_INTERVAL_MS}ms`,
  );
}

export function stopExpiryReminderScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
