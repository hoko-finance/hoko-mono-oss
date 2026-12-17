/**
 * "Which tick tier applies at this price" — the **single source**.
 *
 * An option's minimum price increment is **tiered by price range**, while the
 * contract list's `tickSize` is only the smallest of those tiers (stated
 * explicitly on OKX's `tickSz` doc row; likewise Deribit's
 * `tick_size_steps`). Measured 2026-09-16: OKX `BTC-USD` option contracts all
 * report 0.0001, while the tier table says "premium <0.005 uses 0.0001,
 * ≥0.005 uses **0.0005**" — aligning a high-priced contract to 0.0001 earns
 * a 51006.
 *
 * There used to be **four** independent implementations (api's
 * optionPriceTick, web's optionPriceStep, okx's priceTickSz, deribit's
 * deribitTickFor), guarded only by the line "change one, check the other
 * three" in each one's comments. They decide the order price finally sent
 * to the exchange: one tier too fine = generating a price that gets
 * rejected; one tier too coarse = the "将自动调整为 X" (Will be adjusted to X)
 * users see is a tier off from where it actually lands (#178 fixed the
 * latter). Now all four go through here, and what comments couldn't guard is
 * handed to the compiler.
 *
 * Takes the **coarse** tier (the largest step among matching ranges): too
 * fine directly generates illegal prices, too coarse only loses a little
 * price precision.
 */

/**
 * One tier of the step table: when the quote is ≥ `abovePrice`, the step
 * becomes `tickSize`.
 *
 * Both numeric forms are accepted (number / decimal string): the four
 * consumers have different raw forms, and unifying on one would require
 * someone to round-trip convert, while a decimal string round-tripped through
 * Number can turn into exponent notation like `5e-7`, which lands right on
 * the downstream `roundToStep`'s string rounding.
 */
export interface OptionTickStepLike {
  abovePrice: number | string;
  tickSize: number | string;
}

export interface OptionTickStepOptions {
  /**
   * A price on a tier threshold belongs to the **coarse** tier (default
   * true); with `false` it belongs to the fine tier.
   *
   * Why false exists: "minus one step" needs the step governing the cell
   * **just below** `price`. The threshold price (0.005 for OKX `BTC-USD`)
   * itself belongs to the coarse tier, while the cell right below it belongs
   * to the fine tier; subtracting the coarse step would jump 0.005 straight
   * to 0.0045, skipping four perfectly legal prices
   * 0.0049/0.0048/0.0047/0.0046, and adding back lands at 0.0046 — a round
   * trip doesn't return to where it started. Only the downward direction
   * needs converting: going up, `price` is the **starting point**, and the
   * starting point's tier is the distance to cross.
   */
  inclusive?: boolean;
}

/**
 * Index in `steps` of the matching tier; `-1` when no tier is coarser than
 * the base tick.
 *
 * Returns an **index** rather than the tick value: each consumer takes the
 * raw-form value from its own table, without numeric round-tripping (reason
 * in `OptionTickStepLike`).
 *
 * `baseTick` is the base tier the consumer **has already computed** (on the
 * web side, the fallback step when contract rules are entirely unavailable;
 * on the other three, the contract list's tickSize) — this function only
 * answers "is any tier coarser than it", not deciding the base tier for
 * anyone.
 *
 * When the price can't be read (a half-typed user number `1.2.` → NaN) or is
 * negative (OKX market orders are `px=-1`), always `-1`: tiers can't be
 * judged, so give the base tier; don't guess. Empty strings aren't in this
 * group — `Number('')` is **0**, not NaN, and 0 is a legal price, judged by
 * the first tier.
 */
export function optionTickStepIndex(
  steps: readonly OptionTickStepLike[] | undefined,
  price: number,
  baseTick: number,
  opts?: OptionTickStepOptions,
): number {
  if (!steps?.length) return -1;
  if (!Number.isFinite(price) || price < 0) return -1;
  const inclusive = opts?.inclusive !== false;
  let tick = baseTick > 0 ? baseTick : 0;
  let hitIndex = -1;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step) continue;
    const above = Number(step.abovePrice);
    const stepTick = Number(step.tickSize);
    // Skip non-numeric tiers outright: `NaN >= x` is always false, so not
    // skipping gives the same result; writing it explicitly makes "skip" a
    // decision rather than a coincidence
    if (!Number.isFinite(above) || !(stepTick > 0)) continue;
    const hit = inclusive ? price >= above : price > above;
    // Take the coarse: only a tier coarser than the current counts, so table
    // order doesn't affect the result (correct even if sent unordered)
    if (hit && stepTick > tick) {
      tick = stepTick;
      hitIndex = i;
    }
  }
  return hitIndex;
}
