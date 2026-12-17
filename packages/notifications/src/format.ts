/**
 * Shared fragments of notification copy.
 *
 * Kept here rather than assembled in each `notify-events.ts`: both api
 * (fills, expiry) and engine (TP/SL, liquidation alerts) put a "which
 * account is this" line in the body, and two separate copies would sooner or
 * later grow into two formats, while users see one notification list.
 */

import { type NotifyLang, nt } from './i18n';

export interface NotificationAccount {
  /** Exchange id (okx / bitget / deribit …), uppercased for display */
  exchange: string;
  /**
   * Display mask (first 5 chars + 5 asterisks, fixed length 10). When two
   * accounts are bound on the same exchange, this is the user's **only** clue
   * to "which one" — the exchange name alone says nothing.
   */
  apiKeyMasked?: string | null;
  /**
   * Whether demo trading. ⚠️ Where the value comes from matters:
   * - **Order/fill** events take `orders.simulated` (snapshot frozen at order
   *   time). Never compute it by joining `exchange_accounts` — re-binding the
   *   account flips that column and would retroactively rewrite the
   *   environment label on historical fills (see the orders.simulated
   *   comment).
   * - **Position/conditional-order** events take
   *   `exchange_accounts.simulated`. Those rows are either rebuilt wholesale
   *   every sync round or fired live against the current binding, so the
   *   current value is the right one.
   */
  simulated: boolean;
}

/**
 * The "which account" line: `BITGET · bg_1a*****（模拟盘）` (demo).
 *
 * On its own line rather than appended to the fill details: exchange + key is
 * **locating info**, a separate matter from "how much filled at what price";
 * mixed into one line, the reader has to skip a run of asterisks to find the
 * price.
 */
export function accountLine(
  account: NotificationAccount,
  lang: NotifyLang,
): string {
  const parts = [account.exchange.toUpperCase()];
  if (account.apiKeyMasked) parts.push(account.apiKeyMasked);
  return (
    parts.join(' · ') + (account.simulated ? nt(lang, 'account-demo') : '')
  );
}

/**
 * Joins body lines into one block (empty lines are dropped to avoid awkward
 * gaps)
 */
export function bodyLines(...lines: (string | null | undefined)[]): string {
  return lines.filter((l): l is string => Boolean(l)).join('\n');
}

/**
 * The "how much did this one make" line:
 * `本笔盈亏 +12.3500 USDT（价格 +1.25%，收益率 +12.50%，未计手续费）`
 * (PnL +12.3500 USDT (price +1.25%, ROE +12.50%, before fees)).
 *
 * Kept here rather than in each `notify-events.ts` for the same reason as the
 * account line: TP/SL trigger notifications have three unrelated sources
 * (engine platform legs, engine plan-order fast path, api-claimed child
 * orders), plus fill reports; four separate copies would grow four ways of
 * saying the same thing.
 *
 * ## The basis must be stated in the copy
 * This number uses the **exchange's basis**: position average price × the
 * quantity closed this time, **excluding fees** (see closePnl in
 * `@hoko/position-risk`). The in-app review page uses another basis (FIFO
 * lot cost + net of fees on both sides), so the two numbers always differ
 * slightly. Without the "未计手续费" (before fees) label, a user facing two
 * different numbers can only conclude "the platform got it wrong".
 *
 * ## Both percentages must be labeled
 * "价格" (price) is the unleveraged **market** move (independent of position
 * direction; a falling price prints negative even for a short); "收益率"
 * (ROE) is leveraged and signed by position direction (same basis as the
 * position card in exchange apps). On a 10x position the two differ tenfold;
 * print one bare percentage and the user will never reconcile it with the
 * app. So a short's take-profit prints "价格 -1.00%，收益率 +10.00%" — opposite
 * signs are correct. ROE is shown only when the pre-close leverage is
 * available (see ClosePnl.roe); otherwise only the price one is printed.
 *
 * Amounts always have four decimals (product requirement, 2026-09-25). If
 * even four can't show it (|PnL| < 0.00005), print "盈利/亏损不足 0.0001"
 * (profit/loss under 0.0001).
 */
export function pnlLine(
  pnl: {
    pnl: number;
    currency: string;
    priceChangeRatio?: number | undefined;
    roe?: number | undefined;
  },
  lang: NotifyLang,
): string {
  const detail = [
    pnl.priceChangeRatio !== undefined
      ? nt(lang, 'pnl-price-pct', { pct: signedPct(pnl.priceChangeRatio) })
      : undefined,
    pnl.roe !== undefined
      ? nt(lang, 'pnl-roe-pct', { pct: signedPct(pnl.roe) })
      : undefined,
    nt(lang, 'pnl-before-fees'),
  ]
    .filter((x): x is string => x !== undefined)
    .join(nt(lang, 'pnl-detail-sep'));
  const abs = Math.abs(pnl.pnl);
  /**
   * Non-zero but zero after rounding to four places: printing as is gives
   * `-0.0000` — a signed zero that reads as "lost 0", when it actually lost,
   * just too little to print (a demo close of 0.0001 BTC off by $0.1 is
   * −0.00001; actually hit this). Say "under the smallest printable unit"
   * instead, stating the direction in words rather than via a minus sign
   * hanging in front of a zero
   */
  if (abs > 0 && Number(abs.toFixed(PNL_DECIMALS)) === 0) {
    return nt(lang, 'pnl-realized-under', {
      direction: nt(lang, pnl.pnl > 0 ? 'pnl-profit' : 'pnl-loss'),
      amount: (10 ** -PNL_DECIMALS).toFixed(PNL_DECIMALS),
      currency: pnl.currency,
      detail,
    });
  }
  // Always signed: without `+` on positives, "盈亏 12.35" (PnL 12.35) reads
  // like "亏了 12.35" (lost 12.35)
  const sign = pnl.pnl > 0 ? '+' : pnl.pnl < 0 ? '-' : '';
  return nt(lang, 'pnl-realized', {
    amount: `${sign}${abs.toFixed(PNL_DECIMALS)}`,
    currency: pnl.currency,
    detail,
  });
}

const PNL_DECIMALS = 4;

/**
 * Signed percentage, two decimals: 0.0125 → `+1.25%`.
 *
 * Same pitfall as amounts: non-zero values that round to 0 print as `-0.00%`.
 * Rewritten as `-<0.01%`, keeping the direction without pretending it's
 * flat.
 */
function signedPct(ratio: number): string {
  const pct = ratio * 100;
  const abs = Math.abs(pct);
  const sign = pct > 0 ? '+' : pct < 0 ? '-' : '';
  if (abs > 0 && Number(abs.toFixed(2)) === 0) return `${sign}<0.01%`;
  return `${sign}${abs.toFixed(2)}%`;
}
