/**
 * Expiry-time parsing for unified option symbols (pure, no IO).
 *
 * Why attach/rebind needs it: `conditional_orders.expires_at` is a leg's
 * expiry cleanup — without it the leg stays in the monitor's active set,
 * polled forever. On the immediate order path `expiryTs` comes in with the
 * request (the expiry the user picked on the chain), but **attach and rebind
 * build legs on an existing order**, with only `orders.symbol` at hand and
 * no original request — so it must be parsed back from the symbol.
 *
 * The date segment of unified symbols is DDMMMYY (`BTC-27MAR26-70000-C` /
 * USD-margined `BTC_USD-27MAR26-70000-C`), consistent with what
 * `okxDateToUnified` produces; **exchange expiry is fixed at UTC 08:00**
 * (the same fact as audit L-19 in markets.ts).
 *
 * Anything unparseable returns `undefined` rather than throwing or guessing:
 * callers handle absence explicitly (no `expires_at` written; the leg is
 * cleaned up via other paths), whereas a wrongly guessed expiry would expire
 * the leg early and silently strip the user's protection — worse than not
 * writing it.
 */

const MONTHS = [
  'JAN',
  'FEB',
  'MAR',
  'APR',
  'MAY',
  'JUN',
  'JUL',
  'AUG',
  'SEP',
  'OCT',
  'NOV',
  'DEC',
] as const;

/**
 * Same shape as `optionSymbol` in `apps/api/src/routes/options.ts` (the first
 * segment may carry `_USD*` for linear/USD-margined), except the date segment
 * is split into three capture groups.
 */
const OPTION_SYMBOL_RE =
  /^[A-Z0-9]+(?:_USD[A-Z]*)?-(\d{2})([A-Z]{3})(\d{2})-\d+(?:\.\d+)?-[CP]$/;

/** Exchange options all settle at UTC 08:00 */
const SETTLEMENT_HOUR_UTC = 8;

/**
 * `BTC-27MAR26-70000-C` → the contract's expiry as a millisecond timestamp
 * (2026-03-27T08:00:00Z). Non-option symbols and invalid dates (e.g.
 * `31FEB26`) return `undefined`.
 */
export function optionExpiryTsFromSymbol(symbol: string): number | undefined {
  const m = OPTION_SYMBOL_RE.exec(symbol);
  if (!m) return undefined;
  const [, dd, mon, yy] = m;
  if (!dd || !mon || !yy) return undefined;

  const monthIdx = (MONTHS as readonly string[]).indexOf(mon);
  if (monthIdx < 0) return undefined;

  const day = Number(dd);
  const year = 2000 + Number(yy);
  const ts = Date.UTC(year, monthIdx, day, SETTLEMENT_HOUR_UTC);

  // `Date.UTC` **silently carries over** overflow like 31FEB (→ March 3);
  // without reading it back you get a valid-looking expiry in the wrong month
  const d = new Date(ts);
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== monthIdx ||
    d.getUTCDate() !== day
  ) {
    return undefined;
  }
  return ts;
}
