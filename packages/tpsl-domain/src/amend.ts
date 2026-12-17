import type { Db } from '@hoko/db';
import { schema } from '@hoko/db';
import type {
  ConditionalAmendRequest,
  ConditionalSpec,
  ConditionalSpecHistoryEntry,
  ConditionalState,
} from '@hoko/schemas';
import {
  absDistanceLineBelow,
  absDistanceWithinBound,
  alignTriggerAwayFromAnchor,
  formatDecimal,
  formatGridDecimal,
  isBreakevenBackstop,
  isPerpTriggerSource,
  isPremiumAxisSource,
  isValidCallbackPct,
  legActivationPrice,
  legFavorableUp,
  stepDecimals,
  trailingHit,
} from '@hoko/schemas';
import { and, eq, sql } from 'drizzle-orm';

const { conditionalOrders } = schema;

/**
 * Amend primitives for conditional-order legs (api's PATCH and engine's
 * propagation worker **share this one copy**).
 *
 * The spec is a snapshot taken at creation, and engine executes only from
 * the snapshot; changing it must go through a revision optimistic-lock CAS
 * with an append-only history trail. This only does two things: "compute the
 * new spec" and "single-statement CAS write"; auth / input mapping / error
 * codes stay in the respective route or worker.
 */

/**
 * The **live** status set of a leg — the single check for "this leg is
 * currently protecting the position".
 *
 * Why there must be only one copy (audit 2026-09-03): this triple used to be
 * written out in six places (attach replay detection, the reverse check for
 * carrier mutual exclusion, the panel's visible set, engine's DB scan and
 * breakeven scan, sibling-leg detection during reaping). They judge the same
 * thing, and **a missing filter raises no error at all**: drop one filter
 * and old `canceled` legs count as live protection — attach returns
 * `ok:true` as is, the panel shows "monitoring", while actually zero legs
 * are monitoring. Such defects only surface when the user removes protection
 * and re-attaches, which is exactly when protection most needs to land.
 *
 * The reason for each status:
 * - `pending`: waiting for the opening fill, spec already fixed; canceling
 *   it cancels protection, not a no-op;
 * - `active`: being evaluated by engine;
 * - `triggered`: crossed, child order in flight or about to be placed —
 *   **the one that must never be missed** (the orchestration layer sees "no
 *   live legs, no in-flight child orders" at this moment; missing it would
 *   attach a whole second set, stacking up a double close).
 *
 * Terminal states (`done` / `canceled` / `failed` / `expired`) never count.
 */
export const LIVE_LEG_STATUSES = ['pending', 'active', 'triggered'] as const;

/**
 * Predicate form of `LIVE_LEG_STATUSES` (for filtering rows already read;
 * semantics derived verbatim from it)
 */
export function isLiveLegStatus(status: string): boolean {
  return (LIVE_LEG_STATUSES as readonly string[]).includes(status);
}

export type AmendError =
  | 'not_found'
  | 'revision_conflict'
  | 'invalid_status'
  | 'field_not_amendable'
  | 'trailing_activated'
  | 'invalid_callback'
  /**
   * New trigger price is on the wrong side of the current price: once
   * persisted, this leg **triggers on the very next round** (audit H2/M3).
   * Long SL moved from 95 to 105 (price 100) → engine's first round
   * `100 <= 105` holds → market close. A "just change the price" action
   * becomes an immediate close, while the response is 200.
   */
  | 'trigger_price_crossed'
  /**
   * New hard-stop line (#225) is on the wrong side of the current price: the
   * same consequence as trigger_price_crossed — engine honors this line both
   * before and after activation, so once persisted the whole position closes
   * next round. A separate code because the copy differs: a trailing leg's
   * "trigger price" is the activation price, and saying "trigger price
   * already crossed" would send the user to edit the wrong field.
   */
  | 'hard_stop_crossed'
  /**
   * Entry trigger price changed but the current reference price couldn't be
   * read (#1454). An entry's direction is **derived** from where the price
   * sits relative to the current one (above = breakout, below = pullback,
   * same as creation), so without it there is nothing to derive from —
   * guessing wrong costs an order that never fires or fires the moment it is
   * saved. Unlike tp/sl legs (whose direction is fixed by kind and where a
   * missing price only skips a safety check), this one must fail.
   */
  | 'trigger_reference_unavailable'
  /** Timed close moved to a time already past (same code as creation) */
  | 'close_at_in_past'
  /** Timed close moved past contract expiry (same code as creation) */
  | 'close_at_after_expiry'
  /**
   * Entry order switched to (or left on) a custom price without a positive
   * price (same code as creation)
   */
  | 'custom_price_required'
  | 'no_changes';

export interface PlannedAmend {
  nextSpec: ConditionalSpec;
  nextState: ConditionalState;
  /**
   * Field paths actually changed this time (written to specHistory and
   * manualOverrideFields)
   */
  fields: string[];
  /** New trigger time for timed_close (a table column, not in spec) */
  triggerAt?: Date;
}

