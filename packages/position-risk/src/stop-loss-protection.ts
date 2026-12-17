/**
 * "Can this position's stop-loss **actually save it**?" — the single check
 * shared by liquidation-alert downgrading and the position page's "is
 * protection effective".
 *
 * Living in the same package as the tier checks (liquidation.ts) is
 * deliberate: the page will later show the same conclusion, and a looser
 * second implementation (say, counting `paused` legs as protection) raises no
 * error — it just mutes the alert at the very moment it matters most. That is
 * the entire reason this package exists.
 *
 * ## Why judge "can it save" rather than "is one placed"
 *
 * "Has a stop-loss" doesn't mean "safe" (see Discussion #278). There are at
 * least four ways a placed stop can't save the position: it sits on the far
 * side of liquidation price (never gets to trigger), covers only 30% of the
 * position, uses limit execution that can't fill on a gap, or is marked
 * `paused` by the exchange. These are exactly the cases that should alert
 * loudest, and muting on "is one placed" silences precisely them.
 *
 * ## Missing data always counts as "no protection" (fail-open)
 *
 * `perp_positions.tpsl` is tri-state (fixed in that column's comment):
 * `[...]` has legs / `[]` truly none / **`NULL` not read**. NULL and any
 * value that can't be computed (mark price, liquidation price, position
 * quantity, trigger price) fall into `unknown`, and `effective` is always
 * false — muting on read failure would make the whole alert vanish when the
 * market is wildest and sync is most likely to break.
 */

import { approachingLiquidation } from './liquidation';

/**
 * How far the trigger must be better than liquidation price (as % of **mark
 * price**) to leave enough slippage margin.
 *
 * A stop-loss only fills after it triggers: with the trigger hugging
 * liquidation price, slippage, matching latency, and the trigger order's own
 * fee in between are enough to land the actual fill after liquidation — so
 * the leg only looks like protection. 0.5% is a conservative magnitude (gaps
 * go far beyond it); better to over-alert than under-alert.
 *
 * At very high leverage (50x+ opens only 1.4% from liquidation) this makes
 * most stops fail to count as "effective", so all tiers alert as usual. That
 * is **the safe side**: such positions should alert at every tier anyway; it
 * isn't a case this constant needs to accommodate.
 */
export const STOP_LOSS_SLIPPAGE_MARGIN_PCT = 0.5;

/**
 * Threshold (%) at which coverage counts as "full position".
 *
 * Not strictly 100: the exchange rounds quantity to whole contracts and our
 * conversion back to base has last-digit error, so pinning 100 would judge
 * legs that actually cover the full position as partial. And a stop-side
 * total <100% is an **explicitly allowed** order shape (hint only, not
 * rejected), so "a 30% stop-loss" is a real position shape that must be
 * distinguished from full coverage — the remaining 70% still gets
 * liquidated.
 */
export const STOP_LOSS_FULL_COVERAGE_PCT = 99;

/**
 * Why this protection doesn't hold. **Each value maps to a notification
 * body** (engine's notifyLiquidationRisk names the most severe one); add the
 * copy together with any new value.
 */
export type StopLossFlaw =
  /**
   * Not read: tpsl is NULL, or one of mark price / liquidation price /
   * position quantity / trigger price can't be computed
   */
  | 'unknown'
  /** Read, and the position truly has no stop-loss leg (`[]`, or TP only) */
  | 'none'
  /**
   * Trigger on the **far side** of liquidation price: never gets to trigger
   * first (a misconfiguration in itself, see #281)
   */
  | 'wrong_side'
  /** Better than liquidation price, but without enough slippage margin */
  | 'too_close'
  /**
   * Current price has already crossed the trigger yet the leg is still
   * resting — it didn't fill as expected
   */
  | 'already_passed'
  /** Limit execution: on a gap it can rest but not fill */
  | 'limit_execution'
  /** The exchange marked this protection order paused; it won't trigger now */
  | 'paused'
  /**
   * Usable legs together don't cover the full position; the rest still gets
   * liquidated
   */
  | 'partial_coverage';

/**
 * Severity, descending: the notification body names only the first.
 *
 * `wrong_side` leads not because it's most common but because it's a
 * misconfiguration **the user can fix right away**; `unknown` / `none` come
 * last because they don't describe "placed wrong", only "absent".
 */
