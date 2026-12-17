import type { ConditionalSpec, ConditionalTrigger } from './conditional-order';
import { isPerpTriggerSource } from './conditional-order';
import { isPremiumAxisSource } from './option-source';
import {
  legEffectiveTriggerPrice,
  type TriggerLineSpec,
  type TriggerLineState,
} from './trailing-line';

/**
 * Breakeven backstop (#1488, Discussion #1473).
 *
 * The breakeven copy promises "after the first take-profit fills, the
 * **remaining position**'s stop moves to breakeven", but the ratchet only
 * lifts the user's existing stop legs, each keeping its own ratio. Since
 * #255 / #258 the stops may cover < 100% of the position, and then the
 * uncovered part has no stop at all after TP1 (long 1 BTC, TP 50/50, stop
 * "−X% reduce 25%": after TP1 only 0.25 of the remaining 0.5 is stopped).
 *
 * The fix is one extra stop leg in the group, built here and nowhere else:
 * - `kind: 'sl'`, `ratioPct: '100'`, `role: 'breakevenBackstop'`, no
 *   `stageIndex` → engine closes it as a whole leg, "group base − what the
 *   group already closed". Resting, unfilled TPs are **not** deducted (TP and
 *   SL protection are counted separately, the user's call), and the user's
 *   own stops keep their ratios;
 * - **no `trigger.price`**: the leg has no line until the breakeven ratchet
 *   writes `state.breakevenFloor` (the fee-adjusted breakeven price; options
 *   via `optionBreakevenTrigger`), so before the first TP fill it can never
 *   trigger, no matter where the price goes. Same ratchet, same moment, same
 *   price as the user's stops — no new trigger path;
 * - `breakevenAfterTp: true`, so the ratchet and its catch-up sweep pick it
 *   up exactly like a user stop.
 *
 * Only when breakeven is on **and** the user's stops cover < 100%: at 100%
 * the ratchet already lifts every stop to breakeven, and a second line at the
 * same price would only be noise. No user stop at all (#1645) is the 0% end
 * of the same range: the backstop is then the whole breakeven stop, and the
 * position has no stop before the first TP fills (the forms say so).
 *
 * Not a user rule: the rule list never gets a backstop kind, and every reader
 * that turns live legs back into user rules (protection-set seeding, option
 * "current rules", amend) must skip it via `isBreakevenBackstop`.
 */

export const BREAKEVEN_BACKSTOP_ROLE = 'breakevenBackstop' as const;

/** Is this stored spec (or view row) the breakeven backstop leg */
export function isBreakevenBackstop(spec: unknown): boolean {
  return (
    (spec as { role?: unknown } | null | undefined)?.role ===
    BREAKEVEN_BACKSTOP_ROLE
  );
}

/**
 * Ratios within this of 100 count as full coverage: protection-set ratios are
 * `qty / position × 100` at 12 decimals, so three thirds sum to
 * 99.999999999999 — that's a full stop, not a 1e-12 gap to backstop.
 */
const FULL_COVERAGE_TOLERANCE_PCT = 1e-6;

/**
 * **The** condition for a backstop, on its three facts: breakeven is on, the
 * group has a take-profit (no TP = no first fill = breakeven never happens),
 * and the user's stops cover less than the whole position (`stopCoverPct`,
 * % of the group base, summed over the stop legs; 0 = no stop, #1645).
 *
 * The spec builder below and every web preview / warning that says "a
 * backstop will cover the rest" all ask this one function, so they can't
 * disagree on edge cases such as the 1e-6 tolerance (#1488). (The planner's
 * structural leg count, `perpPlannedLegCount`, asked it too until it went
 * with the single-leg planner in #1491 phase ④.)
 */
export function breakevenBackstopNeeded(p: {
  breakevenAfterTp: boolean;
  hasTakeProfit: boolean;
  stopCoverPct: number;
}): boolean {
  return (
    p.breakevenAfterTp &&
    p.hasTakeProfit &&
    p.stopCoverPct >= 0 &&
    p.stopCoverPct < 100 - FULL_COVERAGE_TOLERANCE_PCT
  );
}

type LegSpec = Extract<ConditionalSpec, { kind: 'tp' | 'sl' }>;
type SlSpec = Extract<ConditionalSpec, { kind: 'sl' }>;

