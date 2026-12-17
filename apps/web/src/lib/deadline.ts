/**
 * Deadline for "an await that may never return".
 *
 * A separate file not for reuse (only lib/notifications.ts uses it today) but
 * to be **testable**: `lib/notifications.ts` has `@/` alias and Privy /
 * zustand imports that the root tests/ can't resolve (web has no test setup;
 * same treatment as pwa-update-policy.ts). The logic lives here, mechanically
 * locked by tests/web-notify-deadline.test.ts.
 *
 * Background (#306): the Service Worker and push service APIs share one bad
 * failure mode — **neither resolve nor reject**:
 * - `navigator.serviceWorker.ready`: hangs forever when registered but the
 *   worker is stuck installing or already redundant;
 * - `pushManager.subscribe()`: Chrome must connect to Google's push service
 *   on the spot, and hangs just the same when that network is blocked.
 *
 * Each sits behind a spinning button, so it shows up as "clicked, nothing
 * happens, no error" — the hardest kind of failure to diagnose. Every await
 * of this kind must have a deadline.
 */

/**
 * Timeout sentinel. A symbol rather than null: the task's own result may
 * itself be null
 */
export const TIMED_OUT = Symbol('timed-out');

/**
 * On timeout **returns a sentinel** rather than throwing (the opposite of the
 * withTimeout helpers in apps/api).
 *
 * Because "timed out" and "actually threw" need different messages in the
 * UI: a timeout is most likely a blocked network or an inactive worker,
 * while an exception should show its original text to the user. Throwing
 * would lump both into one catch, distinguishable only by matching words in
 * the message — a check that breaks as soon as the copy changes.
 *
 * Races without aborting: after a timeout the underlying operation may still
 * succeed late (e.g. the subscription really gets created), so next time the
 * caller should first claim the existing result rather than blindly redo it.
 */
export function withTimeout<T>(
  task: Promise<T>,
  ms: number,
): Promise<T | typeof TIMED_OUT> {
  return Promise.race([
    task,
    new Promise<typeof TIMED_OUT>((resolve) =>
      setTimeout(() => resolve(TIMED_OUT), ms),
    ),
  ]);
}

/**
 * Exception text that fits in a toast (the browser's own sentence — English
 * and technical, but the only clue there is)
 */
export function errDetail(e: unknown): string {
  const text = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}
