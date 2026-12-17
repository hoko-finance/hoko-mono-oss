import { schema } from '@hoko/db';
import {
  alignTriggerAwayFromAnchor,
  breakevenBackstopArmed,
  breakevenBackstopRetired,
  type ConditionalSpec,
  type ConditionalState,
  type ConditionalTrigger,
  ENGINE_MONITOR_ALIVE_KEY,
  ENGINE_MONITOR_ALIVE_TTL_MS,
  formatGridDecimal,
  type InstrumentRef,
  isBreakevenBackstop,
  type LegTrigger,
  legActivationPrice,
  legBreakevenFloor,
  legEffectiveTriggerPrice,
  legFavorableUp,
  trailingEffectiveFloor,
  trailingHit,
  trailingTriggerLevel,
} from '@hoko/schemas';
import {
  childOrdersForLegs,
  isLiveLegStatus,
  LIVE_LEG_STATUSES,
} from '@hoko/tpsl-domain';
import { and, asc, eq, gt, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import {
  type AccountRow,
  getPublicClient,
  type MarketEnv,
  marketEnvFor,
  ownedAccount,
} from '../lib/clients';
import { db } from '../lib/db';
import { InstanceGuard } from '../lib/instance-guard';
import { LivenessKey } from '../lib/liveness-key';
import { closeLockKey, tpslOrderLockKey, withRequiredLock } from '../lib/lock';
import { beginCycle, measureTask } from '../lib/metrics';
import {
  failureCode,
  legThreadKey,
  notifyConditionalExecuted,
  notifyConditionalExpired,
  notifyConditionalFailed,
  notifyKindOf,
} from '../lib/notify-events';
import { redis } from '../lib/redis';
import { inAccountContext } from '../lib/telemetry-context';
import { decStr, errMsg, withTimeout } from '../lib/util';
import { isFresh, type PriceBus } from '../market-data/price-bus';
import { BreakevenRatchet, isFillAxisSource, roleTag } from './breakeven';
import { loadCloseBase } from './close-sizing';
import { EntryExecutor } from './entry-executor';
import {
  type ConditionalExecutor,
  type ConditionalRow,
  type ExecOutcome,
  OPEN_STATUSES,
} from './executor';
import { type FeedPorts, marketProfileOf } from './market-profile';
import { OrderTtlSweeper } from './order-ttl-sweeper';

/**
 * The breakeven pure functions moved to breakeven.ts (#1482); re-exported so
 * existing `./monitor` imports (unit tests, smoke scripts) keep working
 */
export {
  type BreakevenLotBasis,
  breakevenDueGroups,
  breakevenLotBasis,
  breakevenSettled,
  conditionalStateBasis,
  lotsOpenFeeRate,
  OPTION_FEE_PREMIUM_CAP_PCT,
  optionBreakevenFeePct,
  optionBreakevenTrigger,
  optionFeePremiumCapPct,
  optionPremiumCcys,
  PERP_BREAKEVEN_FEE_BUFFER_PCT,
  perpBreakevenFeePct,
} from './breakeven';

/**
 * The option trigger-source price helpers moved to market-profiles/option.ts
 * with the rest of the option feed reads (#1490); re-exported so existing
 * importers keep working
 */
export {
  premiumLastPrice,
  premiumPrice,
} from './market-profiles/option';

const {
  conditionalOrders,
  exchangeAccounts,
  fills,
  orders,
  perpPlanOrderRequests,
} = schema;

/**
 * Platform-side conditional-order monitor (P0, top priority):
 * scan the DB for active conditional orders → subscribe market data per
 * trigger source (price-bus) → on trigger, place orders on the user's behalf
 * (idempotent clientOrderId, failure retry and alerts) → graceful shutdown
 * without interrupting in-flight triggers.
 *
 * State machine (@hoko/schemas conditionalStatus):
 *   pending (tp/sl waiting for the opening order's first fill) → active
 *   (monitoring) → triggered (executing, the crash-recovery point) → done /
 *   canceled / failed / expired.
 * Races between trigger and cancel are guarded by CAS-style conditional
 * updates (effective only if status is in the expected set).
 *
 * Two price evaluation paths: market-data event driven (fast path) +
 * polling fallback (while a feed is silent/disconnected). Runtime state such
 * as trailing extremes and the breakeven ratchet is persisted in the row's
 * state column and resumes after restart.
 */

const POLL_MS = 3_000;
const TTL_SCAN_MS = 5_000;
/**
 * Interval of the breakeven ratchet catch-up sweep (audit R4-6).
 * Serves only one case: an `execution: 'limit'` TP leg accepted with zero
 * fills and taken a few minutes later. settle at trigger time already
 * skipped the ratchet as "unfilled"; this applies it after the real fill.
 */
const BREAKEVEN_SWEEP_MS = 30_000;
const MAX_ATTEMPTS = 5;
/** Retry backoff for execution failures (with ±20% jitter) */
const RETRY_BACKOFF_MS = [2_000, 5_000, 15_000, 60_000];
/** Persistence throttle for trailing extremes (per row) */
const STATE_PERSIST_MS = 5_000;

/**
 * Lock duration for re-anchoring on fill progress. Re-anchoring is TP/SL
 * orchestration (not an exit action) and uses the fail-closed
 * `withRequiredLock`: if the lock can't be taken or Redis is down, skip and
 * wait for the next round — skipping has no funds consequence, and
 * `lastRescaledAvgPrice` guarantees a retry next round.
 */
const RESCALE_LOCK_TTL_MS = 10_000;

/**
 * Audit E12: batch cap per DB scan round (cursor-style rotation, avoiding a
 * full-table findMany)
 */
const POLL_BATCH = 1_000;

/**
 * Audit E4: self-check throttle for pending protective legs (each leg
 * re-queries its source order on the exchange at most once per 60s)
 */
const ACTIVATION_PROBE_MS = 60_000;
/**
 * Audit E4: alert when a pending protective leg is still not activated after
 * this long (api's reconciliation loop may have stopped)
 */
export const PENDING_ACTIVATION_ALERT_MS = 3 * 60_000;
/**
 * Alert threshold for plan-order platform legs (plan §5, decision D6).
 *
 * **The 3 minutes above can't be reused**: that one targets "the source
 * order exists but has no fill qty for a long time", while a plan order can
 * legitimately wait days — for an order that buys only after price drops to
 * 60% of now, the leg should sit quietly pending for days. Alerting by
 * createdAt would spam an ALERT three minutes after every plan order far
 * from the current price, and real faults would drown in the noise.
 *
 * The real anomaly is **the ledger saying it triggered while the child order
 * can't be found**: the claim either ran or didn't, and not landing within
 * three minutes means the pipeline is broken. Timing starts when "this
 * process first sees it triggered" (not createdAt — that too would flag an
 * order that waited three days to trigger as timed out immediately).
 */
const PLAN_TRIGGERED_NO_CHILD_ALERT_MS = 3 * 60_000;

/**
 * What a plan-order platform leg should do this round (pure, exported for
 * unit tests).
 *
 * The state machine follows the **ledger**, not the leg's own age — a plan
 * order can legitimately wait days (for an order that buys only after price
 * drops to 60% of now, the leg should sit quietly pending). The checks live
 * here rather than scattered across call sites because mistakes on these
 * branches are all silent:
 * - finalizing `ack_unknown` as "never placed" → an order really resting on
 *   the exchange goes naked from then on;
 * - finalizing "triggered but child order not found yet" as an anomaly →
 *   there's a natural window between the claim's two writes, and the leg
 *   would be canceled in that instant while the position has already opened;
 * - waiting on after the ledger row vanished → the leg stays pending
 *   forever, and the carrier mutual-exclusion gate counts pending legs as
 *   "this side already has platform protection", so the user can never
 *   attach anything again.
 */
export type PlanActivationAction =
  | { action: 'finalize'; reason: 'plan_request_missing' | 'plan_rejected' }
  /**
   * Ledger triggered and child order in the DB: bind the source order and
   * continue to activation this round
   */
  | { action: 'bind' }
  /**
   * Ledger triggered but child order not in the DB yet: wait (alert only on
   * timeout)
   */
  | { action: 'awaitChild' }
  /**
   * Not triggered yet, and the child order can be queried (has planOrderId):
   * take the §5.1 fast path
   */
  | { action: 'probe' }
  /** Not triggered, and nothing to query: wait for the next round */
  | { action: 'wait' };

export function planActivationAction(input: {
  /**
   * Ledger row; `undefined` = not found (cleaned up / account deleted on
   * rebind)
   */
  ledger: { status: string; planOrderId: string | null } | undefined;
  /**
   * Is there already a child order in `orders` whose plan_request_id points
   * to this ledger row?
   */
  hasChild: boolean;
}): PlanActivationAction {
  const { ledger, hasChild } = input;
  if (!ledger) return { action: 'finalize', reason: 'plan_request_missing' };
  if (ledger.status === 'rejected') {
    return { action: 'finalize', reason: 'plan_rejected' };
  }
  if (ledger.status === 'triggered') {
    return hasChild ? { action: 'bind' } : { action: 'awaitChild' };
  }
  /**
   * `pending` / `placed` / `ack_unknown` all count as "not triggered yet".
   *
   * Neither `ack_unknown` nor `pending` **finalizes**: the order may already
   * be accepted by the exchange (the ledger's conservative semantics exist
   * for exactly this), and canceling the leg turns a really resting plan
   * order into a naked one. They don't take the fast path either — without
   * planOrderId there's nothing to ask, so wait for the sync pipeline
   * (confirmPlanOrderAcked settles ack_unknown as placed and backfills
   * planOrderId).
   */
  return ledger.planOrderId ? { action: 'probe' } : { action: 'wait' };
}

/**
 * After the source order goes terminal (canceled / expired) with zero local
 * fills, wait this long before **starting** to verify (#438). There's an
 * eventual consistency window between the cancel ack and an order query:
 * asking right after canceling, the exchange may not yet have counted the
 * fill from just before the cancel; asking a bit later reads the final
 * version.
 */
export const SOURCE_UNFILLED_SETTLE_MS = 30_000;

/**
 * When the source order is canceled / expired with zero local fills, can the
 * legs be canceled as `source_unfilled` this round (pure, exported for unit
 * tests).
 *
 * #438's prod incident: the order fully filled at 12:48:23, the user clicked
 * cancel at 12:48:26, api wrote the row as canceled/0, and engine canceled
 * the legs immediately at 12:48:28 — **the local "zero fills" at that point
 * was just a stale api read**, never confirmed with the exchange by anyone.
 * Canceling legs is irreversible (without legs the position is naked), so
 * positive evidence that "it really didn't fill" is required first:
 *
 * - local fills have fills for this order → never cancel (the order row's
 *   fill qty is wrong; fill sync will correct it, after which the legs
 *   activate the normal way);
 * - terminal for less than SOURCE_UNFILLED_SETTLE_MS → wait;
 * - this round's exchange re-query confirms zero fills (`zero`) → cancel;
 * - exchange has no such order (`gone`, past the retention window) →
 *   cancel: there's no other evidence left to wait for, and local fills have
 *   none either, so keep the original finalization;
 * - re-query failed / throttled this round (`failed` / `none`) → wait for
 *   the next round. Unreadable is not the same as unfilled.
 */
export function sourceUnfilledAction(input: {
  /**
   * How long the source order has been terminal (ms, by the source row's
   * updatedAt)
   */
  terminalAgeMs: number;
  /** This order's cumulative fill qty in the local fills table */
  localFillQty: number;
  /** This round's exchange re-query result */
  probe: 'none' | 'zero' | 'gone' | 'failed';
}): 'finalize' | 'wait' {
  if (input.localFillQty > 0) return 'wait';
  if (input.terminalAgeMs < SOURCE_UNFILLED_SETTLE_MS) return 'wait';
  return input.probe === 'zero' || input.probe === 'gone' ? 'finalize' : 'wait';
}

/**
 * Should the "activation stuck" alert for a pending protective leg fire
 * (pure, exported for unit tests; #937).
 *
 * This ALERT (audit E4) is meant to catch "api's 60s reconciliation stopped
 * → the source order actually filled but wasn't written back → the leg can
 * never activate", and it is the **only** place this kind of fault rings.
 * It used to look only at leg age: every limit order with platform-side
 * TP/SL (staged / trailing / ROE / PnL amount…) false-alarmed once after 3
 * minutes, and every engine restart re-alerted long-resting orders — after
 * release #923 deployed, checking these alerts one by one in PostHog found
 * every single one was a false alarm, and with enough false alarms nobody
 * looks the time it's real.
 *
 * engine already self-checks each leg's source order on the exchange every
 * 60s (`probeSourceFill`): if the exchange says filled, engine activates the
 * leg itself on the spot and never gets here; if the exchange says "still
 * resting, zero fills" (`zero`), the leg waiting is correct. So the
 * exemption only goes to the case with **positive evidence**:
 *
 * - last self-check `zero` + source order still in flight locally + source
 *   is a limit order → don't alert (normal resting order);
 * - self-check `failed` (couldn't read) / `gone` (exchange has no such
 *   order) / never self-checked successfully → alert by leg age as before:
 *   unreadable is not the same as fine;
 * - market source orders get no exemption: a market order doesn't rest
 *   waiting for fills, so being in flight past the threshold is itself
 *   abnormal;
 * - local `filled` with zero fills (the ack only wrote the status) gets no
 *   exemption: a self-contradictory row needs a human even if the exchange
 *   says zero fills.
 *
 * `lastProbe` is the **most recent** self-check that actually happened
 * (throttled rounds don't overwrite it), not this round's — this round was
 * most likely throttled and checked nothing.
 */
export function pendingActivationAlertDue(input: {
  /**
   * How long the leg has waited for activation (ms; for plan-order platform
   * legs, counted from source binding, see caller)
   */
  pendingMs: number;
  /** Source order's local status */
  sourceStatus: string;
  /** Source order's order type (orders.type) */
  sourceType: 'market' | 'limit';
  /**
   * Most recent self-check result; `undefined` = this process hasn't
   * self-checked yet
   */
  lastProbe: 'zero' | 'gone' | 'failed' | undefined;
}): boolean {
  if (input.pendingMs <= PENDING_ACTIVATION_ALERT_MS) return false;
  const confirmedResting =
    input.lastProbe === 'zero' &&
    input.sourceType === 'limit' &&
    (OPEN_STATUSES as readonly string[]).includes(input.sourceStatus);
  return !confirmedResting;
}

/**
 * **Polling re-check** interval for staged TP reaping (audit H7 gap B,
 * 2026-09-02).
 *
 * The `shouldCheckStagedTpSpent` in settle is one-shot: it re-queries child
 * fill qty the instant the last tier goes done, and api's reconciliation may
 * not have written the fill back yet — if `closed < base` at that moment, no
 * path ever comes back to re-check, and the SL leg stays active forever
 * (exactly what H7 aims to kill). When the last tier goes done as an
 * accepted-unfilled GTC / via the crash recovery path, not even that one
 * check fires.
 * Throttled per **group** here: an active SL leg in a group re-checks at
 * most once per 30s (one check = two or three small queries).
 */
const STAGED_REAP_RECHECK_MS = 30_000;

/**
 * In-process cache duration for perp contract tickSize (the adapter has its
 * own full-table cache)
 */
const PERP_TICK_CACHE_MS = 60_000;

/**
 * Freshness gate for index prices (index trigger source only; wider than
 * `DEFAULT_MAX_AGE_MS`'s 30s).
 *
 * 90s is based on upstream's **heartbeat guarantee**: OKX index-tickers
 * "pushes every 100ms when changed, otherwise once a minute" (Bitget's index
 * arrives with ticker frames, only faster). In a flat market two frames can
 * be a full 60s apart — keeping the 30s default would judge a perfectly
 * healthy index stream as too old, and the leg would never trigger; the
 * failure point would merely move from "no price" to "price too old". 90s =
 * 1.5× the heartbeat, leaving room for one dropped frame while still
 * catching a real outage.
 */
const INDEX_MAX_AGE_MS = 90_000;

/**
 * Audit E6/E8: re-trigger cooldown after a conditional order falls back from
 * triggered to active (reactivate). Grows with the row's cumulative rearm
 * count, avoiding a tight "trigger → nothing to do → trigger again" loop and
 * hammering the exchange during prolonged exchange trouble; capped at 15
 * minutes.
 */
const REARM_BACKOFF_MS = [15_000, 60_000, 300_000, 900_000];

/**
 * Audit E7: poll interval and cap for a scheduled close waiting for the
 * group's entry to settle (gives up and alerts after ≈150s)
 */
const ENTRY_WAIT_MS = 5_000;
const ENTRY_WAIT_MAX = 30;

/**
 * Audit E8: soft failure reasons — the executor returns "nothing to
 * execute", but the real meaning may just be a momentarily empty position
 * query on the exchange / closable qty held by in-flight orders. Making
 * either terminal (canceled) would silently drop the protective leg, so
 * they're downgraded to retries; even after retries are exhausted it isn't
 * written failed but returns to active monitoring.
 *
 * `close_locked` (the same-instrument close lock is held by someone else,
 * see executor's withLock) is the same and even clearer: it means "come back
 * later", not "nothing to execute", and must never go terminal — after
 * backoff, just recompute from the real position once the previous order
 * settles.
 */
export const SOFT_RETRY_REASONS: ReadonlySet<string> = new Set([
  'no_position',
  'nothing_closable',
  'close_locked',
  // #1546: the close lock was lost before placing (a renewal found it gone):
  // nothing went out, someone else may be closing — same as close_locked
  'close_lock_lost',
  // Go-live audit #1: when the contract grid (lot/min) can't be fetched the
  // executor fails closed and doesn't place the order, but one blip in market
  // metadata must never kill a protective leg — soft-fail, back off and
  // retry, keep monitoring
  'meta_unavailable',
  // Audit T3 (engine side): the opposite price itself outside the exchange's
  // price limit band = no legal, fillable price right now. An IOC sent now
  // is bound to fill zero (ioc_partial:0 burns the hard retry budget), so
  // better not to send: soft-fail and back off, keep monitoring, and retry
  // once the band moves with the mark price
  'price_band_blocked',
]);

/**
 * Audit M5: premium deviation threshold (absolute) — don't bother with
 * differences smaller than one minimum price increment
 */
const PREMIUM_TICK = 1e-4;

/**
 * Source order fields batch-fetched by poll (checkFillRescale uses only
 * these three columns)
 */
type FillSource = {
  avgFillPrice: string | null;
  filledQuantity: string;
  status: string;
};

interface Tracked {
  row: ConditionalRow;
  /**
   * Runtime state is authoritative in memory (single-instance assumption) and
   * persisted to the state column on state transitions
   */
  state: ConditionalState;
  unsubs: (() => void)[];
  retryTimer?: ReturnType<typeof setTimeout>;
  executing: boolean;
  lastStatePersist: number;
  /**
   * Audit E6/E8: failure count for **this round** (since the last
   * reactivate); drives only MAX_ATTEMPTS and the backoff tier. The persisted
   * state.attempts serves another purpose — it's the monotonic generation
   * number for the clientOrderId of orders placed on the user's behalf
   * (attemptClientOrderId), and must keep going up after a fallback re-place,
   * or the next close round collides with the previous round's clientOrderId,
   * gets treated as "the same order" by the idempotency branch, and never
   * goes out.
   */
  cycleAttempts: number;
  /**
   * Audit E6/E8: this row's reactivate count within this process (only for
   * the increasing cooldown; not persisted)
   */
  rearms: number;
  /** Audit E6/E8: no triggering before this time (reactivate cooldown) */
  rearmUntil: number;
  /**
   * Audit E7: rounds a scheduled close has waited for the group's entry to
   * settle
   */
  entryWaits: number;
  /**
   * This trigger's trigger price, kept only for the notification body.
   *
   * Since notifications moved from "at trigger" to "when execution settles",
   * a whole execution chain (possibly spanning several retries) separates the
   * trigger context from where the notification is sent. Not persisted: the
   * path that resumes from triggered after crash recovery never had this
   * context anyway; the body just lacks one trigger-price sentence, not worth
   * a column.
   */
  triggerPrice?: number;
}

// ---------- Pure functions (for unit tests) ----------

/**
 * The breakeven floor is recomputed against the new anchor (review item
 * 9): ratchet price = anchor × (1 ± fee rate); if the source keeps
 * filling after the ratchet and the avg price is re-anchored, the floor
 * is still the old value — a short enters at 100 partly filled, drops to
 * TP and closes one tier (floor = old avg × (1−0.12%)), price returns to
 * 100, the remaining sell order fills and the avg re-anchors higher, so
 * "breakeven" actually exits at a loss. Clear breakevenApplied and
 * the floor so breakevenSweep re-ratchets on the new anchor (it reruns
 * on "TP has fills and not applied", taking whichever side exits earlier
 * against the new line).
 *
 * The `manual.has('trigger.price')` exemption predates #1487, when a user
 * amend after breakeven overwrote the ratcheted field and clearing it
 * would have dropped the user's price. Kept as is so this split changes
 * no re-anchoring behaviour; with the floor stored apart it could go.
 */
export function breakevenStateAfterRescale(
  spec: ConditionalSpec,
  state: ConditionalState,
  manual: ReadonlySet<string>,
): ConditionalState {
  if (
    spec.kind !== 'sl' ||
    !state.breakevenApplied ||
    manual.has('trigger.price')
  ) {
    return state;
  }
  const next: ConditionalState = { ...state };
  next.breakevenApplied = undefined;
  next.breakevenProvisional = undefined;
  // #2232: the ladder climbs again from rung 1 on the new anchor (the floor
  // kept below, if any, still holds the line the favorable way)
  next.ladderRungApplied = undefined;
  /**
   * An armed breakeven backstop **keeps its floor** (#1549). It has no price
   * of its own (`trigger.price` is absent): the floor is its only line, so
   * clearing it left the rest of the position with no stop at all until the
   * next sweep (≤ 30s, unbounded if the sweep starves) — against the
   * backstop's whole point, "after TP1 the rest is 100% stopped". A user
   * stop falls back to its own price, so its reset stays as it was.
   *
   * Clearing `breakevenApplied` still makes the sweep re-ratchet it on the
   * new anchor, starting from this floor (`ratchetPreviousFloor`): the line
   * only moves to the side better for the position, so it never ends below
   * the new breakeven.
   *
   * Armed is read off the line alone, so the role check comes first: a user
   * stop with its own price would read as armed too.
   */
  if (!(isBreakevenBackstop(spec) && breakevenBackstopArmed(spec, state))) {
    next.breakevenFloor = undefined;
  }
  return next;
}

/**
 * Audit M5: correct the trigger price snapshot by the average fill price.
 * spec.anchorPremium is the opening **order price**, and buy limit orders
 * get price improvement (fill < order price), so a "order price −X%" SL may
 * already be satisfied the instant the main order fills. On activation, this
 * scales the trigger price / trailing activation price proportionally to
 * the average fill price and updates the anchor to the average fill price.
 * Applies only to **premium-axis** sources (premium option mark price /
 * premium_last option last price: both derive their trigger price from
 * anchorPremium by pct): cross-instrument sources (underlying/spot/perp)
 * have USD trigger levels with no conversion to the premium fill price, so
 * only the anchor is updated (for the breakeven ratchet).
 * Returns undefined when nothing needs rewriting.
 *
 * **perp legs pass `tick` + `direction`** (audit W-L5, 2026-09-02): a
 * proportionally scaled price is almost never on the contract's price grid
 * (decStr's 8 decimals and the 1e-4 option threshold are both premium
 * conventions), and nearest-rounding can push a trigger hugging the anchor
 * back to the other side of it — the creating side
 * (planRulesToSpecs) already rounds directionally, and re-anchoring
 * must not scramble that. Same ruler as the creating side:
 * `alignTriggerAwayFromAnchor(raw, newAnchor, up, tick)`. A trailing leg's
 * `trigger.direction` is the activation direction (written that way in both
 * places on the creating side), and the activation price aligns in the same
 * direction.
 */
export function rescaleSpecByFill(args: {
  anchorPremium: string;
  avgFillPrice: string | null | undefined;
  source?: string;
  triggerPrice?: string;
  /**
   * The trigger price was entered by the user as an absolute price
   * (`trigger.absolute`, Issue #492): the anchor still updates (the
   * breakeven ratchet needs it), the trigger price is **not scaled** — it
   * isn't derived from the anchor, so a changed average fill price is no
   * reason to move it. Default false = derived, re-anchored proportionally
   * as before.
   */
  absolute?: boolean;
  activationPrice?: string;
  /**
   * Hard stop line (#225). Only lines **derived from a template by the
   * planner** get here (in-group legs; user-set hard stop lines exist only
   * on standalone trailing legs, which have no source order and aren't
   * re-anchored): a trailing stop that tracks from open (Issue #698) writes
   * anchor × (1 ∓ pullback%), and it must scale with the anchor, or the
   * activation price follows the fill price while the floor stays at the
   * order price, and "track from the entry price" no longer holds. It sits on
   * the **adverse side** and aligns opposite to the activation direction.
   */
  hardStopPrice?: string;
  /**
   * Price-offset pullback (#928): when present, the hard stop line is
   * recomputed as **new anchor ∓ offset**, not scaled proportionally — that
   * line is "N quote units from the entry price in the adverse direction",
   * and scaling would shrink the offset too.
   */
  callbackAbs?: string;
  /**
   * Price grid (perps pass the contract tickSize; options default to the
   * premium threshold PREMIUM_TICK)
   */
  tick?: number;
  /**
   * Trigger direction; passed with tick, aligns directionally (only further
   * from the new anchor, never back)
   */
  direction?: ConditionalTrigger['direction'];
}):
  | {
      anchorPremium: string;
      triggerPrice?: string;
      activationPrice?: string;
      hardStopPrice?: string;
    }
  | undefined {
  const anchor = Number(args.anchorPremium);
  const avg = Number(args.avgFillPrice ?? 0);
  if (!(anchor > 0) || !(avg > 0)) return undefined;
  if (Math.abs(avg - anchor) <= (args.tick ?? PREMIUM_TICK)) return undefined;
  const out: {
    anchorPremium: string;
    triggerPrice?: string;
    activationPrice?: string;
    hardStopPrice?: string;
  } = { anchorPremium: decStr(avg) };
  // Scale only when the trigger source is **on the same axis** as the fill
  // price: the premium axis (premium / premium_last) and last/mark/index (the
  // perp's own prices) share a basis with the average fill price; an
  // option's cross-instrument sources (underlying/spot/perp) are USD levels
  // with no conversion to premium, so only the anchor is updated (for the
  // breakeven ratchet)
  if (args.source !== undefined && !isFillAxisSource(args.source)) {
    return out;
  }
  const ratio = avg / anchor;
  const tick = args.tick ?? 0;
  const align = (raw: number, flip = false): string | undefined => {
    if (!(tick > 0) || args.direction === undefined) return decStr(raw);
    const aligned = alignTriggerAwayFromAnchor(
      raw,
      avg,
      (args.direction === 'risesTo') !== flip,
      tick,
    );
    // If alignment pushes it to ≤0 (in theory only for extremely low-priced
    // coins + tiny pcts): keep the unaligned value, safer than dropping the
    // whole re-anchor — the trigger price is only compared inside engine,
    // never sent to the exchange.
    // The aligned value is stringified with the tick's decimals (#399):
    // decStr's 12 digits would print a tail on grid values
    return aligned === undefined
      ? decStr(raw)
      : formatGridDecimal(aligned, tick);
  };
  if (
    !args.absolute &&
    args.triggerPrice !== undefined &&
    Number(args.triggerPrice) > 0
  ) {
    out.triggerPrice = align(Number(args.triggerPrice) * ratio);
  }
  if (args.activationPrice !== undefined && Number(args.activationPrice) > 0) {
    out.activationPrice = align(Number(args.activationPrice) * ratio);
  }
  if (args.hardStopPrice !== undefined && Number(args.hardStopPrice) > 0) {
    const abs = Number(args.callbackAbs);
    // Unknown direction (caller didn't pass it) means the adverse side can't
    // be determined; fall back to proportional scaling
    if (args.callbackAbs !== undefined && abs > 0 && args.direction) {
      // Adverse side = opposite the activation direction: for longs
      // (risesTo) it's below the new anchor
      const raw = avg + (args.direction === 'risesTo' ? -abs : abs);
      // If pushed to ≤ 0, leave it (keep the old line): safer than writing a
      // floor that never triggers
      if (raw > 0) out.hardStopPrice = align(raw, true);
    } else {
      out.hardStopPrice = align(Number(args.hardStopPrice) * ratio, true);
    }
  }
  return out;
}

/**
 * Runtime fields **owned exclusively** by engine (audit P-L1, 2026-09-02).
 *
 * api's amend only writes `spec` / `manualOverrideFields` (see tpsl-domain
 * amend.ts) and never touches these; this process is their only writer. When
 * persistState's CAS misses because an api amend advanced
 * the revision, the next poll overwrites in-memory state with the DB row's
 * whole column — progress that **only exists in memory**, like a
 * just-activated trailing / just-moved extreme, is lost, and the leg
 * re-activates at a worse price. Fix: take the new row's state as the base,
 * overlay these fields from memory, and retry once with the new revision.
 * `attempts` is the clientOrderId generation number; take the larger of the
 * two (monotonic, never backward — going back would collide with a previous
 * generation's idempotency key).
 */
export const ENGINE_OWNED_STATE_FIELDS = [
  'trailingActivated',
  'trailingExtreme',
  'lastRescaledAvgPrice',
  'lastError',
  // The generation carried across triggers (#547 item 5): lose it, and the
  // next trigger claiming back the old order judges it fully filled by its
  // own qty again — exactly the hole that item fixes
  'carriedAttempt',
  // The breakeven ratchet's output (#1487): since the floor left
  // effectiveTriggerPrice, no other process writes these. Overlaid as one
  // unit, see BREAKEVEN_STATE_FIELDS
  'breakevenFloor',
  'breakevenApplied',
  'breakevenProvisional',
  // The ladder's rung (#2232): part of the same ratchet result
  'ladderRungApplied',
] as const;

/**
 * The breakeven fields travel **together** (#1487): applied / provisional /
 * floor describe one ratchet result, and engine clears them together (fill
 * re-anchoring). Overlaying them field by field from memory could pair a
 * fresh row's cleared floor with a stale `breakevenApplied: true` — the leg
 * then has no floor yet the sweep never re-ratchets it. So the group is taken
 * from memory only when memory holds a floor; otherwise (no ratchet yet)
 * the fresh row's group stands as read.
 */
const BREAKEVEN_STATE_FIELDS = [
  'breakevenFloor',
  'breakevenApplied',
  'breakevenProvisional',
  'ladderRungApplied',
] as const;

export function mergeRuntimeState(
  fresh: ConditionalState | null | undefined,
  memory: ConditionalState,
): ConditionalState {
  const out: ConditionalState = { ...(fresh ?? {}) };
  for (const key of ENGINE_OWNED_STATE_FIELDS) {
    if ((BREAKEVEN_STATE_FIELDS as readonly string[]).includes(key)) continue;
    const v = memory[key];
    if (v !== undefined) {
      (out as Record<string, unknown>)[key] = v;
    }
  }
  if (memory.breakevenFloor !== undefined) {
    // Copied as a unit, absent ones too (undefined drops out of the jsonb)
    for (const key of BREAKEVEN_STATE_FIELDS) {
      (out as Record<string, unknown>)[key] = memory[key];
    }
  }
  const attempts = Math.max(fresh?.attempts ?? 0, memory.attempts ?? 0);
  if (attempts > 0 || memory.attempts !== undefined) out.attempts = attempts;
  return out;
}

/**
 * Can this **dormant** breakeven backstop (#1488) never be armed any more?
 * Then it's cancelled (`backstop_orphaned`) instead of sitting "active" with
 * no line forever — it would never trigger (harmless for funds) but would
 * keep showing on the panel as protection-to-be and keep the position
 * counting as "has live platform protection" for the carrier gate.
 *
 * The rule itself is `breakevenBackstopRetired` in @hoko/schemas (#1544):
 * api's protection-set reconcile asks the same function before it cancels a
 * backstop, so an armed one — the stop of the remaining position after TP1 —
 * is kept on both sides. This wrapper only turns the group's TP rows into
 * its facts.
 */
export function backstopOrphaned(args: {
  backstop: { spec: ConditionalRow['spec']; state: ConditionalState | null };
  /** The group's TP legs (any status) */
  tpLegs: readonly { status: string }[];
  /** Any TP leg of the group has a child order still in flight */
  tpChildInFlight: boolean;
  /** Total filled by the group's TP legs' child orders */
  tpClosed: number;
}): boolean {
  if (!isBreakevenBackstop(args.backstop.spec)) return false;
  return breakevenBackstopRetired({
    backstop: args.backstop,
    tpLive: args.tpLegs.some((l) => isLiveLegStatus(l.status)),
    tpChildInFlight: args.tpChildInFlight,
    tpClosed: args.tpClosed,
  });
}

/** Audit E6/E8: cooldown for the nth reactivate (1-based) */
/**
 * OCO reap check (settle's done branch). Besides a ratio-100 whole leg it
 * requires `closeComplete === true`: accepted ≠ filled — a GTC limit whole
 * leg is done on acceptance, and canceling the sibling with zero fills at
 * that point means canceling the SL while the TP is still resting unfilled
 * (naked position for the 30-minute TTL window; GTC expiry rearm revives
 * only itself, and the canceled sibling is gone for good). On the
 * reconciliation recovery path closeComplete is always absent — unknown
 * outcome means no reaping; at worst the sibling finalizes itself via
 * no_position.
 *
 * ## Options are reaped too (audit H7, option side, 2026-09-03, tested live
 * on Deribit)
 *
 * This used to be restricted to `marketType === 'perp'`, with the recorded
 * reason "options finalize naturally via expiresAt". In practice the cost of
 * that sentence: after the TP closed out the position, the SL leg in the
 * same group stayed active all the way to **contract expiry** (possibly
 * months). Funds are indeed protected by a second line — the executor
 * computes the target qty as "source fill qty − qty already closed in the
 * group", so an orphan leg re-triggering gets 0 → `already_done` → done and
 * won't close a later reopened position (verified with a purpose-built
 * scenario) — but for those months the panel kept showing a "监控中"
 * (Monitoring) SL. That's a **false protection signal**: the user believes
 * the position is protected while their new position is actually naked —
 * exactly the opposite of the "falsely unset" alert H7 fixed on the perp
 * side.
 *
 * The two market types are isomorphic on this check anyway (one leg
 * confirmed fully filled → the group's ratio-100 siblings have nothing left
 * to close), so splitting by type makes no sense. The option side's
 * `closeComplete` was added in the same batch (executor.placeSell); before
 * that this check could never hold for options.
 */
export function shouldReapOcoSiblings(
  row: Pick<ConditionalRow, 'marketType' | 'kind' | 'spec' | 'groupId'>,
  outcome: ExecOutcome,
): boolean {
  if (!outcome.ok || !outcome.placed) return false;
  if (outcome.closeComplete !== true) return false;
  return (
    (row.marketType === 'perp' || row.marketType === 'option') &&
    (row.kind === 'tp' || row.kind === 'sl') &&
    row.spec.kind !== 'entry' &&
    row.spec.kind !== 'timed_close' &&
    Number(row.spec.ratioPct) === 100 &&
    Boolean(row.groupId)
  );
}

/**
 * Staged TP reap **candidate** check (audit H7, 2026-09-02).
 *
 * `shouldReapOcoSiblings` only matches ratio-100 whole legs, and every
 * staged TP tier is ratio < 100, so it **never reaches reaping**: after all
 * tiers filled and the position is already zero, the SL leg stays active.
 * That isn't harmless — the panel keeps showing "监控中" (Monitoring), and
 * three days later the user opens a same-side position, price drops to that
 * long-stale stop line, and the new position is closed out entirely (the
 * executor picks the position live by symbol + positionSide and can't tell
 * "this isn't the original position").
 *
 * This only judges "worth one re-query"; the real reap condition lands in
 * reapStagedTpSiblings: summing ratios isn't enough to assert the position
 * is closed (a tier the user canceled, or a GTC accepted unfilled, makes the
 * sum lie), so the child orders' real fill qty must be checked.
 */
export function shouldCheckStagedTpSpent(
  row: Pick<ConditionalRow, 'marketType' | 'kind' | 'spec' | 'groupId'>,
  outcome: ExecOutcome,
): boolean {
  if (!outcome.ok || !outcome.placed) return false;
  if (outcome.closeComplete !== true) return false;
  return (
    (row.marketType === 'perp' || row.marketType === 'option') &&
    // A staged SL tier (ratio < 100) may equally be the one that closes out
    // the group (#695: the sum can be > 100)
    (row.kind === 'tp' || row.kind === 'sl') &&
    row.spec.kind !== 'entry' &&
    row.spec.kind !== 'timed_close' &&
    Number(row.spec.ratioPct) < 100 &&
    Boolean(row.groupId)
  );
}

/**
 * An attached perp leg freezes its base into spec.baseQty when the source
 * order is **terminal** (audit H7 gap A).
 *
 * Staged TP reaping (reapStagedTpSiblings) uses baseQty as the "fully
 * closed" denominator, but order-attached legs (planRulesToSpecs)
 * don't carry it — the base is meant to grow with the source order's fills.
 * Only once the source order stops filling (terminal) is "source fill qty" a
 * number that won't move; writing it into spec then is **identical** to the
 * executor's source-based basis (executor: baseQty first, otherwise the
 * source's filledQuantity), changing no leg's target qty. **Never freeze**
 * while the source is in flight — that would make the executor stop
 * following later fills, and whole-leg protection would only cover the
 * first fills.
 * Option legs **aren't frozen**: staged reaping has applied to options
 * since 2026-09-03 (audit H7, option side), but their denominator takes
 * `stagedReapBase`'s fallback branch — once the source is terminal
 * `filledQuantity` no longer changes, identical to a frozen value, at the
 * cost of one extra orders query. One less state write is one less snapshot
 * that can go stale, so they stay unfrozen. Legs already carrying baseQty
 * (attached / standalone trailing orders) are left alone too.
 * Returns undefined = nothing to write this time.
 */
export function frozenBaseQtyFor(
  row: Pick<ConditionalRow, 'marketType' | 'spec'>,
  sourceStatus: string,
  sourceFilled: number,
): string | undefined {
  if (!marketProfileOf(row).freezesBaseOnTerminalSource) return undefined;
  if (row.spec.kind !== 'tp' && row.spec.kind !== 'sl') return undefined;
  if (row.spec.baseQty !== undefined) return undefined;
  if ((OPEN_STATUSES as readonly string[]).includes(sourceStatus)) {
    return undefined;
  }
  if (!(sourceFilled > 0)) return undefined;
  return decStr(sourceFilled);
}

export function rearmDelayMs(rearms: number): number {
  const i = Math.min(Math.max(rearms - 1, 0), REARM_BACKOFF_MS.length - 1);
  return REARM_BACKOFF_MS[i] ?? 900_000;
}

/**
 * **Whether to notify** when contract expiry finalizes a row, and which
 * trigger price to put in the notification.
 *
 * Only plan orders (entry) notify: tp/sl legs ending with contract expiry
 * is a normal lifecycle (expiry settles the contract; the protective leg has
 * nothing left to protect), and announcing it for every expiring option is
 * pure noise; timed_close's close time must precede expiry (api's
 * close_at_after_expiry guards that), so if it actually expires, the
 * position was long gone and the user should get the settlement notice, not
 * this.
 *
 * The price comes from `spec.trigger.price` (frozen at creation, the current
 * line after any amend rewrites) and **not** `Tracked.triggerPrice`: the
 * latter is the actual trigger price recorded at the moment of triggering,
 * and on this path the row never triggered, so it's always empty.
 */
export function expiryNotice(
  row: Pick<ConditionalRow, 'kind' | 'spec'>,
): { triggerPrice?: string } | undefined {
  if (row.kind !== 'entry') return undefined;
  // kind and spec.kind should always agree in theory; if they ever don't,
  // still notify, just without the price — better one detail line short than
  // swallowing the whole notification over a mismatched snapshot
  return row.spec.kind === 'entry'
    ? { triggerPrice: row.spec.trigger.price }
    : {};
}

export class ConditionalOrderMonitor {
  private tracked = new Map<string, Tracked>();
  private accounts = new Map<string, AccountRow>();
  /**
   * Source orders batch-fetched by this poll round (by orders.id), read by
   * pollRow → checkFillRescale
   */
  private pollSources = new Map<string, FillSource>();
  private pollTimer?: ReturnType<typeof setInterval>;
  private ttlTimer?: ReturnType<typeof setInterval>;
  private breakevenTimer?: ReturnType<typeof setInterval>;
  private polling = false;
  private stopping = false;
  private inflight = new Set<Promise<void>>();
  /**
   * Audit E12: DB scan cursor (id of the previous page's last row); null =
   * start a new pass from the beginning
   */
  private pollCursor: string | null = null;
  /** Audit E4: self-check throttle and alert dedupe for pending legs */
  private activationProbes = new Map<string, number>();
  /**
   * Each leg's most recent self-check that **actually happened** (#937): the
   * alert needs it, while `probeOutcome` is only valid this round and is
   * `none` on throttled rounds. The filled outcome isn't recorded — the leg
   * activates on the spot.
   */
  private activationProbeOutcomes = new Map<
    string,
    'zero' | 'gone' | 'failed'
  >();
  private pendingAlerted = new Set<string>();
  /**
   * Plan-order legs: when this process first saw the ledger triggered (start
   * of the alert timer)
   */
  private planTriggeredSince = new Map<string, number>();
  /**
   * Audit H7: "protection didn't land but still monitoring" notifications
   * already pushed (key = `leg id:reason`). In-process is enough — re-pushing
   * one after restart isn't a problem, flooding is. Cleared with the leg's
   * finalization (cleanupLocal).
   */
  private notifiedSoftFailures = new Set<string>();
  /**
   * Audit H7 gap B: polling re-check throttle for staged TP reaping (key =
   * groupId → last re-check time). In-process is enough (an immediate
   * re-check after restart isn't a problem); cleared with the group's SL
   * legs' finalization (cleanupLocal).
   */
  private stagedReapChecks = new Map<string, number>();
  /**
   * Orphan re-check throttle for dormant breakeven backstops (#1488; key =
   * leg id → last check time, same cadence as staged reaping). Cleared with
   * the leg (cleanupLocal).
   */
  private backstopOrphanChecks = new Map<string, number>();
  /**
   * perp contract tickSize cache (key = exchange:marketEnv:symbol), for
   * re-anchor alignment
   */
  private perpTickCache = new Map<string, { tick: number; ts: number }>();
  /** Order TTL expiry cancel (order-ttl-sweeper.ts); scheduled by start() */
  private readonly ttlSweeper: OrderTtlSweeper;
  /** Breakeven ratchet (breakeven.ts); scheduled by start() */
  private readonly breakeven: BreakevenRatchet<Tracked>;
  /** Plan order entry execution (entry-executor.ts, #1483) */
  private readonly entryExecutor: EntryExecutor;

  constructor(
    private readonly bus: PriceBus,
    private readonly executor: ConditionalExecutor,
  ) {
    this.entryExecutor = new EntryExecutor(executor);
    this.ttlSweeper = new OrderTtlSweeper(executor, {
      accountsFor: (ids) => this.accountsFor(ids),
      cleanupLocal: (id) => this.cleanupLocal(id),
      isStopping: () => this.stopping,
    });
    this.breakeven = new BreakevenRatchet(this.tracked, {
      accountsFor: (ids) => this.accountsFor(ids),
      currentPrice: (t, account) => this.currentPrice(t, account),
      perpTick: (row, account) => this.perpTick(row, account),
      isStopping: () => this.stopping,
    });
  }

  /**
   * Single-instance probe (alerts only, no mutual exclusion; see
   * lib/instance-guard.ts for why)
   */
  private readonly instanceGuard = new InstanceGuard('engine:monitor:instance');

  /**
   * "Platform monitor online" for the status bar (#1856): refreshed by the
   * poll loop as it makes progress (after the scan, after each row), read by
   * api's GET /platform/status
   */
  private readonly liveness = new LivenessKey(
    redis,
    ENGINE_MONITOR_ALIVE_KEY,
    ENGINE_MONITOR_ALIVE_TTL_MS,
  );

  async start(): Promise<void> {
    await this.instanceGuard.start();
    await this.poll().catch((e) => {
      console.error(`[monitor] initial poll failed: ${errMsg(e)}`);
    });
    this.pollTimer = setInterval(() => {
      void this.poll().catch((e) => {
        console.warn(`[monitor] poll failed: ${errMsg(e)}`);
      });
    }, POLL_MS);
    this.ttlTimer = setInterval(() => {
      void this.ttlSweeper.ttlScan().catch((e) => {
        console.warn(`[monitor] ttl scan failed: ${errMsg(e)}`);
      });
    }, TTL_SCAN_MS);
    this.breakevenTimer = setInterval(() => {
      void this.breakevenSweep().catch((e) => {
        console.warn(`[monitor] breakeven sweep failed: ${errMsg(e)}`);
      });
    }, BREAKEVEN_SWEEP_MS);
    console.log('[monitor] started');
  }

  /**
   * Graceful shutdown: stop new triggers and wait for in-flight executions to
   * settle (don't interrupt already-triggered placements)
   */
  async stop(): Promise<void> {
    this.stopping = true;
    // Delete the liveness key first: from here on nothing new fires, so the
    // status bar should say so now rather than after the TTL
    await this.liveness.stop();
    await this.instanceGuard.stop();
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.ttlTimer) clearInterval(this.ttlTimer);
    if (this.breakevenTimer) clearInterval(this.breakevenTimer);
    for (const t of this.tracked.values()) {
      if (t.retryTimer) clearTimeout(t.retryTimer);
      for (const fn of t.unsubs) fn();
    }
    await Promise.allSettled([...this.inflight]);
    this.tracked.clear();
    this.activationProbes.clear();
    this.activationProbeOutcomes.clear();
    this.pendingAlerted.clear();
    this.planTriggeredSince.clear();
    this.ttlSweeper.clearAttempts();
    this.stagedReapChecks.clear();
    this.backstopOrphanChecks.clear();
    console.log('[monitor] stopped');
  }

  // ---------- DB scan ----------

  private async poll(): Promise<void> {
    if (this.polling || this.stopping) return;
    this.polling = true;
    // One round per 3s, 28,800 a day — aggregate into the heartbeat only,
    // never one event per round
    const done = beginCycle('conditional_orders', 'conditional_order_poll');
    try {
      // —— Audit E12: cursor-style paged rotation, replacing "full-table
      // findMany every 3s" ——
      // Page by ascending id (Postgres uuid byte order matches the
      // lexicographic order of the lowercase hex string, and drizzle returns
      // lowercase strings, so gt works directly as a cursor). On a full page,
      // park the cursor at the page end and continue from there next round; a
      // short page means the end of the table, so reset the cursor and start
      // over. This rotates fairly when active rows exceed a page, so no row is
      // left waiting forever.
      // Note: columns aren't trimmed — the really big columns spec/state are
      // exactly the ones we must read; trimming the other small columns gains
      // little and would require splitting ConditionalRow into a Pick type,
      // not worth it.
      const cursor = this.pollCursor;
      const rows = await db.query.conditionalOrders.findMany({
        where: and(
          // Go-live audit #4's defensive assertion once locked the scan to
          // option — back then the executor always queried positions / placed
          // orders as options. The executor now dispatches by row.marketType
          // (ConditionalExecutor), so the gate opens to option+perp; spot is
          // still blocked (no executor; its presence is a data error)
          inArray(conditionalOrders.marketType, ['option', 'perp']),
          inArray(conditionalOrders.status, LIVE_LEG_STATUSES),
          ...(cursor ? [gt(conditionalOrders.id, cursor)] : []),
        ),
        orderBy: asc(conditionalOrders.id),
        limit: POLL_BATCH,
      });
      // The id range this page covers (cursor, pageEnd]; pageEnd = null means
      // through the end of the table
      const pageEnd =
        rows.length === POLL_BATCH ? (rows[rows.length - 1]?.id ?? null) : null;
      this.pollCursor = pageEnd;

      // —— Batch-load source orders (fill re-anchoring reads avg price /
      // fill qty / status) ——
      // checkFillRescale used to query orders once per active tp/sl row per
      // round (1000 active legs ≈ 333 qps just to ask "did the avg price
      // change"), and one opening order often carries 3 legs; fetch once with
      // inArray deduped by sourceOrderId, which also narrows the window
      // between the poll snapshot and per-row processing (review item 2)
      const sourceIds = [
        ...new Set(
          rows.flatMap((r) =>
            r.status === 'active' &&
            (r.kind === 'tp' || r.kind === 'sl') &&
            r.sourceOrderId
              ? [r.sourceOrderId]
              : [],
          ),
        ),
      ];
      const sourceById = new Map<string, FillSource>();
      if (sourceIds.length) {
        const srcRows = await db.query.orders.findMany({
          where: inArray(orders.id, sourceIds),
          columns: {
            id: true,
            avgFillPrice: true,
            filledQuantity: true,
            status: true,
          },
        });
        for (const s of srcRows) sourceById.set(s.id, s);
      }
      this.pollSources = sourceById;
      // —— Batch-load accounts (with status; rows of unbound/invalid accounts
      // are finalized directly) ——
      const accountIds = [...new Set(rows.map((r) => r.exchangeAccountId))];
      this.accounts.clear();
      if (accountIds.length) {
        const accounts = await db.query.exchangeAccounts.findMany({
          where: inArray(exchangeAccounts.id, accountIds),
        });
        for (const a of accounts) this.accounts.set(a.id, a);
      }

      // The scan succeeded (DB reachable, loop running): vouch for the loop.
      // Then once more after every row, so a slow round that keeps moving
      // never lapses, while a round stuck on one row stops refreshing and
      // reads down after the TTL. A round that throws writes nothing more.
      // Never awaited (a Redis outage must not stall or fail monitoring);
      // LivenessKey throttles these to one write per few seconds
      void this.liveness.beat();
      const seen = new Set<string>();
      const now = Date.now();
      for (const row of rows) {
        seen.add(row.id);
        await this.pollOne(row, now);
        void this.liveness.beat();
      }

      // Clean up locally the rows no longer active in the DB (canceled by the
      // user / finalized elsewhere).
      // Audit E12: with paging, only rows **within this page's id range** can
      // be cleaned — rows outside it weren't queried this round at all, and
      // "not seen" isn't "finalized"; otherwise legs still being monitored
      // would be wrongly cleaned out.
      for (const [id, t] of this.tracked) {
        if (seen.has(id)) continue;
        if (cursor !== null && id <= cursor) continue;
        if (pageEnd !== null && id > pageEnd) continue;
        if (t.retryTimer) clearTimeout(t.retryTimer);
        for (const fn of t.unsubs) fn();
        this.tracked.delete(id);
        this.activationProbes.delete(id);
        this.activationProbeOutcomes.delete(id);
        this.pendingAlerted.delete(id);
        this.planTriggeredSince.delete(id);
      }
    } finally {
      this.polling = false;
      done();
    }
  }

  /** One scanned row: account checks, then pollRow */
  private async pollOne(row: ConditionalRow, now: number): Promise<void> {
    const loaded = this.accounts.get(row.exchangeAccountId);
    const account = ownedAccount(loaded, row);
    // Ownership mismatch (#683): neither execute nor finalize;
    // ownedAccount already logged an error
    if (loaded && !account) return;
    if (account?.status !== 'active') {
      await this.finalize(row.id, 'canceled', 'account_inactive');
      return;
    }
    // Per-account reporting context (#418): one per row; executions /
    // probes / notifications started within the row inherit it. Still
    // awaited serially as before; processing order is unchanged
    await inAccountContext(account, () => this.pollRow(row, account, now));
  }

  /**
   * poll's per-row processing (account confirmed active); return = done with
   * this row for this round
   */
  private async pollRow(
    row: ConditionalRow,
    account: AccountRow,
    now: number,
  ): Promise<void> {
    // Expiry finalization: untriggered rows whose contract has expired are no
    // longer monitored
    if (
      row.expiresAt &&
      row.expiresAt.getTime() <= now &&
      row.status !== 'triggered'
    ) {
      // The notification is started **before** finalizing: after finalize the
      // row is in no visible status set (the panel fetches by
      // VISIBLE_STATUSES), and this notification is the user's only way to
      // learn on the spot that "my entry order expired untriggered". void
      // without await for the same reason as notifyFailed.
      this.notifyExpired(row, account);
      await this.finalize(row.id, 'expired');
      return;
    }

    let t = this.tracked.get(row.id);
    if (!t) {
      t = {
        row,
        state: row.state ?? {},
        unsubs: [],
        executing: false,
        lastStatePersist: 0,
        cycleAttempts: 0,
        rearms: 0,
        rearmUntil: 0,
        entryWaits: 0,
      };
      this.tracked.set(row.id, t);
      if (row.status === 'active') this.subscribeFeeds(t, account);
    } else {
      const wasStatus = t.row.status;
      // Runtime state (t.state) is authoritative in memory — **unless someone
      // else advanced the revision**: api's amend rewrites state (appends
      // manualOverrideFields) along with the spec. Refreshing only
      // t.row and not t.state would keep engine evaluating the old trigger
      // price, and the next persistState would overwrite the user's change
      // with the whole column — the provenance mechanism bypassed entirely by
      // the memory-is-authoritative assumption. No re-read while executing
      // (the execution flow is mutating in-memory state; the CAS at
      // finalization will notice the revision moved and take the existing
      // branch). engine's own writes advance the revision too; a re-read
      // then matches memory and has no side effects — **provided the
      // snapshot is newer than that write**.
      //
      // Accept only **newer** snapshots (2026-09-25 review item 10): findMany
      // is a page as of T0, and by the time serial `await` processing reaches
      // later rows, hundreds of ms to seconds have passed; in that window
      // engine's own CAS (persistState moving the extreme, fire moving to
      // triggered) has pushed the DB and t.row.revision to r+1 while the
      // snapshot still says r. Judging by "not equal" would overwrite with
      // this stale snapshot as if it were someone else's change: the trailing
      // extreme reverts (after the next persistState CAS miss,
      // mergeRuntimeState then overwrites the higher value in the DB with the
      // reverted extreme, loosening the pullback line for good); a row just
      // CASed to triggered gets overwritten back to active, the executor's
      // in-lock re-check judges leg_abandoned and idles a round before the
      // recovery branch reruns it. When memory is ahead of the snapshot, drop
      // the whole row; api's amend advances the revision too, so `>` still
      // catches it.
      if (row.revision > t.row.revision) {
        if (!t.executing) t.state = row.state ?? {};
        t.row = row;
      } else if (row.revision === t.row.revision) {
        t.row = row;
      }
      if (wasStatus === 'pending' && row.status === 'active') {
        this.subscribeFeeds(t, account);
      }
    }

    if (row.status === 'pending') {
      await this.checkActivation(t, account);
    } else if (row.status === 'active') {
      // Fill-progress re-anchoring: source keeps filling → avg price drifts →
      // correct the trigger price to the new avg price. Done in engine rather
      // than api's sync pipeline: the latter only runs when someone has the
      // panel open.
      if (row.kind === 'tp' || row.kind === 'sl') {
        await this.checkFillRescale(
          t,
          account,
          row.sourceOrderId
            ? this.pollSources.get(row.sourceOrderId)
            : undefined,
        ).catch((e) => {
          console.warn(
            `[monitor] fill rescale check failed id=${row.id}: ${errMsg(e)}`,
          );
        });
      }
      // Audit H7 gap B: staged TP reap re-check for a group's active SL legs
      // (throttled per group). The re-query in settle is one-shot, and a last
      // tier going done as accepted-unfilled GTC / via the crash recovery path
      // never triggers it at all — this catches "all TP tiers long terminal,
      // position long closed, yet the SL leg active forever". Executing legs
      // are left alone (finalization will judge them).
      // Options run it too (audit H7, option side, 2026-09-03): after all
      // staged TPs fill, the surviving SL leg on an option would otherwise
      // hang until contract expiry.
      // #695: same-side totals can be > 100, so what survives after closing
      // out may also be a TP tier (and a group may have no SL); the re-check
      // starts from any live leg in the group (still throttled per group)
      if (
        (row.kind === 'sl' || row.kind === 'tp') &&
        (row.marketType === 'perp' || row.marketType === 'option') &&
        row.groupId &&
        !t.executing
      ) {
        await this.recheckStagedTpReap(t).catch((e) => {
          console.warn(
            `[monitor] staged tp recheck failed id=${row.id}: ${errMsg(e)}`,
          );
        });
        // The re-check may have finalized this leg (gone from tracked after
        // cleanupLocal)
        if (!this.tracked.has(row.id)) return;
      }
      // A dormant breakeven backstop whose group can no longer arm it (#1488,
      // see backstopOrphaned)
      if (
        isBreakevenBackstop(row.spec) &&
        row.groupId &&
        !t.executing &&
        !breakevenBackstopArmed(row.spec, t.state)
      ) {
        await this.recheckBackstopOrphan(t).catch((e) => {
          console.warn(
            `[monitor] backstop orphan recheck failed id=${row.id}: ${errMsg(e)}`,
          );
        });
        if (!this.tracked.has(row.id)) return;
      }
      if (row.kind === 'timed_close') {
        if (row.triggerAt && row.triggerAt.getTime() <= now) {
          this.fire(t, account);
        }
      } else {
        this.evaluate(t, account);
      }
      // Audit E6/E8: for a just-reactivated row, this round's findMany may
      // still read the pre-fallback triggered snapshot — never start
      // execution during the cooldown, to avoid duplicate placement
    } else if (
      row.status === 'triggered' &&
      !t.executing &&
      t.rearmUntil <= now
    ) {
      // Crash recovery: rows whose execution was interrupted run execution
      // again (the idempotent clientOrderId prevents duplicate orders)
      this.launchExecution(t, account);
    }
  }

  // ---------- Activation (tp/sl legs wait for the opening order's first
  // fill) ----------

  private async checkActivation(
    t: Tracked,
    account: AccountRow,
  ): Promise<void> {
    const row = t.row;
    if (row.kind !== 'tp' && row.kind !== 'sl') {
      // entry/timed_close never go through pending (active on creation);
      // finalize anomalous data
      if (await this.updateStatus(t, 'active')) this.subscribeFeeds(t, account);
      return;
    }
    if (!row.sourceOrderId) {
      /**
       * **Plan-order platform legs** (plan §5): the leg is pre-built at order
       * time, while the source order (the execution order the exchange places
       * when triggered) only enters the DB once claimed. At this point
       * ownership is only `plan_request_id`; once the source order is bound,
       * the activation / re-anchoring / base freezing in the second half of
       * this function is reused verbatim.
       *
       * A source-less leg without planRequestId is still a data error and is
       * finalized as before.
       */
      if (row.planRequestId) {
        await this.checkPlanActivation(t, account, row.planRequestId);
        return;
      }
      await this.finalize(row.id, 'canceled', 'no_source_order');
      return;
    }
    const src = await db.query.orders.findFirst({
      where: eq(orders.id, row.sourceOrderId),
      columns: {
        id: true,
        status: true,
        // #937: market source orders don't get the "exchange confirms still
        // resting" alert exemption
        type: true,
        filledQuantity: true,
        // Audit M5: on activation, correct the trigger price by the avg fill
        // price (the anchor is the order price; buyers often get price
        // improvement)
        avgFillPrice: true,
        exchange: true,
        symbol: true,
        marketType: true,
        exchangeOrderId: true,
        clientOrderId: true,
        // Alert age baseline for plan-order platform legs (see pendingSince
        // below)
        createdAt: true,
        // Age of the source order's terminal state (#438: a zero-fill terminal
        // state must wait a while and be verified before canceling legs)
        updatedAt: true,
      },
    });
    if (!src) {
      await this.finalize(row.id, 'canceled', 'source_missing');
      return;
    }
    let filled = Number(src.filledQuantity);
    let avgFillPrice = src.avgFillPrice;
    let srcStatus: string = src.status;

    // —— Audit E4: the only writer of local filledQuantity is the 60s
    // reconciliation timer inside the api process; while api is down,
    // protective legs never activate, while engine's logs look fine with
    // zero alerts. engine self-checks here as a fallback (throttled: each leg
    // re-queries at most once per 60s, so as not to hammer the exchange).
    const now = Date.now();
    // Zero-fill terminal state (#438): this local "zero fills" may just be a
    // stale read after an api cancel; it must be verified with the exchange
    // before canceling legs, see sourceUnfilledAction
    const terminalUnfilled =
      !(filled > 0) && (src.status === 'canceled' || src.status === 'expired');
    const terminalAgeMs = now - src.updatedAt.getTime();
    let probeOutcome: 'none' | 'zero' | 'gone' | 'failed' = 'none';
    if (
      !(filled > 0) &&
      ((OPEN_STATUSES as readonly string[]).includes(src.status) ||
        // `filled` with zero fills is **self-contradictory** (a fully filled
        // order can't have no fill qty) and must be re-queried. It happens when
        // the placement ack wrote status but not fill qty — Deribit's ack
        // carries the terminal state. Without re-querying such rows the leg is
        // stuck in pending forever: the status is already terminal, api's
        // in-flight reconciliation won't pick it up again, and this engine
        // fallback is the last chance.
        src.status === 'filled' ||
        (terminalUnfilled && terminalAgeMs >= SOURCE_UNFILLED_SETTLE_MS))
    ) {
      const lastProbe = this.activationProbes.get(row.id) ?? 0;
      if (now - lastProbe >= ACTIVATION_PROBE_MS) {
        this.activationProbes.set(row.id, now);
        const probed = await this.executor.probeSourceFill(account, src);
        probeOutcome =
          probed === 'gone'
            ? 'gone'
            : probed === undefined
              ? 'failed'
              : probed > 0
                ? 'none'
                : 'zero';
        if (probeOutcome !== 'none') {
          this.activationProbeOutcomes.set(row.id, probeOutcome);
        }
        if (typeof probed === 'number' && probed > 0) {
          filled = probed;
          const refreshed = await db.query.orders.findFirst({
            where: eq(orders.id, src.id),
            columns: { avgFillPrice: true, status: true },
          });
          avgFillPrice = refreshed?.avgFillPrice ?? null;
          // The self-check wrote back the source order's real status: the
          // base-freezing decision must use the written-back status
          if (refreshed?.status) srcStatus = refreshed.status;
          console.warn(
            `[monitor] leg activated by engine probe id=${row.id} kind=${row.kind} source=${src.id} filled=${filled}（api 对账未回写）`,
          );
        }
      }
      /**
       * Plan-order platform legs (planRequestId non-null) **must not be aged
       * by the leg's own createdAt** (audit fix 2026-09-14): the leg was
       * pre-built when the plan order was placed, and hours or even days may
       * have passed by the time the source is bound. A limit-executed plan
       * order whose child order hasn't filled after triggering is perfectly
       * normal; aging by the leg would fire this ALERT the moment the source
       * is bound — and it is the only alarm for "api reconciliation stopped,
       * the leg can never activate"; with enough false alarms nobody looks.
       * Instead count from when the source row was persisted: the moment the
       * claim inserts the child order ≈ the binding moment.
       */
      const pendingSince = row.planRequestId
        ? Math.max(row.createdAt.getTime(), src.createdAt.getTime())
        : row.createdAt.getTime();
      const lastOutcome = this.activationProbeOutcomes.get(row.id);
      if (
        !(filled > 0) &&
        // A zero-fill terminal state goes through sourceUnfilledAction's wait;
        // it isn't "activation stuck": when a user cancels a long-resting
        // order, the leg's age is long past the threshold, and alerting here
        // would be a false alarm
        !terminalUnfilled &&
        pendingActivationAlertDue({
          pendingMs: now - pendingSince,
          sourceStatus: src.status,
          sourceType: src.type,
          lastProbe: lastOutcome,
        }) &&
        !this.pendingAlerted.has(row.id)
      ) {
        this.pendingAlerted.add(row.id);
        console.error(
          `[ALERT][monitor] protective leg still pending id=${row.id} kind=${row.kind} symbol=${row.symbol} source=${src.id} srcStatus=${src.status} srcType=${src.type} probe=${lastOutcome ?? 'never'} ageSec=${Math.round((now - pendingSince) / 1000)}`,
        );
      }
    }

    if (filled > 0) {
      await this.applyFillRescale(
        t,
        account,
        avgFillPrice,
        frozenBaseQtyFor(t.row, srcStatus, filled),
      );
      if (!(await this.updateStatus(t, 'active'))) return;
      this.subscribeFeeds(t, account);
      this.activationProbes.delete(row.id);
      this.activationProbeOutcomes.delete(row.id);
      this.pendingAlerted.delete(row.id);
      console.log(`[monitor] leg activated id=${row.id} kind=${row.kind}`);
      return;
    }
    // Rejected by the exchange: never accepted, can't have fills; finalize
    // immediately as before
    if (src.status === 'rejected') {
      await this.finalize(row.id, 'canceled', 'source_unfilled');
      return;
    }
    if (!terminalUnfilled) return;
    const localFillQty = await this.localFillQty(src.id);
    const action = sourceUnfilledAction({
      terminalAgeMs,
      // Unreadable fills count as "has fills": that only means not canceling
      // legs this round; read again next round
      localFillQty: localFillQty ?? Number.POSITIVE_INFINITY,
      probe: probeOutcome,
    });
    if (action === 'finalize') {
      await this.finalize(row.id, 'canceled', 'source_unfilled');
      return;
    }
    if (
      localFillQty !== undefined &&
      localFillQty > 0 &&
      !this.pendingAlerted.has(row.id)
    ) {
      // The order row says zero fills while the fills log says otherwise:
      // api's fill sync will correct the order row (#438); this alert only
      // exists so someone knows if it can't be corrected — the legs are
      // waiting, and the position may be unprotected right now
      this.pendingAlerted.add(row.id);
      console.error(
        `[ALERT][monitor] source order ${src.status} with zero filledQuantity but local fills=${localFillQty}; holding leg id=${row.id} kind=${row.kind} symbol=${row.symbol} source=${src.id}`,
      );
    }
  }

  /**
   * An order's cumulative fill qty in the local fills log; returns undefined
   * on read failure (callers treat it as "has fills")
   */
  private async localFillQty(orderId: string): Promise<number | undefined> {
    const rows = await db
      .select({ qty: sql<string | null>`sum(${fills.quantity})` })
      .from(fills)
      .where(eq(fills.orderId, orderId))
      .catch(() => undefined);
    return rows ? Number(rows[0]?.qty ?? 0) : undefined;
  }

  /**
   * First half of activation for plan-order platform legs: **find the source
   * order and bind it first**, then hand back to `checkActivation` for the
   * existing logic (plan §5).
   *
   * The state machine follows the ledger, not the leg's own age:
   * - `rejected`   the plan order was never placed → finalize the leg (api's
   *                placement path already canceled it once in place; this is
   *                the fallback for a process crashing between the two
   *                steps);
   * - `triggered`  the claim has attached the child order → find it, CAS-bind
   *                it, continue activation this round; not found means the
   *                claim's two writes (insert orders / advance ledger)
   *                haven't both finished; check next round (alert only on
   *                timeout, see PLAN_TRIGGERED_NO_CHILD_ALERT_MS);
   * - everything else (pending / placed / ack_unknown): the order is still
   *   resting on the exchange untriggered → wait; exchanges where the child
   *   order can be queried take the fast path to shorten the window (§5.1).
   *
   * Ledger row gone (cleaned up / account deleted on rebind): the leg has
   * lost its only ownership key; finalize.
   */
  private async checkPlanActivation(
    t: Tracked,
    account: AccountRow,
    planRequestId: string,
  ): Promise<void> {
    const row = t.row;
    const ledger = await db.query.perpPlanOrderRequests.findFirst({
      where: eq(perpPlanOrderRequests.id, planRequestId),
      columns: { id: true, status: true, planOrderId: true, symbol: true },
    });
    // Query the child order only when the ledger says "triggered" — an
    // untriggered row can't have one, so querying would waste a DB hit
    const child =
      ledger?.status === 'triggered'
        ? await db.query.orders.findFirst({
            where: eq(orders.planRequestId, planRequestId),
            columns: { id: true },
          })
        : undefined;
    const decided = planActivationAction({ ledger, hasChild: !!child });
    if (decided.action === 'finalize') {
      await this.finalize(row.id, 'canceled', decided.reason);
      return;
    }
    const now = Date.now();
    if (decided.action === 'bind' || decided.action === 'awaitChild') {
      if (child) {
        /**
         * Binding the source order goes through `casUpdate` (the same lock as
         * monitor's other state transitions) with **an extra "source_order_id
         * is still null"** condition: api's claim core does this too (plan §6
         * item 1), and when both collide the later one affects 0 rows and
         * does nothing, instead of bumping the revision again and making a
         * concurrent amend's CAS miss for no reason.
         *
         * Both ways the CAS can miss just need "re-read next round": the
         * revision was advanced by an amend, or someone else already bound the
         * source order.
         */
        if (
          !(await this.casUpdate(
            t,
            { sourceOrderId: child.id },
            isNull(conditionalOrders.sourceOrderId),
          ))
        ) {
          return;
        }
        // Continue to activation this round: the in-memory row must catch up
        // (casUpdate only wrote back the revision)
        t.row = { ...t.row, sourceOrderId: child.id };
        this.planTriggeredSince.delete(row.id);
        // The source order changed; the self-check result for the previous
        // (nonexistent) source order can't carry over
        this.activationProbeOutcomes.delete(row.id);
        /**
         * Clear the alert marker too: the situation has changed (from "waiting
         * for the child order" to "waiting for fills"), and that next stage
         * has its own 3-minute threshold. Left uncleared, it would be
         * suppressed forever by this round's marker — and that's the only
         * alarm for "api reconciliation stopped, the leg can never activate".
         */
        this.pendingAlerted.delete(row.id);
        console.log(
          `[monitor] plan leg bound to source id=${row.id} planRequest=${planRequestId} source=${child.id}`,
        );
        await this.checkActivation(t, account);
        return;
      }
      const since = this.planTriggeredSince.get(row.id) ?? now;
      this.planTriggeredSince.set(row.id, since);
      if (
        now - since > PLAN_TRIGGERED_NO_CHILD_ALERT_MS &&
        !this.pendingAlerted.has(row.id)
      ) {
        this.pendingAlerted.add(row.id);
        console.error(
          `[ALERT][monitor] plan triggered but no child order id=${row.id} kind=${row.kind} symbol=${row.symbol} planRequest=${planRequestId} ageSec=${Math.round((now - since) / 1000)}`,
        );
      }
      return;
    }
    if (decided.action === 'wait') return;
    /**
     * Not triggered yet. **Fast path** (§5.1): on exchanges where the child
     * order can be queried (OKX), ask once per leg per 60s, shrinking the
     * naked "fill → leg activation" window from one or two sync cycles to one
     * DB scan round. Reuses the `activationProbes` throttle table — at any
     * moment a leg takes either this path or the `probeSourceFill` one above,
     * so they don't clobber each other.
     */
    if (!ledger?.planOrderId) return;
    const lastProbe = this.activationProbes.get(row.id) ?? 0;
    if (now - lastProbe < ACTIVATION_PROBE_MS) return;
    this.activationProbes.set(row.id, now);
    const verdict = await this.executor.probePlanTrigger(account, {
      planRequestId,
      planOrderId: ledger.planOrderId,
      symbol: ledger.symbol,
    });
    if (verdict === 'canceled') {
      /**
       * The exchange says this plan order is **canceled**. The leg finalizes
       * along with it — left in place it would stay pending forever, and the
       * carrier mutual-exclusion gate counts pending legs as "this side
       * already has platform protection", so the user could never attach
       * anything again (decision D4).
       *
       * Only the definite answer `canceled` counts: read failures and
       * `unknown` are both collapsed into `wait` by probePlanTrigger and
       * never finalize anything.
       */
      await this.finalize(row.id, 'canceled', 'plan_canceled');
      return;
    }
    if (verdict === 'claimed') {
      // The claim core has inserted the child order, advanced the ledger to
      // triggered, and bound the leg's source order. Rerun right away this
      // round: reading back the row with its source lets it activate on the
      // spot, without waiting another scan round.
      const refreshed = await db.query.conditionalOrders.findFirst({
        where: eq(conditionalOrders.id, row.id),
      });
      if (refreshed?.sourceOrderId) {
        t.row = refreshed;
        this.activationProbes.delete(row.id);
        await this.checkActivation(t, account);
      }
    }
  }

  /**
   * Audit M5 + Phase 3.6: correct the trigger price snapshot and anchor in
   * spec by the source order's average fill price.
   *
   * The trigger price is anchored on the **order price**, and buy limit
   * orders often get price improvement (fill < order price) — uncorrected, an
   * "order price −X%" SL may already be satisfied the moment the main order
   * fills.
   *
   * Besides at activation, **fill progress also re-anchors**: market-limit
   * and plain GTC orders can fill in batches over a long time, and when the
   * final average differs a lot from the first, the trigger pct drifts from
   * the template.
   *
   * Three constraints (all settled in this round):
   * - **The executor is the engine monitor, not api's sync pipeline**:
   *   `syncIfStale` is an opportunistic sync hung off user requests (doesn't
   *   run when nobody views the panel); hanging leg changes with CAS and
   *   locks on it would make re-anchoring timeliness depend on whether
   *   someone opened the panel;
   * - **Use `withRequiredLock` (not monitor's existing fail-open
   *   `withLock`)**: re-anchoring is TP/SL orchestration, not an exit action;
   *   if the lock can't be taken / Redis is down, **skip and wait for the
   *   next round**, and `lastRescaledAvgPrice` guarantees a retry;
   * - **Only overwrite fields not in `manualOverrideFields`**: a trigger price
   *   the user edited by hand must not be quietly changed back by the
   *   system.
   */
  private async applyFillRescale(
    t: Tracked,
    account: AccountRow,
    avgFillPrice: string | null,
    /**
     * Frozen base for an order-attached perp leg (see frozenBaseQtyFor;
     * written in the same CAS)
     */
    frozenBaseQty?: string,
  ): Promise<void> {
    const spec = t.row.spec;
    if (spec.kind !== 'tp' && spec.kind !== 'sl') return;
    // The order lock is keyed by the source order id (the same lock as api /
    // the propagation worker): no source order means no anchor; both call
    // sites already guarantee it's non-null, this just hard-codes the
    // invariant
    const sourceOrderId = t.row.sourceOrderId;
    if (!sourceOrderId) return;
    const freeze = frozenBaseQty !== undefined && spec.baseQty === undefined;
    // Idempotent: no amend if the avg price hasn't changed (otherwise every
    // poll round writes a trail entry) — unless there's a base to freeze (a
    // one-off write independent of the avg price)
    if (
      !freeze &&
      avgFillPrice &&
      t.state.lastRescaledAvgPrice === avgFillPrice
    ) {
      return;
    }
    const manual = new Set(t.state.manualOverrideFields ?? []);
    // Audit W-L5: perp legs align directionally to the contract tickSize
    // (options use the premium threshold and don't pass it)
    const tick = marketProfileOf(t.row).reanchorAlignsToContractTick
      ? await this.perpTick(t.row, account)
      : undefined;
    const rescale = rescaleSpecByFill({
      anchorPremium: spec.anchorPremium,
      avgFillPrice,
      ...(spec.trigger ? { source: spec.trigger.source } : {}),
      // Fixed legs only: a trailing leg's trigger carries no price since
      // #1487 (its activation price is re-anchored below, as activationPrice)
      ...(!spec.trailing && spec.trigger?.price !== undefined
        ? { triggerPrice: spec.trigger.price }
        : {}),
      ...(spec.trigger?.absolute ? { absolute: true } : {}),
      ...(spec.trailing ? { activationPrice: legActivationPrice(spec) } : {}),
      ...(spec.trailing?.hardStopPrice !== undefined
        ? { hardStopPrice: spec.trailing.hardStopPrice }
        : {}),
      ...(spec.trailing?.callbackAbs !== undefined
        ? { callbackAbs: spec.trailing.callbackAbs }
        : {}),
      ...(tick !== undefined && spec.trigger
        ? { tick, direction: spec.trigger.direction }
        : {}),
    });
    if (!rescale && !freeze) return;
    const next = structuredClone(spec);
    if (rescale) {
      next.anchorPremium = rescale.anchorPremium;
      // Field-level provenance: never touch fields the user edited by hand
      // (legs with trailing already activated or the breakeven ratchet
      // already raised are skipped wholesale by existing runtime rules; not
      // re-checked here)
      if (
        next.trigger &&
        rescale.triggerPrice &&
        !manual.has('trigger.price')
      ) {
        next.trigger = { ...next.trigger, price: rescale.triggerPrice };
      }
      if (
        next.trailing &&
        rescale.activationPrice &&
        !manual.has('trailing.activationPrice') &&
        !t.state.trailingActivated
      ) {
        next.trailing = {
          ...next.trailing,
          activationPrice: rescale.activationPrice,
        };
      }
      /**
       * The hard stop line **ignores whether it's activated** (unlike the
       * activation price): it doesn't take part in extreme tracking, and after
       * activation still goes into trailingTriggerLevel together with the
       * pullback line — when the anchor changes, the "entry price × (1 −
       * pullback)" floor should change with it. Left alone if the user edited
       * it by hand (manualOverrideFields).
       */
      if (
        next.trailing &&
        rescale.hardStopPrice &&
        !manual.has('trailing.hardStopPrice')
      ) {
        next.trailing = {
          ...next.trailing,
          hardStopPrice: rescale.hardStopPrice,
        };
      }
    }
    if (freeze) {
      next.baseQty = frozenBaseQty;
      // What's frozen is the source fill qty, the same number as the unfrozen
      // base: the ledger shrink starting point is likewise 0 (that order's
      // lots are all created after the leg). Without writing the starting
      // point it becomes a "legacy frozen leg" and no longer shrinks (Issue
      // #521, see executor.ledgerShrunkBase)
      next.baseManualClosed = '0';
    }
    const polled: ConditionalState = {
      ...t.state,
      ...(avgFillPrice ? { lastRescaledAvgPrice: avgFillPrice } : {}),
    };
    const state = rescale
      ? breakevenStateAfterRescale(spec, polled, manual)
      : polled;
    // TP/SL orchestration is always fail-closed: if the lock can't be taken /
    // Redis is down, skip and wait for the next round.
    // **Lock order close → tpsl-order, matching 3.7 exactly**: re-anchoring
    // likewise "changes this order's leg set", and the close lock alone can't
    // stop api-side attach/rebind/unset in progress (they hold the order
    // lock), so re-anchoring's CAS would interleave with their
    // cancel-old-create-new. Failing to get the order lock is handled the
    // same as failing to get the close lock: skip and wait for the next round
    // (`lastRescaledAvgPrice` guarantees a retry).
    let outcome: { acquired: boolean; value?: boolean };
    try {
      const outer = await withRequiredLock(
        closeLockKey(t.row.exchangeAccountId, t.row.symbol),
        RESCALE_LOCK_TTL_MS,
        async () =>
          withRequiredLock(
            tpslOrderLockKey(sourceOrderId),
            RESCALE_LOCK_TTL_MS,
            async () =>
              // Revision CAS: spec may have just been changed by a user amend
              // / template propagation; overwriting from the stale in-memory
              // snapshot would silently roll back the user's change
              this.casUpdate(t, { spec: next, state, amendedAt: new Date() }),
          ),
      );
      outcome = outer.acquired
        ? outer.value.acquired
          ? { acquired: true, value: outer.value.value }
          : { acquired: false }
        : { acquired: false };
    } catch (e) {
      console.warn(
        `[monitor] fill rescale skipped (lock unavailable) id=${t.row.id}: ${errMsg(e)}`,
      );
      return;
    }
    if (!outcome.acquired || !outcome.value) return;
    t.row = { ...t.row, spec: next };
    t.state = state;
    if (rescale) {
      console.log(
        `[audit] conditional anchored to fill id=${t.row.id} kind=${t.row.kind} anchor ${spec.anchorPremium} -> ${rescale.anchorPremium} trigger ${spec.trigger?.price ?? '-'} -> ${rescale.triggerPrice ?? '-'}${tick !== undefined ? ` tick=${tick}` : ''}`,
      );
    }
    if (freeze) {
      console.log(
        `[audit] conditional base frozen id=${t.row.id} kind=${t.row.kind} baseQty=${frozenBaseQty}（源单终态，分批止盈收割可用）`,
      );
    }
  }

  /**
   * Checkpoint for fill-progress re-anchoring (Phase 3.6): while an active
   * leg's source order keeps filling, the avg price keeps drifting. This only
   * judges "did the avg price change"; the re-anchoring itself shares code
   * with activation. It also handles freezing the base once the source goes
   * terminal (audit H7 gap A): at activation the source is usually still in
   * flight, so freezing usually happens here.
   */
  private async checkFillRescale(
    t: Tracked,
    account: AccountRow,
    /**
     * Source row already batch-fetched by poll; queried individually when
     * absent (non-poll call sites such as reactivate)
     */
    prefetched?: FillSource,
  ): Promise<void> {
    const spec = t.row.spec;
    if (spec.kind !== 'tp' && spec.kind !== 'sl') return;
    if (!t.row.sourceOrderId) return;
    const src =
      prefetched ??
      (await db.query.orders.findFirst({
        where: eq(orders.id, t.row.sourceOrderId),
        columns: { avgFillPrice: true, filledQuantity: true, status: true },
      }));
    const filled = Number(src?.filledQuantity ?? 0);
    if (!src || !(filled > 0)) return;
    const frozen = frozenBaseQtyFor(t.row, src.status, filled);
    const avgChanged =
      Boolean(src.avgFillPrice) &&
      t.state.lastRescaledAvgPrice !== src.avgFillPrice;
    if (!avgChanged && frozen === undefined) return;
    await this.applyFillRescale(t, account, src.avgFillPrice, frozen);
  }

  /**
   * Minimum price increment of a perp contract (audit W-L5). Returns
   * undefined when unavailable — re-anchoring falls back to the unaligned
   * proportional price (the trigger price is only compared inside engine,
   * never sent to the exchange, so alignment is about precision, not
   * validity); never skip re-anchoring over a metadata blip.
   */
  private async perpTick(
    row: ConditionalRow,
    account: AccountRow,
  ): Promise<number | undefined> {
    const marketEnv: MarketEnv = marketEnvFor(row.exchange, account.simulated);
    const key = `${row.exchange}:${marketEnv}:${row.symbol}`;
    const hit = this.perpTickCache.get(key);
    if (hit && Date.now() - hit.ts < PERP_TICK_CACHE_MS) return hit.tick;
    try {
      const list = await withTimeout(
        getPublicClient(row.exchange, marketEnv).getInstruments('perp'),
        10_000,
      );
      const found = list.find((i) => i.ref.symbol === row.symbol);
      const tick = Number(found?.tickSize ?? 0);
      if (!(tick > 0)) return undefined;
      this.perpTickCache.set(key, { tick, ts: Date.now() });
      return tick;
    } catch (e) {
      console.warn(
        `[monitor] perp tick unavailable ${row.symbol}: ${errMsg(e)}（重锚按未对齐价）`,
      );
      return undefined;
    }
  }

  // ---------- Market-data subscription and evaluation ----------

  private specTrigger(t: Tracked): ConditionalTrigger | LegTrigger | undefined {
    const spec = t.row.spec;
    return spec.kind === 'timed_close' ? undefined : spec.trigger;
  }

  private subscribeFeeds(t: Tracked, account: AccountRow): void {
    if (t.unsubs.length) return; // already subscribed
    const trigger = this.specTrigger(t);
    if (!trigger) return;
    const row = t.row;
    const marketEnv = marketEnvFor(row.exchange, account.simulated);
    const onTick = (): void => this.evaluate(t, account);
    // Which feeds a trigger source needs differs by market (perp: always its
    // own contract's ticker; option: by source) — see the profile hooks
    t.unsubs.push(
      ...marketProfileOf(row).subscribeFeeds(
        this.feedPorts(),
        row,
        trigger,
        marketEnv,
        onTick,
      ),
    );
  }

  /**
   * The monitor's market-data reads handed to the profile feed hooks
   * (late-bound, so stubs on the instance still apply)
   */
  private feedPorts(): FeedPorts {
    return {
      bus: this.bus,
      markOrLast: (symbol, ticker) => this.markOrLast(symbol, ticker),
      perpIndexPrice: (marketEnv, ref) => this.perpIndexPrice(marketEnv, ref),
    };
  }

  /**
   * Perp **index price** (index source). Two differences from last/mark,
   * neither optional:
   *
   * 1. **No fallback**. If unreadable, skip this round (the leg keeps
   *    monitoring); never pass off the mark/last price as it — index and last
   *    often differ by tens of points, and substituting could judge an order
   *    meant to trigger upward as downward. Same basis as the creating side's
   *    `refPriceOf` (api/lib/perp-plan.ts), which deliberately doesn't fall
   *    back either.
   * 2. **Freshness gated on the index's own timestamp**. OKX's index has its
   *    own channel (pushed only once a minute when unchanged); merged into
   *    one Ticker, the whole object stays "fresh" as long as tickers /
   *    mark-price keep pushing, while the index inside may not have moved for
   *    a minute — so the cache read is widened to `INDEX_MAX_AGE_MS`
   *    (otherwise the 30s default would judge a heartbeat-updated index too
   *    old and the leg would never trigger), then `indexTs` is checked
   *    separately (otherwise a stale index price would be used).
   */
  private perpIndexPrice(
    marketEnv: MarketEnv,
    ref: InstrumentRef,
  ): number | undefined {
    const ticker = this.bus.lastTicker(marketEnv, ref, INDEX_MAX_AGE_MS);
    const price = Number(ticker?.indexPrice);
    if (!(price > 0)) return undefined;
    // indexTs falls back to the frame time: for upstreams that carry the
    // index in the same frame (Bitget) they're equal anyway, and upstreams
    // without it (legacy / not yet integrated exchanges) at least have the
    // frame time to check, so it isn't trusted indefinitely
    const at = Number(ticker?.indexTs ?? ticker?.ts ?? 0);
    return isFresh(at, Date.now(), INDEX_MAX_AGE_MS) ? price : undefined;
  }

  /**
   * Current trigger source price (same source as the creating side's
   * reference price; reads price-bus's latest value)
   */
  private currentPrice(t: Tracked, account: AccountRow): number | undefined {
    const trigger = this.specTrigger(t);
    if (!trigger) return undefined;
    const row = t.row;
    const marketEnv = marketEnvFor(row.exchange, account.simulated);
    return marketProfileOf(row).currentPrice(
      this.feedPorts(),
      row,
      trigger,
      marketEnv,
    );
  }

  private evaluate(t: Tracked, account: AccountRow): void {
    if (this.stopping || t.executing || t.row.status !== 'active') return;
    // Audit E6/E8: no triggering during the post-reactivate cooldown
    // (prevents tight loops; see the same gate in fire)
    if (t.rearmUntil > Date.now()) return;
    const spec = t.row.spec;
    if (spec.kind === 'timed_close' || spec.kind === 'entry') {
      if (spec.kind === 'entry') this.evaluateFixed(t, account);
      return;
    }
    if (spec.trailing) {
      this.evaluateTrailing(t, account);
      return;
    }
    this.evaluateFixed(t, account);
  }

  private evaluateFixed(t: Tracked, account: AccountRow): void {
    const trigger = this.specTrigger(t);
    if (!trigger) return;
    const price = this.currentPrice(t, account);
    if (price === undefined) return;
    const spec = t.row.spec;
    // tp/sl: the user's price combined with the breakeven floor (#1487);
    // entry: its own trigger price (no breakeven)
    const line =
      spec.kind === 'tp' || spec.kind === 'sl'
        ? legEffectiveTriggerPrice(spec, t.state)
        : trigger.price;
    // No line = nothing to cross. This is how a dormant breakeven backstop
    // (#1488) stays silent until the ratchet arms it with a floor: it has no
    // spec.trigger.price by construction
    if (line === undefined) return;
    const level = Number(line);
    if (!(level > 0)) return;
    const hit =
      trigger.direction === 'risesTo' ? price >= level : price <= level;
    if (hit) this.fire(t, account, { triggerPrice: level, observed: price });
  }

  /**
   * Trailing TP/SL state machine: activate (price crosses the activation
   * price in the favorable direction) → track the extreme → trigger on a
   * callbackPct pullback from the extreme. Extreme updates are persisted with
   * throttling and resume from state after restart.
   */
  private evaluateTrailing(t: Tracked, account: AccountRow): void {
    const spec = t.row.spec;
    if (spec.kind !== 'tp' && spec.kind !== 'sl') return;
    const trailing = spec.trailing;
    const trigger = this.specTrigger(t);
    if (!trailing || !trigger) return;
    const price = this.currentPrice(t, account);
    if (price === undefined) return;
    const favorableUp = legFavorableUp(spec);
    // Audit E5: the breakeven floor written by the ratchet; evaluateTrailing
    // used to never read it, so logs and DB both showed "breakeven in
    // effect" while behavior didn't change at all. Read through the shared
    // reader (#1487: state.breakevenFloor)
    const floorRaw = legBreakevenFloor(t.state);
    // #225: the user's hard stop line and the breakeven floor combine into one
    // (the side that exits earlier), and both checks below, before and after
    // activation, use it — previously both read only the breakeven floor
    const breakevenFloor = trailingEffectiveFloor({
      favorableUp,
      ...(trailing.hardStopPrice !== undefined
        ? { hardStop: Number(trailing.hardStopPrice) }
        : {}),
      ...(floorRaw !== undefined ? { breakevenFloor: Number(floorRaw) } : {}),
    });

    if (!t.state.trailingActivated) {
      const activation = Number(legActivationPrice(spec));
      const activated = favorableUp ? price >= activation : price <= activation;
      if (!activated) {
        // Honor the floor even before activation (breakeven ratchet / user hard
        // stop line, #225): once the ratchet takes effect it's a promise of
        // "don't let this turn back into a loss"; the hard stop line is the
        // user explicitly saying "hold here until tracking starts" (audit
        // P-L4). Neither may wait for trailing activation to start protecting
        if (
          breakevenFloor !== undefined &&
          trailingHit(favorableUp, price, breakevenFloor)
        ) {
          this.fire(t, account, {
            triggerPrice: breakevenFloor,
            observed: price,
          });
        }
        return;
      }
      t.state.trailingActivated = true;
      t.state.trailingExtreme = String(price);
      void this.persistState(t, true);
      console.log(
        `[monitor] trailing activated id=${t.row.id} price=${price} activation=${legActivationPrice(spec)}`,
      );
      return;
    }

    const extreme = Number(t.state.trailingExtreme ?? price);
    if (favorableUp ? price > extreme : price < extreme) {
      t.state.trailingExtreme = String(price);
      void this.persistState(t, false);
    }
    const current = Number(t.state.trailingExtreme ?? extreme);
    // Audit E5: of the pullback trigger and the breakeven floor, take the side
    // "better for the position" (earlier exit)
    const level = trailingTriggerLevel({
      favorableUp,
      extreme: current,
      ...(trailing.callbackPct !== undefined
        ? { callbackPct: Number(trailing.callbackPct) }
        : {}),
      ...(trailing.callbackAbs !== undefined
        ? { callbackAbs: Number(trailing.callbackAbs) }
        : {}),
      ...(breakevenFloor !== undefined ? { breakevenFloor } : {}),
    });
    if (trailingHit(favorableUp, price, level)) {
      this.fire(t, account, { triggerPrice: level, observed: price });
    }
  }

  // ---------- Trigger and execution ----------

  /**
   * CAS to triggered (first come first served against a user cancel); on
   * success, proceed to execution
   */
  private fire(
    t: Tracked,
    account: AccountRow,
    ctx?: { triggerPrice: number; observed: number },
  ): void {
    if (t.executing || this.stopping) return;
    // Audit E6/E8: no triggering during the reactivate cooldown — the tight
    // "trigger → nothing to do → trigger again" loop is sealed here
    // (timed_close's scheduled trigger path passes through here too)
    if (t.rearmUntil > Date.now()) return;
    // Claim first, release if the CAS fails (prevents re-entry in event
    // storms)
    t.executing = true;
    const task = (async () => {
      const updated = await this.casUpdate(
        t,
        { status: 'triggered' },
        eq(conditionalOrders.status, 'active'),
      );
      if (!updated) {
        // Already canceled / finalized elsewhere / spec just changed (re-read
        // next round)
        t.executing = false;
        return;
      }
      t.row = { ...t.row, status: 'triggered' };
      if (ctx) t.triggerPrice = ctx.triggerPrice;
      console.log(
        `[audit] conditional triggered id=${t.row.id} kind=${t.row.kind}${roleTag(t.row)} symbol=${t.row.symbol}${ctx ? ` trigger=${ctx.triggerPrice} observed=${ctx.observed}` : ''}`,
      );
      // **No notification** here (it used to send "triggered, executing").
      // Execution may retry for over a minute or end up placing nothing, and
      // after that notice the user heard nothing further and had to check
      // the list themselves. Notifications now report results only: one on
      // successful placement (settle), one on failure (failOrRetry, with a
      // 30min suppression window). "Triggered but nothing to execute" —
      // already closed / zero source fills — sends nothing: nothing happened.
      await this.execute(t, account);
    })().catch((e) => {
      // Alert level (go-live audit #4): the whole trigger flow throwing = the
      // user's protection/order didn't land. Rows the CAS already moved to
      // triggered back off as an execution exception (see onExecuteThrew);
      // rows where the CAS itself threw are still active and will trigger
      // again on the next tick, so only alert
      if (t.row.status === 'triggered') {
        void this.onExecuteThrew(t, account, e, 'fire');
      } else {
        t.executing = false;
        console.error(
          `[ALERT][monitor] fire failed id=${t.row.id}: ${errMsg(e)}`,
        );
      }
    });
    this.trackInflight(task);
  }

  /**
   * Single exit for the execution chain **throwing** (as opposed to the
   * executor returning ok:false) (2026-09-25 review item 11). The three
   * catches used to only set `executing=false` + ALERT: the row stayed
   * triggered, poll's crash recovery branch restarted it every 3s with no
   * cooldown, no attempts counted, no backoff, no notification — after a
   * master key rotation, an account whose ciphertext couldn't be decrypted
   * (privateClientFor throws) became an endless loop logging an ALERT every
   * 3s, the panel forever "executing", the user none the wiser.
   *
   * Goes through failOrRetry: backoff per round; once exhausted, tp/sl
   * returns to active monitoring + notification, other kinds finalize as
   * before. `keepGeneration`: the throw may come **after** placement (the
   * follow-up stage), so the idempotency generation must not change, and the
   * rerun must reconcile by the same clientOrderId.
   *
   * **`executing` stays true during backoff** (batch-5 review item 3), same
   * as the regular failure path: the regular path never releases the claim
   * from failOrRetry through scheduleRetry, which is what keeps poll's crash
   * recovery branch (checking `!t.executing`) from restarting it every 3s.
   * This used to set false first and then schedule the retry, which made the
   * 5s/15s/60s backoff meaningless, and the timer firing would run
   * concurrently with poll's restart: one side's close_locked advances the
   * generation, the other side's ack_unknown switches clientOrderId next
   * round and no longer reconciles that unknown-outcome order — the shape of
   * a duplicate order. Only when failOrRetry itself throws (DB down, retry
   * not scheduled) is the claim released for the recovery branch to take
   * over.
   */
  private async onExecuteThrew(
    t: Tracked,
    account: AccountRow,
    e: unknown,
    where: string,
  ): Promise<void> {
    console.error(
      `[ALERT][monitor] ${where} execute threw id=${t.row.id}: ${errMsg(e)}`,
    );
    try {
      await this.failOrRetry(t, account, `execute_threw: ${errMsg(e)}`, {
        retriable: true,
        soft: false,
        keepGeneration: true,
      });
    } catch (e2) {
      t.executing = false;
      console.error(
        `[ALERT][monitor] failOrRetry threw after ${where} id=${t.row.id}: ${errMsg(e2)}`,
      );
    }
  }

  private launchExecution(t: Tracked, account: AccountRow): void {
    if (t.executing) return;
    t.executing = true;
    this.trackInflight(
      this.execute(t, account).catch((e) =>
        this.onExecuteThrew(t, account, e, 'launch'),
      ),
    );
  }

  private trackInflight(p: Promise<void>): void {
    this.inflight.add(p);
    void p.finally(() => this.inflight.delete(p));
  }

  /**
   * Conditional-order execution: this engine's most important "task", and
   * where the product's promise lies (price reached → order sent). Reported
   * discretely: one event each for success/failure with duration.
   */
  private async execute(t: Tracked, account: AccountRow): Promise<void> {
    // Triggers mostly come from market-data pushes (fire ← evaluate ← WS
    // tick), a path without poll's per-row context; settle / failOrRetry
    // reports need the account added here (#418)
    return inAccountContext(account, () => this.executeMeasured(t, account));
  }

  private async executeMeasured(
    t: Tracked,
    account: AccountRow,
  ): Promise<void> {
    return measureTask(
      'conditional_orders',
      'conditional_order_execute',
      () => this.executeInner(t, account),
      {
        discrete: true,
        // Only non-sensitive dimensions: which exchange, which kind of
        // conditional order. No symbol/qty/price
        props: () => ({
          exchange: account.exchange,
          spec_kind: t.row.spec.kind,
          attempt: t.state.attempts ?? 0,
        }),
      },
    );
  }

  private async executeInner(t: Tracked, account: AccountRow): Promise<void> {
    const row = t.row;
    const spec = row.spec;
    const attempt = t.state.attempts ?? 0;

    if (spec.kind === 'entry') {
      const outcome = await this.entryExecutor.executeEntry({
        row,
        account,
        order: spec.order,
        attempt,
      });
      await this.settle(t, account, outcome);
      return;
    }

    if (spec.kind === 'timed_close') {
      await this.executeTimedClose(t, account, attempt);
      return;
    }

    // tp / sl legs
    const trigger = spec.trigger;
    /**
     * Base price for limit execution: premium-axis sources (premium /
     * premium_last, both with premium-denominated trigger prices, hence the
     * **axis check** isPremiumAxisSource) = effective trigger price; perp rows
     * = this trigger's price (a trailing trigger line is only fixed at fire
     * time) / effective trigger price / fixed trigger price; when crash
     * recovery has lost the context, the executor falls back to the current
     * mark price.
     *
     * **Trailing legs must pass undefined when there's no trigger price for
     * this run** (audit M3): their `trigger.price` is the **activation
     * price**, not the pullback trigger line. The old fallback chain could
     * always get `trigger.price` (non-null), so the executor's "no base, use
     * current mark" branch was never reached — long activated at 100,
     * extreme 101, 5% callback (real trigger line 95.95); after engine
     * crashed and restarted in triggered state it used 100 as the base, the
     * sell order after the price concession still rested above market,
     * unfilled for 30 minutes → expired → rearm, with no protection in the
     * meantime.
     */
    const trailingLeg = 'trailing' in spec && spec.trailing !== undefined;
    // Premium axis uses the same basis as perps (review item 9): prefer
    // **this trigger's price** (for trailing legs, the real pullback trigger
    // line, not the activation price); trailing legs without trigger context
    // pass undefined so the executor uses the book. The premium axis used to
    // always take effectiveTriggerPrice ?? trigger.price, which for trailing
    // legs is the activation price, making the limit concession base wrong.
    // One branch for both: they used to be written out word for word twice
    const premiumBasePx = marketProfileOf(row).limitBaseFollowsTrigger(
      trigger?.source,
    )
      ? t.triggerPrice !== undefined
        ? decStr(t.triggerPrice)
        : trailingLeg
          ? undefined
          : legEffectiveTriggerPrice(spec, t.state)
      : undefined;
    const outcome = await this.executor.executeClose({
      row,
      account,
      ratioPct: Number(spec.ratioPct),
      execution: spec.execution,
      premiumBasePx,
      attempt,
      carried: t.state.carriedAttempt === attempt,
      reason: spec.kind,
    });
    // This leg's real fill qty (always 0 here for an accepted, zero-fill GTC
    // limit leg; see the comment below)
    const tpFilledBase =
      outcome.ok && outcome.placed ? Number(outcome.filledBase ?? 0) : 0;
    await this.settle(t, account, outcome, () => {
      /**
       * First TP **fill** settled → ratchet the group's SL to breakeven.
       *
       * Audit R4-6: the check is "this leg actually sold", not "the order was
       * accepted". The original ratcheted as soon as settle reached the
       * placed branch, but an `execution: 'limit'` TP leg rests a GTC limit
       * order — it returns on acceptance and may not have filled at all. The
       * SL got raised to breakeven early, a pullback swept it out, and the
       * user neither got the TP nor kept the position, kicked out early by
       * their own "breakeven", while the TP leg still showed as resting.
       *
       * Market/IOC legs already re-queried their terminal state in
       * executeClose, so `filledBase` is the real fill qty; for GTC limit legs
       * it's usually empty at this point, and breakevenSweep below catches up
       * after the real fill.
       */
      if (spec.kind === 'tp' && tpFilledBase > 0) {
        void this.applyBreakeven(row.groupId, row.id).catch((e) => {
          console.warn(`[monitor] breakeven apply failed: ${errMsg(e)}`);
        });
      }
    });
  }

  /**
   * Scheduled close: first cancel the owning order's unfilled remainder
   * (so it doesn't keep buying past the deadline), then close the filled
   * part of the position; if the owning order never triggered / has zero
   * fills, finalize directly.
   * The group's untriggered entry is canceled too (at the deadline the whole
   * group is void); this cancel **retries on failure** rather than
   * finalizing with "the entry is still alive" left behind.
   */
  private async executeTimedClose(
    t: Tracked,
    account: AccountRow,
    attempt: number,
  ): Promise<void> {
    const row = t.row;
    // The group's entry hasn't triggered → cancel it (CAS: only if
    // active/pending)
    if (row.groupId) {
      try {
        await db
          .update(conditionalOrders)
          .set({
            status: 'canceled',
            error: 'timed_close_reached',
            // **Another row** in the group (no in-memory revision to compare):
            // the status condition is enough; the revision increment makes a
            // concurrent amend miss
            revision: sql`${conditionalOrders.revision} + 1`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(conditionalOrders.groupId, row.groupId),
              eq(conditionalOrders.kind, 'entry'),
              inArray(conditionalOrders.status, ['pending', 'active']),
            ),
          );
      } catch (e) {
        // This write **must not be swallowed** (the original had
        // `.catch(() => {})`): proceeding after a failure, this row would find
        // no sourceOrderId and finalize as done via `entry_never_fired`, while
        // the group's entry stayed active — the user's "void the plan order at
        // the deadline" silently fails, and the plan order keeps waiting to
        // trigger until contract expiry. Same basis as
        // executor.linkEntryGroup's sourceOrderId write-back (explicitly not
        // swallowed there either): hand it to the recoverable retry.
        // No exchange write has happened yet and no clientOrderId has been
        // consumed, so the generation isn't incremented (keepGeneration) — the
        // retry reruns this method, not a resend of some order.
        console.warn(
          `[monitor] timed_close cancel entry failed id=${row.id} group=${row.groupId}: ${errMsg(e)}`,
        );
        await this.failOrRetry(t, account, 'entry_cancel_failed', {
          retriable: true,
          soft: false,
          keepGeneration: true,
        });
        return;
      }

      // —— Audit E7: race between entry and timed_close ——
      // When the entry is already triggered (order placement in flight) but
      // afterEntryPlaced hasn't written back sourceOrderId, finalizing
      // directly via entry_never_fired = the buy order went out while the
      // user's scheduled close vanished. Back off and wait; don't finalize.
      const entries = await db.query.conditionalOrders.findMany({
        where: and(
          eq(conditionalOrders.groupId, row.groupId),
          eq(conditionalOrders.kind, 'entry'),
        ),
        columns: { id: true, status: true },
      });
      if (entries.some((e) => e.status === 'triggered')) {
        t.entryWaits += 1;
        if (t.entryWaits > ENTRY_WAIT_MAX) {
          // Bounded fallback: waited too long (the entry side is itself
          // retrying/stuck) → terminal alert; don't wait forever
          console.error(
            `[ALERT][monitor] timed_close gave up waiting entry id=${row.id} group=${row.groupId} waits=${t.entryWaits}`,
          );
          await this.settle(t, account, {
            ok: false,
            retriable: false,
            error: 'entry_in_flight_timeout',
          });
          return;
        }
        console.warn(
          `[monitor] timed_close waits entry in flight id=${row.id} group=${row.groupId} wait=${t.entryWaits}/${ENTRY_WAIT_MAX}`,
        );
        // Doesn't consume attempts (reserved for real execution failures);
        // wait on a separate fixed interval
        this.scheduleRetry(t, account, ENTRY_WAIT_MS);
        return;
      }
    }
    // Audit E7: query the DB for sourceOrderId now — the in-memory row may
    // predate the entry's write-back
    const linked = await db.query.conditionalOrders.findFirst({
      where: eq(conditionalOrders.id, row.id),
      columns: { sourceOrderId: true },
    });
    const sourceOrderId = linked?.sourceOrderId ?? row.sourceOrderId;
    if (sourceOrderId !== row.sourceOrderId) {
      t.row = { ...t.row, sourceOrderId };
    }
    if (!sourceOrderId) {
      await this.settle(t, account, {
        ok: true,
        placed: false,
        reason: 'entry_never_fired',
      });
      return;
    }
    const src = await db.query.orders.findFirst({
      where: eq(orders.id, sourceOrderId),
    });
    if (!src) {
      await this.settle(t, account, {
        ok: true,
        placed: false,
        reason: 'source_missing',
      });
      return;
    }
    // Cancel the unfilled remainder first (only if in flight; gone = already
    // filled/canceled, finalized by reconciliation)
    if (
      src.status === 'pending' ||
      src.status === 'open' ||
      src.status === 'partiallyFilled'
    ) {
      /**
       * In-flight source orders with no local order id are canceled by
       * clientOrderId (#539). The whole check used to be
       * `src.exchangeOrderId && …`: without an order id it skipped the cancel
       * and read the local fill qty (usually 0) to finalize `nothing_filled`:
       * if that buy order was still resting it kept filling past the deadline
       * (the shape audit R4-5 guards against, through another door); if it had
       * filled, nobody closed the bought position (#520's shape). Normally
       * api's reconciliation backfills the order id by clientOrderId within
       * 60s; getting here means reconciliation didn't run — exactly when
       * engine is the fallback.
       */
      const canceled = src.exchangeOrderId
        ? await this.executor.cancelLocalOrder(account, src, 'canceled')
        : await this.executor.cancelLocalOrderByClientId(
            account,
            src,
            'canceled',
          );
      /**
       * Audit R4-5: a failed cancel **must not proceed** (the original didn't
       * even look at the return value).
       *
       * Scheduled close means "at the deadline: first stop buying, then close
       * what was bought". A failed cancel means that buy order is **still
       * alive on the exchange**, while this method would go on to close by
       * "current fill qty" and finalize the row — afterwards the remaining buy
       * qty keeps filling, the user ends up with a position out of nowhere
       * that the scheduled close already declared done, and no task will ever
       * come back for it.
       *
       * 'gone' (already filled/canceled) isn't a failure: the order has no
       * unfilled remainder left, so proceeding to close is right — provided
       * the fill qty has been read back and persisted; see the next block for
       * when it hasn't. Same basis as canceling the group's entry above: no
       * **placement** write to the exchange has happened yet and no
       * clientOrderId has been consumed, hence keepGeneration (the retry
       * reruns this method).
       */
      if (canceled === 'failed') {
        console.warn(
          `[monitor] timed_close source cancel failed id=${row.id} order=${src.id}`,
        );
        await this.failOrRetry(t, account, 'source_cancel_failed', {
          retriable: true,
          soft: false,
          keepGeneration: true,
        });
        return;
      }
      /**
       * Unverified fill qty ('canceled_unverified' / 'gone_unverified')
       * likewise **must not proceed**: the "is there a position to close"
       * check below reads the local `filledQuantity`, which at this point is
       * the pre-cancel value (a partial fill in the last minute very likely
       * hasn't been written by reconciliation yet). Judging `nothing_filled`
       * from it and finalizing done means the 30% already bought is never
       * closed — timed_close is terminal, and no path comes back to fix it.
       * Same basis as #438's sourceUnfilledAction: **unreadable ≠ unfilled**.
       * Backing off and retrying is safe: the local row is still in flight,
       * rerunning this method cancels again, the exchange returns OrderGone →
       * cancelLocalOrder takes the read-back-and-write path, returns 'gone'
       * once the fill qty lands, and then closes by the real fill qty (same if
       * reconciliation finalized it first: a terminal row isn't canceled
       * again, and the fill qty written by reconciliation is read directly).
       *
       * The check is an **allowlist** (only 'canceled' / 'gone' proceed): #510
       * added a denylist like "!== 'canceled_unverified'", so the OrderGone
       * path's own read-back failure, mixed into 'gone', slipped through
       * (#520). If another state is added later, the default is likewise to
       * stop and retry, not to read a possibly stale fill qty.
       */
      if (canceled !== 'canceled' && canceled !== 'gone') {
        console.warn(
          `[monitor] timed_close source fill unverified id=${row.id} order=${src.id} cancel=${canceled}`,
        );
        /**
         * The two "unverified" states are two different sentences to the user
         * (#547 item 1): `canceled_unverified` is **what we canceled**, so
         * saying "已撤销" (canceled) is true; `gone_unverified` is the exchange
         * saying the order is gone (filled long ago / canceled elsewhere), and
         * #520's typical case is exactly a fully filled source order whose
         * read-back failed — sharing the "开仓委托已撤销" (Entry order
         * canceled) line makes users read "nothing was bought". Only the
         * second line's "请手动检查持仓" (please check your position
         * manually) is the fallback.
         */
        const code =
          canceled === 'gone_unverified'
            ? 'source_gone_unverified'
            : 'source_fill_unverified';
        await this.failOrRetry(t, account, code, {
          retriable: true,
          soft: false,
          keepGeneration: true,
        });
        return;
      }
    }
    const refreshed = await db.query.orders.findFirst({
      where: eq(orders.id, sourceOrderId),
      columns: { filledQuantity: true },
    });
    if (!(Number(refreshed?.filledQuantity ?? 0) > 0)) {
      await this.settle(t, account, {
        ok: true,
        placed: false,
        reason: 'nothing_filled',
      });
      return;
    }
    const outcome = await this.executor.executeClose({
      // Audit E7: use the row backfilled by the fresh query (sourceOrderId
      // may have just been filled in)
      row: t.row,
      account,
      ratioPct: 100,
      execution: { type: 'market' },
      attempt,
      reason: 'timed_close',
    });
    await this.settle(t, account, outcome);
  }

  /**
   * Execution result → state machine transition (done / canceled / retry /
   * failed)
   */
  private async settle(
    t: Tracked,
    account: AccountRow,
    outcome: ExecOutcome,
    onDone?: () => void,
  ): Promise<void> {
    const row = t.row;
    if (outcome.ok && outcome.placed) {
      // The order really was placed on the user's behalf — that's "execution
      // succeeded", so the notification goes here (not at trigger time). Both
      // branches (keep monitoring / finalize done) count as a real execution,
      // each with its own order id in the dedupe key, so when whole-leg
      // protection executes several times the user hears about each one, and
      // replays don't duplicate.
      this.notifyExecuted(
        t,
        account,
        outcome.localOrderId,
        outcome.filledBase,
        undefined,
        // The two halves of close PnL: the position avg price read before
        // closing + this avg fill price (see ExecOutcome)
        outcome,
      );
      // Audit E6: the target qty is "source fill qty at trigger time × ratio".
      // If a whole-leg (ratio 100%) protective leg went done while the source
      // order was still in flight, positions from later fills would have no
      // protection at all. So reactivate and keep monitoring instead; done
      // only once the source order is terminal.
      if (await this.sourceStillOpen(t)) {
        const kept = await this.reactivate(t, account, 'source_still_open', {
          triggeredOrderId: outcome.localOrderId,
        });
        console.log(
          `[audit] conditional executed, keep monitoring id=${row.id} kind=${row.kind}${roleTag(row)} order=${outcome.localOrderId} kept=${kept}`,
        );
        onDone?.();
        return;
      }
      const wrote = await this.casUpdate(t, {
        status: 'done',
        triggeredOrderId: outcome.localOrderId,
        state: t.state,
      });
      // OCO reaping: once a whole-leg (ratio 100%) tp/sl has executed, the
      // group's other legs are pointless — if staged TP tiers were left after
      // the SL closed the whole position, each would idle through no_position
      // to position_gone when its price came, and the user's panel would keep
      // showing "监控中" (Monitoring) all along.
      // The check is shouldReapOcoSiblings: besides ratio-100 it requires
      // closeComplete===true — accepted ≠ filled; canceling siblings on a
      // zero-fill GTC limit whole leg would cancel an SL that hasn't
      // triggered.
      // No reaping until fully filled is confirmed: if the GTC fills later
      // and the position is gone, siblings finalize themselves on trigger via
      // the existing no_position → position_gone path (slow, but never
      // wrongly cancels live protection).
      // Options are reaped too (audit H7, option side): "finalize naturally
      // via expiresAt" means a leg with nothing left to protect stays on the
      // panel until contract expiry — a false protection signal.
      if (shouldReapOcoSiblings(row, outcome)) {
        void this.reapOcoSiblings(row).catch((e) => {
          console.warn(
            `[monitor] oco sibling reap failed group=${row.groupId}: ${errMsg(e)}`,
          );
        });
      } else if (shouldCheckStagedTpSpent(row, outcome)) {
        // Staged TP: a single tier has ratio < 100 and can't reach the
        // whole-leg check above (audit H7). After the last tier settles,
        // reapStagedTpSiblings re-checks "did the group's TPs really close the
        // whole base"
        void this.reapStagedTpSiblings(row).catch((e) => {
          console.warn(
            `[monitor] staged tp reap failed group=${row.groupId}: ${errMsg(e)}`,
          );
        });
      }
      if (!wrote) {
        // Go-live audit #5: the row was finalized elsewhere (e.g. an
        // account_inactive cancel concurrent with this execution) — don't
        // overwrite that conclusion, but the order **really was placed**, so
        // the order id must be recorded (the child row's conditionalOrderId
        // link remains, so it's traceable)
        console.error(
          `[ALERT][monitor] done writeback lost (row moved) id=${row.id} kind=${row.kind} order=${outcome.localOrderId}`,
        );
      }
      this.cleanupLocal(row.id);
      console.log(
        `[audit] conditional done id=${row.id} kind=${row.kind}${roleTag(row)} order=${outcome.localOrderId}`,
      );
      onDone?.();
      return;
    }
    if (outcome.ok) {
      // 3B: the executor's re-check inside the close lock found the leg is no
      // longer the one it read (user unset / rebind / changed by
      // propagation). **Don't write a terminal state** — the real state in
      // the DB was decided by whoever changed it; just release the local
      // claim and let the next poll re-read and judge. Writing canceled would
      // wrongly finalize a leg that was just amended and is still in effect.
      if (outcome.reason === 'leg_abandoned') {
        t.executing = false;
        this.cleanupLocal(row.id);
        console.log(
          `[monitor] conditional leg abandoned (re-read next poll) id=${row.id} kind=${row.kind}`,
        );
        return;
      }
      // Audit E8: no_position / nothing_closable may just be a momentarily
      // empty position query on the exchange or closable qty held by
      // in-flight orders; making them terminal would silently drop the
      // protective leg → downgrade to a soft failure and retry
      //
      // Soft failures **don't change generation** (#530): by definition the
      // executor placed nothing and consumed no clientOrderId, so a new
      // generation brings no benefit, only cost — if the previous round was
      // ack_unknown, that unknown-outcome order is only recognized by its
      // original clientOrderId, and after a generation change the executor
      // would never look it up again (close_locked happens before taking the
      // lock, so it can slip in between ack_unknown and the next
      // reconciliation). On a same-generation retry the executor reconciles
      // this order inside the lock first (recoverAttempt), then computes
      // reservations.
      if (SOFT_RETRY_REASONS.has(outcome.reason)) {
        await this.failOrRetry(t, account, outcome.reason, {
          retriable: true,
          soft: true,
          keepGeneration: true,
        });
        return;
      }
      // Nothing to execute: already closed finalizes as done, the rest (no
      // position / zero source fills) as canceled
      const asDone =
        outcome.reason === 'already_done' ||
        outcome.reason === 'entry_never_fired' ||
        outcome.reason === 'nothing_filled';
      // Audit E6: already_done while the source is in flight only means "the
      // current batch of fills is closed", not the end of this leg — likewise
      // keep monitoring and close the remaining fills as they come
      if (
        outcome.reason === 'already_done' &&
        (await this.sourceStillOpen(t))
      ) {
        await this.reactivate(t, account, 'awaiting_more_fill');
        return;
      }
      await this.finalize(row.id, asDone ? 'done' : 'canceled', outcome.reason);
      if (asDone) onDone?.();
      return;
    }

    await this.failOrRetry(t, account, outcome.error, {
      retriable: outcome.retriable,
      soft: false,
      // Unknown outcome / accepted but follow-up failed: the retry must reuse
      // the same clientOrderId generation; resending under a new generation =
      // duplicate open (see ExecOutcome.keepGeneration)
      ...(outcome.keepGeneration ? { keepGeneration: true as const } : {}),
      ...(outcome.placedLocalOrderId
        ? { placedLocalOrderId: outcome.placedLocalOrderId }
        : {}),
    });
  }

  /**
   * Audit E6: should this conditional order keep monitoring after execution
   * — a whole-leg (ratioPct 100%) tp/sl, whose owning opening order is still
   * in flight (will keep filling), on an unexpired contract.
   * Staged tier legs (ratio < 100) are only responsible for their own tier
   * and are excluded.
   */
  private async sourceStillOpen(t: Tracked): Promise<boolean> {
    const row = t.row;
    if (row.kind !== 'tp' && row.kind !== 'sl') return false;
    const spec = row.spec;
    if (spec.kind !== 'tp' && spec.kind !== 'sl') return false;
    if (Number(spec.ratioPct) !== 100) return false;
    if (!row.sourceOrderId) return false;
    // Expiry fallback: no extension after contract expiry (poll finalizes it
    // as expired)
    if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) return false;
    const src = await db.query.orders.findFirst({
      where: eq(orders.id, row.sourceOrderId),
      columns: { status: true },
    });
    if (!src) return false;
    return (OPEN_STATUSES as readonly string[]).includes(src.status);
  }

  /**
   * "Executed" notification. `void`, not awaited: a slow or broken
   * notification path must never hold up the finalization DB write.
   *
   * The env uses the account's **current value**, not the copy frozen on the
   * order: conditional orders trigger live against the current binding
   * (order/fill events are the opposite, see NotificationAccount.simulated).
   */
  private notifyExecuted(
    t: Tracked,
    account: AccountRow,
    localOrderId: string,
    filledBase?: string,
    postWorkFailed?: boolean,
    /**
     * Basis for close PnL (carried out of the execution result, see
     * ExecOutcome). Absent on two paths, both genuinely uncomputable: the
     * follow-up-failed path (order on the exchange, no local avg fill price),
     * and a limit leg accepted but unfilled (no fill price, no PnL).
     */
    basis?: {
      avgFillPrice?: string | undefined;
      entryPrice?: string | undefined;
      positionSide?: 'long' | 'short' | undefined;
      leverage?: number | undefined;
    },
  ): void {
    void notifyConditionalExecuted({
      userId: t.row.userId,
      exchangeAccountId: t.row.exchangeAccountId,
      conditionalId: t.row.id,
      revision: t.row.revision,
      kind: notifyKindOf(t.row),
      symbol: t.row.symbol,
      marketType: t.row.marketType,
      localOrderId,
      ...(t.triggerPrice !== undefined ? { triggerPrice: t.triggerPrice } : {}),
      ...(filledBase !== undefined ? { filledBase } : {}),
      ...(postWorkFailed ? { postWorkFailed: true } : {}),
      ...(basis?.avgFillPrice ? { avgFillPrice: basis.avgFillPrice } : {}),
      ...(basis?.entryPrice ? { entryPrice: basis.entryPrice } : {}),
      ...(basis?.positionSide ? { positionSide: basis.positionSide } : {}),
      ...(basis?.leverage !== undefined ? { leverage: basis.leverage } : {}),
      // Threading: options join the instrument's thread, perps the thread of
      // this opening fill (Telegram)
      ...(legThreadKey(t.row) ? { threadKey: legThreadKey(t.row) } : {}),
      account: {
        exchange: account.exchange,
        apiKeyMasked: account.apiKeyMasked,
        simulated: account.simulated,
      },
    });
  }

  /**
   * "Execution failed" notification. **Sent only when this leg is truly
   * beyond saving this round** — not for backoff retries along the way (they
   * usually self-heal within seconds; notifying each is crying wolf). At most
   * one per conditional order per 30 minutes; the suppression window is
   * judged on the notify-events side from the `notifications` table (an
   * engine restart doesn't reset it).
   */
  private notifyFailed(
    t: Tracked,
    account: AccountRow,
    reason: string,
    keepMonitoring: boolean,
  ): void {
    /**
     * Same leg, same reason, still monitoring — push only the first (audit
     * H7).
     *
     * An option leg's `no_position` soft failure **always returns to active**
     * (expiresAt is the final fallback, and option position queries have a
     * known quirk of momentarily returning empty; see the block in
     * failOrRetry). After the user closes an option position by hand, that
     * platform leg lives on until expiry, pushing an "execution failed" each
     * time a round's retries are exhausted, with backoff capped at 15
     * minutes → a leg with nothing left to protect can push for days.
     * The first one is informative ("your protection didn't land"), every
     * later one is noise, and the real cost of notification floods is users
     * starting to ignore the channel — including the ones that really
     * matter.
     *
     * Dedupe only when keepMonitoring: the terminal finalization notice
     * (keepMonitoring=false) means something different and must always be
     * delivered. A changed reason is pushed again too — that's new
     * information.
     */
    if (keepMonitoring) {
      // Dedupe by **code**, not raw text: reason can be a string that differs
      // every time, like `ack_unknown: <upstream error>` or
      // `ioc_partial:0.3/1`; keying by raw text means no dedupe at all
      const key = `${t.row.id}:${failureCode(reason)}`;
      if (this.notifiedSoftFailures.has(key)) return;
      this.notifiedSoftFailures.add(key);
    }
    void notifyConditionalFailed({
      userId: t.row.userId,
      conditionalId: t.row.id,
      revision: t.row.revision,
      kind: notifyKindOf(t.row),
      symbol: t.row.symbol,
      marketType: t.row.marketType,
      reason,
      keepMonitoring,
      ...(t.triggerPrice !== undefined ? { triggerPrice: t.triggerPrice } : {}),
      ...(legThreadKey(t.row) ? { threadKey: legThreadKey(t.row) } : {}),
      account: {
        exchange: account.exchange,
        apiKeyMasked: account.apiKeyMasked,
        simulated: account.simulated,
      },
    });
  }

  /**
   * "Voided on expiry" notification (whether to send and which price, see
   * expiryNotice)
   */
  private notifyExpired(row: ConditionalRow, account: AccountRow): void {
    const notice = expiryNotice(row);
    if (!notice) return;
    const price = notice.triggerPrice;
    void notifyConditionalExpired({
      userId: row.userId,
      conditionalId: row.id,
      kind: row.kind,
      symbol: row.symbol,
      marketType: row.marketType,
      ...(price !== undefined ? { triggerPrice: price } : {}),
      ...(legThreadKey(row) ? { threadKey: legThreadKey(row) } : {}),
      account: {
        exchange: account.exchange,
        apiKeyMasked: account.apiKeyMasked,
        simulated: account.simulated,
      },
    });
  }

  /**
   * Execution failed → retry / terminal finalization / soft failure back to
   * monitoring
   */
  private async failOrRetry(
    t: Tracked,
    account: AccountRow,
    error: string,
    opts: {
      retriable: boolean;
      soft: boolean;
      /**
       * Don't increment the generation: the next round must reconcile with
       * **the same** clientOrderId, not resend a new order
       */
      keepGeneration?: true;
      /**
       * The order was accepted by the exchange: when retries are exhausted,
       * finalize as done + ALERT, never write failed
       */
      placedLocalOrderId?: string;
    },
  ): Promise<void> {
    const row = t.row;
    // state.attempts = clientOrderId generation number (monotonic, never
    // going back across reactivate; crash recovery relies on it to reuse the
    // same idempotency key); cycleAttempts = failures this round, only for the
    // retry budget and backoff
    const attempts = opts.keepGeneration
      ? (t.state.attempts ?? 0)
      : (t.state.attempts ?? 0) + 1;
    t.state.attempts = attempts;
    t.cycleAttempts += 1;
    const cycle = t.cycleAttempts;
    t.state.lastError = error;
    if (!opts.retriable || cycle >= MAX_ATTEMPTS) {
      /**
       * The order **really is on the exchange** (the follow-up-failed path):
       * never write failed. The order really went out; declaring it dead
       * would make this position invisible locally from then on, while it
       * keeps filling. Finalize as done and backfill triggeredOrderId; the
       * missing protective legs are accounted for by orders.tpsl's
       * `platform_create_failed` and this ALERT.
       */
      if (opts.placedLocalOrderId) {
        await this.casUpdate(t, {
          status: 'done',
          triggeredOrderId: opts.placedLocalOrderId,
          error,
          state: t.state,
        });
        // The order really is on the exchange → "executed" to the user, but
        // the missing protective legs must be stated clearly
        this.notifyExecuted(
          t,
          account,
          opts.placedLocalOrderId,
          undefined,
          true,
        );
        this.cleanupLocal(row.id);
        console.error(
          `[ALERT][monitor] entry placed but post-work exhausted id=${row.id} order=${opts.placedLocalOrderId} attempts=${cycle} error=${error}`,
        );
        return;
      }
      // Audit E8: exhausting soft-failure retries **doesn't write failed**
      // (that would make the protective leg vanish for good); return to
      // active monitoring and alert instead. Round 7 extension: the same
      // applies when **hard-retriable** failures (ack_unknown, position query
      // timeout, no_liquidity) are exhausted — two or three minutes of
      // sustained REST jitter happen precisely when the market is wild and
      // the SL matters most, and declaring an sl leg dead then means the
      // user's stop-loss is gone for good.
      // When unknown outcomes (keepGeneration) are exhausted, reactivate
      // **doesn't change generation** (#530): the next trigger first
      // reconciles that order by its original clientOrderId, rather than
      // relying on the in-lock position clamp + cancelSellConflicts to cover
      // for it — those two only prevent overselling, not "this leg's own
      // in-flight row holds the closable qty while nobody ever re-checks it".
      // The failed terminal state is reserved for real rejections with
      // retriable:false (parameter/permission class; retrying won't change
      // anything).
      // Kinds other than tp/sl (timed_close) have no "keep monitoring"
      // semantics (the scheduled time has passed) and finalize as before,
      // just with an added alert.
      // A perp no_position soft failure with retries exhausted = several
      // consecutive rounds of live position queries found no position on
      // this side (getPositions is a live exchange read, not a snapshot).
      // Perps have no contract-expiry final fallback, so returning to active
      // would keep a leg with no position to protect monitoring **forever**;
      // finalize as position_gone + notify, matching the exchange-native
      // reduceOnly plan order semantics of "void if no position at trigger".
      // Options still return to active (the expiresAt fallback exists, and
      // option position queries have a known quirk of momentarily returning
      // empty).
      if (
        marketProfileOf(row).noPositionExhausted === 'finalize' &&
        opts.soft &&
        error === 'no_position' &&
        (row.kind === 'tp' || row.kind === 'sl')
      ) {
        this.notifyFailed(t, account, 'position_gone', false);
        await this.finalize(row.id, 'canceled', 'position_gone');
        return;
      }
      if (
        (opts.soft || opts.retriable) &&
        (row.kind === 'tp' || row.kind === 'sl')
      ) {
        console.error(
          `[ALERT][monitor] conditional ${opts.soft ? 'soft-fail' : 'retry-exhausted'}, keep monitoring id=${row.id} kind=${row.kind} symbol=${row.symbol} attempts=${cycle} gen=${attempts} reason=${error}`,
        );
        // The leg is still alive, but this round's protection didn't land:
        // the user needs to know, and to know the system is still guarding
        this.notifyFailed(t, account, error, true);
        // The generation follows this failure (#530): a keepGeneration failure
        // means this generation may have an unknown-outcome child order;
        // changing generation on return to active would mean the next trigger
        // never re-checks it — the same broken chain as changing generation
        // during backoff, just one round later.
        // Also record "this generation is carried to the next trigger" (#547
        // item 5): that order used this trigger's base, so after the next
        // trigger claims it back it must be compared against that target qty,
        // not finalized as fully filled by its own qty
        if (opts.keepGeneration) t.state.carriedAttempt = attempts;
        await this.reactivate(
          t,
          account,
          error,
          opts.keepGeneration ? { keepGeneration: true } : undefined,
        );
        return;
      }
      if (opts.soft) {
        console.error(
          `[ALERT][monitor] conditional soft-fail exhausted id=${row.id} kind=${row.kind} symbol=${row.symbol} attempts=${cycle} gen=${attempts} reason=${error}`,
        );
        this.notifyFailed(t, account, error, false);
        await this.finalize(row.id, 'canceled', error);
        return;
      }
      await this.casUpdate(t, { status: 'failed', error, state: t.state });
      this.notifyFailed(t, account, error, false);
      this.cleanupLocal(row.id);
      // Alert-level log: a failed conditional order execution means the
      // user's protection/order didn't land
      console.error(
        `[ALERT][monitor] conditional FAILED id=${row.id} kind=${row.kind} symbol=${row.symbol} attempts=${cycle} gen=${attempts} error=${error}`,
      );
      return;
    }
    await this.persistState(t, true);
    const backoff =
      RETRY_BACKOFF_MS[Math.min(cycle - 1, RETRY_BACKOFF_MS.length - 1)] ??
      60_000;
    const delay = Math.round(backoff * (0.8 + Math.random() * 0.4));
    console.warn(
      `[monitor] conditional retry id=${row.id} attempt=${cycle} gen=${attempts} in=${delay}ms error=${error}`,
    );
    this.scheduleRetry(t, account, delay);
  }

  /**
   * Reschedule one execution (no state change; the row stays triggered)
   */
  private scheduleRetry(t: Tracked, account: AccountRow, delay: number): void {
    if (t.retryTimer) clearTimeout(t.retryTimer);
    t.retryTimer = setTimeout(() => {
      t.retryTimer = undefined;
      if (this.stopping) return;
      this.trackInflight(
        this.execute(t, account).catch((e) =>
          this.onExecuteThrew(t, account, e, 'retry'),
        ),
      );
    }, delay);
  }

  /**
   * Audit E1/E6/E8: the triggered → active fallback transition (the state
   * machine used to lack this edge).
   * CAS (effective only if still triggered; never overwrites a canceled the
   * user wrote at the same moment); on success, sync the in-memory row,
   * reset attempts, set the re-trigger cooldown; **doesn't call
   * cleanupLocal** — market-data subscriptions must stay to keep monitoring
   * (subscribeFeeds is idempotent via `if (t.unsubs.length) return`).
   * Endless-loop guards: ① every fallback increases the cooldown
   * (rearmDelayMs, capped at 15 minutes); ② fall back only while the source
   * is in flight / on soft failure; a terminal source means done; ③ at the
   * contract's expiresAt, poll unconditionally finalizes as expired (the
   * final fallback).
   */
  private async reactivate(
    t: Tracked,
    account: AccountRow,
    reason: string,
    extra?: {
      triggeredOrderId?: string;
      /**
       * Don't increment the generation (#530): this generation's child order
       * has an unknown outcome (came back from failOrRetry exhausted with
       * keepGeneration), and the next trigger must first reconcile by the
       * original clientOrderId. If this generation actually has no child
       * order, keeping the generation is harmless — that id was never used.
       */
      keepGeneration?: true;
    },
  ): Promise<boolean> {
    t.rearms += 1;
    t.cycleAttempts = 0; // reset the retry budget
    // clientOrderId generation +1: the next close round must use a new
    // idempotency key, or the executor's "this clientOrderId already exists"
    // branch treats it as the same order and new fill qty never gets an
    // order. This reasoning only holds when "this generation's order has
    // settled" (keep monitoring after a successful execution); with an
    // unknown outcome it's the reverse — changing generation means giving up
    // the re-check, see keepGeneration
    if (!extra?.keepGeneration) t.state.attempts = (t.state.attempts ?? 0) + 1;
    t.entryWaits = 0;
    // The trigger context belongs to the round that just ended: if kept and
    // the next trigger takes a path without ctx (e.g. crash recovery), the
    // notification body would report the previous round's trigger price as
    // this round's
    t.triggerPrice = undefined;
    const updated = await this.casUpdate(
      t,
      {
        status: 'active',
        error: reason,
        state: t.state,
        ...(extra?.triggeredOrderId
          ? { triggeredOrderId: extra.triggeredOrderId }
          : {}),
      },
      eq(conditionalOrders.status, 'triggered'),
    );
    if (!updated) {
      // Already canceled by the user / finalized elsewhere: abandon the
      // fallback and clean up locally
      t.executing = false;
      this.cleanupLocal(t.row.id);
      return false;
    }
    // The in-memory row must be synced: evaluate's guard reads t.row.status
    t.row = { ...t.row, status: 'active', error: reason };
    t.executing = false;
    // Rows on the crash recovery path (tracked starting in triggered state)
    // never subscribed to market data: without subscribing now, the
    // lastTicker cache that currentPrice reads stays empty forever, and after
    // returning to active the leg responds to no price, silently dead until
    // expiry. subscribeFeeds is idempotent (returns if unsubs is non-empty),
    // so calling it on the normal fallback path (subscriptions still there)
    // has no side effects.
    // account is passed through by the caller, **not looked up in
    // this.accounts**: that map is clear()ed every poll round and refilled
    // from rows on **the current page** only (see poll's paging comment), so
    // with more active rows than a page the lookup here very likely misses;
    // a miss silently skips the subscription — exactly the fault this block
    // claims to fix. All three call sites (two in settle / failOrRetry)
    // already hold this row's active account; the status guard stays (the
    // account may have been unbound since that page was read; the next poll
    // finalizes the row).
    if (account.status === 'active') this.subscribeFeeds(t, account);
    const cooldown = rearmDelayMs(t.rearms);
    t.rearmUntil = Date.now() + cooldown;
    console.warn(
      `[monitor] conditional rearmed id=${t.row.id} kind=${t.row.kind} reason=${reason} rearms=${t.rearms} cooldownMs=${cooldown}`,
    );
    return true;
  }

  /**
   * perp OCO group finalization: once a whole leg (ratio 100%) has executed,
   * cancel the group's sibling legs still monitoring.
   * SL triggers and closes the whole position → staged TP tiers are void;
   * a whole-leg TP executes → likewise for the SL.
   * Status condition + revision increment (same basis as finalize): never
   * overwrite a terminal state, and make a concurrent amend's CAS miss.
   * Siblings mid-trigger (triggered) are left alone — their executor queries
   * the position live inside the lock and finalizes via no_position →
   * position_gone if it's gone.
   */
  private async reapOcoSiblings(
    row: ConditionalRow,
    opts?: {
      /**
       * Include this row too (the staged TP polling re-check starts from **the
       * SL leg itself**, see recheckStagedTpReap): on that path the "sibling"
       * is itself. The execution path (settle) excludes this row by default —
       * settle is writing it done and it must not be pre-empted as canceled
       * here.
       */
      includeSelf?: boolean;
    },
  ): Promise<void> {
    if (!row.groupId) return;
    const reaped = await db
      .update(conditionalOrders)
      .set({
        status: 'canceled',
        error: 'oco_sibling_done',
        revision: sql`${conditionalOrders.revision} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(conditionalOrders.groupId, row.groupId),
          inArray(conditionalOrders.kind, ['tp', 'sl']),
          inArray(conditionalOrders.status, ['pending', 'active']),
          ...(opts?.includeSelf
            ? []
            : [sql`${conditionalOrders.id} <> ${row.id}`]),
        ),
      )
      .returning({ id: conditionalOrders.id, kind: conditionalOrders.kind });
    for (const r of reaped) {
      this.cleanupLocal(r.id);
      console.log(
        `[audit] oco sibling reaped id=${r.id} kind=${r.kind} by=${row.id} group=${row.groupId}`,
      );
    }
  }

  /**
   * Reap the remaining legs once the group is closed out (audit H7; judged
   * across **the whole group** since #695).
   *
   * Check: the **real cumulative fill qty** of child orders placed for the
   * group's tp/sl legs ≥ the base (spec.baseQty). Not by summing ratioPct: if
   * the user canceled a tier, or a GTC limit tier went done on acceptance
   * with zero fills, the sum would say "100% closed" while the position is
   * still there — reaping on that would cancel the SL on a still-exposed
   * position, the very opposite of what reaping should prevent.
   *
   * There used to be an extra "no live TP tiers left in the group" check,
   * counting only TP legs' fills. With same-side totals ≤ 100 the two forms
   * are equivalent (each tier closes only its own share, so when the base is
   * fully closed they've all settled); after #695 allowed totals > 100 they
   * aren't: with "70% + 70% + 70%", the first two tiers close it out, the
   * third stays active and never gets a turn (the executor gives it 0 of the
   * group's remainder), and it and the SL keep showing "监控中" (Monitoring)
   * on the panel. Judging by whole-group fills, closing out reaps everything
   * still alive; partial closes on the SL side (staged SLs with ratio < 100)
   * count too.
   *
   * Source of the base (denominator) (audit H7 gap A): `spec.baseQty` first
   * (attached / standalone trailing orders carry it; order-attached legs get
   * it frozen in by frozenBaseQtyFor once the source is terminal); legacy rows
   * without it fall back to the source's filledQuantity — **but only once the
   * source is terminal**: while it's in flight the base can still grow, and
   * "closed qty ≥ current fill qty" isn't "position closed", so don't reap;
   * leave it to the existing no_position → position_gone self-finalization
   * fallback (slow, but never wrongly cancels live protection).
   *
   * Idempotent: only writes canceled to pending/active siblings (triggered
   * ones are executing and left alone); repeat calls idle.
   */
  private async reapStagedTpSiblings(
    row: ConditionalRow,
    opts?: { includeSelf?: boolean },
  ): Promise<void> {
    if (!row.groupId) return;
    const base = await this.stagedReapBase(row);
    if (base === undefined) return;

    const legs = await db.query.conditionalOrders.findMany({
      where: and(
        eq(conditionalOrders.groupId, row.groupId),
        inArray(conditionalOrders.kind, ['tp', 'sl']),
      ),
      columns: { id: true, status: true },
    });
    // Nothing to reap if no other leg in the group is alive (and the polling
    // re-check shouldn't idle every 30s either)
    if (
      !legs.some(
        (l) =>
          (opts?.includeSelf || l.id !== row.id) &&
          (l.status === 'pending' || l.status === 'active'),
      )
    )
      return;
    let closed = 0;
    for (const v of (
      await this.executor.closedByLegs(legs.map((l) => l.id))
    ).values()) {
      closed += v;
    }
    // Tolerance on the same basis as the lot ledger: per-fill accumulation
    // and the frozen base always differ by float tail error
    if (closed + Math.max(1e-8, base * 1e-6) < base) {
      // The polling re-check path doesn't log this: after the user cancels a
      // tier it would repeat every 30s until the SL finalizes
      if (!opts?.includeSelf) {
        console.log(
          `[monitor] group not spent group=${row.groupId} closed=${closed} base=${base}; siblings kept`,
        );
      }
      return;
    }
    console.log(
      `[audit] group spent group=${row.groupId} closed=${closed} base=${base}; reaping live siblings`,
    );
    await this.reapOcoSiblings(row, opts);
  }

  /**
   * Denominator for staged TP reaping (see the reapStagedTpSiblings comment);
   * undefined = don't reap this round
   */
  private async stagedReapBase(
    row: ConditionalRow,
  ): Promise<number | undefined> {
    if (row.spec.kind !== 'tp' && row.spec.kind !== 'sl') return undefined;
    // One definition with the executor's close base (loadCloseBase, #1483);
    // the source fallback only counts once the source is terminal.
    // Same base as the executor (Issue #521): after the user manually closes
    // part, each tier's target uses the shrunk base, so TPs close out the
    // shrunk qty; if the denominator didn't shrink with it, the SL could never
    // be reaped
    const closeBase = await loadCloseBase(row, {
      requireTerminalSource: true,
      shrink: (r, base) => this.executor.ledgerShrunkBase(r, base),
    });
    if (!closeBase.ok) return undefined;
    return closeBase.base > 0 ? closeBase.base : undefined;
  }

  /**
   * Audit H7 gap B: staged TP reap re-check starting from an active SL leg
   * (called by poll every round, throttled per group by
   * STAGED_REAP_RECHECK_MS). Exactly the same code as the execution path's
   * check (reapStagedTpSiblings), except the "siblings" include this leg
   * itself.
   */
  private async recheckStagedTpReap(t: Tracked): Promise<void> {
    const row = t.row;
    if (!row.groupId) return;
    const now = Date.now();
    const last = this.stagedReapChecks.get(row.groupId) ?? 0;
    if (now - last < STAGED_REAP_RECHECK_MS) return;
    this.stagedReapChecks.set(row.groupId, now);
    await this.reapStagedTpSiblings(row, { includeSelf: true });
  }

  /**
   * Cancel a dormant breakeven backstop that can never be armed (#1488;
   * criterion in backstopOrphaned). Throttled per leg; CAS on revision and
   * live status, so a ratchet (or an amend) landing in between wins.
   */
  private async recheckBackstopOrphan(t: Tracked): Promise<void> {
    const row = t.row;
    if (!row.groupId) return;
    const now = Date.now();
    const last = this.backstopOrphanChecks.get(row.id) ?? 0;
    if (now - last < STAGED_REAP_RECHECK_MS) return;
    this.backstopOrphanChecks.set(row.id, now);
    const tpLegs = await db.query.conditionalOrders.findMany({
      where: and(
        eq(conditionalOrders.groupId, row.groupId),
        eq(conditionalOrders.kind, 'tp'),
      ),
      columns: { id: true, status: true },
    });
    const tpIds = tpLegs.map((l) => l.id);
    const [children, closed] = await Promise.all([
      childOrdersForLegs(db, tpIds),
      this.executor.closedByLegs(tpIds),
    ]);
    let tpClosed = 0;
    for (const v of closed.values()) tpClosed += v;
    if (
      !backstopOrphaned({
        backstop: { spec: row.spec, state: t.state },
        tpLegs,
        tpChildInFlight: children.length > 0,
        tpClosed,
      })
    ) {
      return;
    }
    const [gone] = await db
      .update(conditionalOrders)
      .set({
        status: 'canceled',
        error: 'backstop_orphaned',
        revision: row.revision + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(conditionalOrders.id, row.id),
          eq(conditionalOrders.revision, row.revision),
          inArray(conditionalOrders.status, ['pending', 'active']),
        ),
      )
      .returning({ id: conditionalOrders.id });
    if (!gone) return;
    this.cleanupLocal(row.id);
    console.log(
      `[audit] breakeven backstop orphaned, canceled id=${row.id} group=${row.groupId} role=backstop`,
    );
  }

  // ---------- Breakeven ratchet (breakeven.ts) ----------

  /** Catch-up sweep for the breakeven ratchet; see BreakevenRatchet */
  private breakevenSweep(): Promise<void> {
    return this.breakeven.breakevenSweep();
  }

  /**
   * Ratchet the group's breakeven SL legs; see BreakevenRatchet. `by` is only
   * for the audit log.
   */
  private applyBreakeven(groupId: string | null, by: string): Promise<void> {
    return this.breakeven.applyBreakeven(groupId, by);
  }

  /**
   * Current price for the perp `mark` source: mark price first, falling back
   * to last when missing (same basis as api's creating-side refPriceOf; both
   * ends agree). On fallback, **log a warn (deduped by symbol)** (review item
   * 5): OKX's mark-price is a separate channel, and when it drops while
   * tickers keep pushing, mark-judged legs silently switch to the last-price
   * track (losing wick immunity), which previously no log revealed.
   */
  private markOrLast(
    symbol: string,
    ticker: { markPrice?: string; last?: string },
  ): number {
    if (ticker.markPrice !== undefined) {
      this.markFallbackWarned.delete(symbol);
      return Number(ticker.markPrice);
    }
    if (!this.markFallbackWarned.has(symbol)) {
      this.markFallbackWarned.add(symbol);
      console.warn(
        `[monitor] mark price missing for ${symbol}, falling back to last（按标记价判的腿此刻在最新价轨上）`,
      );
    }
    return Number(ticker.last);
  }
  private readonly markFallbackWarned = new Set<string>();

  /** For ttlScan: fetch account rows once, deduped by id */
  private async accountsFor(ids: string[]): Promise<Map<string, AccountRow>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const rows = await db.query.exchangeAccounts.findMany({
      where: inArray(exchangeAccounts.id, unique),
    });
    return new Map(rows.map((r) => [r.id, r]));
  }

  // ---------- State persistence and finalization ----------

  /**
   * **Every** write that changes a tracked row goes through here: with
   * `WHERE revision = <value read into memory>` and `revision + 1`, syncing
   * the new revision back to the in-memory row on success.
   *
   * Why state transitions also carry the revision: the CAS status condition
   * only stops "the same state advanced from two places at once", not "spec
   * was just changed by a user amend / template propagation and engine
   * writes back its stale in-memory snapshot" — that silently rolls back the
   * user's change, with no error at all.
   *
   * 0 rows affected = this row is no longer the one I read: **always skip**
   * and wait for the next poll to re-read; never degrade into an
   * unconditional overwrite.
   */
  private async casUpdate(
    t: Tracked,
    values: Partial<typeof conditionalOrders.$inferInsert>,
    extraWhere?: SQL,
  ): Promise<boolean> {
    const [updated] = await db
      .update(conditionalOrders)
      .set({ ...values, revision: t.row.revision + 1, updatedAt: new Date() })
      .where(
        and(
          eq(conditionalOrders.id, t.row.id),
          eq(conditionalOrders.revision, t.row.revision),
          ...(extraWhere ? [extraWhere] : []),
        ),
      )
      .returning({ revision: conditionalOrders.revision });
    if (!updated) return false;
    t.row = { ...t.row, revision: updated.revision };
    return true;
  }

  private async persistState(t: Tracked, force: boolean): Promise<void> {
    const now = Date.now();
    if (!force && now - t.lastStatePersist < STATE_PERSIST_MS) return;
    t.lastStatePersist = now;
    try {
      if (await this.casUpdate(t, { state: t.state })) return;
      /**
       * CAS miss = the revision was advanced by someone else (api amend /
       * template propagation) (audit P-L1). This used to give up silently,
       * and the next poll, seeing the revision changed, overwrote t.state with
       * the DB row's whole column — api's write started from the
       * **pre-activation** state, so the trailingActivated / trailingExtreme
       * engine had just advanced evaporated, and the leg re-activated at a
       * worse price. Fix: re-read the row, overlay engine-owned fields onto
       * the new state, and CAS once more with the new revision. Retry only
       * once: another miss means sustained concurrency; leave it to the next
       * poll + next persist (trailing extreme persistence is a throttled
       * write anyway, so one more round is fine).
       * No retry for rows executing / whose status changed: the execution flow
       * handles the revision move itself at finalization.
       */
      const fresh = await db.query.conditionalOrders.findFirst({
        where: eq(conditionalOrders.id, t.row.id),
      });
      if (!fresh || fresh.status !== t.row.status || t.executing) return;
      const merged = mergeRuntimeState(fresh.state, t.state);
      t.row = fresh;
      t.state = merged;
      const wrote = await this.casUpdate(t, { state: merged });
      console.warn(
        `[monitor] state persist ${wrote ? 'retried after revision moved' : 'lost twice (revision keeps moving)'} id=${t.row.id}`,
      );
    } catch (e) {
      console.warn(
        `[monitor] state persist failed id=${t.row.id}: ${errMsg(e)}`,
      );
    }
  }

  /**
   * The pending → active activation transition. CAS: effective only if still
   * pending — otherwise it would overwrite a canceled the user wrote at the
   * same moment (api's cancel is also CAS-style, first come first served).
   */
  private async updateStatus(t: Tracked, status: 'active'): Promise<boolean> {
    const updated = await this.casUpdate(
      t,
      { status },
      eq(conditionalOrders.status, 'pending'),
    );
    if (!updated) {
      // Already canceled / finalized elsewhere: don't activate locally; leave
      // cleanup to the next poll
      this.cleanupLocal(t.row.id);
      return false;
    }
    t.row = { ...t.row, status };
    return true;
  }

  private async finalize(
    id: string,
    status: 'done' | 'canceled' | 'expired',
    error?: string,
  ): Promise<void> {
    // Finalization paths call by id (the row may not be in tracked, so no
    // in-memory revision): the status condition already guarantees no
    // terminal state is overwritten; the revision still increments so a
    // concurrent amend's CAS misses, rather than "amend succeeded but the leg
    // was actually already finalized"
    await db
      .update(conditionalOrders)
      .set({
        status,
        ...(error ? { error } : {}),
        revision: sql`${conditionalOrders.revision} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(conditionalOrders.id, id),
          inArray(conditionalOrders.status, LIVE_LEG_STATUSES),
        ),
      );
    this.cleanupLocal(id);
    console.log(
      `[monitor] conditional ${status} id=${id}${error ? ` (${error})` : ''}`,
    );
  }

  private cleanupLocal(id: string): void {
    this.activationProbes.delete(id);
    this.activationProbeOutcomes.delete(id);
    this.pendingAlerted.delete(id);
    // Soft-failure notification dedupe keys are prefixed with the leg id and
    // cleared with the leg (audit H7)
    for (const key of this.notifiedSoftFailures) {
      if (key.startsWith(`${id}:`)) this.notifiedSoftFailures.delete(key);
    }
    const t = this.tracked.get(id);
    if (!t) return;
    if (t.retryTimer) clearTimeout(t.retryTimer);
    for (const fn of t.unsubs) fn();
    this.tracked.delete(id);
    // The staged TP reap re-check throttle is per group: cleared when the
    // group's SL leg finalizes (if another SL leg in the group is still
    // monitoring, an immediate re-check next round isn't a problem)
    if (t.row.groupId) this.stagedReapChecks.delete(t.row.groupId);
    this.backstopOrphanChecks.delete(id);
  }
}