/**
 * The backstop this group needs, or `undefined` when it needs none. Input is
 * the group's **user** legs (backstops in the input are ignored); the single
 * builder of backstop specs (`tests/tpsl-single-definition.test.ts` pins it).
 *
 * Needed ⇔ breakeven is on, the group has a TP (no TP = no first fill =
 * breakeven never happens), and the user stops' ratios sum to < 100.
 * "Breakeven is on" is read off the user stops' `breakevenAfterTp` — it's
 * stored there; only a group with **no** user stop (#1645) has nowhere to
 * store it, and then the caller says so (`opts.breakeven`).
 *
 * Shape is copied from that stop (the "template"; with no user stop, from
 * the group's first TP — it has the same anchor, side, margin mode and
 * base): anchor, position side,
 * margin mode and the quantity basis (`baseQty` / `baseManualClosed` /
 * `baseLotId`) — the backstop closes the same base the group's legs slice,
 * so whole-leg sizing ("base − group closed") lines up with theirs. The
 * trigger source must be one the ratchet works on (anchor axis, see engine
 * `isFillAxisSource`): perp sources and the option premium axis are kept;
 * an option stop on a cross-contract source (underlying / spot / perp) has
 * no premium anchor to ratchet against, so the backstop watches the option's
 * own mark price (`premium`) instead.
 */
export function breakevenBackstopSpec(
  specs: readonly ConditionalSpec[],
  opts: {
    /**
     * A TP of this group already filled (#1579; api
     * `positionTpAlreadyFilled`, the same fact `breakevenBlocker` reads,
     * #1574). Then "the group has a TP" is already true even with no TP leg
     * left: breakeven has happened, and stops covering < 100% still leave
     * part of the position bare. Without it, a group down to its stops after
     * TP1 never got a backstop back — cancelling one of two 50% stops left
     * half the position with no line at breakeven.
     */
    tpFilled?: boolean;
    /**
     * Breakeven is on, for a group with no user stop to carry the flag
     * (#1645): the planners' breakeven rule, a protection-set submit's
     * `breakeven`. Ignored when the group has user stops — their own
     * `breakevenAfterTp` is the answer then. Absent = off.
     */
    breakeven?: boolean;
    /**
     * Breakeven is the ladder (#2232), for a group with no user stop to
     * carry `breakevenMode` — like `breakeven` above. With user stops their
     * own `breakevenMode` is the answer.
     */
    ladder?: boolean;
    /**
     * Trigger source for a backstop templated off a TP (no user stop): the
     * strategy's stop-side type when it has one. Absent = the TP's own.
     */
    source?: ConditionalTrigger['source'];
  } = {},
): SlSpec | undefined {
  const legs = specs.filter(
    (s): s is LegSpec =>
      (s.kind === 'tp' || s.kind === 'sl') && !isBreakevenBackstop(s),
  );
  const stops = legs.filter((s): s is SlSpec => s.kind === 'sl');
  const template: LegSpec | undefined = stops.length
    ? stops.find((s) => s.breakevenAfterTp === true)
    : opts.breakeven === true
      ? legs.find((s) => s.kind === 'tp')
      : undefined;
  if (
    !template ||
    !breakevenBackstopNeeded({
      breakevenAfterTp: true,
      hasTakeProfit:
        opts.tpFilled === true || legs.some((s) => s.kind === 'tp'),
      stopCoverPct: stops.reduce((n, s) => n + Number(s.ratioPct), 0),
    })
  )
    return undefined;

  const source =
    template.kind === 'tp' && opts.source !== undefined
      ? opts.source
      : template.trigger?.source;
  const keepSource =
    source !== undefined &&
    (isPerpTriggerSource(source) || isPremiumAxisSource(source));
  /**
   * Adverse direction for a stop. Perp: from the position side (the declared
   * single criterion, see legFavorableUp). Option premium axis: always "up =
   * profit" for a buyer, so the stop falls.
   */
  const direction =
    template.positionSide === 'short'
      ? ('risesTo' as const)
      : ('fallsTo' as const);
  return {
    kind: 'sl',
    role: BREAKEVEN_BACKSTOP_ROLE,
    trigger: {
      source: keepSource ? source : 'premium',
      direction,
      // No price: dormant until the ratchet writes state.breakevenFloor.
      // The template's refPrice is on its own source's track, so it's only
      // copied when the backstop watches that same source
      ...(keepSource &&
      source === template.trigger?.source &&
      template.trigger?.refPrice !== undefined
        ? { refPrice: template.trigger.refPrice }
        : { refPrice: template.anchorPremium }),
    },
    execution: { type: 'market' },
    ratioPct: '100',
    anchorPremium: template.anchorPremium,
    ...(template.positionSide !== undefined
      ? { positionSide: template.positionSide }
      : {}),
    ...(template.marginMode !== undefined
      ? { marginMode: template.marginMode }
      : {}),
    ...(template.baseQty !== undefined ? { baseQty: template.baseQty } : {}),
    ...(template.baseManualClosed !== undefined
      ? { baseManualClosed: template.baseManualClosed }
      : {}),
    ...(template.baseLotId !== undefined
      ? { baseLotId: template.baseLotId }
      : {}),
    breakevenAfterTp: true,
    // #2232: the backstop climbs with the group's stops — copied from the
    // stop it is templated on, or the planners' rule when there is none
    ...((
      template.kind === 'sl'
        ? template.breakevenMode === 'ladder'
        : opts.ladder === true
    )
      ? { breakevenMode: 'ladder' as const }
      : {}),
  };
}

