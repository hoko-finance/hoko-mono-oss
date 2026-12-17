/**
 * **Timeout gate** for outbound delivery, shared by both the Telegram and Web
 * Push channels.
 *
 * ## Why it's required
 * Observed (full-scenario notification smoke test, 2026-09-17): of 8 sends in
 * a row, 1 hung in `sendRichMessage` for **130 seconds** before throwing
 * Network error — common locally behind a proxy, and the same goes for
 * upstream jitter in production. And this path is **awaited by the sync
 * path**: `reconcileOrders` does one `await notifyOrderFill(...)` per order,
 * so one hang stalls that account's whole sync round, leaving orders and the
 * position snapshot stale together. Notifications are a nice-to-have and must
 * never drag down the very path they serve.
 *
 * ## A timeout **does not mean** undelivered (so never resend)
 * This only stops waiting; the request is still in flight and the message may
 * well have been delivered. Telegram's sendMessage has no idempotency key, so
 * resending after a timeout means **sending the user two identical stop-loss
 * notifications**. Hence a timeout is always logged as "this delivery
 * failed" and **never retried** — better to miss one push (the in-app list
 * row is still there for the user to see on opening the app) than to alert
 * twice.
 *
 * ## Likewise: timeouts must not feed **destructive** counters
 * "Don't know if it arrived" is no evidence that "this endpoint is broken".
 * Web push deletes the subscription row after `PUSH_FAILURE_LIMIT` failures,
 * after which the user never gets pushes again, with no hint in the UI, and
 * can only re-grant permission. 5 timeouts in a row during a few minutes of
 * upstream jitter or high local load are enough — so callers must be able to
 * **recognize** timeouts (`isSendTimeout`) rather than have them mixed in with
 * ordinary failures.
 */
export const SEND_TIMEOUT_MS = 10_000;

/**
 * Dedicated timeout error type. **Don't recognize it by message text**:
 * `reason` goes into logs and reports, so changing one word of the text
 * silently breaks the check, and the only symptom of that is "subscriptions
 * are getting deleted again", which nobody sees.
 */
export class SendTimeoutError extends Error {
  readonly label: string;
  readonly ms: number;
  constructor(label: string, ms: number) {
    super(`${label}_timeout_${ms}ms`);
    this.name = 'SendTimeoutError';
    this.label = label;
    this.ms = ms;
  }
}

export function isSendTimeout(error: unknown): error is SendTimeoutError {
  return error instanceof SendTimeoutError;
}

export async function withSendDeadline<T>(
  task: Promise<T>,
  label: string,
  ms: number = SEND_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SendTimeoutError(label, ms)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