/**
 * Pure function: compute the new spec / state from the "amendable fields".
 *
 * Runtime-state rules (aligned item by item with "Tpsl Amend" Phase 1):
 * - The trailing extreme is **kept** (it's a market fact, not a
 *   user-set parameter);
 * - **Changing the activation price of an activated trailing → rejected**
 *   (activation is a one-way fact; changing it is meaningless and would make
 *   the panel's "activated" contradict the parameters);
 * - A user price change writes **only** `spec.trigger.price` (#1487). The
 *   breakeven floor (`state.breakevenFloor`) is engine-owned and stays; the
 *   line engine closes on is the one of the two that exits earlier
 *   (`legEffectiveTriggerPrice`). This overturns the pre-#1487 rule "a user
 *   price **overwrites** the ratcheted price": moving a breakeven SL to the
 *   worse side of its floor now keeps the floor (breakeven is a promise not
 *   to turn a winner into a loss; cancel the leg to withdraw it). On a
 *   legacy-shape row the old override field is dropped instead, which
 *   reproduces the old outcome exactly (the user's price wins);
 * - Trailing legs keep their activation price only in
 *   `trailing.activationPrice` (#1487); an amend also drops the copy a
 *   legacy row still carries in `trigger.price`;
 * - Whether amend **resets the retry semantics of attempts** is the caller's
 *   call (the attempts generation number isn't touched here — it is also the
 *   generation number of placed clientOrderIds, and rolling it back would
 *   collide with idempotency keys).
 */
/**
 * Upper-bound check for absolute magnitudes (callback / limit offset; audit
 * M1/M4): the derived line (retrace line / limit price) must stay above zero.
 *
 * The reference price is "the line this leg's magnitude is measured from":
 * trailing legs measure from the activation price, fixed legs from the
 * trigger price, and with neither it falls back to the anchor price. When no
 * positive reference price is available it **lets it through** — legacy
 * dirty rows shouldn't get stuck at the amend entry, and the real
 * consequence of exceeding it (silently ineffective) already existed before.
 *
 * **Direction-aware since #1476**: only the subtracting side (long, or an
 * option exit, which always sells) can reach zero; a short's line is
 * `reference + distance`. This used to bound both sides while create bounded
 * longs only, so a short trailing leg created with a large `callbackAbs`
 * could never be amended. Comparison and direction come from the shared
 * `absDistanceWithinBound` / `absDistanceLineBelow` in @hoko/schemas.
 */
function absDistanceOk(
  value: string,
  spec: ConditionalSpec,
  distance: 'callback' | 'limitOffset',
): boolean {
  const reference = Number(
    (spec.kind === 'tp' || spec.kind === 'sl'
      ? legActivationPrice(spec)
      : undefined) ??
      ('trigger' in spec ? spec.trigger?.price : undefined) ??
      ('anchorPremium' in spec ? spec.anchorPremium : undefined) ??
      0,
  );
  return absDistanceWithinBound({
    distance: Number(value),
    reference,
    lineBelow: absDistanceLineBelow(
      {
        positionSide: 'positionSide' in spec ? spec.positionSide : undefined,
        triggerDirection:
          'trigger' in spec ? spec.trigger?.direction : undefined,
      },
      distance,
    ),
  });
}

