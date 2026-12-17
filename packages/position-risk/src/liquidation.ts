/**
 * Liquidation distance, margin buffer consumption, and alert tiers.
 *
 * Every check here was moved verbatim from
 * `apps/engine/src/liq-alerts/monitor.ts` (engine now imports this file); the
 * reason for the move is in the package header: the position management
 * page computes the same number, and a second implementation written
 * backwards shows no functional anomaly at all.
 */

/**
 * Alert tiers: **margin buffer consumption** (%), loosest to strictest.
 *
 * They used to be "percent left to liquidation price" at 15 / 10 / 5, which
 * was broken at both high and low leverage — liquidation distance is itself
 * a function of leverage. Per `estimatePerpRisk`'s formula (`1/lev − mmr −
 * 2×feeRate`), the distance **at the moment of opening** is 32.7% at 3x,
 * only 9.4% at 10x, only 4.4% at 20x. So a 10x position crossed both the 15%
 * and 10% tiers right on open, anything 20x+ landed in the strictest tier on
 * open, and all three tiers were useless; while a 3x position only hit the
 * third tier at 5% from liquidation, by which point ~85% of the margin was
 * already lost — too late where it mattered, constant noise where it didn't.
 *
 * Switching to "what share of the way from entry to liquidation price has
 * the price traveled" makes open always 0% and liquidation always 100%, so
 * one threshold set covers every leverage. Why this over "a per-leverage
 * threshold table" (see Discussion #278): no boundary problem of "9.9x and
 * 10.1x thresholds differing 2x"; **no dependence on `Position.leverage`**
 * (optional, exchanges may omit it, and its cross-margin meaning is fuzzy),
 * only entryPrice / liquidationPrice, which this chain needs anyway; and
 * when the user adds margin and pushes liquidation price away, consumption
 * drops back and the alert clears on its own.
 */
export const LIQUIDATION_BUCKETS = [50, 70, 85] as const;

/**
 * Absolute fallback: below this percent from liquidation price, alert once
 * unconditionally, **regardless of buffer consumption**.
 *
 * Buffer consumption needs three prices; if any one is dirty (entry price
 * missing, liquidation price on the dangerous side of entry, unusual
 * exchange definitions) the whole thing can't be computed. That is exactly
 * when silence is least acceptable, so one absolute check on "how far from
 * liquidation" covers it.
 */
export const LIQUIDATION_IMMINENT_DISTANCE_PCT = 2;

/**
 * Tier value used when the fallback tier hits.
 *
 * 100 (= buffer fully consumed) rather than reusing 85: the tier value is
 * **part of the dedupe key** (`liq:{positionKey}:{bucketPct}:{day}`, see
 * notifyLiquidationRisk); sharing 85 would let dedupe swallow the alert for
 * a position that already fired the 85 tier when it truly hugs liquidation
 * price — eating precisely the last warning.
 */
export const LIQUIDATION_IMMINENT_BUCKET = 100;

/**
 * Positions backed by an **effective stop-loss** alert only once, at this
 * tier (or stricter).
 *
 * The strictest tier in `LIQUIDATION_BUCKETS`: when protection holds, what
 * the earlier tiers say ("请补充保证金或减仓" — add margin or reduce) is
 * meaningless — the user has already done the right thing; but sending
 * nothing isn't OK either: the stop itself can slip, be rejected by the
 * exchange, or fill far away on a gap, so one alert at the last tier gives
 * the user a chance to look for themselves. Why not "mute when a stop
 * exists": see the `stopLossProtection` file header and Discussion #278.
 *
 * `Math.max` instead of hard-coding 85: when the tier table changes this
 * must follow, and two hard-coded copies will drift.
 */
export const LIQUIDATION_PROTECTED_BUCKET = Math.max(...LIQUIDATION_BUCKETS);

export interface LiquidationDistanceInput {
  side: 'long' | 'short';
  /** Mark price (live preferred; falls back to the snapshot's value) */
  markPrice: number | string | undefined | null;
  /**
   * Liquidation price returned by the exchange; if the exchange didn't
   * provide it, it is **genuinely unknown** — don't guess from elsewhere
   */
  liquidationPrice: number | string | undefined | null;
}

/**
 * The three prices tier evaluation needs: distance plus entry price (the
 * starting point of buffer consumption)
 */
export interface LiquidationRiskInput extends LiquidationDistanceInput {
  /** Average entry price */
  entryPrice: number | string | undefined | null;
}

function num(v: number | string | undefined | null): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Whether price is moving **toward** liquidation price.
 *
 * A long approaches liquidation as price **falls** (liquidation is below, so
 * mark > liq means "not liquidated, approaching"); a short as price
 * **rises**. The opposite side isn't "negative distance" but "no
 * liquidation risk exists in that direction at all" — see the return
 * contract of `liquidationDistance`.
 */
