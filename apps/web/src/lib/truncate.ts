/**
 * Display rule: decimals are always **truncated**, never rounded.
 *
 * 0.0154 to two places is 0.01, not 0.02. These numbers are mostly used as
 * actionable values — available balance 0.0149 shown as 0.02, or closable size
 * 1.2349 shown as 1.235, gets the order rejected by the exchange when the user
 * trades off the displayed value; "showing slightly less than actual" is always
 * the safe side. The same rule also finally aligns the display with the
 * rounding direction of the order path (floorToStep).
 *
 * The implementation avoids `Math.trunc(n * 10 ** dp)`: binary representation
 * bites off a digit (1.15 * 100 === 114.99999999999999, truncating to 1.14).
 * toFixed to dp+6 places first to round away the float tail, then cut the
 * string — what gets cut is exactly the digits the user sees.
 */
export function truncTo(n: number, dp: number): number {
  // From 1e21 toFixed switches to scientific notation and cutting the string is
  // meaningless; at that magnitude there are no decimals to speak of anyway
  if (!Number.isFinite(n) || dp < 0 || Math.abs(n) >= 1e21) return n;
  const s = n.toFixed(Math.min(dp + 6, 100));
  const dot = s.indexOf('.');
  const cut = Number(dp === 0 ? s.slice(0, dot) : s.slice(0, dot + dp + 1));
  // Normalize a truncated -0 to 0: Intl prints it as "-0", and signed
  // formatting adds its own sign
  return cut === 0 ? 0 : cut;
}

/**
 * Truncate to dp places and pad trailing zeros ("toFixed without rounding
 * up")
 */
export function truncFixed(n: number, dp: number): string {
  return truncTo(n, dp).toFixed(dp);
}