export function planLegAmend(args: {
  spec: ConditionalSpec;
  state: ConditionalState | null | undefined;
  patch: ConditionalAmendRequest;
  /** Whether the leg's group has multiple stages of the same kind (ladder) */
  laddered: boolean;
  /**
   * The leg has a groupId (legs built with the order / by attach / from a
   * template). In v1, hard-stop lines (#225) can't be **set manually** on
   * such legs: template edit propagation replaces the whole spec, templates
   * can't express a user-set line, and an added line would silently vanish
   * on the next template edit. Hard-stop lines on grouped legs have only one
   * source — trailing stops tracked from entry, derived by the planner
   * (Issue #698), computed from template rules, so "dropped by propagation"
   * doesn't apply (perp template edits don't propagate to in-flight legs
   * anyway, see perpUnsupported in api's tpsl-propagate); when the callback
   * changes, derivedHardStop recomputes it. Absent is treated as "no group".
   */
  grouped?: boolean;
  actor: 'user' | 'system';
  /**
   * Current price (same basis as the leg's trigger source). When passed,
   * checks "has the current price already crossed the new trigger price" —
   * position-level amend has long had `tp/sl_trigger_side_invalid`, but this
   * conditional-order path had nothing (audit M3). Don't pass it if the
   * current price is unavailable: **not blocking the user** is the failure
   * direction here, same basis as currentRefPrice in perp-position-tpsl.
   */
  refPrice?: number;
  /**
   * timed_close only (#1454): the clock and the leg's hard end (contract
   * expiry, the row's `expiresAt`). Creation rejects a close time in the
   * past or after expiry; amend used to accept both — a past time fires on
   * the next sweep (an unintended immediate close), and one after expiry
   * never fires (the contract settles first). `nowMs` defaults to the real
   * clock; an absent `expiresAtMs` skips that bound.
   */
  nowMs?: number;
  expiresAtMs?: number;
  /**
   * The leg's market (`conditional_orders.market_type`). Option legs refuse
   * `execution.limitOffsetAbs` (#1515): `conditionalExecution` is shared with
   * perps, so the schema alone lets an absolute concession through, but no
   * option creator or editor produces one (planners and the option protection
   * set write `limitOffsetPct` only) and the engine's option close prices by
   * percent only — an accepted abs would be stored, shown, and silently
   * ignored at trigger. Every api caller passes it; absent = no
   * market-specific refusal (pure-function tests).
   */
  marketType?: 'option' | 'perp' | 'spot';
}): { ok: true; planned: PlannedAmend } | { ok: false; error: AmendError } {
  const { patch } = args;
  const state: ConditionalState = { ...(args.state ?? {}) };
  const fields: string[] = [];

  if (args.spec.kind === 'timed_close') {
    if (onlyKeys(patch, ['triggerAt']) === false) {
      return { ok: false, error: 'field_not_amendable' };
    }
    if (patch.triggerAt === undefined)
      return { ok: false, error: 'no_changes' };
    if (patch.triggerAt <= (args.nowMs ?? Date.now())) {
      return { ok: false, error: 'close_at_in_past' };
    }
    if (args.expiresAtMs !== undefined && patch.triggerAt > args.expiresAtMs) {
      return { ok: false, error: 'close_at_after_expiry' };
    }
    return {
      ok: true,
      planned: {
        nextSpec: args.spec,
        nextState: state,
        fields: ['triggerAt'],
        triggerAt: new Date(patch.triggerAt),
      },
    };
  }
  if (args.spec.kind === 'entry') {
    return planEntryAmend(args.spec, state, patch, args.refPrice);
  }
  if (patch.triggerAt !== undefined || patch.order !== undefined) {
    return { ok: false, error: 'field_not_amendable' };
  }
  if (
    args.marketType === 'option' &&
    patch.execution?.limitOffsetAbs !== undefined
  ) {
    return { ok: false, error: 'field_not_amendable' };
  }
  /**
   * The breakeven backstop (#1488) has nothing a user sets: its line is the
   * ratchet's floor (engine-owned), its ratio is "the rest", and giving it a
   * trigger price would arm it before the first TP fills. Turning breakeven
   * off / raising stop coverage removes it; cancelling withdraws it.
   */
  if (isBreakevenBackstop(args.spec)) {
    return { ok: false, error: 'field_not_amendable' };
  }

  const next = structuredClone(args.spec);
  /**
   * Fields the system recomputes along with the user's change: they go into
   * specHistory (trail, crossed-trigger check) but **not** into
   * manualOverrideFields — they aren't user-set, and fill-driven re-anchoring
   * must still be able to change them.
   */
  const derivedFields = new Set<string>();
  if (patch.ratioPct !== undefined) {
    // Stages in a ladder summing to 100 is a **cross-row** invariant that a
    // single-row CAS can't guarantee
    if (args.laddered) return { ok: false, error: 'field_not_amendable' };
    if (next.ratioPct !== patch.ratioPct) {
      next.ratioPct = patch.ratioPct;
      fields.push('ratioPct');
    }
  }
  if (patch.triggerSource !== undefined) {
    if (!next.trigger) return { ok: false, error: 'field_not_amendable' };
    /**
     * Only perp legs can switch source. Option leg sources (premium /
     * underlying / spot / perp) aren't prices of the same instrument —
     * turning a line judged on a 0.05 premium into one judged on BTC's spot
     * price makes that number meaningless from the first second; that's a
     * different leg, not a field edit (use rebind).
     * The check uses the leg's own source family, not marketType: the same
     * applies to perp legs with cross-contract sources.
     *
     * The check goes through `isPerpTriggerSource` rather than an inline
     * list: this once hard-coded last/mark, so after index price was
     * enabled, **a leg switched to index could never switch back** (the
     * dropdown still offered three options, but saving always returned
     * field_not_amendable), and legs created from index templates couldn't
     * change source at all.
     */
    if (!isPerpTriggerSource(next.trigger.source)) {
      return { ok: false, error: 'field_not_amendable' };
    }
    /**
     * **Activated trailing legs can't switch source**, for the same reason
     * they can't change the activation price: `state.trailingExtreme` is a
     * fact collected on the **old source**, and after switching, the
     * callback would compute "old source's extreme" minus "new source's
     * current price" — mark and last often differ by tens of points, and
     * that gap becomes a direct trigger offset while the panel parameters
     * look perfectly normal. To switch source, cancel and re-place.
     */
    if (state.trailingActivated) {
      return { ok: false, error: 'trailing_activated' };
    }
    if (next.trigger.source !== patch.triggerSource) {
      next.trigger = { ...next.trigger, source: patch.triggerSource };
      fields.push('trigger.source');
    }
  }
  if (patch.triggerPrice !== undefined) {
    if (!next.trigger) return { ok: false, error: 'field_not_amendable' };
    if (next.trailing) {
      /**
       * On a trailing leg `triggerPrice` means the **activation price**
       * (the panel's single "trigger" box). Same rules as
       * `trailing.activationPrice`: not allowed once activated (the extreme
       * was collected against the old activation price). Since #1487 it is
       * stored only in `trailing.activationPrice` — no copy in
       * `trigger.price` — and it **never touches** the breakeven floor
       * (engine checks it for trailing legs with `trailingHit(favorableUp,
       * price, floor)`; writing the new activation price, far above the
       * current price, as the floor would close the whole position on the
       * next tick — 2026-09-25 review item 3).
       */
      if (legActivationPrice(next) !== patch.triggerPrice) {
        if (state.trailingActivated) {
          return { ok: false, error: 'trailing_activated' };
        }
        next.trailing = {
          ...next.trailing,
          activationPrice: patch.triggerPrice,
        };
        fields.push('trailing.activationPrice');
      }
    } else if (next.trigger.price !== patch.triggerPrice) {
      next.trigger = { ...next.trigger, price: patch.triggerPrice };
      fields.push('trigger.price');
      // The breakeven floor is not touched (#1487): engine-owned, combined
      // with this price on read (legEffectiveTriggerPrice)
      /**
       * Option legs the user changes by **absolute price** get `absolute`
       * (the second half of Issue #492): without it, the panel's echo
       * (ruleFromLiveSpec) folds it into a two-decimal percentage of the
       * anchor, and resubmitting multiplies back to a different price —
       * exactly the drift #492 set out to eliminate. Perp legs don't get
       * it: their re-anchoring is blocked by manualOverrideFields, and the
       * panel displays trigger.price directly.
       */
      if (!next.positionSide && args.actor === 'user') {
        next.trigger = { ...next.trigger, absolute: true };
      }
    }
  }
  if (patch.direction !== undefined) {
    if (!next.trigger) return { ok: false, error: 'field_not_amendable' };
    /**
     * A perp leg's trigger direction **is not a free field** (audit H2): it
     * is uniquely determined by (positionSide, kind) — long TP up, long SL
     * down, see the direction matrix in perp-leg-math. If it were editable,
     * a user (or a slip in the frontend) could turn a long SL into
     * `risesTo`, and from then on that leg closes on rebounds and does
     * nothing on drops, while the panel still calls it "stop-loss".
     * The only way to change direction: cancel and re-place.
     */
    if (next.positionSide) {
      return { ok: false, error: 'field_not_amendable' };
    }
    /**
     * Option legs can't **flip** direction either (2026-09-25 review item 5).
     * Their direction is uniquely determined by (kind, optionType, source
     * axis) (baked into the spec in planRulesToSpecs) — the same thing as
     * perp's (positionSide, kind), just without a positionSide field to
     * check. It used to be editable, while the crossed-line check below only
     * runs when `fields` contains trigger.price / trigger.source: a call TP
     * `risesTo 90000` (price 85000) changed to `fallsTo` returned 200
     * directly, and engine closed on the next round with `85000 ≤ 90000`.
     * A direction equal to the current value isn't a change (idempotent
     * replays and the frontend echoing the whole trigger back both hit
     * this); only a real flip is rejected.
     */
    if (next.trigger.direction !== patch.direction) {
      return { ok: false, error: 'field_not_amendable' };
    }
  }
  if (patch.trailing) {
    if (!next.trailing) return { ok: false, error: 'field_not_amendable' };
    if (
      patch.trailing.activationPrice !== undefined &&
      state.trailingActivated
    ) {
      // Activated: the activation price is a done deal; changing it only
      // makes the panel contradict the parameters
      return { ok: false, error: 'trailing_activated' };
    }
    if (patch.trailing.activationPrice !== undefined) {
      /**
       * Stored once, in `trailing.activationPrice` (#1487). Audit M3 wrote
       * it back to `trigger.price` too, because the monitor's premiumBasePx
       * fallback read `trigger.price`; that fallback has since been fixed
       * to skip trailing legs, and the duplicate is what let the breakeven
       * ratchet mistake the activation price for a stop line (audit H4).
       */
      next.trailing = {
        ...next.trailing,
        activationPrice: patch.trailing.activationPrice,
      };
      fields.push('trailing.activationPrice');
    }
    if (patch.trailing.callbackPct !== undefined) {
      // Keep the existing form; no switching tracks: an absolute leg
      // receiving pct (or vice versa) = the client is editing in the wrong
      // form, and silently switching would make the panel and parameters
      // disagree
      if (next.trailing.callbackAbs !== undefined) {
        return { ok: false, error: 'field_not_amendable' };
      }
      // Every creation entry clamps to (0,100), and amend mustn't be a
      // backdoor: a callback ≥100 puts the retrace line ≤0, so a long leg
      // never triggers — a dead protection left showing "monitoring"
      if (!isValidCallbackPct(Number(patch.trailing.callbackPct))) {
        return { ok: false, error: 'invalid_callback' };
      }
      next.trailing = {
        ...next.trailing,
        callbackPct: patch.trailing.callbackPct,
      };
      fields.push('trailing.callbackPct');
      const hs = derivedHardStop(next, args.grouped === true);
      if (hs !== undefined && hs !== next.trailing.hardStopPrice) {
        next.trailing = { ...next.trailing, hardStopPrice: hs };
        fields.push('trailing.hardStopPrice');
        derivedFields.add('trailing.hardStopPrice');
      }
    }
    if (patch.trailing.callbackAbs !== undefined) {
      if (next.trailing.callbackPct !== undefined) {
        return { ok: false, error: 'field_not_amendable' };
      }
      /**
       * Upper bound for absolute callback (audit M1/M4): for a long, `abs <
       * reference price` means "the retrace line must be positive". The
       * reference price is the activation price, falling back to the anchor
       * price. Exceeding it doesn't error but **silently fails**: `extreme −
       * abs` is always negative, `trailingHit` is always false, and the
       * panel keeps showing "monitoring". A short's line is `extreme + abs`
       * and has no such bound — the same verdict create gives (#1476).
       */
      if (!absDistanceOk(patch.trailing.callbackAbs, next, 'callback')) {
        return { ok: false, error: 'invalid_callback' };
      }
      next.trailing = {
        ...next.trailing,
        callbackAbs: patch.trailing.callbackAbs,
      };
      fields.push('trailing.callbackAbs');
      // Grouped stops tracked from entry (may use a price-distance callback
      // since #928): changing the distance recomputes the hard-stop line, same
      // basis as the percentage-callback branch above
      const hs = derivedHardStop(next, args.grouped === true);
      if (hs !== undefined && hs !== next.trailing.hardStopPrice) {
        next.trailing = { ...next.trailing, hardStopPrice: hs };
        fields.push('trailing.hardStopPrice');
        derivedFields.add('trailing.hardStopPrice');
      }
    }
    if (patch.trailing.hardStopPrice !== undefined) {
      /**
       * Hard-stop line (#225): only for standalone perp trailing legs. An
       * option leg's trigger source may be on a different axis from its
       * anchor; grouped legs get their spec wholly replaced by template edit
       * propagation (see args.grouped).
       *
       * **Editable even after activation** (unlike the activation price): it
       * takes no part in extreme collection, so changing it doesn't make
       * "activated" contradict the parameters — after activation it still
       * feeds trailingTriggerLevel alongside the retrace line.
       */
      if (!next.positionSide || args.grouped) {
        return { ok: false, error: 'field_not_amendable' };
      }
      const cur = next.trailing.hardStopPrice;
      const want = patch.trailing.hardStopPrice;
      if (want === null) {
        if (cur !== undefined) {
          const { hardStopPrice: _drop, ...rest } = next.trailing;
          next.trailing = rest;
          fields.push('trailing.hardStopPrice');
        }
      } else if (cur === undefined || Number(cur) !== Number(want)) {
        next.trailing = { ...next.trailing, hardStopPrice: want };
        fields.push('trailing.hardStopPrice');
      }
    }
  }
  /**
   * execution comes **last** (a follow-up fix to audit M1, 2026-09-02):
   * limitOffsetAbs's upper bound is "the leg's reference price", and the
   * reference price itself may change in the same patch (trailing
   * activationPrice is written through to trigger.price). The execution
   * block used to precede the trailing block, so a single PATCH that both
   * "lowers activation from 0.2 to 0.1 and sets abs to 0.15" compared
   * against the **old** 0.2 — 0.15 < 0.2 passed, and once persisted
   * `0.1 − 0.15 < 0` is exactly the shape this gate exists to block.
   * All patches that change the reference price land on next first, then
   * the bound is checked against next.
   */
  if (
    patch.execution !== undefined &&
    (patch.execution.type !== next.execution.type ||
      patch.execution.limitOffsetPct !== next.execution.limitOffsetPct ||
      // limitOffsetAbs must take part: standalone trailing orders' limit
      // form uses an absolute offset, and omitting it = an abs-only patch is
      // misjudged as "no change" and returns 422 no_changes — the Trail Stop
      // Limit offset effectively can't be changed, and the error misleads
      patch.execution.limitOffsetAbs !== next.execution.limitOffsetAbs)
  ) {
    // Equal to the current value isn't a change: recording it anyway would
    // mark execution in manualOverrideFields and block fill-driven
    // re-anchoring (3.6) from then on, though the user changed nothing
    if (
      patch.execution.limitOffsetAbs !== undefined &&
      !absDistanceOk(patch.execution.limitOffsetAbs, next, 'limitOffset')
    ) {
      // Same as callbackAbs: closing a long sells at `trigger price − abs`,
      // and ≤ 0 there used to make the executor return the non-retryable
      // invalid_limit_price, writing the leg failed at the very moment it is
      // needed (audit M1). Closing a short buys at `+ abs`: unbounded
      // (#1476)
      return { ok: false, error: 'invalid_callback' };
    }
    next.execution = patch.execution;
    fields.push('execution');
  }
  if (!fields.length) return { ok: false, error: 'no_changes' };

  /**
   * Trigger-price side check (audit M3/H2). Placed last: first confirm the
   * patch actually touched the trigger price, then compare with the current
   * price — a patch that only changes ratio / execution shouldn't be blocked
   * by a stale trigger line.
   *
   * **Trailing legs are skipped**: their trigger is the activation price;
   * crossing it just starts tracking, it doesn't close. Only checked when
   * actor='user': system fill-driven re-anchoring recomputes everything from
   * the new fill price, and the line it computes may legitimately hug the
   * current price; blocking it on the current price would stall
   * re-anchoring permanently.
   */
  if (
    args.actor === 'user' &&
    args.refPrice !== undefined &&
    args.refPrice > 0 &&
    next.trigger &&
    !next.trailing &&
    // Source switches are checked too: the price didn't move, but the ruler
    // judging it changed — mark and last can be several steps apart in a
    // fast market, and a leg that crosses under the new source closes on the
    // next round once persisted.
    // Callers must fetch refPrice by the **new source** (see legRefPrice's
    // patch parameter).
    (fields.includes('trigger.price') || fields.includes('trigger.source'))
  ) {
    const level = Number(next.trigger.price);
    const crossed =
      next.trigger.direction === 'risesTo'
        ? args.refPrice >= level
        : args.refPrice <= level;
    if (level > 0 && crossed) {
      return { ok: false, error: 'trigger_price_crossed' };
    }
  }

  /**
   * Crossed-line check for the hard stop (#225). The block above skips
   * trailing legs entirely (their trigger is the activation price), but the
   * hard-stop line **is** a stop: engine honors it both before and after
   * activation, so moving it to the wrong side of the current price is an
   * immediate close. Direction comes from the position side (perp legs);
   * option legs have no positionSide (since Issue #734 option trailing stops
   * also carry a derived hard-stop line), so judge by the trailing leg's
   * trigger.direction (= favorable direction) — with favorable up the line is
   * below, and the price falling onto the line counts as crossed. Same
   * failure direction as above: no current price, no block.
   *
   * A source-only switch with the hard-stop line unchanged is checked too,
   * for the same reason as trigger.source above — the line didn't move, the
   * ruler measuring it changed (last → mark can differ by several steps in a
   * fast market), and once persisted engine judges it crossed under the new
   * source on the next round and closes the whole thing. Callers fetch
   * refPrice by the new source.
   */
  if (
    args.actor === 'user' &&
    args.refPrice !== undefined &&
    args.refPrice > 0 &&
    (fields.includes('trailing.hardStopPrice') ||
      fields.includes('trigger.source')) &&
    next.trailing?.hardStopPrice !== undefined &&
    (next.positionSide || next.trigger)
  ) {
    const hs = Number(next.trailing.hardStopPrice);
    if (trailingHit(legFavorableUp(next), args.refPrice, hs)) {
      return { ok: false, error: 'hard_stop_crossed' };
    }
  }

  if (args.actor === 'user') {
    // Field-level provenance: system fill-driven re-anchoring only
    // overwrites fields not listed here
    const marked = new Set(state.manualOverrideFields ?? []);
    for (const f of fields) if (!derivedFields.has(f)) marked.add(f);
    state.manualOverrideFields = [...marked];
  }
  return { ok: true, planned: { nextSpec: next, nextState: state, fields } };
}

