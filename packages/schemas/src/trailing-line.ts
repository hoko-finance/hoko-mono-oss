import { isPremiumAxisSource } from './option-source';

/**
 * The line math every reader of a TP/SL leg shares (#1484): which way is
 * "favorable", where a trailing leg's pullback line and floor sit, and where
 * the breakeven ratchet puts a stop. Pure, so engine (which trades on these
 * lines), tpsl-domain (which validates amends against them) and web (which
 * draws them) all import the one definition.
 *
 * Why here and not in tpsl-domain: that package queries the database, and web
 * can't depend on it. Before this file the trailing line existed three times
 * (engine monitor, web perp-trailing-line, web option-activity-panel) and the
 * favorable direction was derived five ways; a copy that drifts makes the
 * chart line and the line engine actually closes on disagree.
 */

/**
 * The fields of a leg (stored spec or API view) the favorable direction is
 * read from
 */
export interface FavorableLeg {
  kind?: string | undefined;
  positionSide?: 'long' | 'short' | undefined;
  trigger?: { direction?: 'risesTo' | 'fallsTo' | undefined } | undefined;
  trailing?: object | undefined;
}

/**
 * Does a favorable move for the position this leg protects mean the price
 * going **up** on the leg's trigger axis? Single source for every reader of a
 * stored leg (engine trailing evaluation and breakeven ratchet, tpsl-domain
 * hard-stop checks, web trailing lines).
 *
 * Order of evidence, and why each step agrees with the old per-site rules:
 * 1. `positionSide` (perp tp/sl legs): long = up. It is the declared single
 *    criterion for perp direction, and every perp planner (schemas
 *    `planRulesToSpecs`, api protection-set planner, standalone
 *    trailing order) writes a trailing leg's `trigger.direction` from the same
 *    side, and amend refuses to flip a perp leg's direction (audit H2) — so
 *    for perp trailing legs this equals reading `trigger.direction`.
 * 2. `trigger.direction`, read by leg shape (option legs, which carry no
 *    positionSide): a trailing leg's direction is its activation direction =
 *    favorable (both planners write it that way); a fixed TP rests on the
 *    favorable side; a fixed SL rests on the adverse side, so its direction is
 *    inverted. The option planner bakes `optionAxisFavorableUp` into these
 *    directions, and option legs can neither switch source nor flip direction
 *    (amend), so on the premium axis (the only axis the breakeven ratchet
 *    runs on) this is always "up" — what the ratchet used to hard-code.
 * 3. Neither: up (an option buyer's premium; the ratchet's old default).
 *
 * The one input on which the old rules differed is a perp leg without
 * `positionSide` (rows predating #64, when perp platform legs did not exist
 * yet): the ratchet read it as long, the trailing evaluator read its trigger
 * direction. Every perp tp/sl creation path has written `positionSide` since
 * trailing / breakeven perp legs exist, so this is legacy-only; reading the
 * direction (step 2) is the one that is right for a short.
 */
export function legFavorableUp(leg: FavorableLeg): boolean {
  if (leg.positionSide) return leg.positionSide !== 'short';
  const direction = leg.trigger?.direction;
  if (direction === undefined) return true;
  const restsAdverse = leg.kind === 'sl' && leg.trailing === undefined;
  return (direction === 'risesTo') !== restsAdverse;
}

/**
 * The option planner's favorable direction, before any leg exists (template
 * rule → spec, and the template preview copy that must match it word for
 * word). An **axis criterion**: on the premium axis (option mark price /
 * option last price) a buyer always has "up = profit", regardless of which
 * price track is compared; cross-contract sources follow the contract
 * direction (call up, put down).
 */
export function optionAxisFavorableUp(
  source: string | undefined,
  optionType: 'call' | 'put' | undefined,
): boolean {
  return isPremiumAxisSource(source) || optionType === 'call';
}

/**
 * Audit E5: effective trigger price of a trailing TP/SL.
 * Pullback trigger price = extreme × (1 ∓ callback%); combined with the
 * floor (`trailingEffectiveFloor`: hard stop line + the ratchet's
 * `state.breakevenFloor`) by taking the side "better for the position" —
 * i.e. the one that exits earlier: the higher when the favorable direction
 * is up (buyer's premium), otherwise the lower.
 * Before the fix evaluateTrailing never read effectiveTriggerPrice, and the
 * breakeven ratchet idled for trailing legs.
 */
