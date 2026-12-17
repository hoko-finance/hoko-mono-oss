import type { PerpMarginMode, PerpMaxOpenInfo } from '@hoko/schemas';
import { maxPerpQuantity, PERP_MAX_QTY_SAFETY } from '@hoko/schemas';
import { floorToStep } from '@/lib/grid';

/**
 * Convert "the max openable size asked at limit price from" into "a number
 * still trustworthy when ordering at limit price to" (#466).
 *
 * After the panel changes the limit price, the new price's answer takes a
 * 400ms debounce + one exchange round trip; during that window the panel only
 * has the old price's answer. Reusing it as is, changing the buy price from
 * 60,000 to 90,000 and clicking 100% places a 90,000 order with the 60,000
 * size — 1.5x too much, and the "保证金不足" (insufficient margin) fixed in
 * #460 comes right back.
 *
 * The rule is **the same on both sides**: a price increase shrinks
 * proportionally by from/to, a price decrease reuses as is.
 *
 * - The bulk of openable size (base) is "available ÷ (price/leverage + price ×
 *   fee rate)", ∝ 1/price on both sides: when the price rises the size shrinks
 *   by from/to; risk-limit tiers cap notional value, and after proportional
 *   shrinking the notional is unchanged, so no tier is crossed.
 * - For limits in the unfavorable direction (buy above market / sell below
 *   market) the exchange also reserves the floating loss, which makes the buy
 *   size decrease monotonically with price (lowering the buy price and reusing
 *   is always safe), while the sell size below market **rises** with price —
 *   so the Issue's "reuse as is when the sell's new price ≥ old price" is
 *   wrong: a limit sell above market moved from 60,000 to 90,000 should
 *   likewise shrink to 2/3, and reusing it as is overshoots 1.5x just the
 *   same. Shrinking the sell side by from/to on increases is provably safe
 *   (the floating-loss reserve only gets smaller as the sell price rises).
 * - Two corners remain that scaling can't cover: a buy price raised past
 *   market, a sell price lowered past market (the limit takes liquidity
 *   immediately and the exchange deducts more for floating loss). The market
 *   price isn't known here, so it can't be covered; the local estimate
 *   doesn't include this either, so falling back to it isn't safer and just
 *   loses the tier cap. The new price's answer corrects it once back; no
 *   blanking for this corner.
 *
 * `from` not positive = this answer was asked at market (the exchange computes
 * it on the limit-band side, already conservative); returned as is, keeping
 * the pre-change behavior. `to` not positive while `from` is = a limit answer
 * applied to market / an empty price box; there's no conversion between the
 * two, so both sides are blanked and the panel falls back to the local
 * estimate.
 */
export function maxOpenAtPrice(
  info: PerpMaxOpenInfo,
  from: string | undefined,
  to: string | undefined,
): PerpMaxOpenInfo {
  const fromPx = Number(from);
  if (!(fromPx > 0)) return info;
  const toPx = Number(to);
  if (!(toPx > 0)) return {};
  if (toPx <= fromPx) return info;
  const ratio = fromPx / toPx;
  const scale = (v: string | undefined) => {
    const n = Number(v);
    // Unparseable values go back to the caller as is: the panel already
    // treats non-finite values as "not given"
    return v === undefined || !Number.isFinite(n) ? v : String(n * ratio);
  };
  const buy = scale(info.buy);
  const sell = scale(info.sell);
  return {
    ...(buy !== undefined ? { buy } : {}),
    ...(sell !== undefined ? { sell } : {}),
  };
}

/**
 * The 100% base for plan orders (#483): the exchange's answer is asked **at
 * market**, but the anchor (trigger price / plan order price) can be far from
 * market — with market at 60,000 and a buy trigger at 72,000, the size
 * openable at 60,000 ties up margin at 72,000 when it triggers, 20% more, and
 * the child order is rejected; the user sees a "resting" plan order. Before
 * #460 the local estimate used the anchor, which was right.
 *
 * Why not send the anchor to the exchange as the limit price: the trigger
 * price is typed character by character, each keystroke changes the queryKey
 * and hits the exchange; and the exchange treats "a buy far above market" as
 * an unfavorable-direction limit and reserves extra floating loss, making the
 * sell stop-loss side several times smaller than reality (at trigger time
 * market ≈ trigger price, so that floating loss doesn't exist). So it's still
 * asked at market, and the answer is shrunk by the `maxOpenAtPrice` rule: an
 * anchor above market shrinks proportionally by market/anchor (margin ∝
 * price); below market reuses as is (size ∝ 1/price, the market answer is the
 * smaller side). If market isn't read yet (≤ 0), return as is.
 */
