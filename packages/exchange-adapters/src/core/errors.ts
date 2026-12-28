import {
  type ExchangeId,
  isIpRejection,
  type NormalizedRejectReason,
} from '@hoko/schemas';
import { captureError, markErrorReported } from '@hoko/telemetry';

/**
 * Error normalization: every error thrown outward must be a NormalizedError
 * subclass, with the raw error attached as cause.
 * Error types map directly to PRD edge cases: AuthError → rebinding prompt;
 * PermissionError → permission-fix tutorial; ExchangeUnavailableError →
 * pause ordering, keep reads.
 */
export class NormalizedError extends Error {
  constructor(
    public readonly exchange: ExchangeId,
    message: string,
    /**
     * Raw exchange error. `reason` is the **structured reject reason**: some
     * exchanges put the real cause in a nested field outside `message`
     * (Deribit's `error.data.reason`, e.g. the real cause of `-32602 Invalid
     * params` is `must conform to tick size`). Keeping only `code`/`message`
     * leaves production with nothing but an uninformative generic message.
     */
    public readonly raw?: { code?: string; message?: string; reason?: string },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
    reportToTelemetry(this);
  }
}

/**
 * Every error returned by an exchange is reported (PostHog).
 *
 * Hooked into the **base-class constructor** rather than the 130
 * `new XxxError(...)` call sites: those 130 are spread over 7 adapter files,
 * and adding a line at each means the next new mapping branch is bound to be
 * missed — with no symptom at all; that class of exchange error just never
 * shows up in reports. The base class is the sole ancestor of every error
 * thrown outward (see the file-header convention above), so this can't be
 * bypassed.
 *
 * **Why queueMicrotask**: subclass parameter properties
 * (`InvalidOrderError.reason`, `RateLimitError.retryAfterMs`) are assigned
 * **after** `super()` returns, so reading them synchronously in the base
 * constructor always gives undefined. Deferring to a microtask lets the
 * constructor chain finish and yields the complete object. It also moves
 * reporting entirely off the caller's synchronous path (engine's
 * latency-sensitive paths).
 *
 * Note this reports "an error was constructed", not "this error went
 * unhandled" — some are expected (`OrderGoneError` by convention means
 * "refresh the list", not a fault, so it is downgraded to warning).
 * Deciding what matters is left to filtering by `error_type` /
 * `exchange_code` in PostHog.
 */
function reportToTelemetry(error: NormalizedError): void {
  // "Already reported" must be recorded **synchronously**: reporting is
  // deferred to a microtask, and if the catch site's
  // `warnUnlessReported(err, …)` runs before it, this failure would be
  // treated as unreported and reported again (Issue #405). The bookkeeping
  // doesn't depend on whether reporting succeeds — that event always goes
  // into captureError
  markErrorReported(error);
  queueMicrotask(() => {
    captureError(error, {
      source: 'exchange',
      level: error instanceof OrderGoneError ? 'warning' : 'error',
      exchange: error.exchange,
      error_type: error.name,
      exchange_code: error.raw?.code,
      // Structured reject reason (Deribit's error.data.reason etc.): one code
      // often maps to several real causes, and a report grouped only by code
      // can't tell "what this batch of -32602 actually is"
      exchange_reason: error.raw?.reason,
      // Raw exchange code present = this really came back from the exchange;
      // absent = we constructed it after a local check (e.g. "inverse
      // contracts not supported"). Both are reported; this field tells them
      // apart
      from_exchange: Boolean(error.raw?.code),
      reject_reason:
        error instanceof InvalidOrderError ? error.reason : undefined,
    });
  });
}

export class AuthError extends NormalizedError {}

/**
 * "Egress IP not in this key's allowlist" — a sub-case of AuthError, but what
 * the user must do is entirely different from an invalid key (add to the
 * allowlist, not rebind). The check is @hoko/schemas' isIpRejection (Deribit
 * needs raw.reason; code alone can't identify it).
 */
export function isIpRejectedError(err: unknown): err is AuthError {
  return (
    err instanceof AuthError &&
    isIpRejection(err.exchange, err.raw?.code, err.raw?.reason)
  );
}

/**
 * Auth failure → outward reason code (`ip_rejected` | `invalid_key`). Shared
 * by api's order / sync paths and engine's conditional-order execution
 * (records the account fault window, #416); don't each write their own
 * ternary. Why two codes: see api's lib/auth-failure.ts.
 */
export function authFailureCode(e: AuthError): 'ip_rejected' | 'invalid_key' {
  return isIpRejectedError(e) ? 'ip_rejected' : 'invalid_key';
}
export class PermissionError extends NormalizedError {}
export class RateLimitError extends NormalizedError {
  retryAfterMs?: number;
}
export class InvalidOrderError extends NormalizedError {
  constructor(
    exchange: ExchangeId,
    public readonly reason: NormalizedRejectReason,
    message: string,
    raw?: { code?: string; message?: string; reason?: string },
    options?: ErrorOptions,
  ) {
    super(exchange, message, raw, options);
  }
}
export class UnsupportedError extends NormalizedError {
  constructor(
    exchange: ExchangeId,
    public readonly capability: string,
    message: string,
  ) {
    super(exchange, message);
  }
}
/**
 * Cancel/amend target is no longer live (filled / cancelled / nonexistent):
 * upper layers treat it as "refresh the list", not a fault
 */
