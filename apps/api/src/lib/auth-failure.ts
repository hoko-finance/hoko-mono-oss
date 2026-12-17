/**
 * Exchange auth failure → public reason code. Every "what code should an
 * `AuthError` return" goes through here.
 *
 * Why not always `invalid_key`: an egress IP missing from the Key's whitelist
 * is also an AuthError, but the Key itself is fine — the frontend, seeing
 * invalid_key, steers the user to rebind, the new Key still isn't
 * whitelisted, and they go round in circles (Issue #407 / #410). An IP
 * rejection returns `ip_rejected`, and the frontend steers to adding the
 * whitelist entry.
 *
 * Both codes are 422: the order definitely wasn't sent, so retrying with a
 * new idempotency key is safe (the frontend's isDeterministicPerpReject
 * checks 4xx); this holds for ip_rejected too.
 */
// Implemented in adapters (engine needs it for the account fault period too,
// #416); api keeps its entry point and the rationale above here; api's
// consolidation check (source scan in auth-failure.test.ts) still recognizes
// this name
export { authFailureCode } from '@hoko/exchange-adapters';
