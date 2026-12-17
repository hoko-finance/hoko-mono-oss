import type { ExchangeId } from '@hoko/schemas';
import { NetworkError, RequestTimeoutError } from './errors';

/**
 * Per-request timeout for public REST (Issue #546).
 *
 * Bun's `fetch` has **no default timeout**: if the peer accepts the
 * connection but never sends a byte, the request hangs indefinitely (probe
 * apps/api/scripts/probe-546-public-rest-hang.ts measured no return after
 * 40s; unbounded in theory). The upper layer's `withTimeout` is only a
 * `Promise.race` — the caller moves on while the underlying request still
 * hangs, holding a connection; and unwrapped call sites (re-attach reading
 * the instrument table and ticker inside `lock:close` before placing) just
 * hang along with it, past the lock's remaining lifetime; engine's close
 * slips in, and this side still places reduceOnly protection (the #522
 * window). So the timeout sits on **the single exit point**, benefiting all
 * callers.
 *
 * 8s, same as `READ_TIMEOUT_MS` throughout api: public market data is a pure
 * read, and data not fetched within 8s is useless to any caller. The
 * re-attach lock inequality relies on it: when a leg starts the lock has at
 * least ~20s left (TTL 30s − renewal threshold TTL/3), and the instrument
 * table + ticker reads before placing take at worst 16s.
 *
 * **Public REST only; no default timeout for private REST.** The private
 * side has writes: an order timeout ≠ not placed (accepted ≠ filled), and
 * the ack_unknown path relies precisely on "result unknown → look it up". If
 * the adapter took it upon itself to cut off an order underneath, the upper
 * layer would still get "unknown", plus a gratuitous class of interruptions
 * where "the request actually reached the exchange". Private-side timeouts
 * are decided by the caller via `AdapterConfig.signal` (audit L25), each per
 * the semantics of its call site. The one exception is **read-only pre-reads
 * before a write** (instrument table, account config): they share one
 * deadline that covers the pre-reads but not the POST; see core/pre-write.ts
 * (#555).
 */
export const PUBLIC_REST_TIMEOUT_MS = 8_000;

/**
 * Public REST GET: the timeout covers **the whole response** (headers + full
 * body), not just waiting for headers — a body that stalls after headers
 * arrive hangs indefinitely too (Bun 1.3 tested: `AbortSignal.timeout` cuts
 * off both phases, throwing a DOMException with name=TimeoutError).
 *
 * Returns the parsed body (undefined if not JSON); interpreting status and
 * business codes is left to each adapter (the three have different envelope
 * shapes and rate-limit signals). Timeout throws RequestTimeoutError, other
 * transport failures throw NetworkError — neither is
 * ExchangeUnavailableError: the exchange didn't say it was unavailable; we
 * just didn't get an answer.
 */
export async function publicGet(
  exchange: ExchangeId,
  url: string,
  path: string,
  opts: {
    headers?: Record<string, string> | undefined;
    timeoutMs?: number | undefined;
  } = {},
): Promise<{ res: Response; body: unknown }> {
  const timeoutMs = opts.timeoutMs ?? PUBLIC_REST_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      ...(opts.headers ? { headers: opts.headers } : {}),
      signal,
    });
    text = await res.text();
  } catch (cause) {
    // Check signal.aborted rather than cause.name: when cut off mid-body, the
    // error name thrown varies by runtime, but the signal is ours — if it says
    // timed out, it timed out
    if (signal.aborted) {
      throw new RequestTimeoutError(
        exchange,
        `${exchange} request timed out after ${timeoutMs}ms: ${path}`,
        timeoutMs,
        { cause },
      );
    }
    throw new NetworkError(
      exchange,
      `${exchange} request failed: ${path}`,
      undefined,
      { cause },
    );
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { res, body };
}
