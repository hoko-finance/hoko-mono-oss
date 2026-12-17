import { type ConditionalSpec, isPremiumAxisSource } from '@hoko/schemas';

/**
 * Arithmetic for "how much this tier gains / loses" in the strategy detail
 * preview.
 *
 * A separate file rather than staying in tpsl-templates.ts: that file also
 * imports `@/lib/api` (react-query + Privy), and pulling it into the test
 * process means stubbing a chain of things unrelated to this arithmetic. This
 * only depends on `@hoko/schemas` types, so tests hit it directly (same split
 * as perp-sub-lot.ts).
 *
 * Three rules, all **intentional**:
 * 1. **Excludes trading fees and funding fees**: both are only known at fill
 *    time (fee tier, holding duration); estimating them in a pre-order
 *    preview is making things up. The UI says so in one sentence rather than
 *    quietly deducting it from the number.
 * 2. **Not scaled by leverage**: this is the position's PnL amount, not margin
 *    ROE. Leverage only decides how much margin is tied up, not "how much
 *    comes back when the price gets here".
 * 3. **Returns undefined when it can't be computed**, never degrading to 0 —
 *    in a column of amounts 0 reads as "break even", a definite conclusion,
 *    while at this moment we know nothing.
 */

/** TP/SL legs produced by planRulesToSpecs */
export type TpslLegSpec = Extract<ConditionalSpec, { kind: 'tp' | 'sl' }> & {
  trigger: NonNullable<Extract<ConditionalSpec, { kind: 'tp' }>['trigger']>;
};

/** Share of the position this tier closes (absent = whole leg = 100%) */
function ratioOf(spec: TpslLegSpec): number | undefined {
  const r = Number(spec.ratioPct ?? '100') / 100;
  return Number.isFinite(r) && r > 0 ? r : undefined;
}

/**
 * Perps: PnL (in quote currency) of one protection tier filling at the
 * preview trigger price.
 *
 * **Trailing forms aren't computed at all**: that row gives the activation
 * price, not a fill price — the real exit price is only known once the
 * callback plays out.
 */
export function perpLegPnl(
  spec: TpslLegSpec,
  perp: {
    side: 'buy' | 'sell';
    anchorPrice?: number | undefined;
    quantity?: number | undefined;
  },
): number | undefined {
  if (spec.trailing) return undefined;
  const { side, anchorPrice, quantity } = perp;
  if (!anchorPrice || anchorPrice <= 0 || !quantity || quantity <= 0) {
    return undefined;
  }
  const exit = Number(spec.trigger.price);
  const ratio = ratioOf(spec);
  if (!Number.isFinite(exit) || ratio === undefined) return undefined;
  // Longs gain the spread, shorts the reverse (sign comes from the side, not
  // hardcoded per leg type — under the PnL-ratio definition a TP tier can be
  // negative with extreme parameters)
  const value =
    (exit - anchorPrice) * quantity * ratio * (side === 'buy' ? 1 : -1);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Options: PnL of one protection tier filling at the preview trigger price
 * (same quote basis as the premium).
 *
 * **Only legs triggered on the premium axis are computed** (option mark price
 * / option last price): cross-contract trigger sources (underlying / spot /
 * perp price) mean "close when the underlying gets here", and what the option
 * is worth at that moment depends on the implied vol and remaining time then;
 * there's no way to turn it into an amount before ordering.
 *
 * The option order panel only does buy-to-open, so the direction is always
 * "premium up = gain".
 */
export function optionLegPnl(
  spec: TpslLegSpec,
  opt: {
    anchorPremium?: number | undefined;
    /**
     * Size on the same basis as anchorPremium (premium × it = total premium)
     */
    premiumSize?: number | undefined;
  },
): number | undefined {
  if (spec.trailing) return undefined;
  // Axis check: premium_last (option last price) triggers are also premiums,
  // so they convert to an amount just the same
  if (!isPremiumAxisSource(spec.trigger.source)) return undefined;
  const { anchorPremium, premiumSize } = opt;
  if (
    !anchorPremium ||
    anchorPremium <= 0 ||
    !premiumSize ||
    premiumSize <= 0
  ) {
    return undefined;
  }
  const exit = Number(spec.trigger.price);
  const ratio = ratioOf(spec);
  if (!Number.isFinite(exit) || ratio === undefined) return undefined;
  const value = (exit - anchorPremium) * premiumSize * ratio;
  return Number.isFinite(value) ? value : undefined;
}
