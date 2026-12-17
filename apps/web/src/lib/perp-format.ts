// Relative path rather than the `@/i18n` alias: this file is imported
// directly by the repo-root tests/, and bun only applies paths mapping to
// "files covered by the cwd's tsconfig" (same as perp-qty-unit).
import { formatDecimal } from '@hoko/schemas';
import { currentLang } from '../i18n';
import { truncFixed, truncTo } from './truncate';
/**
 * Display definitions for the perp page (shared by the market bar / order
 * book / order panel / positions table).
 *
 * Extracted for the same reason as the option version: with each of four
 * places writing its own toFixed for the same number, sooner or later you
 * get contradictions like "book shows 108,432.1, positions show 108432.05".
 *
 * Prices themselves (fmtPrice / decimalsOf) live in lib/price-format:
 * decimals follow the contract's tickSize, and the option page and
 * workspace need the same rules, so they don't belong in this perp-only
 * file.
 */

/** Quantity (in base) */
export function fmtSize(v: number | string | undefined): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  const dp = abs >= 100 ? 1 : abs >= 1 ? 3 : 4;
  return truncTo(n, dp).toLocaleString('en-US', {
    maximumFractionDigits: dp,
  });
}

/**
 * Quantity (in base), compact form: the order book is a narrow column next
 * to the order panel (212px at lg), and high-supply coins (one PEPE level
 * is in the billions) written in full would cram the "数量" (Size) and
 * "累计" (Total) columns together. Below 100k it still uses fmtSize —
 * level sizes for BTC/ETH and the like are only a few digits anyway, and
 * K/M would just lose precision.
 */
export function fmtCompactSize(v: number | string | undefined): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${truncFixed(n / 1e9, 2)}B`;
  if (abs >= 1e6) return `${truncFixed(n / 1e6, 2)}M`;
  if (abs >= 1e5) return `${truncFixed(n / 1e3, 1)}K`;
  return fmtSize(n);
}

/**
 * Compact USD amounts (24h turnover): Chinese `$82.9亿` / `$1360万`,
 * English `$8.29B` / `$13.6M`. With hundreds of contracts side by side, this
 * column's only job is "see at a glance how many orders of magnitude
 * liquidity differs" — so it must use units readers needn't convert, and
 * the two languages group magnitudes differently (亿 is 1e8, B is 1e9), so
 * it's a different set of tiers, not just a different suffix.
 */
export function fmtCompactUsd(
  v: number | string | undefined,
  /** Whether to include `$`. On the market bar the unit is already in the
      label ("24h 成交额 (USDT)" (24h turnover (USDT))), so a $ prefix would
      say the same thing twice */
  opts?: { symbol?: boolean },
): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const sym = opts?.symbol === false ? '' : '$';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  // Three significant digits; no decimals once there are enough integer
  // digits (the .0 in "$28.0亿" is noise)
  const num = (x: number) =>
    truncFixed(x, x >= 100 ? 0 : 1).replace(/\.0$/, '');
  // Tier thresholds are the magnitudes themselves: decimals are truncated
  // (see truncTo), so 9999.6 万 prints as "$9999万" rather than rounding up
  // to "$10000万", and there's no need to lower thresholds by half a step
  if (currentLang() === 'zh') {
    if (abs >= 1e8) return `${sign}${sym}${num(abs / 1e8)}亿`;
    if (abs >= 1e4) return `${sign}${sym}${num(abs / 1e4)}万`;
  } else {
    if (abs >= 1e9) return `${sign}${sym}${num(abs / 1e9)}B`;
    if (abs >= 1e6) return `${sign}${sym}${num(abs / 1e6)}M`;
    if (abs >= 1e3) return `${sign}${sym}${num(abs / 1e3)}K`;
  }
  return `${sign}${sym}${truncTo(abs, 2).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

/**
 * Settlement-currency amount, to the cent (available balance). Same numeric
 * definition as fmtUsd, but the unit is the actual settlement currency
 * rather than `$`: this balance is fetched from the exchange per currency
 * (USDT for USDT-margined contracts), and writing `$` would turn "which coin
 * is this" into a guess.
 */
export function fmtCcyAmount(
  v: number | string | undefined,
  ccy: string,
  /**
   * Decimals. Two by default (balance, fees); the positions table's margin
   * uses 4 — that column is the **actual amount used** in the margin
   * currency, and with two decimals small positions (0.0074 USDT) show 0.00
   * down the column, looking like no margin is used.
   *
   * `{ min, max }` means **variable length**: the realized PnL breakdown
   * popover uses 4–8, because its numbers must **add up** — a fee of
   * -0.04911 truncated to 4 places is -0.0491, and the three items would
   * then differ from the total in the last digit, breaking the equation
   * visibly (Bitget's own popover prints fees to 8 places for this reason).
   * Zero-padding to 4 keeps the column aligned.
   */
  dp: number | { min: number; max: number } = 2,
): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const min = typeof dp === 'number' ? dp : dp.min;
  const max = typeof dp === 'number' ? dp : dp.max;
  return `${truncTo(n, max).toLocaleString('en-US', {
    minimumFractionDigits: min,
    maximumFractionDigits: max,
  })} ${ccy}`;
}

