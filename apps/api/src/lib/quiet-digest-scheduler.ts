import { flushQuietDigests } from '@hoko/notifications';
import { db } from './db';
import { withLock } from './lock';

/**
 * Morning digest of Telegram / Web Push messages held back by quiet hours
 * (#1962; the logic and its rules are in quiet-digest.ts of
 * `@hoko/notifications`).
 *
 * In the api, not the engine, though both hold messages: the holds land in
 * the database, so one sender is enough, and the api is already where the other
 * notification timers live (expiry reminders). The Redis lock is for a second
 * api instance; the claim itself (`DELETE … RETURNING`) already keeps two
 * passes from sending the same digest.
 *
 * Every minute: "is this chat / device out of quiet hours yet" is per time
 * zone, so the end of the window arrives at a different UTC minute for each
 * one, and a pass with nothing pending is two small queries.
 */
const PASS_INTERVAL_MS = 60_000;

const SCHEDULER_LOCK_KEY = 'lock:quiet-digest:scheduler';
const SCHEDULER_LOCK_TTL_MS = PASS_INTERVAL_MS * 2;

let timer: ReturnType<typeof setInterval> | null = null;
let passRunning = false;

export function startQuietDigestScheduler(): void {
  timer = setInterval(() => {
    if (passRunning) return;
    passRunning = true;
    void withLock(SCHEDULER_LOCK_KEY, SCHEDULER_LOCK_TTL_MS, async () => {
      const sent = await flushQuietDigests(db, Date.now());
      if (sent > 0) console.log(`[quiet-digest] sent=${sent}`);
    })
      .catch((e) => {
        console.warn(
          `[quiet-digest] pass failed: ${e instanceof Error ? e.message : e}`,
        );
      })
      .finally(() => {
        passRunning = false;
      });
  }, PASS_INTERVAL_MS);
  timer.unref?.();
  console.log(
    `[quiet-digest] scheduler started interval=${PASS_INTERVAL_MS}ms`,
  );
}

export function stopQuietDigestScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