/**
 * Whether the patch carries nothing beyond `allowed` (plus the CAS revision).
 * A kind-specific branch that silently ignored fields meant for another kind
 * would answer 200 for a change it never made.
 */
function onlyKeys(
  patch: ConditionalAmendRequest,
  allowed: readonly (keyof ConditionalAmendRequest)[],
): boolean {
  return Object.entries(patch).every(
    ([k, v]) =>
      v === undefined ||
      k === 'expectedRevision' ||
      (allowed as readonly string[]).includes(k),
  );
}

type EntrySpec = Extract<ConditionalSpec, { kind: 'entry' }>;

/**
 * Amend an entry trigger (#1454): "an order that hasn't happened yet". Until
 * then only cancel-and-replace existed.
 *
 * What can change, and why the rest can't:
 * - **Trigger price**: the direction is re-derived from the current reference
 *   price exactly as creation does (`price >= current ? risesTo : fallsTo`),
 *   because an entry's direction *is* "which side of the current price the
 *   level sits on" — moving a breakout level below the market turns it into
 *   a pullback buy, which is what the user means. Keeping the old direction
 *   would make that amend fire on the very next sweep. No reference price →
 *   reject (`trigger_reference_unavailable`), never guess.
 * - **Order price mode / custom price / quantity**: plain snapshot fields
 *   the executor reads at fire time. Market-execution snapshots
 *   (`taker_limit`) have no price to change.
 * - Trigger source, contract, side: not amendable — another source is
 *   another price axis (premium vs index), another contract is another
 *   order. Cancel and re-place.
 *
 * `manualOverrideFields` isn't touched: entries are never re-anchored by the
 * system, so there's nothing for it to protect.
 */