/**
 * Signed settlement-currency amount (unrealized/realized PnL in the
 * positions table): `+12.3456 USDT`.
 *
 * Differs from `fmtSignedUsd` only in the unit: that one prefixes `$`, this
 * one suffixes the real currency. These two perp columns come from the
 * exchange in the margin currency (USDT for USDT-margined), and writing `$`
 * would assert "this is dollars" on the user's behalf — a real difference
 * for coin-margined contracts.
 *
 * **4 decimals** (same as the positions table's margin column): these
 * columns often hold the tails of small positions, and a 0.0074 USDT PnL
 * printed to two places shows `+0.00` down the column, looking like "a
 * trade for nothing". The realized PnL breakdown popover also uses 4 places
 * to decide whether the "其他" (Other) row appears (see RealizedPnlCell); if
 * the total printed only two places, the popover's three items wouldn't
 * match the number above.
 */
const SIGNED_CCY_DP = 4;

export function fmtSignedCcyAmount(
  v: string | number | undefined,
  ccy: string,
): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  // Sign from the raw value: -0.00004 truncated to four places is 0, but it
  // really is a loss (same choice as fmtPct)
  const abs = truncTo(Math.abs(n), SIGNED_CCY_DP).toLocaleString('en-US', {
    minimumFractionDigits: SIGNED_CCY_DP,
    maximumFractionDigits: SIGNED_CCY_DP,
  });
  return `${n < 0 ? '-' : '+'}${abs} ${ccy}`;
}