export function trailingTriggerLevel(args: {
  favorableUp: boolean;
  extreme: number;
  /**
   * Callback %, mutually exclusive with callbackAbs (see conditionalTrailing)
   */
  callbackPct?: number;
  /**
   * Callback as an absolute price offset (the shape used by the standalone
   * trailing order entry)
   */
  callbackAbs?: number;
  breakevenFloor?: number;
}): number {
  const retrace =
    args.callbackAbs !== undefined && args.callbackAbs > 0
      ? args.favorableUp
        ? args.extreme - args.callbackAbs
        : args.extreme + args.callbackAbs
      : args.favorableUp
        ? args.extreme * (1 - (args.callbackPct ?? 0) / 100)
        : args.extreme * (1 + (args.callbackPct ?? 0) / 100);
  const floor = args.breakevenFloor;
  if (floor === undefined || !(floor > 0)) return retrace;
  return args.favorableUp ? Math.max(retrace, floor) : Math.min(retrace, floor);
}

/**
 * Effective floor of a trailing leg (#225): the user's hard stop line
 * (`spec.trailing.hardStopPrice`) and the breakeven ratchet's floor
 * (`legBreakevenFloor`), taking the side that **exits earlier** —
 * the higher when the favorable direction is up, otherwise the lower; same
 * basis as trailingTriggerLevel combining the pullback line.
 *
 * The two lines are stored separately and combined here, rather than letting
 * the user write the ratchet's field directly: for trailing legs the ratchet
 * doesn't read the current value but overwrites it with the breakeven price,
 * so merged into one field, a user floor above breakeven would get pulled
 * down. Non-positive values count as unset (legacy dirty rows / 0 = the
 * "delete leg" dialect; neither may become a "trigger at price ≥ 0" line).
 */
export function trailingEffectiveFloor(args: {
  favorableUp: boolean;
  hardStop?: number;
  breakevenFloor?: number;
}): number | undefined {
  const lines = [args.hardStop, args.breakevenFloor].filter(
    (n): n is number => n !== undefined && Number.isFinite(n) && n > 0,
  );
  if (lines.length === 0) return undefined;
  return args.favorableUp ? Math.max(...lines) : Math.min(...lines);
}

/**
 * Audit E5: has the price crossed the trigger line (favorable direction up
 * = trigger on breaking below, otherwise on breaking above). Touching the
 * line (equal) counts as crossed.
 */
export function trailingHit(
  favorableUp: boolean,
  price: number,
  level: number,
): boolean {
  return favorableUp ? price <= level : price >= level;
}

/**
 * Audit M5: breakeven trigger price = anchor × (1 ± round-trip fee rate),
 * ratcheted against the current effective trigger price (moving only in the
 * direction better for the position). The bare anchor is a "zero-fee"
 * breakeven and actually loses a little.
 *
 * Direction-aware (perp shorts): with `favorableUp=false` the stop sits
 * above the price, breakeven = anchor × (1 − fee%) (sell to open, buy to
 * close; the fee comes out of the spread, so leave room downward), and the
 * ratchet moves **down** (a lower trigger = earlier exit = better for a
 * short). Option buyers and perp longs are always `favorableUp=true`
 * (original behavior unchanged).
 *
 * The fee rate is required (#728): the old default was the options 0.1%
 * constant, which had the wrong dimension (see OPTION_FEE_PREMIUM_CAP_PCT);
 * keeping a default would leave a gap where omitting the rate still
 * compiles.
 */
export function breakevenTriggerPrice(
  anchorPremium: number,
  currentTrigger: number,
  feeBufferPct: number,
  favorableUp = true,
): number {
  if (!favorableUp) {
    const withFee = anchorPremium * (1 - feeBufferPct / 100);
    return currentTrigger > 0 ? Math.min(withFee, currentTrigger) : withFee;
  }
  const withFee = anchorPremium * (1 + feeBufferPct / 100);
  return Math.max(withFee, currentTrigger);
}

/**
 * The stored fields the trigger lines of a tp/sl leg are read from (#1487).
 * Structural so engine rows, api rows and test fixtures all fit.
 */
export interface TriggerLineSpec extends FavorableLeg {
  trigger?:
    | {
        direction?: 'risesTo' | 'fallsTo' | undefined;
        price?: string | undefined;
      }
    | undefined;
  trailing?: { activationPrice?: string | undefined } | undefined;
}

export interface TriggerLineState {
  breakevenFloor?: string | undefined;
}

const positive = (v: string | undefined): v is string =>
  v !== undefined && Number(v) > 0;

