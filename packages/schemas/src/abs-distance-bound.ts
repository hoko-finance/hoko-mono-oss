/**
 * Upper bound of an **absolute price distance** hung off a TP/SL leg's
 * reference line — the single definition (#1476).
 *
 * Two distances share it:
 * - a trailing leg's price-distance callback (`callbackAbs`, #928): the
 *   retrace line is `extreme − distance` when the favorable direction is up
 *   (long), `extreme + distance` when it is down (short);
 * - a limit concession in price units (`limitOffsetAbs`, #975): the order
 *   price is `trigger − offset` when closing sells (long), `trigger + offset`
 *   when closing buys (short) — see the engine's `perpLimitClosePrice`.
 *
 * Only the **subtracting** direction can break: with `distance ≥ reference`
 * the long's line is ≤ 0, a trailing leg never triggers (a dead leg sitting
 * at "监控中" (Monitoring)), and a limit close prices at ≤ 0 (the executor
 * degrades to no concession). The adding direction is always positive, so
 * any positive distance is valid there.
 *
 * Why one function with an explicit direction: the rule used to live in five
 * copies that disagreed — the create side only bounded longs while amend
 * bounded both sides, so a short trailing leg with `callbackAbs ≥ activation`
 * could be created but every later amend was rejected (`invalid_callback`).
 * Call sites keep their own error codes and reference-price choice; only the
 * comparison and its direction live here.
 */

/**
 * The exclusive ceiling a distance must stay under, or `undefined` when there
 * is none: the line is added on top of the reference (`lineBelow === false`),
 * or no positive reference price is known. The latter **lets it through** —
 * legacy rows without a usable reference shouldn't get stuck at the amend
 * entry, and the consequence of exceeding it (silently ineffective / no
 * concession) is no worse than the pre-check state. Callers that always have
 * a reference (create paths) are unaffected.
 */
export function absDistanceCeiling(args: {
  reference: number;
  /** The derived line is `reference − distance` (long side) */
  lineBelow: boolean;
}): number | undefined {
  if (!args.lineBelow || !(args.reference > 0)) return undefined;
  return args.reference;
}

/** Whether an absolute distance keeps the derived line above zero */
export function absDistanceWithinBound(args: {
  distance: number;
  reference: number;
  lineBelow: boolean;
}): boolean {
  const ceiling = absDistanceCeiling(args);
  return ceiling === undefined || args.distance < ceiling;
}

/**
 * Which way a leg's absolute distance points, read off the leg itself (amend
 * paths, which only have the stored spec / view):
 * - perp legs carry `positionSide`: both distances subtract for longs;
 * - option legs have none. An option exit always **sells** (the buyer
 *   closes), so a limit concession always subtracts; a callback follows the
 *   favorable direction, which the planner bakes into a trailing leg's
 *   `trigger.direction` (same reading as amend's hard-stop checks). Unknown
 *   direction falls back to "below" — the bounded, conservative side.
 */
export function absDistanceLineBelow(
  leg: {
    positionSide?: 'long' | 'short' | undefined;
    triggerDirection?: 'risesTo' | 'fallsTo' | undefined;
  },
  distance: 'callback' | 'limitOffset',
): boolean {
  if (leg.positionSide) return leg.positionSide !== 'short';
  if (distance === 'limitOffset') return true;
  return leg.triggerDirection !== 'fallsTo';
}
