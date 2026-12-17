/**
 * Shared by the amend endpoints of routes/perps.ts and routes/options.ts:
 * the 502 response declaration and the failure body. One copy on purpose —
 * `ackUnknown` is a contract with the frontend ("result unknown, refreshed,
 * check it" vs "not changed, retry"); two declarations and seven hand-written
 * pass-throughs drift one endpoint at a time, and the endpoint that drops the
 * flag is back to reporting a maybe-applied amend as a definite failure.
 */

/**
 * 502 of the amend endpoints. `ackUnknown: true` = the amend call itself
 * timed out / dropped, so the exchange **may already have applied it**
 * (2026-11-13: a Bitget plan order amend timed out here while the trigger
 * had in fact moved). The frontend must show "result unknown, refreshed,
 * please check", never "not changed, retry".
 *
 * `schema` is the route file's own order-error schema (each file's carries
 * different extra fields; both declare `ackUnknown`).
 */
export function amendUpstreamErrorResponse<S>(schema: S) {
  return {
    description:
      '上游交易所不可用；ackUnknown=true 时为「改单已送出但结果未知」，' +
      '交易所可能已改，前端须刷新核对而不是提示没改上',
    content: { 'application/json': { schema } },
  };
}

/**
 * Failure body of an amend endpoint: the error code, plus `ackUnknown` when
 * the lib layer flagged it (see amendAckUnknown in perp-tpsl-amendments).
 * The key is omitted rather than sent as false, same as before.
 */
export function amendErrorBody(r: { error: string; ackUnknown?: boolean }): {
  error: string;
  ackUnknown?: true;
} {
  return { error: r.error, ...(r.ackUnknown ? { ackUnknown: true } : {}) };
}
