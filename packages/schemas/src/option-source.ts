export type OptionTriggerPriceSource =
  | 'premium'
  | 'premium_last'
  | 'underlying'
  | 'spot'
  | 'perp'
  | 'perp_mark';

/**
 * The two trigger sources on the premium axis (Discussion #294 section 2):
 *
 * - `premium` (what users see as "期权标记价" (Option mark price)): the fair
 *   premium the exchange gives by its pricing model. engine takes
 *   `markPrice`, falling back to the last trade price only when missing
 *   (audit H9); the creation-side reference is the chain's mark price.
 * - `premium_last` ("期权最新价" (Option last price)): the option contract's
 *   **own last trade price**; engine reads only `Ticker.lastTradePrice` and
 *   **doesn't fall back to mark price** — on illiquid strikes the two tracks
 *   can differ several-fold, and falling back would quietly move the line
 *   onto the other track.
 *
 * Both are **on the same axis**: both anchor on premium (tp/sl legs = this
 * order's average fill price, plan orders = that track's price at creation),
 * in the same unit as the order price; they differ only in which price track
 * is compared.
 */
export type PremiumAxisSource = 'premium' | 'premium_last';

/**
 * Is this trigger source on the **premium axis**.
 *
 * **The only place** (same approach as `isPerpTriggerSource`). Before
 * `premium_last` was added, the repo had about twenty `=== 'premium'`
 * checks mixing two kinds of criteria:
 *
 * - **Axis criterion** ("are the trigger price and anchor in the same
 *   unit") — fill re-anchor scaling, the breakeven ratchet moving lines, the
 *   planner taking the anchor and favorable direction, not fetching
 *   cross-contract reference prices, and the frontend's unit labels / `$`
 *   prefix / PnL preview / near-expiry decay warning. These **must** include
 *   premium_last; otherwise a leg judged by last trade price is treated as a
 *   cross-contract leg: no anchor (the whole leg skipped with
 *   `no_ref_price`), the breakeven ratchet skipped entirely, and the trigger
 *   price printed as USD.
 * - **Price-track criterion** ("which market data feed to read") — engine's
 *   subscription and `currentPrice`, api's plan-order reference price. These
 *   **only recognize** `premium`; premium_last takes its own branches.
 *
 * "Enumeration instead of a criterion" is the pitfall hit last round when
 * opening up index price (see the `isPerpTriggerSource` comment): hardcode a
 * few literals, miss one place when adding a third source, and the leg sits
 * on a track nobody declared.
 *
 * The parameter is deliberately widened to `string | undefined`: in the three
 * source enums (engine's `conditionalTriggerSource`, the template layer's
 * `templateTriggerPriceSource` / `OptionTriggerPriceSource`, the request
 * layer's `entryTriggerSource`), `premium` / `premium_last` have the same
 * names and meanings, so one predicate serves all; the negative branch
 * narrows by T, so places like `needs.add(source)` that only accept
 * cross-contract sources are covered by the type checker.
 */
export function isPremiumAxisSource<T extends string | undefined>(
  source: T,
): source is Extract<T, PremiumAxisSource> {
  return source === 'premium' || source === 'premium_last';
}