const FLAW_SEVERITY: readonly StopLossFlaw[] = [
  'wrong_side',
  'too_close',
  'limit_execution',
  'paused',
  'partial_coverage',
  'already_passed',
  'unknown',
  'none',
];

/**
 * The fields the check needs, **structurally taken from `PositionTpslLeg`**
 * (not referenced directly so this function is agnostic to where legs come
 * from — the same check will later apply to legs read back elsewhere).
 */
export interface StopLossLegInput {
  leg: 'takeProfit' | 'stopLoss';
  triggerPrice: number | string;
  execution: 'market' | 'limit';
  /**
   * Quantity this leg covers (in base); **absent = the exchange expresses it
   * as "entire position"**, counted as full
   */
  quantity?: number | string | null;
  paused?: boolean | undefined;
}

export interface StopLossProtectionInput {
  side: 'long' | 'short';
  /** Mark price (live preferred) */
  markPrice: number | string | undefined | null;
  /** Liquidation price returned by the exchange */
  liquidationPrice: number | string | undefined | null;
  /** Position quantity (in base): the coverage denominator */
  quantity: number | string | undefined | null;
  /**
   * Protection legs currently on the position. **`undefined` / `null` = not
   * read**, not "none" — the difference between these and the empty array
   * `[]` is the whole of the fail-open rule in this file's header.
   */
  legs: readonly StopLossLegInput[] | undefined | null;
}

export interface StopLossProtection {
  /**
   * All five checks pass: correct side + trigger better than liquidation
   * price with slippage margin + market execution + not paused + usable legs
   * cover close to the full position. Only when true may the alert be
   * downgraded.
   */
  effective: boolean;
  /**
   * The **worst** trigger price that covers the whole position (lowest for
   * longs, highest for shorts).
   *
   * Worst rather than first to trigger: with staged stops, "the whole
   * position gets closed" only holds at the last stage; quoting the first
   * stage's price would overstate the protection. Always set when
   * `effective` is true.
   */
  triggerPrice?: number;
  /**
   * Share (%) of the position covered by usable legs. Absent when unknown;
   * may exceed 100 with duplicate legs
   */
  coveredPct?: number;
  /**
   * Reasons each excluded leg was rejected, deduplicated, severity
   * descending.
   *
   * **May be non-empty even when `effective` is true**: one full-size market
   * leg + one paused leg is valid protection, but the paused leg still
   * deserves a flag on the page. Consumers judging "does it hold" look only
   * at `effective`, not at whether this array is empty.
   */
  flaws: StopLossFlaw[];
}

function num(v: number | string | undefined | null): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Not read / can't compute: always no protection, and coverage is not
 * misreported
 */
const UNKNOWN: StopLossProtection = { effective: false, flaws: ['unknown'] };

/**
 * Is the trigger price on the **far side** of liquidation price — the whole
 * of what "never gets to trigger first" means.
 *
 * One implementation, two consumers: check ① of `stopLossProtection` (a
 * wrong-side leg isn't protection, so no downgrade), and the **separate
 * alert** behind `wrongSideStopLosses` (Issue #281). If their notion of
 * "which side is wrong" drifts apart, the user gets a "your stop-loss is on
 * the wrong side" notification while the alert is downgraded as
 * "protected" — self-contradictory and impossible to debug.
 *
 * **Equal to liquidation price also counts as wrong**: at the same price,
 * which triggers first depends on exchange-internal ordering and can't be
 * relied on.
 */
export function stopLossOnWrongSide(args: {
  side: 'long' | 'short';
  /** Trigger price of the stop-loss leg */
  triggerPrice: number;
  /** Liquidation price returned by the exchange */
  liquidationPrice: number;
}): boolean {
  // A long's stop must be **above** liquidation price (price reaches it
  // first when falling); the reverse for shorts
  return args.side === 'long'
    ? args.triggerPrice <= args.liquidationPrice
    : args.triggerPrice >= args.liquidationPrice;
}