/**
 * A kept backstop moving into another group, on that group's base (#1570).
 *
 * Its close is "group base − what the group closed". Kept as it was
 * (`breakevenBackstopKept`: the user's own stop filled, a later submit
 * regroups the TPs), it carried the **old** group's base into a group that
 * didn't close any of it: the live-position clamp hid that — until the
 * position grew again, and the backstop at breakeven then closed more than
 * the rest it was guarding. The new group's user legs are written on the
 * live position (their `baseQty` / `baseManualClosed` / `baseLotId`), so
 * the backstop takes those: "base − new group closed" is again what's left.
 *
 * Only the base fields change; trigger, role and the rest stay, and the
 * caller keeps the leg's state (its armed floor). No user leg with a base
 * in the group → unchanged.
 */
export function breakevenBackstopRebased(
  backstop: ConditionalSpec,
  groupUserSpecs: readonly ConditionalSpec[],
): ConditionalSpec {
  if (backstop.kind !== 'sl') return backstop;
  const template = groupUserSpecs.find(
    (s): s is LegSpec =>
      (s.kind === 'tp' || s.kind === 'sl') &&
      !isBreakevenBackstop(s) &&
      s.baseQty !== undefined,
  );
  if (!template) return backstop;
  const {
    baseQty: _q,
    baseManualClosed: _m,
    baseLotId: _l,
    ...rest
  } = backstop;
  return {
    ...rest,
    baseQty: template.baseQty,
    ...(template.baseManualClosed !== undefined
      ? { baseManualClosed: template.baseManualClosed }
      : {}),
    ...(template.baseLotId !== undefined
      ? { baseLotId: template.baseLotId }
      : {}),
  };
}

/**
 * A group's specs with its backstop reconciled: any backstop in the input is
 * dropped and the one `breakevenBackstopSpec` says the group needs (if any)
 * is appended last. Idempotent, so callers that filter specs after planning
 * (e.g. dropping crossed option stages) can run it again: for a group with no
 * user stop (#1645) a backstop in the input is what says breakeven is on, and
 * its trigger source is kept, unless `opts` says otherwise (the planners,
 * which know the strategy's breakeven rule and stop-side type).
 */
export function withBreakevenBackstop(
  specs: readonly ConditionalSpec[],
  opts: {
    breakeven?: boolean;
    ladder?: boolean;
    source?: ConditionalTrigger['source'];
  } = {},
): ConditionalSpec[] {
  const user = specs.filter((s) => !isBreakevenBackstop(s));
  const prior = specs.find(
    (s): s is SlSpec => s.kind === 'sl' && isBreakevenBackstop(s),
  );
  const source = opts.source ?? prior?.trigger?.source;
  const backstop = breakevenBackstopSpec(user, {
    breakeven: opts.breakeven ?? prior !== undefined,
    ladder: opts.ladder ?? prior?.breakevenMode === 'ladder',
    ...(source !== undefined ? { source } : {}),
  });
  return backstop ? [...user, backstop] : user;
}

