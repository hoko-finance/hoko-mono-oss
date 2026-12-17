/**
 * Report throttling.
 *
 * Without it, one persistently failing dependency can exhaust the PostHog
 * event quota and bury the genuinely rare errors: engine's Redis reconnect
 * logs a `console.error` every 100ms — 600 a minute, 36,000 an hour, all the
 * same line.
 *
 * Two tiers:
 * 1. **Fingerprint dedupe + exponential backoff**: one event per fingerprint
 *    (service+level+source+normalized message) per dedupe window; the count
 *    suppressed in between rides on the next event as
 *    `suppressed_since_last` — "this error happened 587 times meanwhile" is
 *    itself diagnostic, so it must not just be dropped. The window starts at
 *    60s and **doubles each time the same fingerprint keeps recurring**,
 *    capped at 1 hour; it resets to 60s only after a full quiet hour.
 *    A fixed 60s window means 1,440 identical events a day for errors that
 *    won't heal on their own (revoked key, missing IP allowlist, peer stuck
 *    on 502) — Issue #405: one Deribit account burned through the free tier.
 *    With backoff it is ~6 in the first hour and 1/hour after, while a new
 *    fault (first occurrence after a quiet spell) is still reported at once.
 *    No per-error-type list: the set of errors that "won't heal" can't be
 *    enumerated, but judging by behavior (does it keep recurring) needs none;
 * 2. **Global cap**: at most 120 events per minute. Fingerprints include the
 *    message, which often carries variables (order id, symbol), so one
 *    incident can spawn thousands of distinct fingerprints that tier 1 can't
 *    stop.
 */

/** Initial dedupe window; doubles on each recurrence */
const BASE_WINDOW_MS = 60_000;
/**
 * Doubling cap: any longer and the "still failing" signal could drop to less
 * than once a day
 */
const MAX_WINDOW_MS = 60 * 60_000;
/**
 * Quiet this long since the last occurrence = recovered; the next occurrence
 * counts as a new fault and restarts from the initial window
 */
const QUIET_RESET_MS = 60 * 60_000;
const GLOBAL_LIMIT_PER_MIN = 120;
/**
 * Fingerprint table cap: evict the oldest when full, so long-running processes
 * don't grow without bound
 */
const MAX_FINGERPRINTS = 500;
/** Per-fingerprint subject (account) cap; evicts the least recently seen */
const MAX_SUBJECTS_PER_FINGERPRINT = 1_000;

interface Entry {
  sentAt: number;
  suppressed: number;
  /** Silence period after this send */
  windowMs: number;
  /** Last occurrence (suppressed ones included); used to detect recurrence */
  lastSeenAt: number;
  /**
   * Subject (account) that hit this error → its last occurrence; used to tell
   * whether this is the account's first time
   */
  subjects: Map<string, number>;
}

const seen = new Map<string, Entry>();
let windowStart = 0;
let windowCount = 0;
/**
 * Events dropped by the global cap this minute; reported with the next event
 * that gets through
 */
let globalDropped = 0;

export interface ThrottleDecision {
  send: boolean;
  /** Events suppressed since the last one with this fingerprint (0 = none) */
  suppressed: number;
  /**
   * Events dropped by the global cap last minute; only carried on the first
   * event of the new minute
   */
  globalDropped: number;
  /** When sent: silence period for this fingerprint from now on; 0 otherwise */
  windowMs: number;
  /** This is the subject's (account's) first such error within the last hour */
  firstForSubject: boolean;
}

/**
 * Message normalization: replace numbers, hex strings and quoted content with
 * placeholders so the same sentence with different arguments maps to one
 * fingerprint. Without it, `order 123 failed` and `order 124 failed` are two
 * fingerprints and dedupe does nothing.
 */