function planEntryAmend(
  spec: EntrySpec,
  state: ConditionalState,
  patch: ConditionalAmendRequest,
  refPrice: number | undefined,
): { ok: true; planned: PlannedAmend } | { ok: false; error: AmendError } {
  if (!onlyKeys(patch, ['triggerPrice', 'order'])) {
    return { ok: false, error: 'field_not_amendable' };
  }
  const next: EntrySpec = structuredClone(spec);
  const fields: string[] = [];

  if (
    patch.triggerPrice !== undefined &&
    Number(patch.triggerPrice) !== Number(next.trigger.price)
  ) {
    if (!(refPrice !== undefined && refPrice > 0)) {
      return { ok: false, error: 'trigger_reference_unavailable' };
    }
    const direction =
      Number(patch.triggerPrice) >= refPrice ? 'risesTo' : 'fallsTo';
    next.trigger = {
      ...next.trigger,
      price: patch.triggerPrice,
      direction,
      // The reference this direction was derived from (same meaning as at
      // creation; the panel and audits read "what price was it set against")
      refPrice: formatDecimal(refPrice),
    };
    fields.push('trigger.price');
    if (direction !== spec.trigger.direction) fields.push('trigger.direction');
  }

  const o = patch.order;
  if (o) {
    let order = { ...next.order };
    if (
      (o.priceOption !== undefined || o.customPrice !== undefined) &&
      order.execution === 'taker_limit'
    ) {
      return { ok: false, error: 'field_not_amendable' };
    }
    if (o.priceOption !== undefined && o.priceOption !== order.priceOption) {
      order.priceOption = o.priceOption;
      fields.push('order.priceOption');
      // Leaving custom: drop the stale number so the snapshot doesn't carry
      // a price nobody will use (and nobody reads it as "the price")
      if (o.priceOption !== 'custom' && order.customPrice !== undefined) {
        const { customPrice: _drop, ...rest } = order;
        order = rest;
        fields.push('order.customPrice');
      }
    }
    if (o.customPrice !== undefined) {
      // A custom price on a non-custom mode would be stored and ignored by
      // the executor (it reads customPrice only under 'custom')
      if (order.priceOption !== 'custom') {
        return { ok: false, error: 'field_not_amendable' };
      }
      if (Number(o.customPrice) !== Number(order.customPrice)) {
        order.customPrice = o.customPrice;
        fields.push('order.customPrice');
      }
    }
    if (order.priceOption === 'custom' && !(Number(order.customPrice) > 0)) {
      return { ok: false, error: 'custom_price_required' };
    }
    if (
      o.quantity !== undefined &&
      Number(o.quantity) !== Number(order.quantity)
    ) {
      order.quantity = o.quantity;
      fields.push('order.quantity');
    }
    next.order = order;
  }

  if (!fields.length) return { ok: false, error: 'no_changes' };
  return { ok: true, planned: { nextSpec: next, nextState: state, fields } };
}