/**
 * Has the backstop been armed — does it have a line yet? `false` = still
 * dormant (no first TP fill yet, or the floor was reset by fill
 * re-anchoring and awaits the sweep). Read through the same line reader
 * engine evaluates with, so "armed" here and "can trigger" there agree.
 *
 * Coverage / protection displays must not count a dormant backstop: it
 * protects nothing until armed, and counting it would show a position as
 * fully stopped while the uncovered part is naked.
 */
export function breakevenBackstopArmed(
  spec: TriggerLineSpec,
  state: TriggerLineState | null | undefined,
): boolean {
  const line = legEffectiveTriggerPrice(spec, state);
  return line !== undefined && Number(line) > 0;
}

/** A stored backstop as the retire / keep rules read it */
export interface BackstopLegFacts {
  spec: TriggerLineSpec;
  state:
    | (TriggerLineState & { breakevenTpFilled?: boolean | undefined })
    | null
    | undefined;
}

/**
 * Can this **dormant** breakeven backstop never be armed any more? The one
 * criterion for retiring a backstop (#1544): engine's orphan sweep
 * (`backstopOrphaned`) and api's protection-set reconcile
 * (`breakevenBackstopKept`) both ask it, so the two processes can't disagree
 * about the same leg — they did: engine kept an armed backstop as "the stop
 * of the remaining position" while api cancelled it on the next submit.
 *
 * It's armed only by the breakeven ratchet, and the ratchet only runs for a
 * group whose TP really filled (or that carries the regroup marker
 * `breakevenTpFilled`, #1474). Once no TP leg of the group is live, none of
 * their child orders is still resting, and none of them filled anything,
 * that can't happen any more — typically the position was closed by hand
 * and the TPs ended `position_gone`, or the user cancelled the TPs.
 *
 * An **armed** backstop is never retired: after TP1 it is the stop of the
 * remaining position, even when it's the only leg left in the group. Each
 * condition errs towards keeping the leg: a TP fill that the sweep hasn't
 * turned into a floor yet, or a resting TP child that may still fill, keeps
 * it.
 *
 * The TP facts come from the caller (live = pending / active / triggered,
 * `LIVE_LEG_STATUSES` in @hoko/tpsl-domain, which builds on this package).
 */
export function breakevenBackstopRetired(args: {
  backstop: BackstopLegFacts;
  /** Some TP leg of the group is still live */
  tpLive: boolean;
  /** Some TP leg of the group has a child order still in flight */
  tpChildInFlight: boolean;
  /** Total filled by the group's TP legs' child orders */
  tpClosed: number;
}): boolean {
  const { spec, state } = args.backstop;
  if (breakevenBackstopArmed(spec, state)) return false;
  if (state?.breakevenTpFilled === true) return false;
  if (args.tpLive || args.tpChildInFlight) return false;
  return !(args.tpClosed > 0);
}

/**
 * The group no longer builds a backstop (`breakevenBackstopSpec` answered
 * undefined): does an existing one still have a job (#1544)?
 *
 * `breakevenBackstopSpec` needs a live user stop carrying breakeven as its
 * template, so it answers undefined both when the user **switched the job
 * off** and when the stop it copied from is simply **gone** — the user's own
 * partial stop filled, and the next protection-set submit (say, moving a TP)
 * cancelled the backstop with it, armed or not. Told apart here:
 * - live user stops that no longer carry breakeven → breakeven was switched
 *   off: not kept;
 * - live user stops covering the whole position → they carry the breakeven
 *   line themselves: not kept;
 * - no live user stop left **because this submit removed it**
 *   (`stopRemoved`) → the user took stop protection off: not kept (#1548).
 *   "No live stop" alone can't tell a deletion from a fill; without this a
 *   deleted only stop came back after TP1 as the backstop's breakeven stop;
 * - no live user stop and the submit says breakeven is **off**
 *   (`breakevenOff`, #1645): with no stop to carry the flag, the request is
 *   the only place the user can switch it off — kept, the backstop would arm
 *   after TP1 anyway;
 * - otherwise (no live user stop, or ones still under breakeven but no TP
 *   left to build from) → kept unless `breakevenBackstopRetired`, the same
 *   rule engine's sweep applies.
 *
 * `userSpecs`: the group's live user legs after the write (backstops in the
 * input are ignored).
 */