export function planMaxOpen(
  info: PerpMaxOpenInfo,
  lastPrice: number,
  anchor: number,
): PerpMaxOpenInfo {
  return maxOpenAtPrice(
    info,
    lastPrice > 0 ? String(lastPrice) : undefined,
    anchor > 0 ? String(anchor) : undefined,
  );
}

/**
 * The margin this order can use (denominator of the locally estimated
 * openable size).
 *
 * **Isolated must also take the min with the settlement-currency wallet
 * balance** (#460): Bitget UTA's availableMargin is account-level
 * effEquity − imr, with BTC/ETH collateral counted at haircut value, but
 * opening isolated can only use USDT itself. Measured on one demo account
 * with effEquity 16,846 and USDT 10,856: isolated 3x limit buy 0.42 BTC@76000
 * accepted, 0.43 returned 25202 Insufficient balance; under the same
 * conditions cross accepted 0.52. Margin frozen by resting orders is already
 * out of walletBalance (measured: after resting 0.2 BTC, equity
 * 10,856→5,771). Same basis as the cap for adding isolated margin; exchanges
 * that can't separate the wallet balance (OKX) leave it absent, unchanged.
 *
 * Shared by the order panel and the chart quick-order overlay (#1040): the
 * same 50% can't be two numbers in two places.
 */
export function perpAvailableMargin(
  account: { availableMargin?: string; walletBalance?: string } | undefined,
  marginMode: PerpMarginMode,
): number {
  const margin = Number(account?.availableMargin);
  const wallet = Number(account?.walletBalance);
  return marginMode === 'isolated' &&
    account?.walletBalance !== undefined &&
    Number.isFinite(wallet)
    ? Math.min(margin, wallet)
    : margin;
}

/**
 * The exchange's size for this side (base, safety margin applied); undefined
 * when not given / unparseable
 */
export function perpExchangeMaxFor(
  info: PerpMaxOpenInfo | undefined,
  side: 'buy' | 'sell',
): number | undefined {
  const v = side === 'buy' ? info?.buy : info?.sell;
  const n = Number(v);
  return v !== undefined && Number.isFinite(n) && n >= 0
    ? n * PERP_MAX_QTY_SAFETY
    : undefined;
}

/**
 * Locally estimated openable size (fallback when the exchange can't be
 * asked; previewing an arbitrary multiple in the leverage dialog also relies
 * on it), aligned to the step.
 *
 * Limit orders carry the side and the mark price (`markPrice`): for a buy
 * above mark / sell below mark the exchange freezes that slice of floating
 * loss as well (perpLimitMarkGapReserve, measured in #840); without it,
 * openable size is overstated at high leverage and clicking 100% returns
 * insufficient balance. Plan orders **don't** carry it (the caller gives no
 * markPrice): their anchor is the trigger price, and by the time they
 * actually rest the mark price has moved near the trigger; comparing against
 * the current mark price would only compute a floating loss that doesn't
 * exist.
 */
export function perpLocalMaxOpen(p: {
  available: number;
  price: number;
  leverage: number;
  side: 'buy' | 'sell';
  marketOrder: boolean;
  /**
   * Absent = no mark-price gap counted (plan orders); ≤0 treated as absent
   */
  markPrice?: number;
  lotSize: number;
  qtyDp: number;
}): number {
  const raw = maxPerpQuantity({
    availableMargin: p.available,
    price: p.price,
    leverage: p.leverage,
    marketOrder: p.marketOrder,
    ...(p.markPrice !== undefined && p.markPrice > 0
      ? { side: p.side, markPrice: p.markPrice }
      : {}),
  });
  return p.lotSize > 0 ? floorToStep(raw, p.lotSize, p.qtyDp) : raw;
}

/**
 * How much this side can open (two numbers when the multiples differ, hence
 * per side): use the exchange's when given, the local estimate only
 * otherwise. Not the min of the two — the exchange's number already includes
 * every term of the local formula, and the local 2×fee-rate estimate is
 * actually more conservative when the limit is below market; taking the min
 * only opens less.
 */
export function perpMaxOpenQty(
  exchangeMax: PerpMaxOpenInfo | undefined,
  local: Parameters<typeof perpLocalMaxOpen>[0],
): number {
  const ex = perpExchangeMaxFor(exchangeMax, local.side);
  if (ex === undefined) return perpLocalMaxOpen(local);
  return local.lotSize > 0 ? floorToStep(ex, local.lotSize, local.qtyDp) : ex;
}
