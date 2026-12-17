/**
 * Bookkeeping for "this error was already reported", plus the exit for "log
 * this line but don't report it".
 *
 * Why: the console hook (install.ts) turns every `console.warn/error` into a
 * `$exception`, while exchange errors are already reported once **at
 * construction** (exchange-adapters' `NormalizedError`). So "one failure" got
 * said three times along the chain — once at construction, once at the catch
 * site `console.warn('[option-sync] failed …')`, and again by a timer
 * restating the return code — three distinct fingerprints the throttle can't
 * stop (Issue #405: one Deribit account without an IP allowlist steadily
 * produced ~2,900 a day, 98% of all api exceptions, burning through the free
 * tier).
 *
 * Call sites still need to log (stdout needs locating info such as the
 * account id), they just shouldn't report again: `warnUnlessReported` sends
 * already-reported errors to stdout only.
 */

/**
 * WeakSet rather than fingerprints: only the same error object counts as "the
 * same occurrence"; the same sentence from different accounts doesn't
 */
const reported = new WeakSet<object>();

/**
 * Suppression depth: while > 0 the console hook logs without reporting. A
 * counter rather than a boolean so nested calls don't undo each other
 */
let suppressDepth = 0;

export function markErrorReported(error: unknown): void {
  if (typeof error === 'object' && error !== null) reported.add(error);
}

/**
 * Walks the `cause` chain: upper layers often wrap an exchange error and
 * rethrow (`new Error('sync failed', { cause })`); if the wrapper wasn't
 * reported but the inner one was, it counts as reported. Depth is capped to
 * guard against cycles.
 */
export function isErrorReported(error: unknown): boolean {
  let cur: unknown = error;
  for (let i = 0; i < 8; i++) {
    if (typeof cur !== 'object' || cur === null) return false;
    if (reported.has(cur)) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

export function isReportingSuppressed(): boolean {
  return suppressDepth > 0;
}

/** Disables console-hook reporting while fn runs (stdout unaffected) */
export function withoutReporting<T>(fn: () => T): T {
  suppressDepth += 1;
  try {
    return fn();
  } finally {
    suppressDepth -= 1;
  }
}

/** stdout-only warn: for messages that restate an already-reported fact */
export function warnLocal(...args: unknown[]): void {
  withoutReporting(() => console.warn(...args));
}

/**
 * Catch-site logging: if `err` was already reported (exchange errors report
 * on construction) only print to stdout; otherwise (DB errors, local bugs)
 * report through the hook as usual — that's the only record of this failure.
 */
export function warnUnlessReported(err: unknown, ...args: unknown[]): void {
  if (isErrorReported(err)) warnLocal(...args);
  else console.warn(...args);
}