/**
 * After the callback of a trailing stop tracked from entry (Issue #698)
 * changes, recompute the hard-stop line from the new callback: anchor
 * ×(1 ∓ callback%), the same formula and alignment direction as the planner
 * planRulesToSpecs.
 *
 * Without recomputation, loosening the callback (1% → 3%) has no effect at
 * all until price passes the entry — the floor still sits at anchor ×0.99,
 * and engine takes whichever side exits earlier; tightening does the
 * opposite, leaving the floor looser than the user wants.
 *
 * The criterion "grouped + stop-loss + has a hard-stop line" = template
 * derived: user-set hard-stop lines exist only on standalone trailing legs
 * (changing it on grouped legs returns field_not_amendable, see the
 * trailing.hardStopPrice block below).
 * Grid: amend has no contract tickSize, so take the larger decimal count of
 * the two grid values (current hard-stop line and activation price) as the
 * step. Both are stringified with trailing zeros stripped (95000.0 at tick
 * 0.1 prints as 95000), so the step may be coarser than the real tick; the
 * alignment direction is away from the anchor (down for longs), so the
 * coarseness only makes the line slightly looser, never past the anchor.
 * Price-distance callbacks (the planner produces such perp stop legs since
 * #928) are recomputed as anchor ∓ distance; option legs only have
 * percentage callbacks.
 */
