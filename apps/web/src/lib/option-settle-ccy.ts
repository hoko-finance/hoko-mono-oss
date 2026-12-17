import type { OptionSettle } from '@hoko/schemas';

/**
 * Settlement currency name for USD-margined options, per exchange. Used both
 * for display and for **filtering account balance rows**
 * (`coinBalances[].currency`), so it must be a currency name that actually
 * exists in the account, not the literal value from the exchange's
 * instrument metadata.
 *
 * - Deribit `BTC_USDC-…` → metadata settleCcy is `USDC`, and the account
 *   does have a USDC row; the two agree.
 * - OKX `BTC-USD_UM-…` → metadata settleCcy's literal value is **`USD`**
 *   (measured with `apps/api/scripts/diag-settle-ccy.ts`; see also
 *   `/api/v5/public/instruments`). But the OKX unified account has **no**
 *   balance row named USD — USD is a unit of account, not a holdable coin;
 *   the margin this family actually uses is **USDC**. Filtering balance rows
 *   by a copied `USD` always comes up empty, showing as "可用 0 USD ·
 *   超出可买上限" (Available 0 USD · exceeds max buyable).
 *
 * ⚠️ Two dead ends not to revisit:
 * ① Don't substitute account-level available margin. Measured (twice,
 *    2026-08-26 and 2026-09-07): an acctLv=2 account had ~5000 USDT and
 *    `getAccountMargin()` reported available=5000, yet OKX still reported
 *    `max-avail-size.availBuy = 0` for `_UM` options (the same account's
 *    coin-margined family reported 0.99596587, matching the BTC balance row
 *    exactly) — USDT can't buy this family, and inferring from account-level
 *    margin gives a false "affordable".
 * ② The balance row is only a necessary condition. "How much can actually be
 *    bought" is decided only by the exchange's max-avail style endpoints
 *    (OKX `/api/v5/account/max-avail-size`); inferring from balances is
 *    always an approximation.
 *
 * Exchanges not in the table fall back to `USDC`: for a newly integrated
 * exchange without an entry, a common value beats rendering undefined.
 */
const USD_SETTLE_CCY: Record<string, string> = {
  okx: 'USDC',
  deribit: 'USDC',
};

export function usdSettleCcy(exchange: string): string {
  return USD_SETTLE_CCY[exchange] ?? 'USDC';
}

/**
 * Settlement currency name for this order: coin-margined = the underlying
 * coin (same on both exchanges, BTC / ETH); USD-margined = per exchange (see
 * `usdSettleCcy`).
 */
export function settleCcyOf(
  exchange: string,
  settle: OptionSettle,
  underlying: string,
): string {
  return settle === 'coin' ? underlying : usdSettleCcy(exchange);
}

/**
 * The exchange's literal settle value → the currency name in account balance
 * rows.
 *
 * For callers that "only have `InstrumentMeta.settle`, not the
 * `OptionSettle` enum" (e.g. the amend dialog). The only value needing
 * translation is OKX's `USD` (see the comment above); coin-margined
 * `BTC`/`ETH` and Deribit's `USDC` already match the balance row names and
 * are returned as is.
 */
export function balanceCcyOf(exchange: string, settleCcy: string): string {
  return settleCcy === 'USD' ? usdSettleCcy(exchange) : settleCcy;
}