export function approachingLiquidation(
  args: LiquidationDistanceInput,
): boolean {
  const mark = num(args.markPrice);
  const liq = num(args.liquidationPrice);
  if (mark === undefined || liq === undefined) return false;
  if (!(mark > 0) || !(liq > 0)) return false;
  return args.side === 'long' ? mark > liq : mark < liq;
}

/**
 * Percent remaining to liquidation price (**mark price** as denominator,
 * same basis as engine's existing alerts).
 *
 * **Direction-aware: returns `undefined`, not the absolute value, when
 * moving away from danger** — this is the entire reason the function
 * exists. Absolute distance would give a position "already far from
 * liquidation" a small number in the opposite direction too, so engine
 * would alert on it (the user gets a liquidation warning unrelated to their
 * position) and the page would mark it red. A long with liquidation price >
 * mark price is effectively outside "liquidatable any moment" on the
 * exchange side (most likely stale data or an unusual exchange definition);
 * the most honest answer then is "can't compute".
 *
 * Also `undefined`: missing liquidation price (small cross positions,
 * exchange doesn't provide), missing mark price, any value ≤ 0. Callers
 * render all of these as "no such metric" and **must not** fall back to 0
 * — 0% literally means "hugging liquidation price", displaying the safest
 * position as the most dangerous.
 */
export function liquidationDistance(
  args: LiquidationDistanceInput,
): number | undefined {
  if (!approachingLiquidation(args)) return undefined;
  const mark = num(args.markPrice) as number;
  const liq = num(args.liquidationPrice) as number;
  return (Math.abs(mark - liq) / mark) * 100;
}

/**
 * Share of margin buffer consumed (%): `|mark − entry| / |liq − entry| × 100`.
 *
 * Open = 0%, liquidation = 100%. **The direction-aware contract is identical
 * to `liquidationDistance`** — returns `undefined` rather than a small
 * positive number when moving away from danger, for the reason given there;
 * this one adds a guard that "entry price must be on the safe side of
 * liquidation price", otherwise the denominator is negative or 0 and the
 * ratio means nothing (a long's liquidation price should be below entry; the
 * reverse can only be dirty data).
 *
 * Returns 0 rather than negative while price is still on the **profit**
 * side: no buffer has been consumed, and 0 is a correct and safe assertion.
 * This doesn't conflict with `liquidationDistance` never falling back to 0
 * — a 0 there means "hugging liquidation price" (most dangerous), a 0 here
 * means "not losing yet" (safest); the two zeros measure opposite things.
 */
export function liquidationBufferUsedPct(
  args: LiquidationRiskInput,
): number | undefined {
  if (!approachingLiquidation(args)) return undefined;
  const mark = num(args.markPrice) as number;
  const liq = num(args.liquidationPrice) as number;
  const entry = num(args.entryPrice);
  if (entry === undefined || !(entry > 0)) return undefined;

  // Denominator: the full buffer from entry to liquidation price — a
  // downward span for longs, upward for shorts
  const span = args.side === 'long' ? entry - liq : liq - entry;
  if (!(span > 0)) return undefined;

  const moved = args.side === 'long' ? entry - mark : mark - entry;
  if (moved <= 0) return 0;
  return (moved / span) * 100;
}

/**
 * The **strictest** tier currently hit; undefined if none.
 *
 * Strictest rather than loosest: on a price gap one round can jump from 20%
 * to 88% consumed, and the message should then be "85% of buffer consumed",
 * not "50% consumed" — the latter suggests there's still room to respond
 * calmly.
 *
 * Union of two checks, stricter first:
 * 1. **Absolute fallback** — less than `LIQUIDATION_IMMINENT_DISTANCE_PCT`
 *    from liquidation, alert unconditionally;
 * 2. Buffer consumption falls into `LIQUIDATION_BUCKETS` (inclusive: "50%
 *    consumed" enters the 50 tier).
 *
 * The input changed from "one percentage" to three prices: once tiers moved
 * to consumption, the check no longer needs a number the caller can
 * precompute. **Don't compute the ratio in the caller and pass it in** —
 * that is exactly the second implementation this package exists to
 * eliminate.
 */
export function liquidationBucket(
  args: LiquidationRiskInput,
): number | undefined {
  const distance = liquidationDistance(args);
  // Moving away from danger / missing prices: can't even tell whether there
  // is risk, never alert
  if (distance === undefined) return undefined;
  if (distance < LIQUIDATION_IMMINENT_DISTANCE_PCT) {
    return LIQUIDATION_IMMINENT_BUCKET;
  }
  const used = liquidationBufferUsedPct(args);
  if (used === undefined) return undefined;
  return LIQUIDATION_BUCKETS.filter((b) => used >= b).at(-1);
}