/** USD amount, to the cent (margin, fees) */
export function fmtUsd(v: number | string | undefined): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return `$${truncTo(n, 2).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Signed percentage (price change, ROE); the input is already a percentage
 */
export function fmtPct(v: string | number | undefined): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  // Sign from the raw value, not the truncated one: -0.004 truncated to two
  // places is 0, but it really is a drop and should show -0.00%, not +0.00%
  // (toFixed used to keep the sign; truncation would lose it)
  return `${n >= 0 ? '+' : '-'}${truncFixed(Math.abs(n), 2)}%`;
}

/**
 * Position ROE (0.0077 = +0.77%). Always defined as **unrealized PnL ÷
 * margin used**, i.e. the percentage users see on the exchange app's
 * positions page.
 *
 * Prefers the exchange's own number (OKX `uplRatio`, Bitget `profitRate`,
 * same meaning); when the upstream doesn't provide it, computes the same
 * division. The denominator **can only be marginUsed** — using notional
 * undercounts by a whole leverage multiple (+12% on a 10x position would
 * show as +1.2%), a regression check.
 *
 * The self-computed fallback fixes "OKX has percentages but Bitget's column
 * is empty in the same table": a missing upstream field, or a server mapping
 * not yet shipped, both look like that, and two rows with inconsistent
 * definitions are less trustworthy than any number. Numerator and
 * denominator share the source and currency (unrealizedPnl is in the margin
 * currency; it **must not be swapped for the USD-converted
 * unrealizedPnlUsd**), so the fallback differs from the upstream value only
 * by rounding.
 */
export function pnlRatio(p: {
  unrealizedPnlRatio?: string;
  unrealizedPnl?: string;
  marginUsed?: string;
}): number | undefined {
  // Empty string counts as "not given": `Number('')` is 0, and checking
  // isFinite directly would show absence as +0.00%
  const raw = (p.unrealizedPnlRatio ?? '').trim();
  const upstream = Number(raw);
  if (raw !== '' && Number.isFinite(upstream)) return upstream;
  const pnl = Number(p.unrealizedPnl);
  const margin = Number(p.marginUsed);
  // Without margin (or margin 0), leave it empty truthfully: better nothing
  // than a number computed with the wrong denominator
  if (!Number.isFinite(pnl) || !(margin > 0)) return undefined;
  return pnl / margin;
}

/**
 * Signed USD (unrealized PnL). `dp` decimals, truncated; the review's realized
 * PnL column asks for 5 — small closes' and funding's tails vanish at 2
 */
export function fmtSignedUsd(v: string | number | undefined, dp = 2): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const abs = truncTo(Math.abs(n), dp).toLocaleString('en-US', {
    minimumFractionDigits: dp,
    maximumFractionDigits: dp,
  });
  return `${n < 0 ? '-' : '+'}$${abs}`;
}

/**
 * The **full** USD amount behind a truncated `fmtUsd` / `fmtSignedUsd`, for
 * the hover / tap reveal (`ExactAmount`). Works on the server's decimal
 * string digit by digit — going through `Number` would put back the float
 * tail the string was written to avoid. At least 2 decimals, so it reads
 * the same as the truncated form whenever there's nothing more to show.
 */
export function fmtExactUsd(
  v: string | undefined,
  { signed = false }: { signed?: boolean } = {},
): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(v?.trim() ?? '');
  if (!m) return '—';
  const [, minus = '', int = '0', frac = ''] = m;
  const zero = /^0*$/.test(int + frac);
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const body = `$${grouped}.${frac.padEnd(2, '0')}`;
  if (minus && !zero) return `-${body}`;
  return signed ? `+${body}` : body;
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

/**
 * String sent for a plan order's trigger price: **not aligned to tick, and
 * not rounded to the tick's decimals either**.
 *
 * Both exchanges infer rises-to/falls-to from "trigger price vs current
 * price at placement", and when the tick is a power of 10, "rounding to the
 * tick's decimals" ≡ "aligning to the nearest tick": with current price
 * 84471.13, tick 0.1, an input of 84471.14 (meant as "rises to") would be
 * printed as 84471.1, and the server would then judge it "falls to" — this
 * panel doesn't declare intended direction, the server's breach check can't
 * catch it, and the order goes out with the opposite meaning. Directional
 * rounding can only happen on the server, which has the current price
 * (alignTriggerAway in lib/perp-plan.ts).
 *
 * Decimals are max(tick decimals, 8): 8 is the floor (don't regress to
 * pre-#399, which cut real digits off low-priced coins with finer ticks);
 * with a finer tick it follows the tick, removing only floating-point tails
 * without changing the value.
 */
export function planTriggerPriceStr(raw: string | number, priceDp: number) {
  return decStr(Number(raw), Math.max(priceDp, 8));
}

/** BTC-USDT-PERP → { base: 'BTC', quote: 'USDT' } */
export function parsePerpSymbol(symbol: string): {
  base: string;
  quote: string;
} {
  const [base = '', quote = 'USDT'] = symbol.split('-');
  return { base, quote };
}

/**
 * Which data the "逐仓/全仓 + 倍数" (isolated/cross + multiplier) badge on
 * an open-order row uses.
 *
 * **Prefers the order's own frozen values** (`orders.margin_mode` /
 * `orders.leverage`, declared at placement), falling back to the contract's
 * current position row only when absent. Two levels rather than one because
 * each source has its own blind spot:
 * - the order side exists only on rows after migration 0033; historical
 *   rows are always absent;
 * - the position side requires the contract to actually have a position
 *   right now — an unfilled opening order matches nothing and the badge
 *   disappears entirely (users can't see whether they placed cross or
 *   isolated, as in the 2026-09-10 production screenshot), and it gives the
 *   **current** account settings, which differ from what the order actually
 *   sent if leverage was changed meanwhile.
 *
 * Source selection is **all-or-nothing, not per field**: with order-side
 * values the multiplier may still be absent (leverage is optional in the
 * request, absent = keep the exchange's existing setting; close orders and
 * child orders sent on the user's behalf only have the mode), and filling in
 * the position's multiplier would print "this order's frozen mode + the
 * current multiplier under another mode" — each true, but false together.
 * Better to print just the mode.
 */
export function orderLeverageBadge(
  order: { marginMode?: 'cross' | 'isolated'; leverage?: number },
  pos: { marginMode?: 'cross' | 'isolated'; leverage?: number } | undefined,
): { marginMode?: 'cross' | 'isolated'; leverage?: number } {
  const src =
    order.marginMode !== undefined || order.leverage !== undefined
      ? order
      : pos;
  return {
    ...(src?.marginMode !== undefined ? { marginMode: src.marginMode } : {}),
    ...(src?.leverage !== undefined ? { leverage: src.leverage } : {}),
  };
}

/**
 * **Compact badge** text for advanced limit types (the order-type cell in
 * open orders / order history).
 *
 * All three values are industry terms written the same in both languages,
 * so literals are returned directly, not via the dictionary — the order
 * panel's three long labels ("只做 Maker（Post Only）" (Maker only (Post
 * Only))…) are for the select dropdown and would always wrap in a 0.75fr
 * table column.
 *
 * `gtc` and absent both return `undefined`: a plain limit order needs no
 * badge, and "no badge" itself means "good till cancelled". **Absent isn't
 * gtc** — perp history rows persisted before this column shipped are always
 * empty, meaning "unknown"; but users read both the same way (no badge), so
 * no distinction is made here, and don't fill in a gtc for it elsewhere
 * either.
 */
export function perpTifBadge(
  tif: 'gtc' | 'ioc' | 'fok' | 'postOnly' | undefined,
): string | undefined {
  switch (tif) {
    case 'postOnly':
      return 'Post Only';
    case 'ioc':
      return 'IOC';
    case 'fok':
      return 'FOK';
    default:
      return undefined;
  }
}
