import { PreWriteTimeoutError } from '@hoko/exchange-adapters';

/**
 * "Pre-write read timeout" = the unified definition of **definitely not
 * placed** (Issue #560).
 *
 * Private adapter write methods are all "all pre-reads → gate → exactly one
 * POST", with pre-reads sharing one deadline (adapter core/pre-write.ts,
 * #555). When the deadline hits they throw `PreWriteTimeoutError`: at that
 * point not a single byte has been written to the exchange. Previously no
 * caller distinguished it, and all fell into "everything else is outcome
 * unknown" → ack_unknown. In the plan-order ledger ack_unknown is terminal on
 * replay, and reconciliation only closes it out as placed, so the same leg of
 * the same batch being re-attached could never be placed again under this
 * template version (replay always 502).
 *
 * **Red line**: recognize only this one class. The POST's own timeout /
 * network interruption / withTimeout race timeout (plain Error) are still
 * outcome unknown and stay ack_unknown — accepted ≠ filled.
 *
 * Usage convention: test for it only on failures of **the order call
 * itself**. In each order try block there's no other exchange write after
 * placing (only reads and DB writes follow), so seeing it in the catch means
 * it came from that one call; anyone adding a write to the try block must
 * first narrow this check to that one call.
 */
export function isPreWriteTimeout(err: unknown): err is PreWriteTimeoutError {
  return err instanceof PreWriteTimeoutError;
}

/**
 * Reject reason recorded on ledger / order rows, also the error code
 * returned to the frontend
 */
export const PRE_WRITE_TIMEOUT = 'pre_write_timeout';

/**
 * Status code returned to the frontend: 409, same tier as `lock_lost` —
 * "definitely not done this time, nothing changed on the exchange, safe to
 * retry directly". Being 4xx is deliberate: the frontend's
 * `isDeterministicPerpReject` uses it to switch to a new idempotency key (5xx
 * keeps the key, reserved for outcome unknown). Not 422: here 422 has always
 * meant "the exchange / validation explicitly rejected it; retrying as is
 * gets rejected again".
 */
export const PRE_WRITE_TIMEOUT_STATUS = 409;

/**
 * Status code returned when idempotent replay hits a `rejected` row.
 *
 * The two "definitely not placed, safe to retry" kinds that return 409 on
 * first send (`pre_write_timeout` / `lock_lost`) also return 409 on replay —
 * otherwise the same key gets 409 first and 422 on replay, giving the
 * frontend two different instructions (the same kind of inconsistency as
 * #560 L1). The ledger's `lock_unavailable` (Redis unavailable during the
 * pre-send gate renewal, #547 item 8) also returns 409 on first send (see
 * placePerpPlanOrder), so it belongs in this tier. All other reject reasons
 * stay 422.
 */
export function rejectedReplayStatus(
  reason: string | null | undefined,
): 409 | 422 {
  return reason === PRE_WRITE_TIMEOUT ||
    reason === 'lock_lost' ||
    reason === 'lock_unavailable'
    ? 409
    : 422;
}
