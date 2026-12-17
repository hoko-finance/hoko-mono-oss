/**
 * Bitget auth error codes. Shared by REST and private WS login (#420); a
 * separate file for the same reason as okx/auth-codes.ts (rest-private.ts
 * imports ws-private.ts).
 */

/**
 * Bitget auth error codes: 40001–40015 (header/key/signature/timestamp/
 * passphrase), 40018 (IP not in allowlist; the binding route attaches an
 * egress-IP hint on this), 40037 (apikey doesn't exist), 40099 (key doesn't
 * match the request environment: a live key sent with the paptrading
 * header, or a demo key without it).
 * Classed as auth ⇒ verifyCredentials returns valid=false with the code, and
 * the binding page gives an actionable hint from it, instead of throwing
 * "exchange temporarily unreachable".
 */
export function isBitgetAuthCode(code: string): boolean {
  const n = Number(code);
  return (
    (n >= 40001 && n <= 40015) || n === 40018 || n === 40037 || n === 40099
  );
}

/**
 * Codes for private WS login rejections that **really are about the key
 * itself** (error-codes-ws.md): 30011 invalid ACCESS_KEY, 30012 invalid
 * ACCESS_PASSPHRASE, 30015 invalid signature.
 *
 * 30011 was tested (2026-09-24, demo and live, random fake key): returns
 * `{"event":"error","code":30011,"msg":"Invalid ACCESS_KEY"}` — code is a
 * **number**, so callers must normalize it to a string first; and the peer
 * **doesn't disconnect** (contrary to the docs' "server disconnects"), so
 * closing the connection is up to us. With the timestamp turned back 1 hour
 * it still returns 30011: key is checked before timestamp.
 *
 * Deliberately **not included**: 30005 "登录失败" (login failed; a generic
 * code, the failure ack in the docs example is this one, revealing no
 * cause; the WS code table has no IP-allowlist entry) and 30013 / 30014
 * timestamp invalid / expired (our clock).
 */
const BITGET_WS_KEY_REJECT_CODES = new Set(['30011', '30012', '30015']);

/**
 * Whether a private WS error frame should be judged an auth failure; REST
 * code ranges count too (40018 → ip_rejected)
 */
export function isBitgetWsAuthCode(code: string): boolean {
  return BITGET_WS_KEY_REJECT_CODES.has(code) || isBitgetAuthCode(code);
}