export class OrderGoneError extends NormalizedError {}
export class ExchangeUnavailableError extends NormalizedError {}
export class NetworkError extends NormalizedError {}

const URL_IN_TEXT = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

/**
 * Raw error thrown by fetch → a sanitized copy safe to attach as `cause`
 * (Issue #676).
 *
 * Bun's fetch (tested on 1.4.2) throws, on connection refused / DNS / TLS
 * failure, a TypeError with an **enumerable** `path` field holding the full
 * request URL (query string included). And `Bun.inspect` /
 * `console.error(err)` / `JSON.stringify` expand every enumerable field along
 * the cause chain when printing an error — the uncaught handler and engine's
 * startup-failure log both print whole objects, and the console hook only
 * scrubs string arguments. Deribit's token exchange once put `client_secret`
 * in a GET query, so a single network failure wrote the plaintext secret to
 * stdout.
 *
 * So the raw error object **must not** be attached directly: copy only the
 * name / message / code needed for troubleshooting (Bun codes like
 * `ConnectionRefused`, Node ones like `ECONNRESET`) and drop every other
 * field — an allowlist rather than deleting `path`, so the next runtime
 * putting the URL in a different field still can't leak it.
 * The message can't be copied verbatim either: most are fixed text, but
 * `UnexpectedRedirect` (when `redirect: 'error'` meets a 3xx) carries the
 * full request URL (#677; the OKX Broker fee-share query has the user's apiKey
 * in its query), so any URL in it is replaced with `<url>`.
 * Callers still check AbortError by the original cause's name (before
 * calling this).
 */
export function fetchErrorCause(cause: unknown): Error | undefined {
  if (!(cause instanceof Error)) return undefined;
  const safe = new Error(cause.message.replace(URL_IN_TEXT, '<url>'));
  safe.name = cause.name;
  const code = (cause as { code?: unknown }).code;
  if (typeof code === 'string' || typeof code === 'number') {
    Object.assign(safe, { code });
  }
  return safe;
}

/**
 * The request got no complete response within **our deadline** (the
 * per-request timeout of public REST; see core/public-rest.ts; Issue #546).
 *
 * A NetworkError subclass: like a dropped network or refused connection, it
 * means "no result this time", so existing `instanceof NetworkError` branches
 * (sync receipts, circuit-breaker counts) keep working unchanged. It is a
 * separate class so upper layers can **recognize it as a timeout** (receipt
 * detail shows `timeout`) rather than guess from message text. No
 * `raw.code` — that field means "the exchange returned a raw code", and on
 * timeout the exchange returned not a single byte.
 */
export class RequestTimeoutError extends NetworkError {
  constructor(
    exchange: ExchangeId,
    message: string,
    public readonly timeoutMs: number,
    options?: ErrorOptions,
  ) {
    super(exchange, message, undefined, options);
  }
}

/**
 * A read-only pre-read **before the POST** of a write was cut off by the
 * shared deadline (core/pre-write.ts, #555).
 *
 * What sets it apart from other RequestTimeoutErrors is **what it means to
 * the caller** (Issue #560): at the moment it is thrown, this write has not
 * sent a single byte to the exchange — every write method of a private
 * adapter is "all pre-reads → gate (assertPreWriteOpen) → exactly one POST",
 * and the deadline covers only the pre-reads, never the POST. So it means
 * **definitely not placed / definitely not amended**, not unknown: callers
 * can record a terminal state in the ledger and retry with a new idempotency
 * key, without waiting for reconciliation.
 *
 * A separate subclass because RequestTimeoutError alone can't tell them
 * apart: public REST's per-request timeout throws that too (#546). The
 * inheritance is unchanged — existing `instanceof NetworkError` /
 * `instanceof RequestTimeoutError` branches (sync receipt `timeout`, Bitget
 * mode probing not memoizing failures) still hold.
 *
 * **Red line**: only this class may be treated as "definitely not placed".
 * The POST's own timeout, network interruptions, and the upper layer's
 * withTimeout race timeout (plain Error) all remain unknown — accepted ≠
 * filled. Never construct it on any POST failure path.
 */
export class PreWriteTimeoutError extends RequestTimeoutError {}

/**
 * A pre-read of a write answered 429 (#2598): like the deadline above, the
 * POST never left, so the write **definitely didn't happen**. As a plain
 * RateLimitError it landed in "outcome unknown" and left a pending row for an
 * order the exchange never saw.
 *
 * A subclass, not a sibling: every caller's "definitely not placed" branch
 * tests PreWriteTimeoutError, and this must take the same branch. Same red
 * line: a 429 to the POST itself is never this class.
 */
export class PreWriteRateLimitError extends PreWriteTimeoutError {}