export function stopLossProtection(
  args: StopLossProtectionInput,
): StopLossProtection {
  // NULL = not read (exchange doesn't implement getPositionTpsl, read
  // failed, or an old snapshot from before this column shipped)
  if (!args.legs) return UNKNOWN;
  const stops = args.legs.filter((l) => l.leg === 'stopLoss');
  if (stops.length === 0) return { effective: false, flaws: ['none'] };

  const mark = num(args.markPrice);
  const liq = num(args.liquidationPrice);
  const size = num(args.quantity);
  if (mark === undefined || !(mark > 0)) return UNKNOWN;
  if (liq === undefined || !(liq > 0)) return UNKNOWN;
  if (size === undefined || !(size > 0)) return UNKNOWN;
  // Moving away from danger (liquidation price on the safe side of mark):
  // the geometry itself doesn't hold, so "stop before liquidation price"
  // can't be judged. Callers should already have stopped alerting by now
  if (
    !approachingLiquidation({
      side: args.side,
      markPrice: mark,
      liquidationPrice: liq,
    })
  ) {
    return UNKNOWN;
  }

  const flaws = new Set<StopLossFlaw>();
  let covered = 0;
  let worst: number | undefined;

  for (const leg of stops) {
    const trigger = num(leg.triggerPrice);
    if (trigger === undefined || !(trigger > 0)) {
      flaws.add('unknown');
      continue;
    }
    // ① Side: the check lives in stopLossOnWrongSide (#281's separate alert
    //    calls the same function — that notification and this downgrade
    //    decision must use the identical check, see that function's comment)
    if (
      stopLossOnWrongSide({
        side: args.side,
        triggerPrice: trigger,
        liquidationPrice: liq,
      })
    ) {
      flaws.add('wrong_side');
      continue;
    }
    // ② Slippage margin: there is still a gap between trigger and fill
    if (
      (Math.abs(trigger - liq) / mark) * 100 <
      STOP_LOSS_SLIPPAGE_MARGIN_PCT
    ) {
      flaws.add('too_close');
      continue;
    }
    // ③ Trigger not yet crossed: a long's stop must be **below** mark price.
    //    Crossed yet still resting on the exchange means it didn't fill as
    //    expected (resting order not hit, was paused, stale data), so it is
    //    no longer the leg that "triggers before liquidation"
    const passed = args.side === 'long' ? trigger >= mark : trigger <= mark;
    if (passed) {
      flaws.add('already_passed');
      continue;
    }
    // ④ Market execution: a limit stop on a gap just rests on the book
    //    watching the position get liquidated
    if (leg.execution !== 'market') {
      flaws.add('limit_execution');
      continue;
    }
    // ⑤ Not paused
    if (leg.paused === true) {
      flaws.add('paused');
      continue;
    }

    /**
     * Absent quantity = the exchange expresses this leg as "entire position"
     * (see PositionTpslLeg.quantity). In rare cases it can also mean "the
     * contract multiplier was unavailable so quantity wasn't converted"
     * (OKX's getPositionTpsl deliberately omits it for such rows rather than
     * fabricating one) — those rows count as full too: if even the quantity
     * can't be read, there's even less reason to assert it covers only part.
     */
    const legQty = num(leg.quantity);
    covered += legQty !== undefined && legQty > 0 ? legQty : size;
    worst =
      worst === undefined
        ? trigger
        : args.side === 'long'
          ? Math.min(worst, trigger)
          : Math.max(worst, trigger);
  }

  const coveredPct = (covered / size) * 100;
  const effective =
    worst !== undefined && coveredPct >= STOP_LOSS_FULL_COVERAGE_PCT;
  // Usable legs that don't cover the whole position: the rest still gets
  // liquidated; a flaw independent of each leg's own defects
  if (!effective && covered > 0) flaws.add('partial_coverage');

  return {
    effective,
    ...(worst !== undefined ? { triggerPrice: worst } : {}),
    coveredPct,
    flaws: FLAW_SEVERITY.filter((f) => flaws.has(f)),
  };
}

