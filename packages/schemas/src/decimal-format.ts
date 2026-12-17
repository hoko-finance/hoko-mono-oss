/**
 * The **single implementation** of number → decimal string (Issue #399).
 * The planners in api / engine / schemas and exchange-adapters all take it
 * from here; don't write another copy.
 *
 * ## Why consolidate into one
 * There used to be three mutually copied implementations: api's
 * `decimalString`, engine's `decStr`, and the schemas planner's private
 * `decStr`. All three were "fixed point at dp places then strip trailing
 * zeros", and **fixed point at dp=12 prints the difference between double
 * and decimal verbatim**:
 *
 *     (84471.13).toFixed(12)  === '84471.130000000005'
 *     (46130.3).toFixed(12)   === '46130.300000000003'
 *
 * No arithmetic needed — a clean price read back from the exchange, after
 * `Number()` and stringifying at 12 places, grows a tail. About 85% of
 * five-digit prices with two decimals are hit, about 10% of four-digit ones,
 * and nothing visible at three digits or fewer, so BTC/ETH-scale prices
 * carried tails all the way into `orders.raw.tpsl`, conditional order specs,
 * acks and notification text (2026-09-23 OKX demo trading: declared SL
 * `84471.130000000005`). The schemas and engine copies did `toPrecision(15)`
 * then `toFixed(12)`, commented as "removing noise", but `Number()` turns it
 * back into the same double and toFixed reprints the noise — nothing removed.
 *
 * ## The current basis
 * 1. Round at `dp` places first (decimal cap: the caller decides how many
 *    places are meaningful for the quantity);
 * 2. Then cut to **15 significant digits**: the limit of what a double
 *    reliably represents; the few-ULP errors left by grid arithmetic
 *    (`ceil(x/0.1)*0.1`) sit in the 16th–17th digits, and this step removes
 *    them;
 * 3. Stringify as the **shortest round-trip representation** (JS's
 *    `String(number)`), expanding scientific notation to fixed point.
 *
 * With a tick / lot at hand, still prefer `gridDecimalString`: it stringifies
 * to **the step's decimals**, which are the truly meaningful digits of the
 * price; this function is the general fallback without a step.
 */

/**
 * Decimals for prices: coin-margined option quotes are "a fraction of the
 * spot price", and deep OTM contracts' best ask can be as low as 1e-9 (even
 * smaller with a market-close slippage buffer stacked on); 8 places isn't
 * enough and would misjudge underflow.
 */
export const PRICE_DP = 12;

/**
 * Significant digits a double reliably represents (see step 2 in the file
 * header)
 */
const SIG_DIGITS = 15;

/** Cap: at ≥ 1e21, Number.prototype.toFixed switches to scientific notation */
const MAX_ABS = 1e21;

/**
 * Finite number → shortest representation without scientific notation.
 * `String(1e-7) === '1e-7'`, and @hoko/schemas' decimal regex
 * (`^-?\d+(\.\d+)?$`) doesn't accept exponent form.
 */