function derivedHardStop(
  spec: ConditionalSpec,
  grouped: boolean,
): string | undefined {
  if (!grouped || spec.kind !== 'sl') return undefined;
  const hs = spec.trailing?.hardStopPrice;
  const cb = Number(spec.trailing?.callbackPct);
  const pctOk = isValidCallbackPct(cb);
  // Price-distance callback (#928, perps only): hard-stop line = anchor ∓
  // distance, same formula as the planner's trailingSpec
  const abs = Number(spec.trailing?.callbackAbs);
  const absOk = spec.trailing?.callbackAbs !== undefined && abs > 0;
  if (hs === undefined || !(pctOk || absOk)) return undefined;
  /**
   * Option legs (Issue #734): the spec has no positionSide, and grouped
   * option legs' hard-stop lines have only one source — derived by the
   * planner planRulesToSpecs (option legs can't be set manually, see the
   * trailing.hardStopPrice block). Favorable direction = the trailing leg's
   * trigger.direction; the anchor depends on the axis: on the premium axis
   * it's anchorPremium (fill re-anchoring keeps it in sync), for
   * cross-contract sources it's trigger.refPrice (the underlying / perp price
   * at planning time — anchorPremium is a premium of different dimensions,
   * and computing with it gives the wrong line). Options have no tick grid,
   * so stringify at 12-digit fixed point like the planner.
   */
  if (!spec.positionSide) {
    // Option legs only have percentage callbacks (option APIs don't accept
    // a price distance)
    if (!pctOk || !spec.trigger) return undefined;
    const favorableUp = legFavorableUp(spec);
    const anchor = Number(
      isPremiumAxisSource(spec.trigger.source)
        ? spec.anchorPremium
        : spec.trigger.refPrice,
    );
    if (!(anchor > 0)) return undefined;
    const line = anchor * (1 - ((favorableUp ? 1 : -1) * cb) / 100);
    return line > 0 ? formatDecimal(line, 12) : undefined;
  }
  const anchor = Number(spec.anchorPremium);
  if (!(anchor > 0)) return undefined;
  const long = spec.positionSide === 'long';
  const dp = Math.max(
    stepDecimals(hs),
    stepDecimals(spec.trailing?.activationPrice),
  );
  const tick = 10 ** -dp;
  const distance = absOk ? abs : anchor * (cb / 100);
  const aligned = alignTriggerAwayFromAnchor(
    anchor + (long ? -1 : 1) * distance,
    anchor,
    !long,
    tick,
  );
  return aligned === undefined ? undefined : formatGridDecimal(aligned, tick);
}