/**
 * Trigger prices of **wrong-side** stops on this position (ascending,
 * deduplicated); empty array if none.
 *
 * Differs from `stopLossProtection` only in **purpose**: there, a wrong-side
 * leg counts as "not protection" (so no downgrade, all tiers alert as
 * usual); here it is singled out for a separate notification (Issue #281),
 * because it is orthogonal to "danger went up a tier": with the position
 * still 60% from liquidation and no tier hit, the stop is just as broken
 * and should be reported as soon as found. The check itself is the same
 * function (`stopLossOnWrongSide`), not rewritten here.
 *
 * Three deliberate differences from `stopLossProtection`:
 *
 * 1. **`paused` legs are skipped**. A paused leg won't trigger now, so which
 *    side it sits on doesn't change the conclusion; that's a different
 *    reason protection fails (#280 already names it in the alert body), and
 *    sending "you placed it on the wrong side" would steer the user to the
 *    wrong fix.
 * 2. **Uncomputable legs are skipped rather than marked `unknown`**. This
 *    notification should go out only when we know for sure "this price is
 *    on that side"; when unread, say nothing. This is not a fail-open case
 *    — fail-open errs toward more liquidation alerts, not toward more
 *    notifications asserting the user misconfigured something.
 * 3. **Position quantity is ignored**. How much is covered is unrelated to
 *    which side it sits on.
 *
 * The gate still shared is **moving away from danger**: with liquidation
 * price on the safe side of mark (stale data or unusual exchange
 * definitions), the geometry "stop before liquidation price" doesn't hold;
 * if it can't be judged, don't judge.
 */
export function wrongSideStopLosses(args: StopLossProtectionInput): number[] {
  // NULL = not read, not "none" — but this notification simply isn't sent
  // when unread (see ② above)
  if (!args.legs) return [];
  const liq = num(args.liquidationPrice);
  if (liq === undefined || !(liq > 0)) return [];
  if (
    !approachingLiquidation({
      side: args.side,
      markPrice: args.markPrice,
      liquidationPrice: liq,
    })
  ) {
    return [];
  }

  const wrong = new Set<number>();
  for (const leg of args.legs) {
    if (leg.leg !== 'stopLoss') continue;
    if (leg.paused === true) continue;
    const trigger = num(leg.triggerPrice);
    if (trigger === undefined || !(trigger > 0)) continue;
    if (
      stopLossOnWrongSide({
        side: args.side,
        triggerPrice: trigger,
        liquidationPrice: liq,
      })
    ) {
      wrong.add(trigger);
    }
  }
  return [...wrong].sort((a, b) => a - b);
}

/**
 * Granularity of the liquidation-price fingerprint: adjacent bands differ by
 * this much (%, **relative** granularity).
 *
 * 1% sits between two failure modes: too coarse, and a user who adds margin
 * to push liquidation price away and then drifts back gets no second
 * notification; too fine, and a cross position's liquidation price —
 * drifting constantly with account balance and other positions — fires
 * again on every band crossed, turning one misconfiguration into a stream.
 */
export const LIQUIDATION_PRICE_BAND_PCT = 1;

/**
 * Which band the liquidation price falls in — used in the **dedupe key** of
 * the `wrongSideStopLosses` notification.
 *
 * Why liquidation price belongs in the dedupe key: wrong side isn't a static
 * fact. A cross position's liquidation price moves with the account's other
 * positions and balance, so the same motionless stop leg can flip from the
 * correct side to the wrong side and back between two evaluations; with only
 * the trigger price in the key, the flip back would be swallowed by the
 * earlier dedupe — yet that is precisely a new event.
 *
 * Why a **band** rather than the price itself: with that same drifting
 * liquidation price, the raw value would be a new key on every tiny move,
 * and one misconfiguration could fire dozens of notifications.
 *
 * **Relative** granularity (geometric bands) rather than an absolute step:
 * the same constant must handle BTC's 100000 and some coins' 0.0001, and an
 * absolute step is bound to be wrong at one end. The `log` base is "1% per
 * band", and `Math.round` snaps the price to the nearest band.
 *
 * What bands can't stop: a liquidation price straddling a band **boundary**
 * changes key on even the smallest jitter. No hysteresis is added here (that
 * would need the previous band stored, and this package holds no state);
 * what actually prevents spam is engine's 6-hour window
 * (`WRONG_SIDE_COOLDOWN_MS` in notify-events) — bands only reduce "every
 * tiny move is a new event" to "only a full band's move can be".
 *
 * Returns `undefined` for non-positive prices (dirty data): `Math.log` would
 * yield `-Infinity` / `NaN`, and putting those into the dedupe key would let
 * two different pieces of dirty data share one key.
 */
export function liquidationPriceBand(
  price: number | string | undefined | null,
): number | undefined {
  const p = num(price);
  if (p === undefined || !(p > 0)) return undefined;
  return Math.round(
    Math.log(p) / Math.log(1 + LIQUIDATION_PRICE_BAND_PCT / 100),
  );
}
