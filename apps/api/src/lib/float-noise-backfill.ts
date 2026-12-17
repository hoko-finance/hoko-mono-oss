import { formatDecimal } from '@hoko/schemas';

/**
 * The **pure function** part of the existing float-tail backfill (Issue
 * #413): criterion and rewrite. The script is in
 * `scripts/backfill-float-noise.ts`; this lives in src to be typechecked and
 * directly testable (the script connects to the DB on import).
 *
 * ## Criterion: > 15 significant digits
 * A double reliably represents at most 15 significant digits, and exchange
 * prices/quantities never get that long — anything longer can only be a tail
 * jittered out by 12-digit fixed-point stringification before #399
 * (`84471.130000000005`). Values with ≤ 15 digits are never touched,
 * including legitimate spellings with trailing zeros like `0.10`: that's just
 * a different spelling, not noise, and changing it would rewrite someone
 * else's row for no reason.
 */

export const SIG_DIGITS = 15;

/**
 * Upper bound on relative error of rounding to 15 digits is 5e-15; beyond
 * that it's no longer "trimming a tail" but changing the number
 */
export const MAX_REL_DIFF = 1e-14;

const DECIMAL = /^-?\d+(\.\d+)?$/;

/**
 * Significant digit count of a decimal string (excluding sign, decimal point,
 * leading zeros, trailing zeros)
 */
export function sigDigits(s: string): number {
  return s
    .replace(/^-/, '')
    .replace('.', '')
    .replace(/^0+/, '')
    .replace(/0+$/, '').length;
}

/**
 * Decimal string with > 15 significant digits → the string with its tail
 * removed; undefined when no change is needed.
 *
 * The rewrite definition is #400's `formatDecimal` (keep 15 significant
 * digits, shortest representation, no exponent): dp is set to 100 so only the
 * "15 significant digits" step takes effect — a decimal-places cap must not
 * cut low-priced coins' real fine digits.
 *
 * @throws Error relative error after rewrite ≥ 1e-14 (meaning the criterion
 *   is wrong; must stop)
 */
export function denoise(s: string): string | undefined {
  if (!DECIMAL.test(s) || sigDigits(s) <= SIG_DIGITS) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n) || n === 0) return undefined;
  const out = formatDecimal(n, 100);
  if (out === s) return undefined;
  const rel = Math.abs(Number(out) - n) / Math.abs(n);
  if (!(rel < MAX_REL_DIFF)) {
    throw new Error(`relative diff out of bound: ${s} -> ${out} (${rel})`);
  }
  return out;
}

/**
 * In jsonb, only values under these key names change: all price/qty fields
 * (conditional order spec and state, order submission, plan order intent,
 * amendment audit legs). Ids, idempotency keys and percentages
 * (`value`/`callbackPct`/`ratioPct`) are all excluded — no regex replace over
 * whole jsonb; getting one key wrong costs more than leaving the tail.
 *
 * Why it must be a whitelist (measured by scanning all keys in the dev DB,
 * 2026-09-24): the most common strings with > 15 significant digits are
 * `exchangeOrder.orderId` / `canceledConflicts[].exchangeOrderId` — 19-digit
 * exchange order ids, which a "long number → keep 15 digits" rewrite would
 * corrupt. The other kind is `state.lastRescaledAvgPrice` (the real precision
 * of a weighted average over multiple fills, same as
 * orders.avg_fill_price), also not on the list.
 */
export const PRICE_QTY_KEYS: ReadonlySet<string> = new Set([
  'price',
  'triggerPrice',
  'orderPrice',
  'refPrice',
  'activationPrice',
  'anchorPremium',
  'baseQty',
  'quantity',
  'effectiveTriggerPrice',
  'trailingExtreme',
  'tpslAnchorPrice',
  'breakevenFloor',
  // The "absolute" track of a trailing order's callback/limit offset: a price
  // spread, also in price units. The source of those two dev DB rows with
  // `24.150000000000002` (2026-09-16, smoke account, both cancelled) couldn't
  // be traced — in current code api/engine both pass the requested value
  // through as is, no arithmetic
  'callbackAbs',
  'limitOffsetAbs',
  // Hard stop line of a trailing leg (#225): absolute price
  'hardStopPrice',
]);

export interface JsonChange {
  path: string;
  from: string;
  to: string;
}

/**
 * Recursively rewrite a jsonb value: returns the new value; each change is
 * pushed onto `changes` (path + before/after)
 */
export function rewriteJson(
  v: unknown,
  path: string,
  changes: JsonChange[],
): unknown {
  if (Array.isArray(v)) {
    return v.map((x, i) => rewriteJson(x, `${path}[${i}]`, changes));
  }
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === 'string' && PRICE_QTY_KEYS.has(k)) {
        const d = denoise(x);
        if (d !== undefined) {
          changes.push({ path: `${path}.${k}`, from: x, to: d });
          out[k] = d;
          continue;
        }
      }
      out[k] = rewriteJson(x, `${path}.${k}`, changes);
    }
    return out;
  }
  return v;
}