export function breakevenBackstopKept(args: {
  userSpecs: readonly ConditionalSpec[];
  backstop: BackstopLegFacts;
  /** This submit removed a user stop of the backstop's group (#1548) */
  stopRemoved?: boolean;
  /** This submit says breakeven is off (not just "didn't say", #1645) */
  breakevenOff?: boolean;
  tpLive: boolean;
  tpChildInFlight: boolean;
  tpClosed: number;
}): boolean {
  const stops = args.userSpecs.filter(
    (s): s is SlSpec => s.kind === 'sl' && !isBreakevenBackstop(s),
  );
  return breakevenBackstopKeptBy({
    stops,
    stopRemoved: args.stopRemoved === true,
    breakevenOff: args.breakevenOff === true,
    retired: () => breakevenBackstopRetired(args),
  });
}

/**
 * `breakevenBackstopKept` on its facts, for a caller that already has the
 * retire answer instead of the TP facts behind it: the editors' change
 * preview (#1539 re-review condition 1) says what a submit will do to the
 * backstop, with the server's `backstopRetired` view flag — the same rule,
 * never a second copy of it in web.
 *
 * `stops`: the group's user stop legs after the write (`breakevenAfterTp`
 * as the write stores it, `ratioPct` of the group base). `retired` is only
 * asked when the stops alone don't decide.
 */
export function breakevenBackstopKeptBy(args: {
  stops: readonly {
    breakevenAfterTp?: boolean | undefined;
    ratioPct: string;
  }[];
  stopRemoved: boolean;
  /** The submit switches breakeven off (`breakevenBackstopKept`) */
  breakevenOff?: boolean;
  retired: () => boolean;
}): boolean {
  const { stops } = args;
  if (stops.length && !stops.some((s) => s.breakevenAfterTp === true)) {
    return false;
  }
  if (!stops.length && (args.stopRemoved || args.breakevenOff === true)) {
    return false;
  }
  const cover = stops.reduce((n, s) => n + Number(s.ratioPct), 0);
  if (stops.length && cover >= 100 - FULL_COVERAGE_TOLERANCE_PCT) return false;
  return !args.retired();
}

/**
 * Is a position's breakeven **on**, from what it carries — the editors' and
 * the chart hosts' default, and the `breakeven` every protection-set submit
 * sends back (web `breakevenOnOf`; left out or wrong, the server reads it as
 * the user switching breakeven off and cancels the backstop).
 *
 * Breakeven is off only when the user said so (#1574), and only a
 * **platform** stop can say it: its `breakevenAfterTp` is how the last
 * submit stored the user's tick.
 * - some platform stop carries breakeven → on;
 * - platform stops, none carrying it → off (the user's answer);
 * - no platform stop → on exactly when a backstop that still has a job
 *   guards the position (`backstopLive`: armed, or still able to arm — the
 *   user's own partial stop filled, the backstop is now the stop of the
 *   rest, #1539 re-review B).
 *
 * Native stops (exchange / plan carrier) are **not** an input on purpose
 * (#1539 third review 3): they can't carry breakeven at all, so one next to
 * a live backstop — an add order's attached stop — says nothing about the
 * switch. Counted as "a stop without breakeven", it turned breakeven off for
 * the chart's confirm-free drags and the order tab's row amend: the server
 * migrated the native stop to the platform (the backstop keeps the carrier
 * there) without breakeven and cancelled the armed backstop.
 */
export function breakevenOnBy(args: {
  /** The position's platform user stops (`breakevenAfterTp` as stored) */
  platformStops: readonly { breakevenAfterTp?: boolean | undefined }[];
  /** A backstop of the position that still has a job */
  backstopLive: boolean;
}): boolean {
  if (args.platformStops.some((s) => s.breakevenAfterTp === true)) return true;
  if (args.platformStops.length) return false;
  return args.backstopLive;
}
