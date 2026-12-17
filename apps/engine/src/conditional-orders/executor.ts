import { schema } from '@hoko/db';
import {
  AuthError,
  attemptClientOrderId,
  attemptClientOrderIdAliases,
  getAdapter,
  InvalidOrderError,
  OrderGoneError,
  PermissionError,
  PreWriteTimeoutError,
  type PriceLimit,
  type PrivateTradingClient,
} from '@hoko/exchange-adapters';
import {
  claimedChildPositionSlot,
  claimedChildPositionThread,
  type FillProgress,
  type PositionThread,
} from '@hoko/notifications';
import {
  CONDITIONAL_LIMIT_TTL_MINUTES,
  type ConditionalExecution,
  type InstrumentRef,
  type OptionSettle,
  type OptionUnderlying,
  type Order,
} from '@hoko/schemas';
import {
  childOrdersForLegs,
  claimChildOrder,
  closedSoFarForLegs,
  effectiveCloseBase,
  ledgerBasisOf,
  manualClosedByBasis,
  optionExpiryTsFromSymbol,
} from '@hoko/tpsl-domain';
import { and, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import { noteEngineAuthFailure } from '../lib/account-fault';
import {
  type AccountRow,
  getPublicClient,
  type MarketEnv,
  marketEnvFor,
  privateClientFor,
} from '../lib/clients';
import { db } from '../lib/db';
import { closeLockKey, type LockLease, withLock } from '../lib/lock';
import {
  notifyEngineOrderFill,
  notifyExchangeTriggerExecuted,
} from '../lib/notify-events';
import { redis } from '../lib/redis';
import { inAccountContext } from '../lib/telemetry-context';
import { decStr, errMsg, sleep, withTimeout } from '../lib/util';
import {
  alignCloseQty,
  type CloseTargetReads,
  closeTargetShape,
  computeCloseTarget,
  foreignSellReservedQty,
  loadCloseBase,
  OPEN_STATUSES,
} from './close-sizing';
import {
  type CloseCtx,
  type CloseOps,
  isHalt,
  type MarketProfile,
  marketProfileOf,
  type PricedCloseCtx,
} from './market-profile';

/**
 * The close pricing pure functions moved to close-pricing.ts (#1490);
 * re-exported so existing importers keep working
 */
export {
  bookTopOutsideBand,
  clampToPriceBand,
  PERP_BAND_EDGE_MARGIN,
  perpLimitCloseBandPx,
  perpLimitClosePrice,
  sweepPrice,
} from './close-pricing';

import { BOOK_UNAVAILABLE } from './close-pricing';

/**
 * The close-sizing pure functions and OPEN_STATUSES moved to close-sizing.ts
 * (#1483); re-exported so existing importers keep working
 */
export {
  alignCloseQty,
  capToGroupRemaining,
  floorToStep,
  foreignSellReservedQty,
  groupSpokenQty,
  lastStageTarget,
  OPEN_STATUSES,
} from './close-sizing';

const { conditionalOrders, orders, perpPlanOrderRequests } = schema;

export type ConditionalRow = typeof conditionalOrders.$inferSelect;
export type OrderRow = typeof orders.$inferSelect;

/**
 * The child order's price as the exchange took it. The pending row is written
 * before placement with the engine's computed price, but the adapter snaps
 * limit prices to the tick grid (directionally, see priceRounding), so the
 * two can differ — demo 2026-11-22: the row kept 0.02646 while Deribit rested
 * the sell at 0.0265. Adapters return the price they actually sent (Deribit:
 * the exchange's own echo), and that is what the order list and P&L should
 * show. No price in the ack (market orders) → leave the row as written.
 */
export function ackedPrice(placed: { price?: string | undefined }): {
  price?: string;
} {
  return placed.price ? { price: placed.price } : {};
}

/**
 * `px=` for the `[audit] … executed` lines: the price actually sent (same
 * source as ackedPrice), with the engine's computed price beside it when the
 * tick snap moved it. Logging only the computed one made the audit line
 * disagree with the exchange and the order row (Deribit testnet 2026-11-22:
 * `px=0.04312` logged, 0.0435 rested and stored). Market orders: `mkt`.
 */
export function auditPx(
  computed: string | undefined,
  placed: { price?: string | undefined },
): string {
  if (computed === undefined) return 'mkt';
  const sent = placed.price ?? computed;
  return sent === computed ? sent : `${sent} computed=${computed}`;
}

/**
 * Order id for logs: exOrdId when cancelling by order id, clOrdId when
 * cancelling by clientOrderId
 */
function idLabel(id: { orderId: string } | { clientOrderId: string }): string {
  return 'orderId' in id
    ? `exOrdId=${id.orderId}`
    : `clOrdId=${id.clientOrderId}`;
}

/**
 * Audit E13: tp/sl **limit (GTC)** sell orders placed by engine must carry a
 * TTL (CONDITIONAL_LIMIT_TTL_MINUTES; the value is shared between
 * @hoko/schemas and the frontend copy), aligned with api's
 * DEFAULT_TTL_MINUTES = 30. Without a TTL the order rests on the book
 * indefinitely: (1) ttlScan requires a non-null ttl_minutes, so it never gets
 * closed out; (2) reservedCloseQty keeps counting it as reserved, squeezing
 * same-contract stop-losses into "nothing to close" (audit E1).
 * The market/IOC branch doesn't need it: matching completes synchronously and
 * nothing stays in the order list.
 */

/** Fill ratio at which an IOC counts as fully filled (float/step tolerance) */
const FILL_COMPLETE_RATIO = 0.999;

/**
 * TTL of the same-contract close lock. **Only matters if the holder
 * crashes** — on the normal path `finally` releases it immediately, so the
 * generous value is deliberate: blocking a bit longer after a crash (callers
 * retry with backoff and recover) beats letting a second close through while
 * another is half done, which is exactly the naked short this lock prevents.
 *
 * The key is a cross-process contract (api and engine contend for the same
 * lock), so all three places use the same value.
 *
 * #1546: engine's hold **renews itself** (`withLock`'s lease) and confirms
 * the lock right before placing, because no fixed TTL covers placeClose's
 * worst case any more. Since #1499 every conflicting sell is cancelled and
 * then read back (cancelAndSettle): cancel 10s + read-back 3 × 8s + backoff
 * 0.4 + 1.0s ≈ 35.4s each, × CONFLICT_CANCEL_MAX 5 ≈ 177s for clearing
 * alone; with position lookup 8s + open-order list 8s + foreign-reservation
 * scan 8s + contract grid 10s + order book 8s + place 10s + IOC read-back
 * (3 × 8s + 1.4s) the whole path is ≈ 254s, and it grows with any new step.
 * A lock expiring mid-clearing let a second closer read the same full
 * position and sell it too — an option naked short (OKX
 * `optionReduceOnly` is false, Deribit is cross-margined).
 *
 * So this value now only bounds two things: how long a **crashed** holder
 * blocks the contract (renewal stops with the process), and the gap a
 * renewal may slip by before the lock lapses (renewals run every ttl / 3).
 * 150s stays as the shared value: api's manual closes take the same key
 * through api's own `withLock` (apps/api/src/lib/option-order.ts), which
 * doesn't renew, so their critical section still has to fit in it.
 */
const CLOSE_LOCK_TTL_MS = 150_000;

/**
 * Max number of conflicting same-contract sell orders cancelled before one
 * close.
 *
 * Without a cap the critical section grows linearly with the number of
 * conflicting orders (10s timeout each), and no lock TTL can cover it.
 * Truncating is **safe**: the ones not cancelled are counted into `reserved`
 * by scanForeignSellReserved and the closable qty shrinks accordingly, so
 * this round can't oversell; the rest get cleared on the next triggered
 * retry. Truncation must warn — a silent truncation reads like "all cleared".
 */
const CONFLICT_CANCEL_MAX = 5;

/**
 * Retry count and backoff for reading back filled qty after a cancel (see
 * readBackOrderOrThrow)
 */
const READ_BACK_ATTEMPTS = 3;
const READ_BACK_BACKOFF_MS = [400, 1_000] as const;

/**
 * Reject reason written to the order row on a pre-write read timeout (#560);
 * also the conditional order's failure code. Same string as api's
 * `lib/pre-write-timeout.ts` — each process writes only its own orders and
 * neither reads the other's, but the panel and notifications derive copy from
 * the same code.
 */
const PRE_WRITE_TIMEOUT = 'pre_write_timeout';

export type ExecOutcome =
  /**
   * Order placed (limit = accepted and resting; market = IOC fully filled)
   */
  | {
      ok: true;
      placed: true;
      localOrderId: string;
      filledBase?: string;
      /**
       * This placement is **confirmed to have filled the target qty**: true
       * when the IOC read-back is fully filled; for a GTC limit only when
       * fully filled on acceptance (accepted ≠ filled). The reconcile recovery
       * path can't see filled qty, so it is always absent there.
       * The consumer (monitor's OCO reaping) only trusts === true: if an
       * accepted-but-unfilled GTC leg counted as "done" and reaped its
       * siblings, the SL would be cancelled while the TP still rests unfilled.
       */
      closeComplete?: boolean;
      /**
       * **Average fill price** of this close. Absent when a limit leg is
       * accepted but unfilled (accepted ≠ filled), and likewise on the
       * reconcile recovery path (DUPLICATE_CLIENT_ORDER_ID).
       * Its only use is the PnL line in the notification (see
       * notifyConditionalExecuted in notify-events).
       */
      avgFillPrice?: string;
      /**
       * Position entry price and side at the moment **before** the close —
       * the basis for exchange-definition PnL (see closePnl in
       * `@hoko/position-risk`).
       *
       * Must be carried out from here: a position lookup after the close sees
       * the entry price changed or the row gone entirely, and this is the only
       * place in the notification chain that has the "pre-close cost".
       */
      entryPrice?: string;
      positionSide?: 'long' | 'short';
      /**
       * Leverage of the same position: only feeds the ROE in the
       * notification; options have none
       */
      leverage?: number;
    }
  /**
   * Nothing to execute (no position / already reserved / this leg's qty
   * already closed): the monitor closes it out by reason
   */
  | { ok: true; placed: false; reason: string }
  /** Execution failed: retriable decides whether the monitor retries */
  | {
      ok: false;
      retriable: boolean;
      error: string;
      /**
       * The retry **must reuse the same clientOrderId generation**
       * (`state.attempts` is not incremented).
       *
       * Used for two failures where the order may be / definitely is already
       * on the exchange: (1) placement outcome unknown (timeout/disconnect);
       * (2) order accepted but the follow-up (creating protection legs,
       * linking timed_close) failed. Retrying with a new generation would
       * **open twice** in case (1) — the first order actually filled and the
       * second opens again under a new idempotency key; likewise in case (2).
       * Reusing the generation lands in executeEntry's "this clientOrderId
       * already exists" branch and closes out via reconciliation.
       */
      keepGeneration?: true;
      /**
       * Local order row whose order **was accepted by the exchange**. When the
       * retry budget runs out, the monitor closes out as done (and ALERTs)
       * instead of writing failed — the order really went out, and declaring
       * it dead would leave this real position forever invisible locally.
       */
      placedLocalOrderId?: string;
    };

export function optionRef(
  exchange: OrderRow['exchange'],
  symbol: string,
): InstrumentRef {
  return { exchange, marketType: 'option', symbol };
}

/**
 * Unified ref by the row's own market type (executeClose / cancel / source
 * order read-back dispatch per row instead of always assuming option)
 */
function refFor(
  exchange: OrderRow['exchange'],
  marketType: 'option' | 'perp',
  symbol: string,
): InstrumentRef {
  return { exchange, marketType, symbol };
}

/** Market type of a conditional_orders row (spot never appears; if it does it
 *  is a data error, and falling back to option looks up a spot symbol in the
 *  option chain, which is bound to miss and soft-fail — safer than silently
 *  executing the wrong market type) */
function rowMarketType(row: ConditionalRow): 'option' | 'perp' {
  return row.marketType === 'perp' ? 'perp' : 'option';
}

/**
 * Audit E10: engine market-data circuit-breaker flag (written by
 * market-data/publisher, auto-expires with EX 30s). Same key and definition
 * as marketCircuitOpen in api lib/option-order.
 * Flag absent = engine market data offline or the link is healthy, no
 * breaking; a Redis read failure is fail-open — a Redis blip must not lock
 * the user's entry trigger out.
 */
export async function marketCircuitOpen(
  exchange: OrderRow['exchange'],
): Promise<boolean> {
  try {
    const raw = await withTimeout(
      redis.get(`engine:market-status:${exchange}`),
      2_000,
    );
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { state?: string };
    return parsed.state === 'disconnected';
  } catch {
    return false;
  }
}

/**
 * The source order a close placed for this leg inherits its strategy
 * attribution from (undefined = no inheritance) (templateId / templateVersion — "which strategy
 * produced this close"). Only tp / sl legs with a source order do:
 * timed_close is a separate parameter set chosen at order time, not part of a
 * TP/SL strategy, so its close is not that strategy's execution.
 *
 * One rule for both markets (#1515). The perp writer used to inherit on any
 * row with a sourceOrderId, regardless of kind. That was never wrong in
 * practice — perpResolveSides halts every non-tp/sl perp leg before a close
 * is placed, and no creator writes perp timed_close legs — but the rule lived
 * in two spellings, so the day perps gain a timed close (or a new kind) the
 * perp side would silently start attributing it to the template.
 */
export function attributionSourceOf(
  row: Pick<ConditionalRow, 'kind' | 'sourceOrderId'>,
): string | undefined {
  if (row.kind !== 'tp' && row.kind !== 'sl') return undefined;
  return row.sourceOrderId || undefined;
}

/**
 * Conditional order trigger executor: engine-side place/cancel primitives.
 * Same constraints as api's execution chain (write local pending before
 * touching the exchange, clientOrderId idempotency, close out via read-back),
 * but implemented independently — engine doesn't import apps/api; sharing
 * stops at packages.
 */
/**
 * Conditional order trigger executor. Historically named OptionExecutor
 * (options only); now dispatches on `row.marketType`: option takes the
 * original IOC sweep / option-chain grid path; perp uses a true market order
 * + reduceOnly (see market-profiles/perp.ts). The shared parts — target qty
 * definition, idempotency generations, the three reconcile states, cancel,
 * source order read-back — are all market-type neutral.
 */
/**
 * The three reconcile states (see the method comment); placed carries the
 * order found when it was looked up
 */
type Reconciled =
  | { state: 'placed'; found?: Order }
  | { state: 'not_placed' }
  | { state: 'unknown' };

/**
 * An order recovered by reconciliation carries its found fill into
 * ExecOutcome (#428).
 *
 * Without it the "executed" notification always says "委托已挂出，等待成交"
 * (Order placed, awaiting fill) — yet reconcile has already written the real
 * fill into the row: api's reconciliation then sees no delta, and this close
 * is left with just "等待成交" (awaiting fill), no fill and no PnL. Only filled
 * qty and average price are carried; `closeComplete` stays absent (there's no
 * target qty to compare against, and treating it as "fully filled" would let
 * OCO reaping cancel sibling legs before the close is complete).
 */
function reconciledFill(r: Reconciled): {
  filledBase?: string;
  avgFillPrice?: string;
} {
  if (r.state !== 'placed' || !r.found) return {};
  if (!(Number(r.found.filledQuantity) > 0)) return {};
  return {
    filledBase: r.found.filledQuantity,
    ...(r.found.avgFillPrice ? { avgFillPrice: r.found.avgFillPrice } : {}),
  };
}

/**
 * Exchange order → the fields the fill notification needs (updatedTs tells
 * whether the position snapshot is old enough)
 */
export function fillProgressOf(o: {
  status: string;
  filledQuantity: string;
  avgFillPrice?: string | undefined;
  updatedTs?: number | undefined;
}): FillProgress {
  return {
    status: o.status,
    filledQuantity: o.filledQuantity,
    avgFillPrice: o.avgFillPrice,
    filledAt: o.updatedTs,
  };
}

/**
 * Whether a claimed child order still merits a notification: how recent the
 * exchange-side fill time must be. Same value as NOTIFY_MAX_AGE_MS in api's
 * `claim-orders.ts` — both claim paths must agree on "what counts as just
 * happened", or the same event gets notified on one side and not the other.
 */
const CLAIM_NOTIFY_MAX_AGE_MS = 2 * 3_600_000;

/**
 * Add the close-PnL basis to a "placed" outcome: the live position read
 * **before** the close.
 *
 * Only added on `placed` (an order that never went out has no PnL), passing
 * every other field through unchanged — dropping `closeComplete` would break
 * OCO reaping, a completely silent regression.
 */
function withPositionBasis(
  outcome: ExecOutcome,
  pos: {
    entryPrice?: string | undefined;
    side: 'long' | 'short';
    leverage?: number | undefined;
  },
): ExecOutcome {
  if (!outcome.ok || !outcome.placed) return outcome;
  return {
    ...outcome,
    ...(pos.entryPrice ? { entryPrice: pos.entryPrice } : {}),
    positionSide: pos.side,
    ...(pos.leverage !== undefined ? { leverage: pos.leverage } : {}),
  };
}

type ProbeSourceRow = Pick<
  OrderRow,
  | 'id'
  | 'exchange'
  | 'symbol'
  | 'marketType'
  | 'exchangeOrderId'
  | 'clientOrderId'
  | 'status'
>;

type PlanTriggerProbeArgs = {
  /**
   * Id of the plan order ledger row the leg belongs to (ownership key for
   * child orders)
   */
  planRequestId: string;
  /** Exchange-side plan order id */
  planOrderId: string;
  symbol: string;
};

export type ExecuteCloseArgs = {
  row: ConditionalRow;
  account: AccountRow;
  ratioPct: number;
  execution: ConditionalExecution;
  /**
   * Base price for limit execution: premium source = effective trigger
   * price; perp leg = this trigger price / effective trigger price
   */
  premiumBasePx?: string;
  attempt: number;
  /**
   * This generation was carried over from the previous trigger
   * (`state.carriedAttempt`, #547 item 5): if the child order recovered by
   * reconciliation inside the lock doesn't cover **this** trigger's target
   * qty, don't close out as success; switch generation and close the rest.
   */
  carried?: boolean;
  reason: string;
};

/** The five cancelLocalOrder states; semantics in that method's comment */

export type CancelLocalOutcome =
  | 'canceled'
  | 'canceled_unverified'
  | 'gone'
  | 'gone_unverified'
  | 'failed';

export class ConditionalExecutor {
  /**
   * Whether this exchange's private client implements
   * `getConditionalOrderChildren` (recorded once per exchange). Before this
   * was recorded, probePlanTrigger built a private client every 60s for every
   * pending leg only to bail out for lack of the method — every Bitget plan
   * order platform leg was doing wasted work.
   */
  private planProbeSupport = new Map<string, boolean>();

  /**
   * Close-type triggers (tp/sl/timed_close): target = "base × ratio − this
   * leg's closed qty", clamped to "live position − in-flight same-direction
   * reservations", then an opposite order goes out. Base defaults to the
   * source order's filled qty; when the leg carries spec.baseQty
   * (attached / standalone trailing order) that is used and the source order
   * is ignored. Either way, later manual closes are deducted per the ledger
   * (ledgerShrunkBase, Issue #521).
   * Option market execution = IOC sweeping the book (partial fills are
   * retried by the monitor with a fresh book each time — the real fallback
   * for audit M2-8 "market execution"); limit execution = base ×
   * (1+offset%) as GTC.
   */
  async executeClose(args: ExecuteCloseArgs): Promise<ExecOutcome> {
    // Per-account reporting context (Issue #411): exceptions in here carry
    // account_id and the user identity
    return inAccountContext(args.account, () =>
      this.executeCloseIn(args),
    ).catch((e) => {
      // Thrown errors (pre-execution position lookup / market data, etc.)
      // may also be auth failures; see noteEngineAuthFailure
      noteEngineAuthFailure(args.account.id, e);
      throw e;
    });
  }

  private async executeCloseIn(args: ExecuteCloseArgs): Promise<ExecOutcome> {
    const { row, account } = args;
    const profile = marketProfileOf(row);
    const ref = refFor(row.exchange, profile.marketType, row.symbol);

    // -- Target qty base: spec.baseQty (fixed base for perp attached /
    //    standalone orders) first; default = source order filled qty × ratio
    //    − this leg's prior closed qty (safe across retry/crash recovery) --
    //    One definition with monitor's stagedReapBase (loadCloseBase, #1483);
    //    the executor follows the source's fills while it's still in flight
    const closeBase = await loadCloseBase(row, {
      requireTerminalSource: false,
      shrink: (r, base) => this.ledgerShrunkBase(r, base),
    });
    if (!closeBase.ok) {
      return { ok: true, placed: false, reason: closeBase.reason };
    }
    const baseFilled = closeBase.base;
    /**
     * Closed qty: **a whole leg (ratio 100) deducts everything closed in its
     * group; a staged leg deducts only its own** (audit M2).
     *
     * Each stage of a staged TP is an **independent slice** of the base: once
     * TP1's 40% fills, TP2's 60% must not lose a cent — deducting the group
     * would squeeze TP2 to 20%.
     *
     * A ratio-100 SL, by contrast, claims "close whatever is left of this
     * batch", so what the group's TPs already closed must not count twice.
     * It used to deduct only its own leg and rely on `closable` as the
     * fallback — but closable is the **whole position** minus in-flight
     * reservations, not this batch's remainder: lot1 and lot2, 0.5 BTC each,
     * each with TP 50/50 + SL 100%; after lot1's TP closes 0.25, lot1's SL
     * target is still 0.5 and closable is 0.75, so it over-closes 0.25 of
     * lot2 — lot2's SL line may be lower and its TP not yet reached, yet it
     * got reduced early. The total never exceeds the position (reduceOnly +
     * closable cover that), but "SL closes only this batch's remainder" does
     * not hold.
     *
     * The target computed here is **only a fast early exit outside the lock**
     * (already fully closed → don't contend for the lock). The target actually
     * used for placement is recomputed inside the lock (see the closeTarget
     * call in placeClose): when a TP stage and a ratio-100
     * SL in the same group trigger in the same tick, the SL blocks on the
     * lock and the TP releases it only after filling inside; if the SL reused
     * the target computed outside the lock, it would deduct the closed qty
     * from "before the TP filled", missing exactly the share M2 wants
     * deducted. The perp side is more direct: cancelSiblingCloseOrders inside
     * the lock reads back and persists partial fills of sibling legs' GTC
     * resting orders, and those fills too are only visible to a recompute
     * inside the lock.
     */
    const target = await this.closeTarget(
      row,
      args.ratioPct,
      baseFilled,
      args.attempt,
    );
    if (!(target > 1e-12)) {
      return { ok: true, placed: false, reason: 'already_done' };
    }

    // -- Same-contract close serialization (cross-process) --
    // Everything below is a read-then-act: "look up position → subtract
    // in-flight reservations → compute closable → place opposite order".
    // Without a lock, three parties can each read the same position qty and
    // each sell it all:
    //   (1) two different conditional orders in engine (e.g. sl and
    //       timed_close) trigger together — `t.executing` is a re-entry flag
    //       **per conditional order row**, which can't stop two rows on the
    //       same contract;
    //   (2) a user's manual close in api collides with this trigger (api's
    //       lock is an in-process Map and doesn't cross processes);
    //   (3) between multiple api instances.
    // The oversold part becomes a naked short under OKX multi-currency /
    // portfolio margin (tdMode overridden to cross, sells don't check the
    // position) and Deribit's cross margin, breaking the product invariant
    // "a buyer's max loss = premium"; the OKX option capability
    // `optionReduceOnly` is false, so the exchange gives no hard guarantee.
    const locked = await withLock(
      closeLockKey(account.id, row.symbol),
      CLOSE_LOCK_TTL_MS,
      (lease) => this.placeClose(args, ref, baseFilled, profile, lease),
    );
    if (locked.acquired) return locked.value;
    // A close on the same contract is already in flight: don't burn the hard
    // retry budget (see monitor's SOFT_RETRY_REASONS); after backoff,
    // re-verify against the real position **after that order settles** —
    // exactly what serialization is for
    return { ok: true, placed: false, reason: 'close_locked' };
  }

  /**
   * The actual body of executeClose; always runs inside the same-contract
   * close lock. **One skeleton for both market types** (#1490): the step
   * order below is fixed — leg re-check → sides → recoverAttempt (#530) →
   * live position → clear conflicts → closeTarget recompute → reserved qty →
   * grid → align → price & place — and every per-market difference goes
   * through `profile` (market-profile.ts; the option and perp hooks in
   * market-profiles/ carry their own reasons). The order is pinned by
   * tests/engine-source-guards.test.ts.
   */
  private async placeClose(
    args: ExecuteCloseArgs,
    ref: InstrumentRef,
    /**
     * Target qty base (source filled qty / frozen baseQty, already shrunk per
     * the ledger); the target itself is recomputed from it inside the lock
     */
    baseFilled: number,
    profile: MarketProfile,
    /** The close lock's lease: confirmed before the order goes out (#1546) */
    lease: LockLease,
  ): Promise<ExecOutcome> {
    const { row, account } = args;
    // -- Re-check leg state inside the lock (3B) --
    // Timeline: monitor enters executeClose → blocks on lock:close → api
    // takes the lock, CAS-cancels the leg, cancels child orders, releases →
    // this function gets the lock and places a sell straight from the
    // **in-memory row as of entry**. api holding the lock is right but only
    // half the fix: the revision CAS only blocks settle's DB write-back, and
    // by then the order is already out. So re-read once before the position
    // lookup and placement; if status/revision changed, soft close-out
    // (no hard retry budget burned), so "cancel the setting" truly lets no
    // further child order leak out.
    const fresh = await db.query.conditionalOrders.findFirst({
      where: eq(conditionalOrders.id, row.id),
      columns: { status: true, revision: true },
    });
    if (
      !fresh ||
      fresh.status !== row.status ||
      fresh.revision !== row.revision
    ) {
      console.log(
        `[executor] ${profile.closeLogTag}leg abandoned in lock id=${row.id} status=${row.status}->${fresh?.status ?? 'gone'} revision=${row.revision}->${fresh?.revision ?? '-'}`,
      );
      return { ok: true, placed: false, reason: 'leg_abandoned' };
    }
    // -- Position side / close side (perp: a missing side halts here, before
    //    any client is built) --
    const sides = profile.resolveSides(row);
    if (isHalt(sides)) return sides.halt;
    const client = this.closeClientFor(account);
    try {
      // -- Fully reconcile this generation's child order first (#530); must
      //    come before the position lookup, clearing and reservations --
      const recovered = await this.recoverAttempt(
        client,
        ref,
        args,
        baseFilled,
      );
      if (recovered) return recovered;
      // -- Live position check + clamp (fail-closed: no position found → no
      //    order, preventing naked shorts) --
      let positions: Awaited<ReturnType<typeof client.getPositions>>;
      try {
        positions = await withTimeout(
          client.getPositions(profile.marketType),
          8_000,
        );
      } catch (e) {
        return {
          ok: false,
          retriable: true,
          error: `getPositions: ${errMsg(e)}`,
        };
      }
      const pos = profile.pickPosition(positions, row, sides);
      if (!pos) {
        return { ok: true, placed: false, reason: 'no_position' };
      }
      const ctx: CloseCtx = {
        ops: this.closeOps,
        client,
        ref,
        args,
        sides,
        pos,
        held: () => !lease.lost,
      };
      await profile.clearConflicts(ctx);
      // The lock went while clearing (#1571): clearing stopped at the next
      // cancel; nothing goes out this round — soft retry, as below
      if (lease.lost) {
        console.warn(
          `[executor] ${profile.closeLogTag}close lock lost while clearing id=${row.id} symbol=${row.symbol}`,
        );
        return { ok: true, placed: false, reason: 'close_lock_lost' };
      }
      // -- Recompute the target inside the lock (why: see the M2 comment in
      //    executeCloseIn): qty another leg in the group just closed inside
      //    the lock and partial fills read back by clearing are only visible
      //    now. Must come **after** clearing — the partial fills
      //    cancelLocalOrder reads back and persists are exactly what needs
      //    deducting --
      const target = await this.closeTarget(
        row,
        args.ratioPct,
        baseFilled,
        args.attempt,
      );
      if (!(target > 1e-12)) {
        return { ok: true, placed: false, reason: 'already_done' };
      }
      const reserved = await profile.reservedQty(ctx);
      const closable = Number(pos.quantity) - reserved;
      if (!(closable > 1e-12)) {
        return { ok: true, placed: false, reason: 'nothing_closable' };
      }

      const marketEnv = marketEnvFor(row.exchange, account.simulated);
      const priced: PricedCloseCtx = { ...ctx, marketEnv };
      const grid = await profile.qtyGrid(priced);
      if (isHalt(grid)) return grid.halt;
      const aligned = alignCloseQty({
        target,
        closable,
        step: grid.step,
        minBase: grid.minBase,
      });
      if (aligned === 'nothing_closable') {
        return { ok: true, placed: false, reason: 'nothing_closable' };
      }
      const qty = aligned;
      // -- Last gate before the irreversible step (#1546): the position read
      //    and every reservation above assumed nobody else could close this
      //    contract meanwhile. If the lock is provably gone (renewal lost
      //    it during a long clearing), another closer may be selling the
      //    same position right now — skip this round rather than oversell;
      //    the soft retry recomputes from the real position after it settles
      if (!(await lease.confirm())) {
        console.warn(
          `[executor] ${profile.closeLogTag}close lock lost before placing id=${row.id} symbol=${row.symbol} qty=${qty}`,
        );
        return { ok: true, placed: false, reason: 'close_lock_lost' };
      }

      return withPositionBasis(await profile.priceAndPlace(priced, qty), pos);
    } finally {
      await client.close().catch(() => {});
    }
  }

  /**
   * The executor primitives the profile hooks call. Late-bound on purpose:
   * each call looks the method up on the instance at call time, so tests and
   * smoke scripts that wrap e.g. `placePerpCloseOrder` on the instance still
   * intercept the profile's call.
   */
  private readonly closeOps: CloseOps = {
    cancelSellConflicts: (client, ref, row, account, held) =>
      this.cancelSellConflicts(client, ref, row, account, held),
    cancelSiblingCloseOrders: (account, row, held) =>
      this.cancelSiblingCloseOrders(account, row, held),
    scanForeignSellReserved: (client, ref, accountId) =>
      this.scanForeignSellReserved(client, ref, accountId),
    reservedCloseQty: (accountId, symbol, marketType, side) =>
      this.reservedCloseQty(accountId, symbol, marketType, side),
    closeQtyGrid: (ref, marketEnv, fallbackExpiryTs) =>
      this.closeQtyGrid(ref, marketEnv, fallbackExpiryTs),
    perpQtyGrid: (ref, marketEnv) => this.perpQtyGrid(ref, marketEnv),
    book: (ref, marketEnv) => this.book(ref, marketEnv),
    bookTop: (ref, marketEnv, side) => this.bookTop(ref, marketEnv, side),
    priceBand: (ref, marketEnv) => this.priceBand(ref, marketEnv),
    perpRefPx: (ref, marketEnv) => this.perpRefPx(ref, marketEnv),
    placeSell: (...a) => this.placeSell(...a),
    placePerpCloseOrder: (...a) => this.placePerpCloseOrder(...a),
  };

  /**
   * SWAP contract grid cache (60s; the adapter has its own full-table cache,
   * this layer saves the per-call scan)
   */
  private perpGridCache = new Map<
    string,
    { v: { step: number; minBase: number; inverse: boolean }; ts: number }
  >();

  /**
   * Perp close qty grid (lot step + minimum + inverse flag). Returns undefined
   * when unavailable; the caller soft-fails and keeps monitoring
   * ('meta_unavailable') — never place with an unknown grid.
   */
  private async perpQtyGrid(
    ref: InstrumentRef,
    marketEnv: MarketEnv,
  ): Promise<{ step: number; minBase: number; inverse: boolean } | undefined> {
    const key = `${ref.exchange}:${marketEnv}:${ref.symbol}`;
    const hit = this.perpGridCache.get(key);
    if (hit && Date.now() - hit.ts < 60_000) return hit.v;
    try {
      const list = await withTimeout(
        getPublicClient(ref.exchange, marketEnv).getInstruments('perp'),
        10_000,
      );
      const found = list.find((i) => i.ref.symbol === ref.symbol);
      if (!found) return undefined;
      const step = Number(found.lotSize ?? 0);
      if (!(step > 0)) return undefined;
      const minBase =
        Number(found.minTradeSize ?? 0) > 0 ? Number(found.minTradeSize) : step;
      const v = { step, minBase, inverse: found.perp?.inverse ?? false };
      this.perpGridCache.set(key, { v, ts: Date.now() });
      return v;
    } catch (e) {
      console.warn(
        `[executor] perp qty grid unavailable ${ref.symbol}: ${errMsg(e)}`,
      );
      return undefined;
    }
  }

  /**
   * Current mark price (falls back to last when mark is missing); fallback
   * base price for limit execution without trigger context
   */
  private async perpRefPx(
    ref: InstrumentRef,
    marketEnv: MarketEnv,
  ): Promise<string | undefined> {
    try {
      const t = await withTimeout(
        getPublicClient(ref.exchange, marketEnv).getTicker(ref),
        8_000,
      );
      const px = Number(t.markPrice ?? t.last);
      return px > 0 ? decStr(px) : undefined;
    } catch (e) {
      console.warn(
        `[executor] perp ref price failed ${ref.symbol}: ${errMsg(e)}`,
      );
      return undefined;
    }
  }

  /**
   * Perp close order: write local pending → place → write back; market (IOC)
   * adds a final-state read-back. Idempotency: reconciling an existing
   * clientOrderId happens at the start of placeClose (recoverAttempt, same
   * constraints as options — an unknown outcome is always keepGeneration,
   * never resent with a new generation).
   */
  private async placePerpCloseOrder(
    client: PrivateTradingClient,
    args: {
      row: ConditionalRow;
      account: AccountRow;
      attempt: number;
      reason: string;
    },
    ref: InstrumentRef,
    qty: number,
    order: {
      side: 'buy' | 'sell';
      type: 'market' | 'limit';
      px?: string;
      tif: 'gtc' | 'ioc';
      marginMode: 'cross' | 'isolated';
      /**
       * Limit only: tick rounding chosen by the caller (perpLimitCloseBandPx
       * — inward once clamped to the band edge); absent = the concession
       * direction below
       */
      priceRounding?: 'down' | 'up';
    },
  ): Promise<ExecOutcome> {
    const { row, account } = args;
    const clientOrderId = attemptClientOrderId(row.clientOrderId, args.attempt);
    // An existing child order for this generation was already closed out by
    // recoverAttempt at the start of placeClose

    // Attribution inherits the opening order's strategy (same rule as the
    // option side, see attributionSourceOf; attached / standalone orders
    // without a source leave it empty)
    const attributionSource = attributionSourceOf(row);
    const attribution = attributionSource
      ? await db.query.orders.findFirst({
          where: eq(orders.id, attributionSource),
          columns: { templateId: true, templateVersion: true },
        })
      : undefined;

    const [pending] = await db
      .insert(orders)
      .values({
        userId: row.userId,
        exchangeAccountId: account.id,
        exchange: row.exchange,
        simulated: account.simulated,
        marketType: 'perp',
        symbol: row.symbol,
        clientOrderId,
        side: order.side,
        ...(attribution?.templateId
          ? {
              templateId: attribution.templateId,
              templateVersion: attribution.templateVersion,
            }
          : {}),
        type: order.type,
        timeInForce: order.tif,
        reduceOnly: true,
        // The placed close order's margin mode comes from the live position
        // row (same source as order.marginMode). Leverage isn't written: it is
        // a property of the position, not a parameter this order declares
        marginMode: order.marginMode,
        conditionalOrderId: row.id,
        price: order.px ?? null,
        quantity: decStr(qty),
        // GTC limit close orders carry a TTL (ttlScan closes them out + they
        // don't reserve closable qty forever); IOC doesn't need one
        ...(order.tif === 'gtc'
          ? { ttlMinutes: CONDITIONAL_LIMIT_TTL_MINUTES }
          : {}),
        raw: {
          priceOption: `conditional_${args.reason}`,
          conditionalId: row.id,
          marginMode: order.marginMode,
        },
      })
      .returning();
    if (!pending)
      return { ok: false, retriable: true, error: 'persist_failed' };

    try {
      const placed = await withTimeout(
        client.placeOrder({
          ref,
          side: order.side,
          type: order.type,
          quantity: decStr(qty),
          ...(order.px ? { price: order.px } : {}),
          /**
           * **Directional** tick rounding of the order price (audit
           * 2026-09-03): the adapter defaults to nearest rounding, but this
           * price was deliberately conceded toward the easier-to-fill side
           * (the established semantics of `limitPriceFromOffsetPct`: sell to
           * close concedes down, buy to close a short concedes up). Nearest
           * rounding pulls it back by half a tick, and when the concession is
           * under one tick **wipes it out entirely** — the limit SL rests back
           * at the trigger price, never fills in a falling market, and the
           * protection vanishes at TTL.
           * Direction matches the concession: sell floors, buy ceils — only
           * ever easier to fill, never harder. Exception: a price clamped to
           * the band edge rounds inward (order.priceRounding, #1497).
           */
          ...(order.type === 'limit'
            ? {
                priceRounding:
                  order.priceRounding ??
                  ((order.side === 'sell' ? 'down' : 'up') as 'down' | 'up'),
              }
            : {}),
          timeInForce: order.tif,
          marginMode: order.marginMode,
          reduceOnly: true,
          clientOrderId,
        }),
        10_000,
      );

      let filledBase: string | undefined =
        Number(placed.filledQuantity) > 0 ? placed.filledQuantity : undefined;
      let status = placed.status;
      let avgFillPrice = placed.avgFillPrice;
      if (order.tif === 'ioc') {
        // Market IOC matching completes synchronously: read back for the real
        // filled qty (accepted ≠ filled)
        const confirmed = await this.confirmFinal(client, ref, placed.orderId);
        if (confirmed === 'unverified') {
          // Order accepted but filled qty unreadable: persist the order id
          // first (reconciliation closes out by it; filled qty carried in the
          // ack is still accepted — Deribit's ack is the full state), then
          // retry in the same generation per ack_unknown — never resend with
          // a new generation based on the ack's 0 fill

          await db
            .update(orders)
            .set({
              exchangeOrderId: placed.orderId,
              ...ackedPrice(placed),
              status,
              ...(filledBase ? { filledQuantity: filledBase } : {}),
              ...(avgFillPrice ? { avgFillPrice } : {}),
              updatedAt: new Date(),
            })
            .where(eq(orders.id, pending.id));
          return {
            ok: false,
            retriable: true,
            error: 'ioc_fill_unverified',
            keepGeneration: true,
          };
        }
        if (confirmed.final) {
          status = confirmed.final.status;
          filledBase = confirmed.final.filledQuantity;
          avgFillPrice = confirmed.final.avgFillPrice;
        }
      }
      await db
        .update(orders)
        .set({
          exchangeOrderId: placed.orderId,
          ...ackedPrice(placed),
          status,
          ...(filledBase ? { filledQuantity: filledBase } : {}),
          ...(avgFillPrice ? { avgFillPrice } : {}),
          updatedAt: new Date(),
        })
        .where(eq(orders.id, pending.id));

      if (order.tif === 'ioc') {
        const filled = Number(filledBase ?? 0);
        if (!(filled >= qty * FILL_COMPLETE_RATIO)) {
          // The part of this order that filled is itself a real fill: when
          // the retry top-up succeeds, "executed" reports only the top-up
          // order, and on failure the copy says "not accepted" — neither side
          // would mention it again (#428)
          notifyEngineOrderFill(pending, {
            filledQuantity: filledBase ?? '0',
            avgFillPrice,
            status,
          });
          return {
            ok: false,
            retriable: true,
            error: `ioc_partial:${filledBase ?? 'unknown'}/${decStr(qty)}`,
          };
        }
      }
      console.log(
        `[audit] perp conditional executed id=${row.id} kind=${row.kind} reason=${args.reason} order=${pending.id} clOrdId=${clientOrderId} exOrdId=${placed.orderId} symbol=${row.symbol} side=${order.side} px=${auditPx(order.px, placed)} qty=${decStr(qty)} tif=${order.tif}`,
      );
      return {
        ok: true,
        placed: true,
        localOrderId: pending.id,
        ...(filledBase ? { filledBase } : {}),
        // Average fill price: one half of the notification's PnL line (the
        // other half is the pre-close position entry price)
        ...(avgFillPrice ? { avgFillPrice } : {}),
        // An IOC reaching here has necessarily been read back as fully filled
        // (otherwise it turned into an ioc_partial retry above); a GTC counts
        // as closeComplete only when fully filled on acceptance (marketable
        // limit) — accepted ≠ filled
        closeComplete:
          order.tif === 'ioc'
            ? true
            : Number(filledBase ?? 0) >= qty * FILL_COMPLETE_RATIO,
      };
    } catch (err) {
      // Same rule as the option placeSell: only an explicit rejection is
      // final; an unknown outcome stays pending + keepGeneration (closing
      // twice = risk of opening the opposite way; reduceOnly is the last
      // gate, but never rely on it as the first)
      if (err instanceof PreWriteTimeoutError) {
        return this.settleNotSubmitted(pending, row.id, err);
      }
      const rejected =
        err instanceof InvalidOrderError ||
        err instanceof AuthError ||
        err instanceof PermissionError;
      // Placement rejected on auth: record the account fault window and
      // notify the user (#416)
      noteEngineAuthFailure(account.id, err);
      const rejectReason = rejected
        ? err instanceof InvalidOrderError
          ? err.reason
          : err.name
        : 'ack_unknown';
      await db
        .update(orders)
        .set({
          ...(rejected ? { status: 'rejected' as const } : {}),
          rejectReason,
          updatedAt: new Date(),
        })
        .where(eq(orders.id, pending.id))
        .catch(() => {});
      if (
        err instanceof InvalidOrderError &&
        err.reason === 'DUPLICATE_CLIENT_ORDER_ID'
      ) {
        const reconciled = await this.reconcile(client, ref, pending);
        if (reconciled.state !== 'not_placed') {
          return this.closeFromReconciled(client, ref, pending, reconciled);
        }
      }
      /**
       * #1497: a limit close refused for its price band is a market-relative
       * condition, not a parameter error — the band rolls with the mark, and
       * the next attempt re-reads it and clamps again (perpLimitCloseBandPx).
       * As a plain reject it used to be retriable:false, writing the SL leg
       * failed on the first try at the moment protection mattered most.
       * Definitely not placed (an explicit reject), so a hard retry under a
       * new generation; exhausted tp/sl legs return to active monitoring.
       */
      if (
        order.type === 'limit' &&
        err instanceof InvalidOrderError &&
        err.reason === 'PRICE_OUT_OF_RANGE'
      ) {
        console.warn(
          `[executor] perp limit close outside price band, retrying id=${row.id} order=${pending.id} px=${order.px}: ${errMsg(err)}`,
        );
        return { ok: false, retriable: true, error: errMsg(err) };
      }
      if (rejected) return { ok: false, retriable: false, error: errMsg(err) };
      console.warn(
        `[executor] perp close ack unknown id=${row.id} order=${pending.id} clOrdId=${clientOrderId}: ${errMsg(err)}`,
      );
      return {
        ok: false,
        retriable: true,
        error: `ack_unknown: ${errMsg(err)}`,
        keepGeneration: true,
      };
    }
  }

  /**
   * Pre-launch audit #1: close qty grid (lot step + minimum, in base).
   * **Same source** as executeEntry's affordableBaseQty: the option chain
   * quote (lotSize / minTradeSize, falling back to the contract multiplier).
   * Expiry time / settlement type are parsed back from the unified symbol
   * (same as optionExpiryTsFromSymbol on the attach path; USD-margined heads
   * carry `_USD*`), falling back to the conditional row's expiresAt when
   * parsing fails.
   * Anything unavailable returns undefined and the caller soft-fails and keeps
   * monitoring — never place with an unknown grid.
   */
  private async closeQtyGrid(
    ref: InstrumentRef,
    marketEnv: MarketEnv,
    fallbackExpiryTs?: number,
  ): Promise<{ step: number; minBase: number } | undefined> {
    const expiryTs = optionExpiryTsFromSymbol(ref.symbol) ?? fallbackExpiryTs;
    if (!expiryTs) return undefined;
    const head = ref.symbol.split('-')[0] ?? '';
    const underlying = (head.split('_')[0] ?? 'BTC') as OptionUnderlying;
    const settle: OptionSettle = head.includes('_USD') ? 'usd' : 'coin';
    try {
      const chain = await withTimeout(
        getPublicClient(ref.exchange, marketEnv).getOptionChain(
          underlying,
          expiryTs,
          settle,
        ),
        10_000,
      );
      const quote = chain.quotes.find((q) => q.ref.symbol === ref.symbol);
      if (!quote) return undefined;
      const multiplier = Number(quote.contractMultiplier ?? 0);
      const step =
        Number(quote.lotSize ?? 0) > 0 ? Number(quote.lotSize) : multiplier;
      if (!(step > 0)) return undefined;
      const minBase =
        Number(quote.minTradeSize ?? 0) > 0 ? Number(quote.minTradeSize) : step;
      return { step, minBase };
    } catch (e) {
      console.warn(
        `[executor] close qty grid unavailable ${ref.symbol}: ${errMsg(e)}`,
      );
      return undefined;
    }
  }

  /**
   * Qty already closed by this conditional order (retry suffixes included),
   * in base
   */
  /**
   * Qty each of several legs has already closed (public). monitor's staged TP
   * reaping must judge "did this group of TPs really close the position" by
   * **real filled qty**, not by summing ratioPct (audit H7).
   * The only criterion is closedSoFarForLegs in `@hoko/tpsl-domain`
   * (2026-09-25 review item 1).
   */
  async closedByLegs(legIds: string[]): Promise<Map<string, number>> {
    return closedSoFarForLegs(db, legIds);
  }

  /**
   * Shrink the target qty base per the lot ledger (Issue #521): deduct
   * **manual closes** on this order (or batch) after the base was fixed —
   * closed by the user inside the platform, and for options also in the
   * exchange app. Without it, with A and B at 0.5 each and 0.3 manually
   * closed (FIFO-booked to A), A's SL would still close 0.5, and the extra
   * 0.3 belongs to B.
   *
   * Only manual closes are deducted, rather than taking the min of ledger
   * remainder and base: the remainder also includes qty closed by protection
   * legs themselves (including other orders' protection legs booked here by
   * FIFO), which the target already deducts as group closed qty; deducting it
   * again makes the SL close too little and leaves the position unprotected.
   * Criterion and baseline rationale: ledger-basis.ts in @hoko/tpsl-domain;
   * the denominator for staged reaping (monitor.stagedReapBase) goes through
   * here too.
   *
   * Only ever shrinks. Ledger unreadable / no batch for this order / legacy
   * leg without a baseline → returned unchanged (no worse than before
   * shrinking); a query error also falls back, so ledger faults never block
   * the SL.
   */
  async ledgerShrunkBase(row: ConditionalRow, base: number): Promise<number> {
    const basis = ledgerBasisOf(row);
    if (!basis || !(base > 0)) return base;
    const spec = row.spec;
    const frozen =
      (spec.kind === 'tp' || spec.kind === 'sl') && spec.baseQty !== undefined;
    const markRaw =
      frozen && (spec.kind === 'tp' || spec.kind === 'sl')
        ? spec.baseManualClosed
        : undefined;
    // Legacy frozen legs have no baseline: skip the query (the result would
    // necessarily be the original base)
    if (frozen && markRaw === undefined) return base;
    let manualNow: number | undefined;
    try {
      manualNow = (
        await manualClosedByBasis(db, {
          exchangeAccountId: row.exchangeAccountId,
          symbol: row.symbol,
          marketType: rowMarketType(row),
          by: basis.by,
          ids: [basis.id],
        })
      ).get(basis.id);
    } catch (e) {
      console.warn(
        `[executor] ledger basis unavailable id=${row.id} ${basis.by}=${basis.id}: ${errMsg(e)}; using unshrunk base=${base}`,
      );
      return base;
    }
    const shrunk = effectiveCloseBase({
      base,
      frozen,
      ...(markRaw !== undefined ? { mark: Number(markRaw) } : {}),
      ...(manualNow !== undefined ? { manualNow } : {}),
    });
    if (shrunk < base) {
      console.log(
        `[audit] close base shrunk by manual closes id=${row.id} kind=${row.kind} ${basis.by}=${basis.id} base=${base} -> ${shrunk} manualNow=${manualNow} mark=${markRaw ?? 0}`,
      );
    }
    return shrunk;
  }

  /**
   * Close target qty = base × ratio − closed qty. **A whole leg (ratio 100)
   * deducts everything closed in its group; a staged leg deducts only its
   * own** (audit M2; rationale in executeCloseIn).
   *
   * It is a separate function because it's computed twice: once outside the
   * lock purely as the fast "already closed, don't contend" exit, and once
   * inside the lock (after cancelling sibling legs / clearing) as the basis
   * for placement — the closed qty read outside the lock doesn't include what
   * a group leg just filled inside it.
   *
   * `attempt` is this execution's generation: child orders of **this
   * generation** don't count as the last stage's "sibling stages in flight"
   * (#544). Such an order is the unknown-outcome one left by the previous
   * round's ack_unknown / unverified IOC fill, and belongs to recoverAttempt
   * inside the lock, which reconciles by the original clientOrderId — if
   * found, accept its fill; if the exchange definitely doesn't have it,
   * close out, switch generation and re-place by the real remainder. It used
   * to be deducted as in flight, making the last stage's target ≤ 0, so
   * this returned already_done outside the lock and the leg closed as done
   * without ever reaching reconciliation: if that order never actually went
   * out, the last stage was lost forever (for a staged SL, part of the
   * position silently loses its SL, with no alert).
   * **Only this generation is excluded**: while an earlier generation's GTC
   * child order of this leg is still resting it must still be deducted (the
   * original intent of batch 5 item 2, otherwise another order stacks up);
   * on the in-lock call this generation's order can't exist (if it did,
   * recoverAttempt took it first), so the exclusion is a no-op and both calls
   * agree.
   */
  private async closeTarget(
    row: ConditionalRow,
    ratioPct: number,
    baseFilled: number,
    attempt: number,
  ): Promise<number> {
    // Load half here (DB reads); compute half is computeCloseTarget in
    // close-sizing.ts (#1483)
    return computeCloseTarget({
      row,
      ratioPct,
      baseFilled,
      reads: await this.closeTargetReads(row, ratioPct, attempt),
    });
  }

  /** Load half of closeTarget: the reads its shape needs (see closeTarget) */
  private async closeTargetReads(
    row: ConditionalRow,
    ratioPct: number,
    attempt: number,
  ): Promise<CloseTargetReads> {
    const shape = closeTargetShape(row, ratioPct);
    if (shape.shape === 'whole_leg') {
      return {
        shape: 'whole_leg',
        groupClosed: await this.closedByGroup(shape.groupId),
      };
    }
    if (shape.shape === 'staged') {
      // Staged leg: the last stage absorbs the dust earlier stages floored
      // away (see lastStageTarget), and the total never exceeds the group's
      // remainder (see capToGroupRemaining, #695). Closed qty for the whole
      // group comes from one GROUP BY
      const groupLegs = await db.query.conditionalOrders.findMany({
        where: and(
          eq(conditionalOrders.groupId, shape.groupId),
          inArray(conditionalOrders.kind, ['tp', 'sl']),
        ),
        columns: { id: true, kind: true, status: true, spec: true },
      });
      const groupIds = groupLegs.map((s) => s.id);
      const closed = await closedSoFarForLegs(db, groupIds);
      const ownAttempts = attemptClientOrderIdAliases(
        row.clientOrderId,
        attempt,
      );
      return {
        shape: 'staged',
        stageIndex: shape.stageIndex,
        groupLegs,
        closed,
        children: await childOrdersForLegs(db, groupIds),
        ownAttempts,
      };
    }
    return {
      shape: 'single',
      ownClosed: (await closedSoFarForLegs(db, [row.id])).get(row.id) ?? 0,
    };
  }

  /**
   * Cumulative filled qty of child orders placed by the group's tp/sl legs
   * (audit M2). A ratio-100 whole leg deducts this so it doesn't re-close
   * what the group's TPs already closed (the excess would land on other
   * batches).
   */
  private async closedByGroup(groupId: string): Promise<number> {
    const legs = await db.query.conditionalOrders.findMany({
      where: and(
        eq(conditionalOrders.groupId, groupId),
        inArray(conditionalOrders.kind, ['tp', 'sl']),
      ),
      columns: { id: true },
    });
    /**
     * The only closed-qty criterion is tpsl-domain's `closedSoFarForLegs`
     * (2026-09-25 review item 1): this used to have its own lineage query
     * `clOrdId = base OR LIKE base||'r%'`, coexisting with the domain layer's
     * "`conditional_order_id` first, lineage only for old rows" — the results
     * are identical today, but any change where "child clOrdId is no longer
     * derived from the leg clOrdId" would silently fork the executor's target
     * qty from the breakeven / reaping criteria. As a bonus, the per-leg N+1
     * becomes one GROUP BY.
     */
    const closed = await closedSoFarForLegs(
      db,
      legs.map((l) => l.id),
    );
    let total = 0;
    for (const v of closed.values()) total += v;
    return total;
  }

  /**
   * Cancel in-flight close orders placed by **sibling legs in the same
   * group** (audit 2026-09-03, high severity; reproduced on Bitget).
   *
   * Perp closable-qty reservations count only reduceOnly orders (audit H6:
   * the user's own plain limit sells mustn't count, that would starve the
   * SL) — yet a TP leg's own GTC close order **is** reduceOnly. So this chain
   * holds: TP triggers and places a limit order → rests with zero fill
   * (`closeComplete` isn't true, so OCO reaping leaves it) → market reverses,
   * SL triggers → `closable = position − reserved = 0` → `nothing_closable`
   * soft retry → until that resting order's 30-minute TTL expires, the SL
   * can't send a single order. Verified: the template "TP = limit + SL =
   * trailing" reproduces it via the product path.
   *
   * Why cancelling is fine here while H6's "no clearing for perps" still
   * holds: H6 rejected cancelling **the user's own** orders, since reduceOnly
   * already prevents overselling and there's no compelling reason to cancel.
   * What's cancelled here are **child orders placed by our own sibling legs in
   * the same OCO group** — they close the very same batch, so when a ratio-100
   * whole leg wants to "close whatever is left of this batch", the part
   * another leg has resting should give way. Scope is limited to the group;
   * orders the user placed elsewhere are never touched.
   *
   * **Only for ratio-100 whole legs** (the caller's criterion): each stage of
   * a staged TP is an independent slice of the base (audit M2), and
   * cancelling TP2's resting order when TP1 triggers would discard TP2's
   * close intent.
   *
   * Cancels go through `cancelLocalOrder`: it reads back filled qty (audit
   * M4) — cancelled ≠ nothing filled, and blindly writing a final state would
   * underestimate closed qty and inflate the next generation's target.
   * Fail-open throughout: a failed cancel doesn't block this close (worst
   * case is the status quo — closable still reserved, retried upstream as
   * nothing_closable).
   * Returns the number successfully closed out.
   */
  private async cancelSiblingCloseOrders(
    account: AccountRow,
    row: ConditionalRow,
    held?: () => boolean,
  ): Promise<number> {
    if (!row.groupId) return 0;
    const siblings = await db.query.conditionalOrders.findMany({
      where: and(
        eq(conditionalOrders.groupId, row.groupId),
        ne(conditionalOrders.id, row.id),
      ),
      columns: { id: true },
    });
    if (!siblings.length) return 0;
    const kids = await db.query.orders.findMany({
      where: and(
        inArray(
          orders.conditionalOrderId,
          siblings.map((s) => s.id),
        ),
        inArray(orders.status, [...OPEN_STATUSES]),
      ),
    });
    if (!kids.length) return 0;
    if (kids.length > CONFLICT_CANCEL_MAX) {
      console.warn(
        `[executor] sibling close orders truncated id=${row.id} group=${row.groupId} total=${kids.length} cancelling=${CONFLICT_CANCEL_MAX}（余量仍计入 reserved，下一轮继续清）`,
      );
    }
    let canceled = 0;
    for (const kid of kids.slice(0, CONFLICT_CANCEL_MAX)) {
      // The lock is gone (#1571): stop before the next cancel
      if (held && !held()) break;
      const outcome = await this.cancelLocalOrder(
        account,
        kid,
        'canceled',
      ).catch((e) => {
        console.warn(
          `[executor] sibling close cancel threw id=${row.id} order=${kid.id}: ${errMsg(e)}`,
        );
        return 'failed' as const;
      });
      // The only question here is "is it still resting on the exchange": both
      // _unverified states also count as freeing closable qty (a row with
      // unverified filled qty stays in flight and still counts as reserved;
      // reconciliation / the TTL scan close it out later)
      if (outcome === 'failed') {
        console.warn(
          `[executor] sibling close cancel failed id=${row.id} order=${kid.id} exOrdId=${kid.exchangeOrderId}（可平量仍被它占用）`,
        );
        continue;
      }
      canceled += 1;
    }
    if (canceled) {
      console.log(
        `[audit] sibling close orders canceled id=${row.id} kind=${row.kind} group=${row.groupId} count=${canceled}（为整腿平仓让出可平量）`,
      );
    }
    return canceled;
  }

  /**
   * Audit E1: cancel the user's own in-flight sell orders on the same
   * contract (per the exchange's open list, foreign orders included).
   * Fail-open throughout: a failed lookup/cancel doesn't block this close;
   * worst case is the status quo (closable still reserved, upstream retries
   * / keeps monitoring as nothing_closable; see audit E8), but preprocessing
   * must never lock the SL out. Returns the number successfully cancelled.
   */

  private async cancelSellConflicts(
    client: PrivateTradingClient,
    ref: InstrumentRef,
    row: ConditionalRow,
    account: AccountRow,
    held?: () => boolean,
  ): Promise<number> {
    let open: Awaited<ReturnType<typeof client.getOpenOrders>>;
    try {
      open = await withTimeout(client.getOpenOrders('option'), 8_000);
    } catch (e) {
      console.warn(
        `[executor] sell conflict scan failed id=${row.id} symbol=${row.symbol}: ${errMsg(e)}`,
      );
      return 0;
    }
    const conflicts = open.filter(
      (o) => o.ref.symbol === ref.symbol && o.side === 'sell',
    );
    if (conflicts.length > CONFLICT_CANCEL_MAX) {
      console.warn(
        `[executor] sell conflicts truncated id=${row.id} symbol=${row.symbol} total=${conflicts.length} cancelling=${CONFLICT_CANCEL_MAX}（余量计入 reserved，下一轮继续清）`,
      );
    }
    let canceled = 0;
    for (const o of conflicts.slice(0, CONFLICT_CANCEL_MAX)) {
      // The lock is gone (#1571): stop before the next cancel
      if (held && !held()) break;
      /**
       * Orders with a local row are cancelled through `cancelLocalOrder`,
       * exactly like the perp path's sibling cancels (cancelSiblingCloseOrders,
       * audit M4) — #1478. This used to cancel and then blindly write
       * `status: 'canceled'`, leaving `filled_quantity` at whatever the row
       * last held: a conflicting sell that **partially filled** before the
       * cancel was recorded locally as 0 filled, and once final, api's
       * reconciliation (it only scans in-flight rows) never came back for it.
       * That fill is real closed qty: `closedSoFarForLegs` sums exactly this
       * column, so the recomputed target right after this clearing (see
       * placeClose) would over-close, and the user never got the fill notice.
       * cancelLocalOrder reads back the real filled qty / terminal state,
       * writes it, fires the fill notification (#428) — the only follow-up
       * the perp path does; position lots are rebuilt by api from orders /
       * exchange fills, nothing in engine writes them on a cancel — and on
       * OrderGone reads back too (gone = just filled **or** already
       * cancelled; don't assume which). A failed read-back leaves the row in
       * flight (still reserved, picked up by reconciliation) instead of
       * writing a guessed final state.
       *
       * It builds its own client from the account (cancelClientFor) rather
       * than reusing this one: cancelAndSettle closes its client when done,
       * and this one still serves the rest of placeClose. No lock is taken
       * inside, so the close-lock-outer order is unchanged.
       */
      // 'unknown' (lookup failed) and a row whose order id disagrees with the
      // open list fall through to the plain cancel below: freeing the exit
      // matters more, but nothing is written — the row, if any, stays in
      // flight and reconciliation reads its real fills
      const local = await this.conflictLocalRow(row, ref, o);
      if (
        local &&
        local !== 'unknown' &&
        (!local.exchangeOrderId || local.exchangeOrderId === o.orderId)
      ) {
        // No order id = accepted but the order id write-back failed (audit
        // E2): the clientOrderId path also backfills the order id
        const settle = local.exchangeOrderId
          ? this.cancelLocalOrder(account, local, 'canceled')
          : this.cancelLocalOrderByClientId(account, local, 'canceled');
        const outcome = await settle.catch((e) => {
          console.warn(
            `[executor] sell conflict cancel threw id=${row.id} order=${local.id}: ${errMsg(e)}`,
          );
          return 'failed' as const;
        });
        // Counted like the previous behavior: only our own successful cancels
        // (canceled_unverified is still "no longer resting"); gone* = the
        // conflict resolved itself, failed = may still be resting
        if (outcome === 'failed') {
          console.warn(
            `[executor] sell conflict cancel failed id=${row.id} order=${local.id} exOrdId=${o.orderId}`,
          );
          continue;
        }
        if (outcome === 'gone' || outcome === 'gone_unverified') continue;
        canceled += 1;
        console.log(
          `[audit] conditional sell conflict canceled id=${row.id} order=${local.id} exOrdId=${o.orderId} symbol=${ref.symbol} outcome=${outcome}`,
        );
        continue;
      }
      // Foreign order (placed elsewhere, no local row): nothing to write back
      // (also the fallback for the two undecidable cases above)
      try {
        await withTimeout(
          client.cancelOrder(ref, { orderId: o.orderId }),
          10_000,
        );
      } catch (err) {
        // OrderGone = just filled / already cancelled, the conflict resolved
        // itself; other failures don't block
        if (!(err instanceof OrderGoneError)) {
          console.warn(
            `[executor] sell conflict cancel failed id=${row.id} exOrdId=${o.orderId}: ${errMsg(err)}`,
          );
        }
        continue;
      }
      canceled += 1;
      console.log(
        `[audit] conditional sell conflict canceled id=${row.id} exOrdId=${o.orderId} symbol=${ref.symbol}`,
      );
    }
    return canceled;
  }

  /**
   * The local `orders` row behind one conflicting open sell, if any.
   * Matched by order id, or by clientOrderId for rows whose order id
   * write-back failed (audit E2; same two keys scanForeignSellReserved treats
   * as local). `null` = foreign order; `'unknown'` = the lookup failed.
   */
  private async conflictLocalRow(
    row: ConditionalRow,
    ref: InstrumentRef,
    o: { orderId: string; clientOrderId?: string | undefined },
  ): Promise<OrderRow | null | 'unknown'> {
    try {
      const found = await db.query.orders.findFirst({
        where: and(
          eq(orders.userId, row.userId),
          // The open list came from this account's client: only touch this
          // account's local rows (#829)
          eq(orders.exchangeAccountId, row.exchangeAccountId),
          eq(orders.exchange, ref.exchange),
          eq(orders.marketType, 'option'),
          o.clientOrderId
            ? or(
                eq(orders.exchangeOrderId, o.orderId),
                eq(orders.clientOrderId, o.clientOrderId),
              )
            : eq(orders.exchangeOrderId, o.orderId),
        ),
      });
      return found ?? null;
    } catch (e) {
      console.warn(
        `[executor] sell conflict local row lookup failed id=${row.id} exOrdId=${o.orderId}: ${errMsg(e)}`,
      );
      return 'unknown';
    }
  }

  /**
   * Pre-launch audit #2-R2: scan the exchange's open list and compute the qty
   * reserved by **foreign** (no local in-flight row) same-contract sell orders
   * (the pure arithmetic for matching and dedupe is in
   * foreignSellReservedQty).
   * A scan failure is fail-open and returns 0 — degrading to the purely local
   * definition (the pre-change status quo), the same trade-off as
   * cancelSellConflicts: preprocessing never locks the exit out.
   */
  private async scanForeignSellReserved(
    client: PrivateTradingClient,
    ref: InstrumentRef,
    accountId: string,
  ): Promise<number> {
    let open: Awaited<ReturnType<typeof client.getOpenOrders>>;
    try {
      open = await withTimeout(client.getOpenOrders('option'), 8_000);
    } catch (e) {
      console.warn(
        `[executor] foreign sell scan failed ${ref.symbol}: ${errMsg(e)}（fail-open，退回本地占用口径）`,
      );
      return 0;
    }
    // Local in-flight rows = the two-key exemption set (reservedCloseQty
    // already counts them; folding them in again would double count)
    const local = await db.query.orders.findMany({
      where: and(
        eq(orders.exchangeAccountId, accountId),
        eq(orders.marketType, 'option'),
        eq(orders.symbol, ref.symbol),
        eq(orders.side, 'sell'),
        inArray(orders.status, [...OPEN_STATUSES]),
      ),
      columns: { exchangeOrderId: true, clientOrderId: true },
    });
    const foreign = foreignSellReservedQty({
      open: open.map((o) => ({
        symbol: o.ref.symbol,
        side: o.side,
        orderId: o.orderId,
        ...(o.clientOrderId ? { clientOrderId: o.clientOrderId } : {}),
        quantity: Number(o.quantity),
        filledQuantity: Number(o.filledQuantity),
      })),
      symbol: ref.symbol,
      localExchangeOrderIds: new Set(
        local
          .map((r) => r.exchangeOrderId)
          .filter((id): id is string => Boolean(id)),
      ),
      localClientOrderIds: new Set(local.map((r) => r.clientOrderId)),
    });
    if (foreign > 1e-12) {
      console.log(
        `[audit] foreign sell orders reserve close qty symbol=${ref.symbol} qty=${decStr(foreign)}`,
      );
    }
    return foreign;
  }

  /** Qty reserved by in-flight orders in the close direction: closable = live
   *  position − this reservation (same definition as api).
   *  Options are always ('option','sell'); perp derives the close side from
   *  the position side. */
  private async reservedCloseQty(
    accountId: string,
    symbol: string,
    marketType: 'option' | 'perp',
    side: 'buy' | 'sell' = 'sell',
  ): Promise<number> {
    /**
     * **Perp counts only reduceOnly orders** (audit H6, 2026-09-02).
     *
     * This reservation serves different purposes for the two market types
     * (see the comment at the top of market-profiles/perp.ts):
     * - Options have no reduceOnly, so the reservation is the **only** guard
     *   against overselling / naked shorts, and every in-flight sell on the
     *   contract must count;
     * - For perps, overselling is hard-guarded by exchange-side reduceOnly,
     *   leaving the reservation one purpose — "keep multiple child-order
     *   generations of one leg from overlapping targets", and those child
     *   orders are all reduceOnly.
     *
     * Counting the user's own plain limit orders too, as for options, starves
     * the SL: long 1 BTC with the user's 1 BTC limit sell at +10%; when price
     * breaks the SL line, closable = 1 − 1 = 0 → `nothing_closable` is in
     * SOFT_RETRY_REASONS, so it backs off and retries, falls back to active
     * monitoring when exhausted, and even at −20% not a single close order has
     * gone out, the log just a string of "nothing to execute". And that limit
     * sell never goes away on its own.
     *
     * "Clear like options do" was rejected: it would cancel the user's own TP
     * orders, and perps have no compelling reason to cancel — reduceOnly
     * already prevents overselling.
     */
    const rows = await db.query.orders.findMany({
      where: and(
        eq(orders.exchangeAccountId, accountId),
        eq(orders.marketType, marketType),
        eq(orders.symbol, symbol),
        eq(orders.side, side),
        inArray(orders.status, [...OPEN_STATUSES]),
        ...(marketType === 'perp' ? [eq(orders.reduceOnly, true)] : []),
      ),
      columns: { quantity: true, filledQuantity: true },
    });
    return rows.reduce(
      (acc, r) =>
        acc + Math.max(0, Number(r.quantity) - Number(r.filledQuantity)),
      0,
    );
  }

  /**
   * `BOOK_UNAVAILABLE` when the read itself failed (timeout, rate limit,
   * network) — distinct from a book that was read and is empty. Both used to
   * come back as `undefined` and both surfaced as `no_liquidity`; demo
   * 2026-11-22: a Deribit SL retried twice as "no tradable quote" while the
   * book had a bid, because the public get_order_book was rate limited.
   */
  private async book(
    ref: InstrumentRef,
    marketEnv: MarketEnv,
  ): Promise<
    | { bids: [string, string][]; asks: [string, string][] }
    | typeof BOOK_UNAVAILABLE
  > {
    try {
      return await withTimeout(
        getPublicClient(ref.exchange, marketEnv).getOrderBook(ref, 5),
        8_000,
      );
    } catch (e) {
      console.warn(`[executor] book failed ${ref.symbol}: ${errMsg(e)}`);
      return BOOK_UNAVAILABLE;
    }
  }

  /**
   * Audit T3: current price band. Capability-gated (not implemented = no
   * band); failure only warns — this information only makes the clamped price
   * more valid, and without it behavior falls back to the pre-change one,
   * never blocking the close.
   */
  private async priceBand(
    ref: InstrumentRef,
    marketEnv: MarketEnv,
  ): Promise<PriceLimit | undefined> {
    const client = getPublicClient(ref.exchange, marketEnv);
    if (!client.getPriceLimit) return undefined;
    try {
      return await withTimeout(client.getPriceLimit(ref), 5_000);
    } catch (e) {
      console.warn(`[executor] price band failed ${ref.symbol}: ${errMsg(e)}`);
      return undefined;
    }
  }

  async bookTop(
    ref: InstrumentRef,
    marketEnv: MarketEnv,
    side: 'bids' | 'asks',
  ): Promise<string | undefined | typeof BOOK_UNAVAILABLE> {
    const book = await this.book(ref, marketEnv);
    if (book === BOOK_UNAVAILABLE) return BOOK_UNAVAILABLE;
    const top = book[side][0]?.[0];
    return top && Number(top) > 0 ? top : undefined;
  }

  /**
   * Write local pending → place → write back; IOC adds a final-state
   * read-back. Idempotency: reconciling an existing clientOrderId happens at
   * the start of placeClose (recoverAttempt)
   */
  private async placeSell(
    client: PrivateTradingClient,
    args: {
      row: ConditionalRow;
      account: AccountRow;
      attempt: number;
      reason: string;
    },
    ref: InstrumentRef,
    qty: number,
    px: string,
    tif: 'gtc' | 'ioc',
    posMarginMode?: 'cross' | 'isolated' | 'cash',
    /**
     * Conservative rounding direction when sitting on the price band edge
     * (default nearest; see the comment at the call site)
     */
    priceRounding?: 'nearest' | 'down' | 'up',
  ): Promise<ExecOutcome> {
    const { row, account } = args;
    const clientOrderId = attemptClientOrderId(row.clientOrderId, args.attempt);
    // An existing child order for this generation was already closed out by
    // recoverAttempt at the start of placeClose

    // Attribution: close orders placed by tp/sl legs inherit the opening
    // order's strategy ("which strategy produced this close"); timed_close
    // doesn't (why: attributionSourceOf, shared with the perp writer).
    // Only the two columns are written, not orders.tpsl: a close order
    // doesn't carry a strategy, it **is** the strategy's execution, and the
    // executable parameters live in conditional_orders.spec (reachable via
    // this row's raw.conditionalId).
    const attributionSource = attributionSourceOf(row);
    const attribution = attributionSource
      ? await db.query.orders.findFirst({
          where: eq(orders.id, attributionSource),
          columns: { templateId: true, templateVersion: true },
        })
      : undefined;

    const [pending] = await db
      .insert(orders)
      .values({
        userId: row.userId,
        exchangeAccountId: account.id,
        exchange: row.exchange,
        simulated: account.simulated,
        marketType: 'option',
        symbol: row.symbol,
        clientOrderId,
        side: 'sell',
        ...(attribution?.templateId
          ? {
              templateId: attribution.templateId,
              templateVersion: attribution.templateVersion,
            }
          : {}),
        type: 'limit',
        timeInForce: tif,
        /**
         * Child order → leg link column. **The sole data source for six
         * criteria** (cancel setting / attach eligibility / rebinding /
         * managed legs in protection ratio / template propagation inflight /
         * excluding protection orders from order STP): one leg places several
         * generations of child orders, and judging by
         * conditional_orders.triggered_order_id (single-valued, overwritten
         * on reactivate) is bound to miss a previous generation's GTC sell
         * still resting on the exchange. Every path that creates child orders
         * must write this column; if one is missed, backfill SQL can only
         * rescue history.
         */
        conditionalOrderId: row.id,
        price: px,
        quantity: decStr(qty),
        /**
         * The column means "this order is a close", not "the exchange got
         * the flag" — same as the api's option close (audit H1,
         * option-order.ts). Passing it to the exchange stays
         * capability-gated below (Deribit only). Leaving it at the default
         * false made engine TP/SL sells show as opens in order and fill
         * history while the user's own close of the same position showed
         * 「只减仓」 (Deribit testnet, 2026-11-22: the exchange had
         * reduce_only=true, the row false).
         */
        reduceOnly: true,
        // Audit E13: GTC limit sells must carry a TTL, or they rest on the
        // book forever (ttlScan can't close them out, and they keep reserving
        // closable qty, squeezing out the SL). IOC matching completes
        // synchronously, no TTL needed.
        ...(tif === 'gtc' ? { ttlMinutes: CONDITIONAL_LIMIT_TTL_MINUTES } : {}),
        raw: {
          priceOption: `conditional_${args.reason}`,
          conditionalId: row.id,
        },
      })
      .returning();
    if (!pending)
      return { ok: false, retriable: true, error: 'persist_failed' };

    try {
      const placed = await withTimeout(
        client.placeOrder({
          ref,
          side: 'sell',
          type: 'limit',
          quantity: decStr(qty),
          price: px,
          timeInForce: tif,
          clientOrderId,
          ...(priceRounding ? { priceRounding } : {}),
          // tdMode is OKX-only semantics; the live position row's marginMode
          // takes precedence, closing a long defaults to cash
          ...(row.exchange === 'okx'
            ? { marginMode: posMarginMode ?? 'cash' }
            : {}),
          // Exchange-side reduce-only (capability-gated; effective on Deribit)
          ...(getAdapter(row.exchange).capabilities.orders.optionReduceOnly
            ? { reduceOnly: true }
            : {}),
        }),
        10_000,
      );

      // Accept the fill progress carried in the ack first: OKX's ack only
      // confirms acceptance (always open/0), but Deribit's private/sell ack is
      // a full order state — a GTC sell that crosses the book returns filled
      // + filled_amount on the spot. Ignoring it leaves the row stuck at
      // "filled but qty 0" forever (reconcileOrders doesn't re-fetch final
      // rows), so `closedSoFarForLegs` misses this close, the protection ratio
      // shows it as not closed, and retry logic closes again.
      let filledBase: string | undefined =
        Number(placed.filledQuantity) > 0 ? placed.filledQuantity : undefined;
      let status = placed.status;
      let avgFillPrice = placed.avgFillPrice;
      if (tif === 'ioc') {
        // IOC matching completes synchronously: read back once for the real
        // filled qty (accepted ≠ closed)
        const confirmed = await this.confirmFinal(client, ref, placed.orderId);
        if (confirmed === 'unverified') {
          // Order accepted but filled qty unreadable: persist the order id
          // first (reconciliation closes out by it; filled qty carried in the
          // ack is still accepted — Deribit's ack is the full state), then
          // retry in the same generation per ack_unknown — never resend with
          // a new generation based on the ack's 0 fill
          await db
            .update(orders)
            .set({
              exchangeOrderId: placed.orderId,
              ...ackedPrice(placed),
              status,
              ...(filledBase ? { filledQuantity: filledBase } : {}),
              ...(avgFillPrice ? { avgFillPrice } : {}),
              updatedAt: new Date(),
            })
            .where(eq(orders.id, pending.id));
          return {
            ok: false,
            retriable: true,
            error: 'ioc_fill_unverified',
            keepGeneration: true,
          };
        }
        if (confirmed.final) {
          status = confirmed.final.status;
          filledBase = confirmed.final.filledQuantity;
          avgFillPrice = confirmed.final.avgFillPrice;
        }
      }
      await db
        .update(orders)
        .set({
          exchangeOrderId: placed.orderId,
          ...ackedPrice(placed),
          status,
          ...(filledBase ? { filledQuantity: filledBase } : {}),
          ...(avgFillPrice ? { avgFillPrice } : {}),
          updatedAt: new Date(),
        })
        .where(eq(orders.id, pending.id));

      if (tif === 'ioc') {
        const filled = Number(filledBase ?? 0);
        if (!(filled >= qty * FILL_COMPLETE_RATIO)) {
          // Not fully filled: the monitor retries (recomputes the target and
          // sweeps a fresh book); the filled part is already booked.
          // As on the perp side, the filled part gets its own fill
          // notification (#428)
          notifyEngineOrderFill(pending, {
            filledQuantity: filledBase ?? '0',
            avgFillPrice,
            status,
          });
          return {
            ok: false,
            retriable: true,
            error: `ioc_partial:${filledBase ?? 'unknown'}/${decStr(qty)}`,
          };
        }
      }
      console.log(
        `[audit] conditional executed id=${row.id} kind=${row.kind} reason=${args.reason} order=${pending.id} clOrdId=${clientOrderId} exOrdId=${placed.orderId} symbol=${row.symbol} px=${auditPx(px, placed)} qty=${decStr(qty)} tif=${tif}`,
      );
      return {
        ok: true,
        placed: true,
        localOrderId: pending.id,
        ...(filledBase ? { filledBase } : {}),
        // Average fill price: one half of the notification's PnL line (the
        // other half is the pre-close position entry price)
        ...(avgFillPrice ? { avgFillPrice } : {}),
        /**
         * Same definition as perp (audit H7, option side, 2026-09-03): an IOC
         * reaching here is necessarily fully filled (otherwise it turned into
         * an ioc_partial retry above); a GTC counts as fully closed only when
         * fully filled on acceptance (marketable limit) — accepted ≠ filled.
         *
         * The option path used to **not return this field at all**, so the
         * OCO reaping criterion (requires `closeComplete === true`) never held
         * for options: after the TP closed the whole position, the group's SL
         * leg stayed active all the way to contract expiry. Verified on
         * Deribit.
         */
        closeComplete:
          tif === 'ioc'
            ? true
            : Number(filledBase ?? 0) >= qty * FILL_COMPLETE_RATIO,
      };
    } catch (err) {
      /**
       * Same rule as entry, **with heavier consequences on the exit side**:
       * timeouts / network errors / rate limits throw a plain Error, and the
       * sell may already be on the exchange. The original code wrote the local
       * row as rejected and returned an ordinary retriable failure, so
       * (1) `reservedCloseQty` stopped counting it as reserved (it only counts
       * in-flight states), and (2) the monitor bumped `state.attempts + 1` and
       * resent under a new clientOrderId — the same position got **sold
       * twice**, and overselling a bought option is a naked short. So an
       * unknown outcome always stays pending + `ack_unknown` (still in
       * OPEN_STATUSES, still counted as reserved), with `keepGeneration` so
       * the next round takes the reconcile branch above under the same
       * idempotency key.
       *
       * Pre-write read timeout (#560) is the exception: the sell definitely
       * didn't go out; see settleNotSubmitted.
       */
      if (err instanceof PreWriteTimeoutError) {
        return this.settleNotSubmitted(pending, row.id, err);
      }
      const rejected =
        err instanceof InvalidOrderError ||
        err instanceof AuthError ||
        err instanceof PermissionError;
      // Placement rejected on auth: record the account fault window and
      // notify the user (#416)
      noteEngineAuthFailure(account.id, err);
      const rejectReason = rejected
        ? err instanceof InvalidOrderError
          ? err.reason
          : err.name
        : 'ack_unknown';
      await db
        .update(orders)
        .set({
          ...(rejected ? { status: 'rejected' as const } : {}),
          rejectReason,
          updatedAt: new Date(),
        })
        .where(eq(orders.id, pending.id))
        .catch(() => {});
      if (
        err instanceof InvalidOrderError &&
        err.reason === 'DUPLICATE_CLIENT_ORDER_ID'
      ) {
        // The exchange already has this clientOrderId: the previous round was
        // actually accepted; reconcile as placed.

        // In this branch unknown also counts as accepted — "duplicate
        // clientOrderId" is itself the exchange confirming "this order
        // exists"; a failed lookup only means the order id can't be filled in
        const reconciled = await this.reconcile(client, ref, pending);
        if (reconciled.state !== 'not_placed') {
          return this.closeFromReconciled(client, ref, pending, reconciled);
        }
      }
      /**
       * #1515 (the option half of #1497): a close refused for the exchange's
       * price band is a market-relative condition, not a parameter error.
       * Option limit-price bands exist on both venues this path trades:
       * - OKX: `GET /api/v5/public/price-limit` covers instType `OPTION`
       *   (buyLmt / sellLmt; okx-api references/public-data-rest.md
       *   #public-data-rest-api-get-limit-price), out-of-band orders fail
       *   `51006` "order price is not within the price limit (max buy, min
       *   sell)" (references/error-codes.md), and on demo the option
       *   `minSell` can sit above the best bid (okx-api SKILL.md gotchas);
       * - Deribit: `public/ticker` carries min_price / max_price for options
       *   too, and out-of-band orders are **rejected** with 10005 / 10007
       *   (`price_too_low` / `price_too_high`, references/error-codes.md),
       *   not clamped as the spec text claims (deribit-api gotchas.md, 行情).
       * Both map to PRICE_OUT_OF_RANGE. As a plain reject this was
       * retriable:false and the monitor wrote the tp/sl leg failed on the
       * first try — the protection gone at the moment it fired.
       *
       * A retry can succeed **without** clamping, which is why this is a
       * retry and not just a clearer failure: the band rolls with the mark
       * while the order price doesn't track it the same way — a premium-axis
       * leg's GTC price hangs off the fixed trigger line, so an SL in a
       * falling market can see minSell drop past it on a later round; a
       * cross-axis leg re-reads the bid every attempt; an IOC sweep re-reads
       * book and band and re-clamps (the #1497 race: band moved between our
       * read and the exchange's check). When it can't (a concession wider
       * than the band in a flat market), the hard-retry budget runs out and a
       * tp/sl leg returns to active monitoring with a notification instead
       * of dying (monitor.failOrRetry). The GTC limit is still not clamped
       * (see clampToPriceBand) — that would rewrite the user's price into
       * one resting above the bid on OKX demo; unverified on a live band, so
       * left for a demo check rather than changed here.
       *
       * Definitely not placed (an explicit reject): a hard retry under a new
       * generation, no keepGeneration. The reason bucket also holds a few
       * non-band Deribit codes (10011 / 10026 / 10043 tick and precision,
       * 11054 post-only — never sent here); the adapter rounds to tick, so
       * those mean an adapter bug, and the cost is the same retry-then-
       * keep-monitoring loop the perp path already accepts — nothing is
       * placed.
       */
      if (
        err instanceof InvalidOrderError &&
        err.reason === 'PRICE_OUT_OF_RANGE'
      ) {
        console.warn(
          `[executor] option close outside price band, retrying id=${row.id} order=${pending.id} px=${px} tif=${tif}: ${errMsg(err)}`,
        );
        return { ok: false, retriable: true, error: errMsg(err) };
      }
      if (rejected) return { ok: false, retriable: false, error: errMsg(err) };
      console.warn(
        `[executor] close ack unknown id=${row.id} order=${pending.id} clOrdId=${clientOrderId}: ${errMsg(err)}`,
      );
      return {
        ok: false,
        retriable: true,
        error: `ack_unknown: ${errMsg(err)}`,
        keepGeneration: true,
      };
    }
  }

  /**
   * How a close order recovered by reconciliation is closed out (#430).
   *
   * On the normal path an IOC read back as not fully filled becomes an
   * `ioc_partial` retry (recompute target, sweep a fresh book); the
   * reconcile-recovery path (local row already exists after a crash /
   * `DUPLICATE_CLIENT_ORDER_ID`) used to close out directly as placed,
   * **skipping this check**: a market SL that only partly filled and happened
   * to hit an ack timeout had its leg treated as executed and closed as done,
   * leaving the rest of the position unprotected from then on, with no
   * follow-up task ever coming back to fix it.
   *
   * So IOC/FOK orders get the same criterion here, with the target being **the
   * qty persisted for that attempt** (`before.quantity`, in base like the
   * normal path's qty) — not this round's recomputed qty: after a partial
   * fill the position is smaller, the recomputed qty is smaller too, and "not
   * fully filled" would be misjudged as "fully filled".
   *
   * Unknown filled qty **never closes out as success** (same as reconcile's
   * unknown): retry in the same generation and check again next round.
   * "Duplicate clientOrderId" only proves the order exists, not that it fully
   * filled.
   *
   * GTC limit legs keep the original definition: resting on the book means the
   * goal is met; fill progress converges via reconciliation / cancel
   * read-back.
   */
  /**
   * Idempotent recovery for close legs: this generation's clientOrderId
   * already has a local child order (previous round's ack_unknown / crash
   * around placement / unreadable IOC read-back) → fully reconcile by the
   * original clientOrderId and **place no new order**.
   * Returns undefined = no child order for this generation yet; proceed as
   * usual.
   *
   * Must come **before** the position lookup, clearing and reservation
   * calculation (#530). It used to sit inside placeSell / placePerpCloseOrder
   * after all checks, so the unknown-outcome pending row was counted as
   * reserved by `reservedCloseQty`, the leg squeezed itself into
   * `nothing_closable` (soft failure), and the reconcile branch was never
   * reached; the soft failure then advanced the generation and nobody ever
   * looked that order up again — on OKX demo trading it turned out not to
   * exist on the exchange at all, yet it reserved the remaining position, and
   * fallback closes and same-contract opens were all rejected until api's
   * sync closed it out as canceled. Likewise `no_position` mustn't come
   * first: if that order actually filled and closed the whole position, a
   * position lookup first only says "no position", not "I closed it".
   *
   * Three states (see reconcile):
   * - placed     → closeFromReconciled (IOC also passes the fully-filled
   *                check);
   * - unknown    → retry in the same generation (keepGeneration), check
   *                again next round. Switching generation would change the
   *                clientOrderId — and the order possibly already on the
   *                exchange becomes an escaped second one;
   * - not_placed → reconcile already closed the local row as canceled (no
   *                longer reserved); this clientOrderId is used up, so return
   *                `attempt_id_burnt` for the monitor to switch generation
   *                and start over.
   *
   * Outcomes closed out this way carry no position entry price
   * (withPositionBasis): the position seen now is already post-fill, and
   * can't be found at all when fully closed — the notification's PnL line is
   * omitted per "can't compute, don't write".
   *
   * ## The generation carried across triggers (`args.carried`, #547 item 5)
   * After unknown-outcome retries run out, the leg returns to active without
   * switching generation (#530), so this order is only recovered at the
   * **next trigger**. It was placed against the previous trigger's base: a
   * whole-leg SL triggers when the source has filled 0.5, outcome unknown,
   * retries exhausted, back to active; the source then fills to 1.0 and it
   * triggers again — recovering the 0.5 order, closeFromReconciled judges
   * "fully filled" by its own persisted qty, the leg closes as done (and
   * reaps OCO siblings), and the later 0.5 is unprotected from then on.
   * Before #536 reactivate always switched generation and this window was
   * seconds; since then it spans two triggers.
   *
   * So once this generation is recovered, recompute the target against
   * **this** trigger's base: if anything remains, notify the recovered fill
   * on its own, then return a retriable failure (no keepGeneration → switch
   * generation) and close the rest under the new generation next round. Only
   * the carried generation does this: a recovery within the same trigger
   * (#530's intent) has an unchanged base, and when the target was clamped to
   * closable qty it still judges full fill by the placed qty, consistent with
   * the normal path.
   *
   * If the recovered order is **still resting** (GTC limit), its unfilled
   * remainder counts as in flight: if it covers the target, close out as
   * placed as before; if not, cancel it first, write back the exchange's
   * final state and then judge (#579; reasoning inside the branch).
   */
  private async recoverAttempt(
    client: PrivateTradingClient,
    ref: InstrumentRef,
    args: {
      row: ConditionalRow;
      account: AccountRow;
      attempt: number;
      ratioPct: number;
      carried?: boolean;
    },
    baseFilled: number,
  ): Promise<ExecOutcome | undefined> {
    const clientOrderId = attemptClientOrderId(
      args.row.clientOrderId,
      args.attempt,
    );
    // Aliases: a generation written by an earlier id form (#1545, #1572)
    // still counts; missing it here would place a second close. Scoped to
    // this leg (#1572): an order linked to another leg is never this
    // generation's, even if its id collides; rows from before
    // conditional_order_id existed have none and still match by id
    const existing = await db.query.orders.findFirst({
      where: and(
        inArray(
          orders.clientOrderId,
          attemptClientOrderIdAliases(args.row.clientOrderId, args.attempt),
        ),
        or(
          eq(orders.conditionalOrderId, args.row.id),
          isNull(orders.conditionalOrderId),
        ),
      ),
    });
    if (!existing) return undefined;
    const reconciled = await this.reconcile(client, ref, existing);
    if (reconciled.state === 'placed') {
      const outcome = await this.closeFromReconciled(
        client,
        ref,
        existing,
        reconciled,
      );
      if (!args.carried || !outcome.ok || !outcome.placed) return outcome;
      // The recovered fill was persisted by reconcile / closeFromReconciled,
      // so the closed qty here includes it
      let remaining = await this.closeTarget(
        args.row,
        args.ratioPct,
        baseFilled,
        args.attempt + 1,
      );
      const whole = (baseFilled * args.ratioPct) / 100;
      const tol = Math.max(1e-12, whole * (1 - FILL_COMPLETE_RATIO));
      /**
       * When the recovered order is **still resting** (GTC limit close, zero
       * or partial fill), its unfilled remainder is also closing for this leg
       * (#579). closeTarget deducts only **filled** qty — only the last-stage
       * staged path deducts in-flight remainder — whole legs, single stages
       * and non-last stages don't. Without deducting here, a resting unfilled
       * limit SL is always judged "short by the full qty" → carried_short →
       * new generation places another full-qty order, the old one isn't
       * cancelled (cancelSiblingCloseOrders excludes this leg): with only this
       * batch on the contract, the old order eats all closable qty, giving
       * repeated nothing_closable and an "execution failed" push; with other
       * batches, both coexist and if both fill, other batches' positions get
       * closed. Reproduced on both OKX and Bitget demo trading
       * (apps/api/scripts/probe-579-carried-gtc-pending.ts).
       *
       * **Only this recovered order is deducted**, rather than changing
       * closeTarget to deduct everything in flight for the leg: earlier child
       * rows of the leg may be leftovers of a TTL cancel `canceled_unverified`
       * (no longer resting on the exchange but still in flight locally; see
       * cancelLocalOrder), and deducting them from the target would turn
       * "closable reserved, soft retry" into "already_done, leg closed as
       * done" — the protection simply gone. The recovered order was just
       * written by reconcile from the exchange read-back, so its state is
       * fresh.
       */
      const fresh = await db.query.orders.findFirst({
        where: eq(orders.id, existing.id),
      });
      const resting =
        fresh && (OPEN_STATUSES as readonly string[]).includes(fresh.status)
          ? Math.max(
              0,
              Number(fresh.quantity) - Number(fresh.filledQuantity ?? 0),
            )
          : 0;
      // The resting remainder covers it: same result as a GTC resting from
      // the first placement; close out as placed as before
      if (!(remaining - resting > tol)) return outcome;
      if (fresh && resting > 0) {
        /**
         * Doesn't cover it (the source filled more between the two
         * triggers): cancel this resting order first, then switch generation
         * and close the rest. Without cancelling, the next generation places
         * the full "target − filled" and the resting order isn't in the
         * target — the same stacking as above, just a narrower window. Cancel
         * results split by whether filled qty is verified: `canceled` /
         * `gone` have been written back from the exchange's final state, so
         * recompute the target and decide; the rest (unverified / failed)
         * don't tell whether it's still resting or how much filled, so retry
         * this generation **without switching** (carriedAttempt unchanged;
         * next round recovers the carried generation again and cancels
         * again).
         */
        const canceled = await this.cancelLocalOrder(
          args.account,
          fresh,
          'canceled',
        );
        if (canceled !== 'canceled' && canceled !== 'gone') {
          console.warn(
            `[executor] carried attempt resting order cancel ${canceled} id=${args.row.id} order=${existing.id}（不换代，下一轮再认回再撤）`,
          );
          return {
            ok: false,
            retriable: true,
            error: `carried_resting_unverified:${canceled}`,
            keepGeneration: true,
          };
        }
        remaining = await this.closeTarget(
          args.row,
          args.ratioPct,
          baseFilled,
          args.attempt + 1,
        );
        // It happened to fill all the rest just before the cancel
        if (!(remaining > tol)) return outcome;
      }
      // This fill won't go through settle's "executed" notification (this
      // round doesn't close out as success), so notify it on its own; status
      // only trusts the order actually looked up — the path where the local
      // row already had an order id and closeFromReconciled did the extra
      // lookup doesn't bring back a status, so don't guess
      if (reconciled.found && Number(outcome.filledBase ?? 0) > 0) {
        notifyEngineOrderFill(existing, fillProgressOf(reconciled.found));
      }
      console.warn(
        `[executor] carried attempt recovered but short id=${args.row.id} order=${existing.id} filled=${outcome.filledBase ?? '?'} remaining=${decStr(remaining)}（上一次触发的单，基数已变，换代补平）`,
      );
      return {
        ok: false,
        retriable: true,
        error: `carried_short:${outcome.filledBase ?? '?'}/${decStr(remaining)}`,
      };
    }
    if (reconciled.state === 'unknown') {
      return {
        ok: false,
        retriable: true,
        error: 'ack_unknown: reconcile uncertain',
        keepGeneration: true,
        // Deliberately **without** placedLocalOrderId: that field means "the
        // order is definitely on the exchange" (closed out as done when
        // retries run out), and here we precisely don't know. Including it
        // would revive "uncertain yet closed out as success" verbatim at the
        // point the retry budget runs out
      };
    }
    console.log(
      `[executor] attempt not placed, id burnt id=${args.row.id} clOrdId=${clientOrderId} order=${existing.id}`,
    );
    return { ok: false, retriable: true, error: 'attempt_id_burnt' };
  }

  private async closeFromReconciled(
    client: PrivateTradingClient,
    ref: InstrumentRef,
    before: OrderRow,
    reconciled: Reconciled,
  ): Promise<ExecOutcome> {
    const placed = {
      ok: true as const,
      placed: true as const,
      localOrderId: before.id,
    };
    if (before.timeInForce !== 'ioc' && before.timeInForce !== 'fok') {
      return { ...placed, ...reconciledFill(reconciled) };
    }
    const unknown: ExecOutcome = {
      ok: false,
      retriable: true,
      error: 'ack_unknown: reconcile uncertain',
      keepGeneration: true,
    };
    if (reconciled.state !== 'placed') return unknown;
    let found = reconciled.found;
    if (!found) {
      // The local row already has an exchange order id (reconcile returns
      // placed without a lookup): look it up once by order id
      if (!before.exchangeOrderId) return unknown;
      found = await withTimeout(
        client.getOrder(ref, { orderId: before.exchangeOrderId }),
        8_000,
      ).catch((e: unknown) => {
        console.warn(
          `[executor] reconciled ioc read-back failed order=${before.id}: ${errMsg(e)}`,
        );
        return undefined;
      });
      if (!found) return unknown;
      await db
        .update(orders)
        .set({
          status: found.status,
          filledQuantity: found.filledQuantity,
          avgFillPrice: found.avgFillPrice ?? null,
          updatedAt: new Date(),
        })
        .where(eq(orders.id, before.id))
        .catch(() => {});
    }
    // IOC matching completes immediately; reading back still in flight can
    // only mean the exchange hasn't settled it yet — check next round
    if ((OPEN_STATUSES as readonly string[]).includes(found.status)) {
      return unknown;
    }
    const target = Number(before.quantity);
    const filled = Number(found.filledQuantity);
    if (Number.isFinite(target) && target > 0) {
      if (filled >= target * FILL_COMPLETE_RATIO) {
        return {
          ...placed,
          filledBase: found.filledQuantity,
          ...(found.avgFillPrice ? { avgFillPrice: found.avgFillPrice } : {}),
          closeComplete: true,
        };
      }
    } else {
      // The persisted qty is unreadable: can't judge full fill, treat as
      // unknown
      return unknown;
    }
    // Not fully filled: notify the filled part on its own (same as the normal
    // path), then retry
    if (filled > 0) notifyEngineOrderFill(before, fillProgressOf(found));
    console.warn(
      `[executor] reconciled ioc partial order=${before.id} filled=${found.filledQuantity}/${before.quantity}`,
    );
    return {
      ok: false,
      retriable: true,
      error: `ioc_partial:${found.filledQuantity}/${decStr(target)}`,
    };
  }

  /**
   * When the local row has no exchange order id, look the order up by
   * clientOrderId and close out.
   *
   * Three states; **'unknown' must not be folded into 'placed'** (audit
   * R4-7):
   * - `placed`     order found (or the local row already has an exchange
   *                order id) — definitely on the exchange;
   * - `not_placed` the exchange explicitly says no such order (OrderGone) —
   *                definitely never went out;
   * - `unknown`    lookup timeout / rate limit / upstream 5xx — **don't
   *                know**.
   *
   * The original code returned 'placed' on unknown, reasoning "conservative:
   * not resending means no double sell". The no-resend half is right, but
   * callers then closed the conditional leg as **done**: a single lookup
   * timeout could mark an SL leg "executed" while it didn't exist on the
   * exchange at all, leaving the position unprotected from then on with no
   * follow-up task ever fixing it.
   * The correct shape is "don't resend, don't close out": on unknown the
   * caller returns a retriable failure and **keeps the same clientOrderId
   * generation** (keepGeneration), so the next run comes back here to check
   * again — no duplicate order, no silently lost protection; if it truly
   * can't be recovered, the failure count runs out into failed + ALERT, which
   * the user can see.
   */
  /**
   * Close-out when placement was cut off by the adapter's **pre-write read
   * deadline** (PreWriteTimeoutError, #560).
   *
   * The POST never left: this order is definitely not on the exchange; the
   * outcome isn't unknown. It used to fall into "everything else is
   * ack_unknown + keepGeneration", so the next round looked up the original
   * clientOrderId, got not_placed, closed it as canceled, returned
   * `attempt_id_burnt` and resent under a new generation — conservative and
   * not dangerous, but it wasted a round of retry budget and a lookup,
   * precisely when markets are wild and the exchange is slow.
   *
   * This jumps straight to the conclusion of the `attempt_id_burnt` step:
   * - The local row is closed as `rejected` / `pre_write_timeout` (final, no
   *   longer counted as reserved by reservedCloseQty — a pending row squeezes
   *   this leg into nothing_closable, the second layer of #530);
   * - **Switch generation** (no keepGeneration). The generation rule (#530 /
   *   #536) is "never switch while this generation may have an order on the
   *   exchange, or nobody will look it up again"; conversely, soft failures
   *   never used the clientOrderId, so they don't switch. Neither applies
   *   here: the id is already taken by the local row (unique constraint, the
   *   same generation can't insert another row), and the exchange definitely
   *   doesn't have it — the same conclusion as attempt_id_burnt after
   *   reconciling to not_placed, just without another lookup.
   *
   * If the local row couldn't be written to a final state (DB blip), fall
   * back to the old path: keepGeneration, and the next round reconciles it
   * by the original clientOrderId — never switch generation beside a row
   * still sitting in pending.
   *
   * **Red line**: only PreWriteTimeoutError qualifies. The POST's own
   * timeout, network errors and withTimeout race timeouts (plain Error) are
   * still treated as unknown outcomes.
   */
  async settleNotSubmitted(
    pending: OrderRow,
    conditionalId: string,
    err: PreWriteTimeoutError,
  ): Promise<ExecOutcome> {
    const settled = await db
      .update(orders)
      .set({
        status: 'rejected',
        rejectReason: PRE_WRITE_TIMEOUT,
        updatedAt: new Date(),
      })
      .where(eq(orders.id, pending.id))
      .then(
        () => true,
        (e: unknown) => {
          console.warn(
            `[executor] not-submitted order settle failed order=${pending.id}: ${errMsg(e)}`,
          );
          return false;
        },
      );
    console.warn(
      `[executor] order not submitted (pre-write read timed out) id=${conditionalId} order=${pending.id} clOrdId=${pending.clientOrderId}: ${errMsg(err)}`,
    );
    return settled
      ? { ok: false, retriable: true, error: PRE_WRITE_TIMEOUT }
      : {
          ok: false,
          retriable: true,
          error: PRE_WRITE_TIMEOUT,
          keepGeneration: true,
        };
  }

  async reconcile(
    client: PrivateTradingClient,
    ref: InstrumentRef,
    localRow: OrderRow,
  ): Promise<Reconciled> {
    if (localRow.exchangeOrderId) return { state: 'placed' };
    try {
      const found = await withTimeout(
        client.getOrder(ref, { clientOrderId: localRow.clientOrderId }),
        8_000,
      );
      await db
        .update(orders)
        .set({
          exchangeOrderId: found.orderId,
          status: found.status,
          filledQuantity: found.filledQuantity,
          avgFillPrice: found.avgFillPrice ?? null,
          updatedAt: new Date(),
        })
        .where(eq(orders.id, localRow.id));
      return { state: 'placed', found };
    } catch (err) {
      if (err instanceof OrderGoneError) {
        await db
          .update(orders)
          .set({ status: 'canceled', updatedAt: new Date() })
          .where(eq(orders.id, localRow.id))
          .catch(() => {});
        return { state: 'not_placed' };
      }
      // If it can't be determined, say so honestly (see the method comment):
      // neither resend nor close out
      console.warn(
        `[executor] reconcile uncertain clOrdId=${localRow.clientOrderId}: ${errMsg(err)}`,
      );
      return { state: 'unknown' };
    }
  }

  /**
   * IOC final-state read-back (matching completes synchronously; two small
   * retries for a brief in-flight state)
   */
  /**
   * IOC final-state read-back. Three outcomes must stay distinct (2026-09-25
   * review item 12):
   * - Final state read → `{ final }`;
   * - Read but still not final (shouldn't happen for IOC in theory, possible
   *   when the exchange persists slowly) → `{ final: undefined }`; the caller
   *   goes by the ack's filled qty (mostly 0 → ioc_partial retry with a new
   *   generation, safe);
   * - **Read failed** (timeout/network) → `'unverified'`. This used to be
   *   folded with the previous case into undefined: giving up on the first
   *   getOrder throw, the ack's filled qty (always 0 on OKX) was taken at
   *   face value, and `ioc_partial:0` sent another IOC under a new
   *   generation — if the first had fully filled, it stayed in accepted state
   *   locally, closedSoFar undercounted it, and the second's target was
   *   inflated (over-closing again with multiple batches), while with a
   *   single batch reservedCloseQty counted it as reserved and pushed it to
   *   nothing_closable until api's reconciliation closed it out. Read
   *   failures retry three times with readBackOrderOrThrow's backoff, and
   *   only then return `'unverified'`, which the caller retries per
   *   ack_unknown **in the same generation** to reconcile.
   */

  private async confirmFinal(
    client: PrivateTradingClient,
    ref: InstrumentRef,
    exchangeOrderId: string,
  ): Promise<
    | {
        final:
          | Awaited<ReturnType<PrivateTradingClient['getOrder']>>
          | undefined;
      }
    | 'unverified'
  > {
    for (let i = 0; i < 3; i++) {
      if (i) await new Promise((r) => setTimeout(r, 400));
      let o: Awaited<ReturnType<PrivateTradingClient['getOrder']>>;
      try {
        o = await this.readBackOrderOrThrow(client, ref, {
          orderId: exchangeOrderId,
        });
      } catch (e) {
        console.warn(
          `[executor] ioc confirm failed exOrdId=${exchangeOrderId}: ${errMsg(e)}`,
        );
        return 'unverified';
      }
      if (
        o.status === 'filled' ||
        o.status === 'canceled' ||
        o.status === 'rejected' ||
        o.status === 'expired'
      ) {
        return { final: o };
      }
    }
    return { final: undefined };
  }

  // ---------- Cancel (TTL / timed_close prerequisite) ----------

  /**
   * Filled-qty read-back after a cancel, **with retries** (3 attempts, short
   * backoff; each still bound by the 8s timeout).
   * Between a successful cancel and a failed read-back is a window a single
   * REST blip can hit, and filled qty lost by the read-back is never
   * backfilled by anyone (see the comments inside cancelLocalOrder) — two
   * more tries are far cheaper than losing that entry forever. OrderGone
   * isn't retried (the exchange really has no such order; retrying won't
   * change that).
   */
  private async readBackOrderOrThrow(
    client: PrivateTradingClient,
    ref: InstrumentRef,
    id: { orderId: string } | { clientOrderId: string },
  ): Promise<Awaited<ReturnType<PrivateTradingClient['getOrder']>>> {
    let lastErr: unknown;
    for (let i = 0; i < READ_BACK_ATTEMPTS; i++) {
      try {
        return await withTimeout(client.getOrder(ref, id), 8_000);
      } catch (e) {
        if (e instanceof OrderGoneError) throw e;
        lastErr = e;
        if (i < READ_BACK_ATTEMPTS - 1) await sleep(READ_BACK_BACKOFF_MS[i]!);
      }
    }
    throw lastErr;
  }

  /**
   * Non-throwing version of readBackOrderOrThrow: returns undefined on
   * failure (the caller decides not to write a final state)
   */

  private async readBackOrder(
    client: PrivateTradingClient,
    ref: InstrumentRef,
    id: { orderId: string } | { clientOrderId: string },
  ): Promise<
    | {
        orderId: string;
        status: string;
        filledQuantity: string;
        avgFillPrice?: string;
      }
    | undefined
  > {
    try {
      const found = await this.readBackOrderOrThrow(client, ref, id);
      return {
        orderId: found.orderId,
        status: found.status,
        filledQuantity: found.filledQuantity,
        ...(found.avgFillPrice ? { avgFillPrice: found.avgFillPrice } : {}),
      };
    } catch (e) {
      console.warn(`[executor] order read-back failed: ${errMsg(e)}`);
      return undefined;
    }
  }

  /**
   * Cancel a local in-flight order (exchange side + write back a final state
   * locally). The five states split along two questions — "is it still
   * resting on the exchange" × "has the local filled_quantity been
   * refreshed":
   *
   * | Return | Exchange side | Local row |
   * | --- | --- | --- |
   * | 'canceled' | cancelled by us | final + filled qty written back |
   * | 'canceled_unverified' | cancelled by us | **still in flight, filled_quantity still stale** |
   * | 'gone' | already filled/cancelled (OrderGone) | written back from the read-back's real final state (or the exchange has no record of the order) |
   * | 'gone_unverified' | already filled/cancelled (OrderGone); or read back as **still resting** (cancel and lookup disagree, #547) | **still in flight**, filled_quantity stale or the partial fill read back |
   * | 'failed' | **may still be resting** | untouched |
   *
   * The two `_unverified` states are separate rather than folded into their
   * verified counterparts: right after getting the cancel result, a timed
   * close reads the local `filledQuantity` to decide "is there a position to
   * close", and folded together it would read "don't know how much filled"
   * as "nothing filled", close as done, and no path ever comes back for that
   * part of the position (timed_close is final). 'gone_unverified' was added
   * in #520: a failed read-back on the OrderGone path used to return 'gone'
   * too, and orders hitting OrderGone are **mostly ones that just finished
   * filling** — the largest fills, the ones the local row is most likely
   * behind on.
   *
   * Callers distinguish as needed (list every caller before changing the
   * definition — lesson of TP/SL review batch 5):
   * - Those that only care "is it still resting on the exchange" —
   *   cancelling sibling legs to free closable qty (executor
   *   cancelSiblingCloseOrders), TTL close-out (monitor ttlExpireRow) — group
   *   by cancel origin: `canceled*` mean the same, `gone*` mean the same. The
   *   unverified row stays in flight, still counted as reserved by
   *   reservedCloseQty, and is closed out by the next scan / reconciliation;
   * - Those that care about filled qty — timed close (monitor
   *   executeTimedClose) — treat both `_unverified` as "filled qty unknown":
   *   **unreadable ≠ unfilled**.
   *
   * Rows without a local order id go through cancelLocalOrderByClientId, with
   * the same five-state definition (#539); this method still returns
   * 'failed' for such rows, and callers pick the entry point by whether an
   * order id exists.
   */
  async cancelLocalOrder(
    account: AccountRow,
    orderRow: OrderRow,
    finalStatus: 'canceled' | 'expired',
  ): Promise<CancelLocalOutcome> {
    // Per-account reporting context (#418): ttlScan and the monitor both
    // cancel through here, so exchange rejection reasons carry account_id
    return inAccountContext(account, () =>
      this.cancelLocalOrderIn(account, orderRow, finalStatus),
    );
  }

  /**
   * cancelAndSettle's client-fetching step is its own method solely so tests
   * can stub the exchange (executor.cancel-local.test.ts): `privateClientFor`
   * first decrypts the account ciphertext, and tests have no decryptable
   * row; swapping the module (mock.module) is process-wide and would poison
   * other tests in the same process (see stubMethod in
   * test-support/account-context).
   */
  private cancelClientFor(account: AccountRow): PrivateTradingClient {
    return privateClientFor(account);
  }

  /**
   * The client-fetching step of the close skeleton (placeClose), for the
   * same reason as cancelClientFor: lets real-DB
   * tests stub the exchange and run the whole real path "early exit outside
   * the lock → take the lock → reconcile inside the lock"
   * (tests/last-stage-self-pending.test.ts, #544).
   */
  private closeClientFor(account: AccountRow): PrivateTradingClient {
    return privateClientFor(account);
  }

  private async cancelLocalOrderIn(
    account: AccountRow,
    orderRow: OrderRow,
    finalStatus: 'canceled' | 'expired',
  ): Promise<CancelLocalOutcome> {
    if (!orderRow.exchangeOrderId) return 'failed';
    return this.cancelAndSettle(account, orderRow, finalStatus, {
      orderId: orderRow.exchangeOrderId,
    });
  }

  /**
   * Shared implementation of both cancel entry points: cancel by order id
   * (cancelLocalOrder) or by clientOrderId (cancelLocalOrderByClientId, for
   * rows with no local order id), read back, write back.
   * Five-state semantics of the return value: see cancelLocalOrder's
   * comment; both entry points use **the same definition** — before #539 the
   * clientOrderId path had only three states: no filled-qty read-back after a
   * successful cancel, and any lookup failure after OrderGone was written as
   * a final "never accepted".
   */
  private async cancelAndSettle(
    account: AccountRow,
    orderRow: OrderRow,
    finalStatus: 'canceled' | 'expired',
    id: { orderId: string } | { clientOrderId: string },
  ): Promise<CancelLocalOutcome> {
    const byClientId = 'clientOrderId' in id;
    const ref = refFor(
      orderRow.exchange,
      orderRow.marketType === 'perp' ? 'perp' : 'option',
      orderRow.symbol,
    );
    const client = this.cancelClientFor(account);
    try {
      await withTimeout(client.cancelOrder(ref, id), 10_000);
      /**
       * Read back filled qty even after a successful cancel (audit M4).
       *
       * "Cancelled" doesn't mean "nothing filled" — a GTC limit close order
       * may well be **partially filled** before its TTL expires, and the
       * cancel only removes the rest. This branch used to write only status,
       * leaving `filled_quantity` at the placement-time 0; api's
       * reconciliation only scans in-flight rows and never re-fetches expired
       * ones, so that filled qty was lost forever.
       *
       * The consequence lands on `closedByConditional`: closed qty
       * underestimated → target inflated after rearm → with multiple batches
       * (audit M2) it closes other batches. With a single position closable
       * covers it, but that's a fallback, not correctness.
       *
       * A failed lookup **doesn't write a final state** (M4 re-review,
       * 2026-09-02): "leave it to the next reconciliation" was an empty
       * promise in the original — api's reconciliation only scans in-flight
       * rows, and once this wrote the row as expired, no path ever came back
       * for the filled qty: closed qty underestimated → leg target inflated
       * after rearm → the next generation over-closes. So retry the read-back
       * first (3 short backoffs), and if it still fails leave the row **in
       * flight**: ttlScan's next cancel hits OrderGone and takes the
       * read-back/write-back path below; api's reconciliation (scanning
       * OPEN_STATUSES) also picks it up. During that window the row is still
       * counted as reserved by reservedCloseQty (options count all in-flight
       * sells, perp counts in-flight reduceOnly orders), so the new
       * generation's close qty after rearm is clamped to closable net of it —
       * no double oversized send.
       */
      const settled = await this.readBackOrder(client, ref, id);
      if (!settled) {
        console.warn(
          `[executor] cancel ok but read-back failed order=${orderRow.id} ${idLabel(id)}: 行保持在途，交对账/下轮 TTL 扫描收口`,
        );
        return 'canceled_unverified';
      }
      /**
       * A failed write-back likewise means "local filled_quantity still
       * stale" (#520): it used to be swallowed by `.catch` and still reported
       * 'canceled', yet a timed close reads exactly this column next. The row
       * wasn't written final and stays in flight, so the next TTL scan /
       * reconciliation picks it up as usual; the fill notification goes out
       * with whichever write actually persists.
       */
      const wrote = await db
        .update(orders)
        .set({
          // The final state is still the one the caller asked for (canceled /
          // expired is **our** close-out semantics; the exchange's 'canceled'
          // must not overwrite the TTL-expired meaning)
          status: finalStatus,
          filledQuantity: settled.filledQuantity,
          avgFillPrice: settled.avgFillPrice ?? orderRow.avgFillPrice,
          // For rows cancelled by clientOrderId, fill in the order id while
          // at it: later reconciliation / amends all go by it
          ...(byClientId ? { exchangeOrderId: settled.orderId } : {}),
          updatedAt: new Date(),
        })
        .where(eq(orders.id, orderRow.id))
        .then(
          () => true,
          (e) => {
            console.warn(
              `[executor] cancel ok but write-back failed order=${orderRow.id}: ${errMsg(e)}`,
            );
            return false;
          },
        );
      if (!wrote) return 'canceled_unverified';
      // The part filled before the cancel is only visible here (#428)
      notifyEngineOrderFill(orderRow, {
        status: finalStatus,
        filledQuantity: settled.filledQuantity,
        ...(settled.avgFillPrice ? { avgFillPrice: settled.avgFillPrice } : {}),
      });
      return 'canceled';
    } catch (err) {
      if (err instanceof OrderGoneError) {
        return this.settleGoneOrder(client, ref, orderRow, id, finalStatus);
      }
      console.warn(
        `[executor] cancel failed order=${orderRow.id} ${idLabel(id)}: ${errMsg(err)}`,
      );
      return 'failed';
    } finally {
      await client.close().catch(() => {});
    }
  }

  /**
   * After a cancel hits OrderGone (already filled or cancelled on the
   * exchange): read back the real final state and write it to the local row.
   *
   * Returns 'gone' (written back, or the exchange has no record of the order
   * at all) | 'gone_unverified' (read-back/write-back failed; the local row
   * is **still in flight, filled_quantity still stale**, #520).
   *
   * A failed read-back used to just note "lookup failed, leave it to the
   * next reconciliation" and return 'gone'. For TTL close-out that's true
   * (the row is still in flight; next round cancels and reads back again),
   * but not for a timed close: on 'gone' it immediately reads the local
   * filled qty, stale 0 → `nothing_filled` → done, and nobody ever closes
   * the position already bought. And orders hitting OrderGone are mostly
   * ones that **just finished filling**, exactly where the local row is most
   * likely behind.
   *
   * A read-back that itself returns OrderGone (OKX 51603: the exchange has no
   * record of the order; zero-fill cancels are kept only 2 hours, others 7
   * days) is treated as 'gone': it's not "didn't get an answer this round",
   * it's "can never get one" — same distinction as probeSourceFill's gone vs
   * read failure (#438). Treating it as unknown would only make a timed close
   * back off until exhausted and needlessly end as failed. The clientOrderId
   * path must then also **close the local row as finalStatus**: for rows
   * without an order id, api's reconciliation can likewise only look up by
   * clientOrderId and likewise finds nothing, and without close-out ttlScan
   * hits it every round and it reserves reservedCloseQty forever (audit E2).
   * All three adapters throw OrderGoneError for "no such clientOrderId", and
   * transient failures are never mapped to it (Deribit's historical fallback
   * lookup failure used to fold into OrderGone too; #541 changed it to
   * rethrow as is).
   *
   * Every other failure **writes nothing** (#539): the clientOrderId path
   * used to be a bare `catch {}`, treating timeouts / rate limits as "never
   * accepted" and writing expired with qty 0 — if that order had actually
   * filled, once the row is final api's reconciliation never scans it again,
   * the fill is lost forever, and the user even gets a "到期未成交" (expired
   * unfilled) message.
   *
   * A read-back that is **still in flight** is likewise not 'gone' (#547 item
   * 4): the cancel endpoint says "not there", the lookup endpoint says "still
   * resting", and the lookup wins — the order is still alive on the
   * exchange. Verified on OKX demo trading: a cancel by clOrdId arriving
   * before the placement returns 51400 ("已成交、已撤或**不存在**" (filled,
   * cancelled or **does not exist**)), and the order still goes live
   * afterward; in 8 rounds, 5 cancels returned OrderGone and in all 5 the
   * order was still resting (probe
   * apps/api/scripts/probe-547-cancel-gone-but-live.ts). Treated as 'gone',
   * a timed close would close by the current filled qty and close out while
   * the source keeps buying. The order id and partial fill read back are
   * still written (both are real information), but it returns
   * 'gone_unverified': callers stop and retry, and the next cancel succeeds.
   * The criterion is an **allowlist** (only final states count as closed
   * out), the same approach as #533.
   */
  private async settleGoneOrder(
    client: PrivateTradingClient,
    ref: InstrumentRef,
    orderRow: OrderRow,
    id: { orderId: string } | { clientOrderId: string },
    finalStatus: 'canceled' | 'expired',
  ): Promise<'gone' | 'gone_unverified'> {
    const byClientId = 'clientOrderId' in id;
    let found: Awaited<ReturnType<PrivateTradingClient['getOrder']>>;
    try {
      found = await this.readBackOrderOrThrow(client, ref, id);
    } catch (e) {
      if (e instanceof OrderGoneError) {
        if (!byClientId) return 'gone';
        // The exchange really has no such order (never accepted, or past the
        // exchange's retention window): close out locally
        const closed = await db
          .update(orders)
          .set({ status: finalStatus, updatedAt: new Date() })
          .where(eq(orders.id, orderRow.id))
          .then(
            () => true,
            (e2) => {
              console.warn(
                `[executor] order unknown to exchange, close-out write failed order=${orderRow.id}: ${errMsg(e2)}`,
              );
              return false;
            },
          );
        return closed ? 'gone' : 'gone_unverified';
      }
      console.warn(
        `[executor] order gone but read-back failed order=${orderRow.id} ${idLabel(id)}: ${errMsg(e)}（行保持在途，成交量未核实）`,
      );
      return 'gone_unverified';
    }
    const wrote = await db
      .update(orders)
      .set({
        status: found.status,
        filledQuantity: found.filledQuantity,
        avgFillPrice: found.avgFillPrice ?? null,
        ...(byClientId ? { exchangeOrderId: found.orderId } : {}),
        updatedAt: new Date(),
      })
      .where(eq(orders.id, orderRow.id))
      .then(
        () => true,
        (e) => {
          console.warn(
            `[executor] order gone, write-back failed order=${orderRow.id}: ${errMsg(e)}`,
          );
          return false;
        },
      );
    if (!wrote) return 'gone_unverified';
    // The cancel hit "already filled": an order that filled right at expiry;
    // this is the only place it's visible
    notifyEngineOrderFill(orderRow, fillProgressOf(found));
    if ((OPEN_STATUSES as readonly string[]).includes(found.status)) {
      console.warn(
        `[executor] cancel said gone but order still live order=${orderRow.id} ${idLabel(id)} status=${found.status} filled=${found.filledQuantity}（撤单与查单口径不一致，行保持在途）`,
      );
      return 'gone_unverified';
    }
    return 'gone';
  }

  /**
   * Audit E2: cancel an in-flight order that "was accepted but whose order id
   * write-back failed" (local exchangeOrderId empty).
   * Cancels by clientOrderId; otherwise the same implementation and five
   * states as cancelLocalOrder (#539).
   * Callers: ttlScan's expired rows without an order id (monitor
   * ttlExpireOrphan), timed close's source orders without an order id
   * (monitor executeTimedClose).
   */
  async cancelLocalOrderByClientId(
    account: AccountRow,
    orderRow: OrderRow,
    finalStatus: 'canceled' | 'expired',
  ): Promise<CancelLocalOutcome> {
    // Same as cancelLocalOrder
    return inAccountContext(account, () =>
      this.cancelLocalOrderByClientIdIn(account, orderRow, finalStatus),
    );
  }

  private async cancelLocalOrderByClientIdIn(
    account: AccountRow,
    orderRow: OrderRow,
    finalStatus: 'canceled' | 'expired',
  ): Promise<CancelLocalOutcome> {
    return this.cancelAndSettle(account, orderRow, finalStatus, {
      clientOrderId: orderRow.clientOrderId,
    });
  }

  /**
   * Audit E4: query the exchange once for the source order's filled qty and
   * write it back to the local row.
   * Protection leg activation only trusts the local orders.filledQuantity,
   * and its sole writer is api's in-process 60s reconciliation timer — with
   * api down, protection legs never activate and nothing alerts. engine
   * self-checks here as a fallback.
   * Returns the filled qty read back (in base); `'gone'` when the exchange
   * has no such order; undefined on read failure (the caller keeps
   * pending). gone and read failure must stay distinct (#438): when the
   * source is final with zero fill, the former means "no more evidence to
   * wait for", so the legs can be cancelled; the latter just means no answer
   * this round.
   */
  async probeSourceFill(
    account: AccountRow,
    srcRow: ProbeSourceRow,
  ): Promise<number | 'gone' | undefined> {
    // Same as cancelLocalOrder
    return inAccountContext(account, () =>
      this.probeSourceFillIn(account, srcRow),
    );
  }

  private async probeSourceFillIn(
    account: AccountRow,
    srcRow: ProbeSourceRow,
  ): Promise<number | 'gone' | undefined> {
    const ref = refFor(
      srcRow.exchange,
      srcRow.marketType === 'perp' ? 'perp' : 'option',
      srcRow.symbol,
    );
    const id = srcRow.exchangeOrderId
      ? { orderId: srcRow.exchangeOrderId }
      : { clientOrderId: srcRow.clientOrderId };
    const client = privateClientFor(account);
    try {
      const found = await withTimeout(client.getOrder(ref, id), 8_000);
      // The row as it was before writing (the fill notification computes the
      // delta from it): the probe is most often the first to see fills of the
      // user's opening orders — faster than api's 60s reconciliation, and once
      // it writes the filled qty, reconciliation no longer sees "0 → N"
      const before = await db.query.orders
        .findFirst({ where: eq(orders.id, srcRow.id) })
        .catch(() => undefined);
      /**
       * **Don't write** when the read-back matches the DB (#438): `updatedAt`
       * is the clock monitor uses to age zero-fill final states
       * (SOURCE_UNFILLED_SETTLE_MS). Bumping updatedAt even with no change,
       * the first leg's probe in a group resets the clock to zero and the
       * other legs have to wait a whole window again — that's how a demo
       * trading smoke test with three legs closed out only one.
       */
      const unchanged =
        before?.exchangeOrderId &&
        before.status === found.status &&
        Number(before.filledQuantity) === Number(found.filledQuantity) &&
        (before.avgFillPrice === null
          ? found.avgFillPrice == null
          : Number(before.avgFillPrice) === Number(found.avgFillPrice));
      if (!unchanged) {
        await db
          .update(orders)
          .set({
            ...(srcRow.exchangeOrderId
              ? {}
              : { exchangeOrderId: found.orderId }),
            status: found.status,
            filledQuantity: found.filledQuantity,
            avgFillPrice: found.avgFillPrice ?? null,
            updatedAt: new Date(),
          })
          .where(eq(orders.id, srcRow.id))
          .catch(() => {});
      }
      if (before) notifyEngineOrderFill(before, fillProgressOf(found));
      return Number(found.filledQuantity);
    } catch (e) {
      if (e instanceof OrderGoneError) {
        console.warn(
          `[executor] source probe gone order=${srcRow.id} clOrdId=${srcRow.clientOrderId}`,
        );
        return 'gone';
      }
      console.warn(
        `[executor] source probe failed order=${srcRow.id}: ${errMsg(e)}`,
      );
      return undefined;
    } finally {
      await client.close().catch(() => {});
    }
  }

  /**
   * **Plan order trigger fast path** (internal plan "Perp Plan Order Platform
   * Tpsl Plan" §5.1).
   *
   * Platform legs attached to a plan order activate only once "the child
   * order it triggered has a fill", and the claim that links that child back
   * into the local DB runs in api's sync (every 60s, more often while the
   * panel is open). A market-execution plan order is a full position the
   * moment it triggers, so from fill to leg activation is up to one or two
   * sync cycles in the worst case — **the position has no SL during that
   * time**. For exchanges that can report child orders (OKX), engine asks
   * once itself and claims on the spot, shrinking the window to one DB sweep.
   *
   * Claiming goes through the **shared core** (claimChildOrder in
   * @hoko/tpsl-domain): row shape, clOrdId derivation, ledger advance and
   * binding the leg to its source are all identical to api's sync claim, and
   * `orders_plan_request_uq` + onConflictDoNothing guarantee a single row
   * when both race.
   *
   * The criterion is **non-empty `childOrderIds`**, not `state ===
   * 'triggered'`: OKX's `partially_effective` (partially triggered) maps to
   * `live` in ConditionalOrderState's definition (OCO reaping shouldn't cancel
   * siblings on it), but the child order already exists now, and waiting just
   * leaves the position unprotected for a cycle. Partial fills are a shape
   * this chain already accepts (the activation criterion is "has filled
   * qty").
   *
   * Read failures / exchanges without the capability always return `wait` —
   * **never** treat unreadable as "not triggered" and close out.
   */

  async probePlanTrigger(
    account: AccountRow,
    args: PlanTriggerProbeArgs,
  ): Promise<'claimed' | 'canceled' | 'wait'> {
    // Same as cancelLocalOrder
    return inAccountContext(account, () =>
      this.probePlanTriggerIn(account, args),
    );
  }

  private async probePlanTriggerIn(
    account: AccountRow,
    args: PlanTriggerProbeArgs,
  ): Promise<'claimed' | 'canceled' | 'wait'> {
    // This exchange is known not to report child orders: don't even build a
    // client (see planProbeSupport)
    if (this.planProbeSupport.get(account.exchange) === false) return 'wait';
    const client = privateClientFor(account);
    try {
      const probe = client.getConditionalOrderChildren?.bind(client);
      this.planProbeSupport.set(account.exchange, probe !== undefined);
      if (!probe) return 'wait';
      const ref = refFor(account.exchange, 'perp', args.symbol);
      const found = await withTimeout(probe(ref, args.planOrderId), 8_000);
      const childId = found.childOrderIds[0];
      if (!childId) {
        /**
         * Close out only when explicitly cancelled. `unknown` (unreadable /
         * unrecognized state) and `live` both just wait: treating unknown as
         * canceled would, after one read failure, cancel all protection legs
         * of a plan order the user still has resting (same as
         * reapSpentOcoGroups).
         */
        return found.state === 'canceled' ? 'canceled' : 'wait';
      }
      const child = await withTimeout(
        client.getOrder(ref, { orderId: childId }),
        8_000,
      );
      const outcome = await claimChildOrder(
        db,
        {
          id: account.id,
          userId: account.userId,
          exchange: account.exchange,
          simulated: account.simulated,
        },
        {
          order: child,
          planRequestId: args.planRequestId,
          // Record the source truthfully: this one wasn't found by an order
          // history scan; engine fetched it directly by ordIdList
          claimedFrom: 'planTriggerProbe',
        },
      );
      console.log(
        `[executor] plan trigger claimed planRequest=${args.planRequestId} planOrdId=${args.planOrderId} child=${childId} claimed=${outcome.claimed} ledger=${outcome.ledgerAdvanced} legs=${outcome.legsBound}`,
      );
      /**
       * Notify only when actually inserted (`claimedRows` non-empty): hitting
       * the unique key means api's sync claim got there first and already
       * notified. "The order the exchange executed itself" has no other event
       * source in-app — if not sent at claim time, the user gets nothing (see
       * notifyClaimed on the api side).
       *
       * Likewise only notify recent events (same as api's
       * NOTIFY_MAX_AGE_MS): when engine comes back after being down a while,
       * `placed` plan orders in the ledger may have triggered days ago, and a
       * late "triggered" push would only make the user think another trade
       * just happened.
       */
      const claimedRow = outcome.claimedRows[0];
      // Fill/close-out time, not placement time (same as api's notifyClaimed)
      const recent =
        Date.now() - (child.updatedTs ?? child.createdTs) <=
        CLAIM_NOTIFY_MAX_AGE_MS;
      // Only an entry writes its round; a reduce-only child merely reads one,
      // and nothing reads that answer when no notice goes out
      if (claimedRow && (recent || !child.reduceOnly)) {
        /**
         * The position round, through the same helper api's claim uses: an
         * entry opens its round here, so this notice is the anchor the
         * position's later alerts reply under; a reduce-only child on a round
         * opened outside Hoko sends nothing. Margin mode falls back to the
         * ledger's intent snapshot, as api's claim does. Awaited before the
         * notice (which itself stays fire-and-forget): the round must exist
         * before the next snapshot write could judge the slot external.
         *
         * Outside the notice's age gate: engine coming back from a long
         * outage is exactly when the snapshot has already recorded this plan
         * order's position as external, and this claim is the only thing
         * that would upgrade it (see claimedChildPositionThread).
         */
        const ledger = await db
          .select({ request: perpPlanOrderRequests.request })
          .from(perpPlanOrderRequests)
          .where(eq(perpPlanOrderRequests.id, args.planRequestId))
          .limit(1)
          .catch(() => []);
        const positionThread = await claimedChildPositionThread(db, {
          slot: claimedChildPositionSlot(account.id, child, ledger[0]?.request),
          reduceOnly: child.reduceOnly,
          filledQuantity: child.filledQuantity,
          claimedOrderId: claimedRow.id,
          filledAt: child.updatedTs,
          placedAt: child.createdTs,
        }).catch(
          // Never lose the notice over the round: sent ungrouped
          (): PositionThread => ({ send: true, threadKey: undefined }),
        );
        if (recent) {
          void notifyExchangeTriggerExecuted({
            positionThread,
            userId: account.userId,
            exchangeAccountId: account.id,
            symbol: args.symbol,
            exchangeOrderId: child.orderId,
            reduceOnly: child.reduceOnly,
            // Side determines the PnL sign (with reduce-only, sell = closing a
            // long)
            side: child.side,
            filledQuantity: child.filledQuantity,
            ...(child.avgFillPrice ? { avgFillPrice: child.avgFillPrice } : {}),
            status: child.status,
            // Exchange-side fill time: tells whether the position snapshot is
            // old enough (see positionCloseBasis)
            filledAt: child.updatedTs,
            account: {
              exchange: account.exchange,
              apiKeyMasked: account.apiKeyMasked,
              simulated: account.simulated,
            },
          });
        }
      }
      return 'claimed';
    } catch (e) {
      // A read failure only means "no answer this round": ask again next
      // round, never close out on it

      console.warn(
        `[executor] plan trigger probe failed planRequest=${args.planRequestId} planOrdId=${args.planOrderId}: ${errMsg(e)}`,
      );
      return 'wait';
    } finally {
      await client.close().catch(() => {});
    }
  }
}