/**
 * Activation price of a trailing leg (#1487): stored only in
 * `trailing.activationPrice`. `undefined` for fixed legs.
 */
export function legActivationPrice(spec: TriggerLineSpec): string | undefined {
  return spec.trailing?.activationPrice;
}

/**
 * The breakeven ratchet's floor under this leg (#1487), or `undefined` when
 * the ratchet hasn't run (or was reset by fill re-anchoring).
 *
 * Stored in `state.breakevenFloor` on fixed and trailing legs alike, so it
 * takes no spec: the pre-#1487 fallback that needed one (the floor read off
 * another field on trailing legs only) went with #1510. Readers still go
 * through this one function rather than the field, so a future change to
 * where the floor lives stays a one-place edit.
 */
export function legBreakevenFloor(
  state: TriggerLineState | null | undefined,
): string | undefined {
  return state?.breakevenFloor;
}

/**
 * The line a **fixed** leg triggers on (#1487): the user's price and the
 * breakeven floor, taking the one that **exits earlier** — the higher when
 * the favorable direction is up (long / option buyer), otherwise the lower.
 * Same rule the ratchet used to bake into one field
 * (`breakevenTriggerPrice(anchor, current)` = "only moves in the direction
 * better for the position"), now applied on read so the two writers never
 * share a field.
 *
 * Behaviour this pins (overturns the pre-#1487 amend rule "a user price
 * overwrites the ratcheted price"): with a floor in place, a user who moves
 * the stop to the worse side of it is **held at the floor**. Breakeven is a
 * promise not to let a winning trade turn into a loss; moving the stop to
 * the better side (tighter) still wins. Non-positive values count as unset.
 */
export function fixedTriggerLevel(args: {
  favorableUp: boolean;
  userPrice: number | undefined;
  breakevenFloor: number | undefined;
}): number | undefined {
  const lines = [args.userPrice, args.breakevenFloor].filter(
    (n): n is number => n !== undefined && Number.isFinite(n) && n > 0,
  );
  if (lines.length === 0) return undefined;
  return args.favorableUp ? Math.max(...lines) : Math.min(...lines);
}

/**
 * Would a fixed stop moved to `target` be **held at the breakeven floor**
 * (#1511)? True when `target` sits on the worse side of `floor` for the
 * position (below it when the favorable direction is up — long / option
 * buyer — above it otherwise), so engine keeps triggering on the floor and
 * the amend only rewrites `spec.trigger.price`.
 *
 * Defined through `fixedTriggerLevel` rather than as its own comparison:
 * every editor that warns "your new stop won't take effect" must agree with
 * the line engine actually evaluates, and a second copy of the rule is
 * exactly what drifts. Equal to the floor is not "held" (the line is the
 * same either way); non-positive / unreadable inputs never are.
 */
export function breakevenFloorHolds(args: {
  favorableUp: boolean;
  target: number | undefined;
  floor: number | undefined;
}): boolean {
  const { target, floor } = args;
  if (target === undefined || !Number.isFinite(target) || !(target > 0)) {
    return false;
  }
  if (floor === undefined || !Number.isFinite(floor) || !(floor > 0)) {
    return false;
  }
  if (target === floor) return false;
  return (
    fixedTriggerLevel({
      favorableUp: args.favorableUp,
      userPrice: target,
      breakevenFloor: floor,
    }) === floor
  );
}

/**
 * Effective trigger price of a **fixed** tp/sl leg as stored text (#1487) —
 * the single reader engine (evaluation, limit base), api (views, editor
 * seeding) and the breakeven ratchet share. `undefined` for trailing legs
 * (their lines are `legActivationPrice` / `trailingTriggerLevel`) and for
 * legs without a trigger price.
 *
 * Returns one of the stored strings verbatim (never re-formatted), so a
 * value echoed to the panel and back compares equal.
 */
export function legEffectiveTriggerPrice(
  spec: TriggerLineSpec,
  state: TriggerLineState | null | undefined,
): string | undefined {
  if (spec.trailing) return undefined;
  const user = spec.trigger?.price;
  const floor = state?.breakevenFloor;
  if (floor !== undefined) {
    if (!positive(floor)) return user;
    if (!positive(user)) return floor;
    const level = fixedTriggerLevel({
      favorableUp: legFavorableUp(spec),
      userPrice: Number(user),
      breakevenFloor: Number(floor),
    });
    return level === Number(user) ? user : floor;
  }
  return user;
}