function plainString(n: number): string {
  const s = String(n);
  const m = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/i.exec(s);
  if (!m) return s;
  const [, sign, int = '', frac = '', expStr = '0'] = m;
  const exp = Number(expStr);
  const digits = int + frac;
  // Position of the decimal point within digits: originally after int, moved
  // left/right by the exponent
  const point = int.length + exp;
  if (point <= 0) {
    return `${sign}0.${'0'.repeat(-point)}${digits}`.replace(/\.?0+$/, '');
  }
  if (point >= digits.length) {
    return `${sign}${digits}${'0'.repeat(point - digits.length)}`;
  }
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/**
 * Core formatting, **doesn't throw**: non-finite numbers become `String()`
 * as is (consistent with the old decStr; callers' own guards aren't changed
 * here). Use `decimalString` when guards are needed.
 */
export function formatDecimal(n: number, dp = PRICE_DP): string {
  if (!Number.isFinite(n)) return String(n);
  const fixed = Number(n.toFixed(Math.min(Math.max(dp, 0), 100)));
  if (fixed === 0) return '0';
  return plainString(Number(fixed.toPrecision(SIG_DIGITS)));
}

/**
 * Guarded version (audit L1 / L2):
 * - Audit L1: at ≥ 1e21 `toFixed` switches to scientific notation; letting
 *   it through means sending `'1e+21'` straight to the exchange;
 * - Audit L2: tiny positive numbers silently round to 0, and an order
 *   quantity/price of 0 is a money-semantics error.
 * Both mean "the caller's value itself is already wrong", so a RangeError is
 * always thrown rather than returning a legitimate-looking string — the call
 * site chooses a more suitable decimal count (dp) or rejects the order
 * first.
 *
 * @throws RangeError non-finite / beyond decimal-representable range /
 *   positive number rounded to 0 (underflow)
 */
export function decimalString(n: number, dp = 8): string {
  if (!Number.isFinite(n)) {
    throw new RangeError(`decimal: non-finite value ${n}`);
  }
  if (Math.abs(n) >= MAX_ABS) {
    throw new RangeError(`decimal: value out of range ${n}`);
  }
  const out = formatDecimal(n, dp);
  if (n > 0 && Number(out) === 0) {
    throw new RangeError(`decimal: underflow ${n} at dp=${dp}`);
  }
  return out;
}

/**
 * Display amounts (stat cards, summary totals, PnL): the same guards as
 * `decimalString` **except underflow**, which rounds to `'0'`.
 *
 * The underflow guard exists for order prices / quantities, where 0 is a
 * money-semantics error. For a displayed total a sub-cent value is
 * legitimate: `decimalString(total, 2)` threw on a cumulative realized PnL of
 * +0.00315086 USD and turned the whole `/positions/history` into a 500 —
 * the review tab showed only "closed trades are unavailable right now"
 * (2026-12-06, paper trading after a few tiny option round trips). It was
 * also asymmetric: −0.003 printed `'0'`, +0.003 threw.
 *
 * @throws RangeError non-finite / beyond decimal-representable range
 */
export function amountString(n: number, dp = 2): string {
  if (!Number.isFinite(n)) {
    throw new RangeError(`decimal: non-finite value ${n}`);
  }
  if (Math.abs(n) >= MAX_ABS) {
    throw new RangeError(`decimal: value out of range ${n}`);
  }
  return formatDecimal(n, dp);
}

/**
 * Decimal places of a step (tick / lot): `0.1` → 1, `1e-7` → 7, `1` → 0.
 *
 * Scientific notation must be recognized separately: a numeric step
 * stringified by `String()` is `1e-7`, and counting by `indexOf('.')` gives
 * 0 places — pinning prices to integers, far worse than a few digits of
 * noise.
 */
export function stepDecimals(step: number | string | undefined): number {
  const s = String(step ?? '').trim();
  const exp = /e-(\d+)$/i.exec(s);
  if (exp) {
    const frac = (s.split(/e/i)[0] ?? '').split('.')[1]?.length ?? 0;
    return Math.min(Number(exp[1]) + frac, PRICE_DP);
  }
  const i = s.indexOf('.');
  return i < 0 ? 0 : Math.min(s.length - i - 1, PRICE_DP);
}

/**
 * Pins `n` back onto the decimal grid defined by `step` (only removes noise,
 * doesn't change the tier)
 */
export function snapDecimals(
  n: number,
  step: number | string | undefined,
): number {
  const dp = stepDecimals(step);
  return Number(n.toFixed(dp));
}

/**
 * Price/quantity → decimal string **on the `step` grid** (the preferred
 * formatting basis for grid values).
 *
 * Cutting at the tick's decimals gives **the truly meaningful digits** of the
 * price: one more digit on a grid value is noise (2026-09-15 smoke test on
 * both exchanges: a notification printed "已撤销触发价 46130.300000000003
 * 的那条" (Canceled the one with trigger price 46130.300000000003)).
 *
 * **When step is unavailable (0 / undefined), not a single digit may be
 * cut**: `stepDecimals(undefined) = 0` would cut a 0.18 trigger price to
 * `'0'`, and 0 is exactly both exchanges' dialect for "delete this leg" —
 * protection would silently vanish. Then it falls back to `fallbackDp` via
 * `decimalString`, leaving grid alignment to the adapter.
 */
export function gridDecimalString(
  n: number,
  step: number | string | undefined,
  fallbackDp = PRICE_DP,
): string {
  const tick = Number(step);
  return tick > 0
    ? decimalString(snapDecimals(n, tick), stepDecimals(tick))
    : decimalString(n, fallbackDp);
}

/**
 * Non-throwing grid formatting (for the old decStr call sites in engine and
 * the planners): by the step's decimals when there's a step, otherwise via
 * `formatDecimal`.
 */
export function formatGridDecimal(
  n: number,
  step: number | string | undefined,
  fallbackDp = PRICE_DP,
): string {
  const tick = Number(step);
  return tick > 0
    ? formatDecimal(snapDecimals(n, tick), stepDecimals(tick))
    : formatDecimal(n, fallbackDp);
}

/**
 * Decimal cap for computed **quantity** values (subtraction, accumulation,
 * proportional splits).
 *
 * Subtraction amplifies error into the result's significant digits:
 * `12974.3 − 12974.1` is `0.19999999999890860` in double, stringified at 12
 * places as `0.199999999999` — the 15th significant digit is itself wrong,
 * and cutting significant digits can't save it. The real precision of
 * quantities comes from the exchange's lot (down to ~1e-8), so 10 places
 * hold any legal quantity while keeping this kind of error (~1e-12) out.
 * When both sides are strings, prefer `subtractDecimalStrings`, which is
 * exact.
 */
export const QTY_DP = 10;

/** Decimal places of a decimal string (`'0.010'` → 3) */
function fracDigits(s: string): number {
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}

/**
 * Decimal string → BigInt fixed point at `scale` places (the caller ensures
 * a valid decimal string)
 */
function toScaled(s: string, scale: number): bigint {
  const neg = s.startsWith('-');
  const body = neg ? s.slice(1) : s;
  const [int = '0', frac = ''] = body.split('.');
  const v = BigInt(int + frac.padEnd(scale, '0'));
  return neg ? -v : v;
}

/**
 * **Exact** subtraction of two decimal strings (`a − b`), returned as a
 * decimal string with trailing zeros stripped. For remainders like "order
 * quantity − filled quantity" where both sides are the exchange's original
 * strings: floating-point subtraction on large numbers loses down to the
 * 15th significant digit (see QTY_DP), while this loses nothing.
 * Falls back to floating point + `formatDecimal(·, QTY_DP)` when either side
 * isn't a valid decimal string.
 */
export function subtractDecimalStrings(a: string, b: string): string {
  const ok = /^-?\d+(\.\d+)?$/;
  if (!ok.test(a) || !ok.test(b)) {
    return formatDecimal(Number(a) - Number(b), QTY_DP);
  }
  const scale = Math.max(fracDigits(a), fracDigits(b));
  const d = toScaled(a, scale) - toScaled(b, scale);
  const neg = d < 0n;
  const digits = (neg ? -d : d).toString().padStart(scale + 1, '0');
  const int = digits.slice(0, digits.length - scale);
  const frac = digits.slice(digits.length - scale).replace(/0+$/, '');
  const out = frac ? `${int}.${frac}` : int;
  return neg && out !== '0' ? `-${out}` : out;
}
