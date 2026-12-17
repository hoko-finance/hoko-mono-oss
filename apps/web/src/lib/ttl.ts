/**
 * Shared conversion for the "订单有效期" (order TTL) input (option pro order
 * panel + perp order panel).
 *
 * Each panel's outer box styling lives in its own layout (options use the h-12
 * of `FIELD_BOX_CLS`, perps use the panel's own `Field`), so **markup is not
 * shared**; what's shared is the regex and unit conversion here — copying
 * those two lines makes a second twin implementation, and once they drift,
 * "what the user typed" and "what the server received" differ by 60x in some
 * unit.
 */

/**
 * TTL input unit. Minutes are the base unit; the `ttlMinutes` request field is
 * always in minutes
 */
export type TtlUnit = 'min' | 'hour';

/**
 * TTL input: positive integer, at most 4 digits (enough for minutes or hours).
 *
 * Non-matching keystrokes are **dropped entirely** rather than clearing the
 * input — one wrong key shouldn't wipe a number already typed. The upper bound
 * is enforced as a fallback by the server's `PERP_MAX_TTL_MINUTES` (4 digits x
 * hours reaches 1.1 years, which isn't a TTL but never-expire, and the way to
 * express that is leaving it empty).
 */
export const TTL_INPUT_RE = /^\d{0,4}$/;

/**
 * Input string + unit → minutes; **empty / zero / invalid all return
 * `undefined`** (= no TTL).
 *
 * "Left empty" and "typed 0" are deliberately folded into the same value: in
 * both cases the user means "no TTL", and the request field is `positive()`, so
 * sending 0 gets rejected by zod as a 400 with no business code.
 */
export function ttlToMinutes(input: string, unit: TtlUnit): number | undefined {
  const n = Number(input);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return unit === 'hour' ? n * 60 : n;
}