/**
 * Has this trailing leg's **hard-stop line already been crossed by the
 * current price** (Issue #734).
 *
 * Trailing stops tracked from entry place the hard-stop line at "anchor
 * ×(1 ∓ callback%)". When the anchor is a **historical** fill average —
 * attach / rebind on a filled order, template edit propagation recomputing
 * existing legs — the premium may already have fallen through that line:
 * placing it anyway makes engine's `trailingHit` hold on the next round and
 * closes the remaining position outright. Callers use this to reject
 * (attach / rebind) or keep the original leg unswitched (propagation; the
 * user decided: no immediate close).
 *
 * Favorable direction comes from `legFavorableUp` (for a trailing leg: the
 * position side, else its trigger.direction — both planners write it as the
 * favorable direction) and the crossing from `trailingHit`, the same pair
 * engine's evaluateTrailing uses; touching the line (equal) also counts as
 * crossed. Legs without a hard-stop line (trailing TP, old-semantics
 * trailing SL) are always false. Pure; the current price is supplied by the
 * caller.
 */
export function trailingHardStopCrossed(
  spec: ConditionalSpec,
  current: number,
): boolean {
  if (spec.kind !== 'tp' && spec.kind !== 'sl') return false;
  const hs = Number(spec.trailing?.hardStopPrice);
  if (!(hs > 0) || !(current > 0) || !spec.trigger) return false;
  return trailingHit(legFavorableUp(spec), current, hs);
}

/**
 * Amendable statuses: terminal legs and already-triggered legs (placed order
 * in flight) never accept amend
 */
export const AMENDABLE_STATUSES = ['pending', 'active'] as const;

/**
 * Single-statement CAS write + history append. When 0 rows are affected the
 * caller looks back to distinguish 404 / 409 revision_conflict / 422
 * invalid_status — **check-then-update** is TOCTOU, so this is deliberately
 * reversed.
 */
export async function applyLegAmend(
  db: Db,
  args: {
    conditionalOrderId: string;
    userId?: string;
    expectedRevision: number;
    planned: PlannedAmend;
    actor: 'user' | 'system';
    reason: ConditionalSpecHistoryEntry['reason'];
    prevSpec: ConditionalSpec;
    runId?: string;
    /**
     * Extra write conditions (propagation items' sourceSpecHash comparison
     * goes here): "compare then update" is TOCTOU, so the hash must go into
     * the UPDATE's WHERE together with revision.
     */
    extraWhere?: ReturnType<typeof sql>;
  },
): Promise<boolean> {
  const entry: ConditionalSpecHistoryEntry = {
    at: Date.now(),
    actor: args.actor,
    reason: args.reason,
    fromRevision: args.expectedRevision,
    fields: args.planned.fields,
    prevSpec: args.prevSpec,
    ...(args.runId ? { runId: args.runId } : {}),
  };
  const rows = await db.execute(sql`
    update hoko.conditional_orders
       set spec = ${JSON.stringify(args.planned.nextSpec)}::jsonb,
           state = ${JSON.stringify(args.planned.nextState)}::jsonb,
           ${args.planned.triggerAt ? sql`trigger_at = ${args.planned.triggerAt.toISOString()}::timestamptz,` : sql``}
           revision = revision + 1,
           amended_at = now(),
           spec_history = coalesce(spec_history, '[]'::jsonb) || ${JSON.stringify([entry])}::jsonb,
           updated_at = now()
     where id = ${args.conditionalOrderId}::uuid
       and revision = ${args.expectedRevision}
       and status in ('pending','active')
       ${args.userId ? sql`and user_id = ${args.userId}::uuid` : sql``}
       ${args.extraWhere ?? sql``}
    returning id`);
  return [...rows].length > 0;
}

/**
 * Reason classification when 0 rows were affected (one look-back, yielding an
 * actionable error code)
 */
export async function classifyAmendMiss(
  db: Db,
  args: {
    conditionalOrderId: string;
    userId?: string;
    expectedRevision: number;
  },
): Promise<AmendError> {
  const row = await db.query.conditionalOrders.findFirst({
    where: and(
      eq(conditionalOrders.id, args.conditionalOrderId),
      ...(args.userId ? [eq(conditionalOrders.userId, args.userId)] : []),
    ),
    columns: { revision: true, status: true },
  });
  if (!row) return 'not_found';
  if (row.status !== 'pending' && row.status !== 'active') {
    // Already triggered (placed order in flight) or terminal: amending is
    // meaningless and can't change orders already sent to the exchange
    return 'invalid_status';
  }
  if (row.revision !== args.expectedRevision) return 'revision_conflict';
  return 'not_found';
}
