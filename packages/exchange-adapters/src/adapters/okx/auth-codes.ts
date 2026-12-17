/**
 * OKX auth-class error codes. Shared by REST place / query and private WS
 * login (#420). Kept in a separate file because rest-private.ts itself
 * imports ws-private.ts, so importing the other way would be a circular
 * dependency.
 */

/**
 * REST auth-class error codes (50100–50119: key / signature / timestamp /
 * passphrase / environment mismatch, etc.)
 */
export function isOkxAuthCode(code: string): boolean {
  const n = Number(code);
  return n >= 50100 && n <= 50119;
}

/**
 * Codes for a rejected private WS login that **really are about the key
 * itself** (error-codes.md › WebSocket common): 60005 invalid apiKey, 60007
 * invalid signature (wrong secret), 60024 wrong passphrase, 60032 API key
 * does not exist.
 *
 * 60032 is measured (2026-09-24, demo and live, random fake key): it returns
 * `{"event":"error","code":"60032","msg":"API key doesn't exist"}` and then
 * closes the connection with 4001 `Login failed.`. The same run also showed
 * **key existence is checked before the timestamp** (a timestamp set back 1
 * hour still gets 60032), so timestamp codes only show up for a real key
 * with a wrong clock.
 *
 * Deliberately **excluded**:
 * - 60009 "login failed" — generic code, cause not discernible. The docs' WS
 *   code table has no IP-allowlist entry; if an IP rejection lands here,
 *   classifying it as invalid_key sends the user off to re-create the key
 *   (the old #407 trap);
 * - 60004 / 60006 invalid / expired timestamp — our clock's problem, not the
 *   user's key.
 */
const OKX_WS_KEY_REJECT_CODES = new Set(['60005', '60007', '60024', '60032']);

/**
 * Whether a private WS error frame counts as an auth failure. REST code
 * ranges count too: if a WS frame carries 50110 (IP not allowlisted), the
 * original code is kept so isIpRejection can recognize ip_rejected.
 */
export function isOkxWsAuthCode(code: string): boolean {
  return OKX_WS_KEY_REJECT_CODES.has(code) || isOkxAuthCode(code);
}
