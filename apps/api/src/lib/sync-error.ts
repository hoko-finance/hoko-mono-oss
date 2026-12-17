import {
  AuthError,
  InvalidOrderError,
  NetworkError,
  NormalizedError,
  RateLimitError,
  RequestTimeoutError,
} from '@hoko/exchange-adapters';
import { authFailureCode } from './auth-failure';

/**
 * Public reason codes for sync failures.
 *
 * - `error`: **the key for panel copy**, a narrow and stable value set
 *   (invalid_key / ip_rejected / exchange_unavailable / normalized reject
 *   reasons); the frontend picks the message and guidance from it (an invalid
 *   key should guide rebinding; an IP rejection should guide allowlisting and
 *   **must not** guide rebinding).
 * - `detail`: a deterministic short code for **what exactly happened this
 *   time** (e.g. contract_meta_unavailable, exchange business code 51027,
 *   timeout). Why it was added: `error` folds every non-auth failure into
 *   `exchange_unavailable`, so the user always sees "exchange temporarily
 *   unavailable, retrying automatically", while the real cause (e.g. we
 *   failed-closed on a contract ourselves) stayed only in server logs, and
 *   production debugging meant digging through logs to know whether to wait.
 *
 * detail holds **codes** only, never upstream free text (sMsg may carry
 * account/order details), so it always passes an allowlist regex; anything
 * non-conforming is treated as absent — better one clue fewer than unknown
 * text in the ack.
 */
export interface SyncErrorCodes {
  error: string;
  detail?: string;
}

/**
 * detail shapes allowed in the ack: short machine-readable codes (business
 * codes are all digits, internal codes are lowercase with underscores)
 */
const DETAIL_RE = /^[a-z0-9_]{1,48}$/i;

function safeDetail(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return DETAIL_RE.test(raw) ? raw : undefined;
}

/**
 * Two kinds of timeout: api's own withTimeout throws a bare Error (see
 * option-activity/perp-activity), recognizable only by message; the adapter's
 * per-request public REST deadline (#546) throws RequestTimeoutError. The
 * latter subclasses NetworkError and must be recognized **before** the
 * NetworkError branch, or it folds into network_error and production can't
 * tell "can't connect" from "no response in time".
 */
function isTimeout(err: unknown): boolean {
  return (
    err instanceof RequestTimeoutError ||
    (err instanceof Error && err.message.startsWith('timeout after'))
  );
}

/**
 * Sync failure → public reason codes. Classification order is priority: auth
 * failures must be able to guide rebinding; deterministic rejects keep the
 * normalized reason (so the panel shows the business reason, not "upstream is
 * down"); everything else is exchange_unavailable plus a locatable detail.
 */
export function syncErrorCodes(err: unknown): SyncErrorCodes {
  // An IP rejection is also an AuthError, but the key itself is fine and
  // rebinding won't help (Issue #407) — the code comes from the same place as
  // in the order flow (authFailureCode)
  if (err instanceof AuthError) {
    return { error: authFailureCode(err), detail: safeDetail(err.raw?.code) };
  }
  if (err instanceof InvalidOrderError) {
    return { error: err.reason, detail: safeDetail(err.raw?.code) };
  }
  if (err instanceof RateLimitError) {
    return { error: 'exchange_unavailable', detail: 'rate_limited' };
  }
  if (isTimeout(err)) {
    return { error: 'exchange_unavailable', detail: 'timeout' };
  }
  if (err instanceof NetworkError) {
    return {
      error: 'exchange_unavailable',
      detail: safeDetail(err.raw?.code) ?? 'network_error',
    };
  }
  if (err instanceof NormalizedError) {
    return { error: 'exchange_unavailable', detail: safeDetail(err.raw?.code) };
  }
  return { error: 'exchange_unavailable' };
}
