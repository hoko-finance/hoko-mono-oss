import type { ExchangeId } from '@hoko/schemas';
import {
  fetchErrorCause,
  PreWriteRateLimitError,
  PreWriteTimeoutError,
} from './errors';

/**
 * Shared deadline for the read-only pre-reads a write (place / amend / set
 * leverage…) makes **before its POST** (Issue #555).
 *
 * Before placing, private adapters first read the instrument table
 * (`instrumentMeta`, 5-minute cache, often cold), and OKX also reads
 * `account/config` (acctLv / posMode). These are signed GETs that used to
 * carry only the caller's `AdapterConfig.signal` (most call sites don't pass
 * one), so they hung forever if the peer never answered. The upper
 * `withTimeout(client.placeXxx, 10s)` is just a race: api decides
 * ack_unknown at 10s, returns and releases `lock:close`, while the pre-reads
 * underneath keep running and **only then actually send the POST** — a
 * reduceOnly order born outside the lock, after the caller has given up. If
 * the ack_unknown lookback runs before it, it sees "no such order", and the
 * conclusion is wrong from then on.
 *
 * Hence **all pre-reads of one write share one deadline**, rather than 8s
 * each: OKX's `account/config` failure is swallowed (fail-open, returns
 * undefined), and `positionMode()` fetches it again on a cold cache, so with
 * per-request timing it's instruments 8s + config 8s + config 8s = 24s and
 * the POST still goes out. With a shared deadline, any pre-read timeout
 * means the budget is used up, and the gate before the POST
 * (`assertPreWriteOpen`) is guaranteed to stop it.
 *
 * 6s: it must be **shorter than the race of every caller's write** — the
 * POST always goes out before the caller gives up, so the "unknown" the
 * caller gets is truly unknown (the request really is in flight), not
 * "request hasn't left yet", and no order is sent late after the caller has
 * given up.
 *
 * It used to be 8s (= PUBLIC_REST_TIMEOUT_MS), with this comment saying "api
 * and engine place / amend are both 10s" — only half right: placing is 10s,
 * but api's cancel, amend, set leverage, adjust margin and cancel plan order
 * race at 8s in several places (`READ_TIMEOUT_MS`), so the deadline and the
 * race expired together and the "deadline < race" margin was 0 (Issue #560
 * L2). The deadline was changed, not those races: the deadline only affects
 * the few request/response GETs before the POST (normally a few hundred ms),
 * while the races drive each path's lock budget and receipt latency.
 * `tests/tpsl-race-guards.test.ts` scans every write call site and asserts
 * each race is at least 2s longer than this.
 *
 * **Covers pre-reads only, never the POST itself.** An order timeout ≠ not
 * placed (accepted ≠ filled): once the POST is out, the result can only be
 * confirmed by lookback; cutting it off underneath doesn't make the result
 * "definitely not placed", it only adds a class of interruptions where "the
 * request actually reached the exchange". The POST's timeout is still decided
 * by the caller via `AdapterConfig.signal` (audit L25). A test asserts "the
 * POST doesn't carry the pre-read signal".
 */
export const PRE_WRITE_READ_TIMEOUT_MS = 6_000;

/**
 * Pre-read deadline for one write: create one at the write method's entry and
 * pass it to every read-only request before the POST
 */
export interface PreWriteReads {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export function preWriteReads(
  timeoutMs: number = PRE_WRITE_READ_TIMEOUT_MS,
): PreWriteReads {
  return { signal: AbortSignal.timeout(timeoutMs), timeoutMs };
}

/**
 * Signal actually used by pre-reads: the caller's abort signal or the
 * pre-read deadline, whichever fires first
 */
export function preWriteReadSignal(
  base: AbortSignal | undefined,
  pre: PreWriteReads | undefined,
): AbortSignal | undefined {
  if (!pre) return base;
  return base ? AbortSignal.any([base, pre.signal]) : pre.signal;
}

/**
 * Error thrown when a pre-read is cut off by the deadline. A
 * RequestTimeoutError subclass (same basis as public REST), but separated out
 * as PreWriteTimeoutError: to the caller it means "definitely not placed"
 * (Issue #560) and must be distinguishable from public REST timeouts and POST
 * timeouts. **Only constructed before the POST**.
 */
export function preWriteTimeoutError(
  exchange: ExchangeId,
  pre: PreWriteReads,
  path: string,
  cause?: unknown,
): PreWriteTimeoutError {
  return new PreWriteTimeoutError(
    exchange,
    `${exchange} pre-write read timed out after ${pre.timeoutMs}ms: ${path}`,
    pre.timeoutMs,
    cause === undefined ? undefined : { cause: fetchErrorCause(cause) },
  );
}

/** A pre-read answered 429: nothing was sent (see PreWriteRateLimitError) */
export function preWriteRateLimitError(
  exchange: ExchangeId,
  pre: PreWriteReads,
  path: string,
): PreWriteRateLimitError {
  return new PreWriteRateLimitError(
    exchange,
    `${exchange} rate limited before the write was sent: ${path}`,
    pre.timeoutMs,
  );
}

/**
 * Gate before the POST: if the pre-read budget is used up, **don't send**;
 * throw PreWriteTimeoutError.
 *
 * Relying on each pre-read to throw isn't enough: pre-reads like OKX's
 * `account/config` and option price bands are fail-open (undefined when
 * unreadable, order goes ahead), so when cut off by the deadline they don't
 * throw upward and the flow runs straight to the POST. This gate is the only
 * reliable "no order after timeout" choke point.
 * At this point not a byte has been written to the exchange; the thrown error
 * means **definitely not placed** to the caller, not unknown.
 */
export function assertPreWriteOpen(
  exchange: ExchangeId,
  pre: PreWriteReads | undefined,
  path: string,
): void {
  if (pre?.signal.aborted) throw preWriteTimeoutError(exchange, pre, path);
}
