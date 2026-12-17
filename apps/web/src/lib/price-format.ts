import { truncTo } from './truncate';
/**
 * Decimal-place rules for prices (shared by perps, options and the
 * workbench).
 *
 * The criterion is **the contract's minimum price increment (tickSize)**, not
 * the price's magnitude: BTC's tick is 0.1, so padding to 110,431.20 adds a
 * second digit that never moves — a fake digit; ETH's tick is 0.01, so cutting
 * to 3,512.3 really loses a digit — the same magnitude rule "≥1000 gets one
 * decimal" is wrong in both directions.
 *
 * Digits must also be padded with trailing zeros (min = max): a column of
 * prices alternating 110,431 / 110,431.2 / 110,431.25 doesn't align on the
 * decimal point, and at a glance the magnitude is easy to misread.
 */

/**
 * Step string → decimal places ('0.01' → 2). Shared by price and quantity, and
 * also the digit basis for snapping to the grid before ordering
 * (snapToStep / floorToStep).
 */
export function decimalsOf(step: string | number | undefined): number {
  const s = String(step ?? '').trim();
  // Scientific notation (1e-7, produced when String() converts a numeric step)
  // counts 0 places by indexOf('.') — the order price would be rounded to an
  // integer, much worse than displaying one digit too few
  const exp = /e-(\d+)$/i.exec(s);
  if (exp) {
    const frac = (s.split(/e/i)[0] ?? '').split('.')[1]?.length ?? 0;
    return Number(exp[1]) + frac;
  }
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}

/**
 * How many decimals to show for a price. Follow tickSize when available; when
 * it isn't (contract rules still loading, the symbol delisted, the
 * workbench's market overview doesn't query the contract table at all), fall
 * back to a magnitude ladder derived from real ticks of mainstream contracts —
 * BTC-like 0.1, ETH/SOL-like 0.01, XRP-like 0.0001, DOGE-like 0.00001; no tier
 * shows fewer digits than the exchange.
 */
export function priceDecimals(
  value: number,
  tickSize?: string | number,
): number {
  const tick = Number(tickSize);
  if (Number.isFinite(tick) && tick > 0) return decimalsOf(tickSize);
  const abs = Math.abs(value);
  if (!Number.isFinite(abs)) return 2;
  if (abs >= 10_000) return 1;
  if (abs >= 100) return 2;
  if (abs >= 1) return 4;
  if (abs >= 0.01) return 5;
  return 6;
}

/**
 * Price: thousands separators + decimals per tickSize, padded with trailing
 * zeros. Extra digits are truncated, not rounded up (see truncTo)
 */
export function fmtPrice(
  v: number | string | undefined,
  tickSize?: string | number,
): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const dp = priceDecimals(n, tickSize);
  return truncTo(n, dp).toLocaleString('en-US', {
    minimumFractionDigits: dp,
    maximumFractionDigits: dp,
  });
}

/**
 * Price as stored, for one-line summaries of a single value (an option
 * TP/SL leg's "期权标记价 ≥ 0.01235"): thousands separators, **up to**
 * `maxDp` decimals (truncated, see truncTo), trailing zeros dropped.
 *
 * Not for columns — `fmtPrice` pads to the tick so a column aligns on the
 * decimal point. A summary line has nothing to align with, and padding /
 * cutting to the tick there misstates the leg: option premiums are typed
 * finer than the 4-decimal premium tick (Hoko-monitored legs don't sit on
 * the exchange's grid), and 0.01235 printed as "0.0123" reads as a
 * different trigger than the one stored (2026-11-13 demo test).
 */
export function fmtPriceExact(
  v: number | string | undefined,
  maxDp = 8,
): string {
  // Number('') is 0: an empty field is "no price", not a trigger at zero
  if (v === undefined || (typeof v === 'string' && v.trim() === '')) {
    return '—';
  }
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return truncTo(n, maxDp).toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxDp,
  });
}