export function fingerprintMessage(message: string): string {
  return message
    .replace(/["'`][^"'`]*["'`]/g, '"…"')
    .replace(/\b[0-9a-fA-F]{8,}\b/g, '#')
    .replace(/\b\d+(?:\.\d+)?\b/g, 'N')
    .slice(0, 200);
}

/**
 * What the subject (`subject`, currently the exchange account id) is for: **a
 * new account's first event bypasses dedupe**.
 *
 * Fingerprints exclude the account (one backoff sequence per sentence, so
 * cost doesn't grow linearly with broken accounts). So while account A is
 * permanently broken and its window has backed off to 1 hour, account B's
 * **first** identical error would be swallowed by A's window and become a
 * mere count on the next event — the new fault isn't visible right away
 * (Issue #411). Hence a subject's first occurrence of a fingerprint within an
 * hour is always reported (still subject to the global cap), then joins the
 * shared backoff sequence. Trade-off decided in #411: only one extra event per
 * newly broken account, at the cost that later recurrences on that account
 * show up only as the shared event's count.
 */
export function shouldSend(
  fingerprint: string,
  now: number,
  subject?: string,
): ThrottleDecision {
  // Roll the global window
  if (now - windowStart >= 60_000) {
    windowStart = now;
    windowCount = 0;
  }

  const entry = seen.get(fingerprint);
  const subjectLastSeen =
    subject === undefined ? undefined : entry?.subjects.get(subject);
  const newSubject =
    subject !== undefined &&
    (subjectLastSeen === undefined || now - subjectLastSeen >= QUIET_RESET_MS);
  const inWindow = entry !== undefined && now - entry.sentAt < entry.windowMs;

  if (inWindow && !newSubject) {
    entry.suppressed += 1;
    entry.lastSeenAt = now;
    if (subject !== undefined) touchSubject(entry, subject, now);
    return NOT_SENT;
  }

  if (windowCount >= GLOBAL_LIMIT_PER_MIN) {
    globalDropped += 1;
    // Do **not** mark the subject as seen: a capped first report gets another
    // chance next time
    if (entry) entry.lastSeenAt = now;
    return NOT_SENT;
  }
  windowCount += 1;
  const dropped = globalDropped;
  globalDropped = 0;

  // A new subject's first report inside the shared window: send it, but
  // **leave the shared backoff alone** (no sentAt reset, no doubling) —
  // otherwise every new account would rewind the sequence all accounts share
  if (inWindow) {
    const suppressed = entry.suppressed;
    entry.suppressed = 0;
    entry.lastSeenAt = now;
    if (subject !== undefined) touchSubject(entry, subject, now);
    return {
      send: true,
      suppressed,
      globalDropped: dropped,
      windowMs: entry.windowMs,
      firstForSubject: true,
    };
  }

  // Recurrence is judged by the last occurrence, not the last send: an error
  // firing every second keeps occurring through the window and should double
  // once it ends, while one resurfacing after a quiet hour is a new fault and
  // restarts from the initial window
  const recurring =
    entry !== undefined && now - entry.lastSeenAt < QUIET_RESET_MS;
  const windowMs = recurring
    ? Math.min(entry.windowMs * 2, MAX_WINDOW_MS)
    : BASE_WINDOW_MS;

  // Map insertion order is oldest-first, so deleting the first key
  // approximates LRU. On send, delete then re-insert to move the entry to the
  // tail — evicting a fingerprint backed off to 1 hour as "oldest" would undo
  // the backoff
  if (entry) seen.delete(fingerprint);
  else if (seen.size >= MAX_FINGERPRINTS) {
    const oldest = seen.keys().next();
    if (!oldest.done) seen.delete(oldest.value);
  }
  const next: Entry = {
    sentAt: now,
    suppressed: 0,
    windowMs,
    lastSeenAt: now,
    subjects: entry?.subjects ?? new Map(),
  };
  if (subject !== undefined) touchSubject(next, subject, now);
  seen.set(fingerprint, next);

  return {
    send: true,
    suppressed: entry?.suppressed ?? 0,
    globalDropped: dropped,
    windowMs,
    firstForSubject: newSubject,
  };
}

const NOT_SENT: ThrottleDecision = {
  send: false,
  suppressed: 0,
  globalDropped: 0,
  windowMs: 0,
  firstForSubject: false,
};

function touchSubject(entry: Entry, subject: string, now: number): void {
  // Delete then re-insert to move to the tail; when full, evict the least
  // recently seen
  entry.subjects.delete(subject);
  if (entry.subjects.size >= MAX_SUBJECTS_PER_FINGERPRINT) {
    const oldest = entry.subjects.keys().next();
    if (!oldest.done) entry.subjects.delete(oldest.value);
  }
  entry.subjects.set(subject, now);
}

/** Test-only */
export function resetThrottle(): void {
  seen.clear();
  windowStart = 0;
  windowCount = 0;
  globalDropped = 0;
}
