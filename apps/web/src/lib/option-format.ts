import { formatDecimal } from '@hoko/schemas';
import { t } from '@/i18n';
import { truncFixed, truncTo } from './truncate';
/**
 * Display definitions for option orders/positions (shared by the open-orders
 * panel and the close dialog).
 * Units are the core issue here: coin-margined (BTC-…) quotes are "a fraction
 * of the index price", with premium and PnL in the underlying coin;
 * USD-margined (BTC_USD-…) quotes and PnL are both in USD. The two can't be
 * mixed, so symbol parsing and formatting live in one place, keeping pages
 * from each inferring different units.
 */

/** BTC-27MAR26-70000-C / BTC_USD-… → underlying, quote unit, call/put */
export function parseOptionSymbol(symbol: string) {
  const [head = '', , , cp] = symbol.split('-');
  const [asset = head] = head.split('_');
  return {
    asset,
    // USD-margined (_USD family) quotes in USD; coin-margined premium/PnL are
    // in the underlying coin
    unit: head.includes('_USD') ? 'USD' : asset,
    kind: cp === 'P' ? t('order-put') : t('order-call'),
    isPut: cp === 'P',
  };
}

/**
 * Whether an option position is bullish or bearish on the **underlying**
 * (long call / short put = long; long put / short call = short).
 *
 * "多 / 空" (long / short) on option rows is always printed by this
 * definition: `side` is the held side of the position, and printing it
 * directly shows a bought Put as "多" (long), read as bullish on the
 * underlying (the review page got this wrong, #781). The position panel,
 * close dialog and close estimate each used to have the same XOR; it's
 * consolidated here.
 */
export function isBullishOnUnderlying(
  side: 'long' | 'short',
  isPut: boolean,
): boolean {
  return (side === 'long') !== isPut;
}

/**
 * Expiry time parsing moved up to `@hoko/schemas` (the backend's settlement
 * reconciliation grace period uses the same check; if two implementations
 * drifted, the backend would write a position off as "无法归因"
 * (unattributable) while the frontend still showed "即将到期" (expiring
 * soon)). Re-exported here as is, so call sites needn't change.
 */
export { parseOptionExpiryTs } from '@hoko/schemas';

/**
 * Raw quotes may carry floating-point tails (mark price
 * 0.1015263446498747…); display is capped at 6 decimals
 */
export function fmtPx(v: string): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return String(truncTo(n, 6));
}

/** Quantity in base (on the order of 0.01 BTC), at most 6 decimals */
export function fmtQty(v: string): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return truncTo(n, 6).toLocaleString('en-US', { maximumFractionDigits: 6 });
}

/**
 * Main unrealized PnL value: 8 decimals, signed; unit follows the margin
 * type (underlying coin for coin-margined, USD for USD-margined)
 */
export function fmtSignedPnl(v: string | number, unit: string): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const abs = truncTo(Math.abs(n), 8).toLocaleString('en-US', {
    maximumFractionDigits: 8,
  });
  return `${n < 0 ? '-' : '+'}${abs} ${unit}`;
}

/**
 * One item of the PnL breakdown (close PnL / fees / other): 8 decimals like
 * `fmtSignedPnl`, but **no `+` on positives**.
 *
 * Why a separate function from the main value: the main value answers "did
 * this position make or lose money", and the sign itself is the answer; the
 * breakdown items are there to **add up to the total**, and a plus sign
 * makes `+0.00000300` and `-0.000003` different lengths in one column, hard
 * to line up by eye (same for the perp popover, see fmtCcyAmount's
 * min/max).
 */
export function fmtPnlAmt(v: string | number, unit: string): string {
  const s = fmtPnlNum(v);
  return s === '—' ? s : `${s} ${unit}`;
}

/**
 * Same as `fmtPnlAmt` but without the unit: the TP/SL card's "预期收益 {pnl}
 * {quote}" (Expected PnL) message adds the unit itself (fmtPnl in
 * PositionTpslRuleCard).
 */
export function fmtPnlNum(v: string | number): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const abs = truncTo(Math.abs(n), 8).toLocaleString('en-US', {
    maximumFractionDigits: 8,
  });
  // Sign from the raw value: -0.0000000001 truncated to 8 places is 0, but it
  // really is a loss (same as fmtSignedPnl)
  return `${n < 0 ? '-' : ''}${abs}`;
}

/**
 * Premium amount (average entry × base qty). Precision has two tiers by
 * margin type: USD-margined is money, 2 places like other USD amounts;
 * coin-margined is in the underlying coin, where 0.0001 BTC is a normal
 * premium and truncating to 2 places leaves just 0.
 *
 * **Unsigned**: opening a buy pays and opening a sell receives; this layer
 * doesn't know which, so the caller's column name says it ("开仓权利金"
 * (Opening premium) holds for both).
 */
export function fmtPremiumAmt(v: number, unit: string): string {
  if (!Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  const amt =
    unit === 'USD'
      ? truncTo(abs, 2).toLocaleString('en-US', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })
      : String(truncTo(abs, 6));
  return `${amt} ${unit}`;
}

/**
 * Mark price: 4 decimals (PRD definition); invalid values show a
 * placeholder
 */
export function fmtMarkPx(v: string): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return truncFixed(n, 4);
}

/**
 * Number → decimal string (no scientific notation, trailing zeros removed):
 * all order inputs go through here
 */
export function decStr(n: number, dp = 8): string {
  if (!Number.isFinite(n)) return '0';
  // Implementation consolidated into formatDecimal in @hoko/schemas (#399):
  // fixed-point toFixed prints binary tails with large dp and large values
  // ((84471.13).toFixed(12) = '84471.130000000005')
  return formatDecimal(n, dp);
}
