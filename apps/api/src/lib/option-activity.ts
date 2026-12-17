import { schema } from '@hoko/db';
import {
  type ExchangeCredentials,
  getAdapter,
  OrderGoneError,
} from '@hoko/exchange-adapters';
import type {
  ConditionalSpec,
  ExchangeId,
  Fill,
  InstrumentRef,
  OptionPanelPosition,
  OptionPanelTpslSummary,
  OptionTriggerPriceSource,
  Order,
  PerpFixedRule,
  Position,
  RulesSideShape,
  StoredOptionStrategyRead,
  TpslRule,
} from '@hoko/schemas';
import {
  breakevenBackstopArmed,
  isBreakevenBackstop,
  isPremiumAxisSource,
  legActivationPrice,
  legBreakevenFloor,
  legEffectiveTriggerPrice,
  optionRuleListVerdict,
  type TriggerLineSpec,
  type TriggerLineState,
} from '@hoko/schemas';
import { warnLocal, warnUnlessReported } from '@hoko/telemetry';
import {
  type CoverageOrderInput,
  type CoveragePositionLegInput,
  childOrdersForLegs,
  childOrdersForSymbol,
  closedSoFarForLegs,
  computeCoverage,
  isProtectable,
  protectableOrderSql,
} from '@hoko/tpsl-domain';
import {
  and,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from 'drizzle-orm';
import {
  autoSyncBlockedBy,
  noteSyncFailure,
  noteSyncSuccess,
} from './account-fault-hooks';
import {
  accountsMeta as accountsMetaOf,
  findActiveAccounts,
  isOptionSyncable as isSyncable,
  lastOptionSyncError as lastSyncError,
  OPTION_SYNC_EXCHANGES,
} from './activity-meta';
import { claimExchangeOrders } from './claim-orders';
import { db } from './db';
import { decimalString as decStr } from './decimal';
import { planFillsWindow } from './history-window';
import { withLock } from './lock';
import { notifyOrderFill } from './notify-events';
import {
  isOptionTradeExchange,
  OPEN_STATUSES,
  type OptionTradeExchange,
  optionAdapterConfig,
  optionLotBaseQty,
  resolveOptionAccount,
} from './option-order';
import { syncOptionSettlements } from './option-settlements';
import { loadLedgerPosition, projectAccountLots } from './position-lots';
import { redis } from './redis';
import {
  classifyAccountSync,
  createSchedulerMetrics,
  logSlowSync,
  type PassRecorder,
} from './scheduler-metrics';
import { segmentClock } from './segment-clock';
import { patchedSince } from './snapshot-watermark';
import { syncErrorCodes } from './sync-error';
import { queueAfter } from './sync-queue';
import {
  admitReadTriggeredSync,
  admitStaleReadSync,
  type ReadSyncThrottle,
  triggeredSyncSkipCounts,
} from './sync-trigger-gate';
import { repairTerminalOrdersFromFills } from './terminal-order-fill-repair';
import {
  type OpenPositionNotes,
  openPositionNotesSafe,
  positionNoteFieldsFor,
} from './trade-notes';
import { inAccountContext } from './user-identity';

const {
  conditionalOrders,
  exchangeAccounts,
  fills,
  orders,
  optionPositions,
  positionLots,
  tpslTemplates,
} = schema;

/**
 * Local reads + exchange sync for option orders/positions.
 *
 * Local reads are **cross-exchange**: orders and positions belong to the
 * user's accounts, not to some order-entry exchange; the panel reads rows of
 * all active accounts (each row carries its exchange), unaffected by the
 * order-entry exchange selected on the page. Reconciliation with exchanges
 * runs account by account, and only exchanges with private APIs integrated
 * can sync (see SYNCABLE_EXCHANGES) — local rows of other exchanges are
 * displayed as usual, just never refreshed.
 *
 * Panel lists don't hit the exchange live each time; they read the local
 * orders table and option_positions snapshots; local data is reconciled with
 * exchanges via three trigger paths:
 * 1. background auto sync when the panel reads stale data (fire-and-forget
 *    from read endpoints);
 * 2. the user pressing "同步" (Sync) (POST /options/sync, force, syncing all
 *    syncable accounts at once);
 *    the frontend also uses this after a successful order/cancel/amend/close
 *    (one round immediately + another 3s later), otherwise the position
 *    snapshot would only update after the staleness threshold below + panel
 *    polling, and a just-filled position would take half a minute to show;
 * 3. an in-process timer in api as fallback (accounts with in-flight local
 *    orders converge to terminal states even with the user offline).
 * Sync is idempotent throughout: resting orders are written back per the
 * exchange's open list, and local orders that left the list are looked up
 * one by one for terminal state; concurrency is deduped via inflight, and
 * non-force triggers are throttled by a minimum interval.
 */

/**
 * Minimum interval for non-force sync: converges request volume to the
 * exchange when panel polling/timers trigger from multiple paths
 */
const MIN_SYNC_INTERVAL_MS = 10_000;

/**
 * Read endpoints trigger background sync when the snapshot is older than
 * this (with the frontend's 10s polling ≈ converges within half a minute)
 */
const STALE_AFTER_MS = 20_000;

/**
 * Fallback timer interval: scans only accounts with in-flight local orders,
 * converging terminal states even with the user offline
 */
const SCHEDULED_SYNC_INTERVAL_MS = 60_000;

/**
 * Account concurrency for the scheduled fallback scan.
 *
 * One account round ≈ 2 private REST calls (getOpenOrders + getPositions
 * concurrently) + one getOrder per order that left the open list, 0.4~1s at
 * non-local RTT. Serially, a round's duration is proportional to the number
 * of accounts; ~150 accounts with in-flight orders fill the 60s interval, after
 * which the sync cycle starts drifting and panel data grows staler and
 * staler.
 *
 * Private REST quota is per API Key, so concurrency across accounts doesn't
 * squeeze each other's quota; 6 is a conservative value for this process's
 * egress connections and upstream bursts, not a quota limit.
 */
const SCHEDULED_SYNC_CONCURRENCY = 6;

/**
 * Max reconciliation age for in-flight orders (audit L11): OKX / Deribit
 * order history queries both retain 7 days; older orders can't be fetched
 * back, and scanning more won't converge. Local rows still in flight beyond
 * this age are closed out as canceled by closeStaleOpenOrders (a local
 * close-out, not an exchange fact).
 */
const OPEN_ORDER_MAX_AGE_MS = 7 * 86_400_000;

/**
 * Minimum reconciliation age for ack_unknown rows (audit R3): after the 10s
 * order timeout the underlying request **is not aborted** (withTimeout only
 * races, never aborts) and may still reach the exchange late over the
 * network. If a pending row without exchangeOrderId were closed out as
 * canceled for "no such order" within this window, a real order landing late
 * would go unmanaged from then on — locally terminal, no more
 * reconciliation, and engine's TTL cancel reads the local row too. 60s covers
 * "order timeout + reasonable network lateness"; within the grace the row
 * still takes part in open-list matching as usual (getting an order id
 * restores normal reconciliation), it just isn't closed out as OrderGone.
 */
const ACK_GRACE_MS = 60_000;

/**
 * **Overlap window** for incremental fills fetching: verbatim the same
 * definition as the same-named constant in lib/perp-activity.ts (the cursor
 * moves by time, looking back an extra 5 minutes to cover the delay between
 * "fill happens" and "fill becomes queryable"; duplicate rows are dropped in
 * place by the unique constraint).
 *
 * The backfill **window** itself is no longer a constant in this file: it's
 * taken from each exchange's declared capabilities (see
 * lib/history-window.ts) — hardcoding 3 days would cut off the 90 days that
 * Deribit and OKX's deep tier can fill in.
 */
const FILLS_OVERLAP_MS = 5 * 60_000;

/**
 * Timeout for deep-tier history reads; same reason as perp-activity's
 * same-named constant
 */
const DEEP_READ_TIMEOUT_MS = 30_000;

/**
 * Whether the row is within the ack grace period (shouldn't yet be closed
 * out as "no such order → canceled").
 * Pure function, exported for unit tests.
 */
export function withinAckGrace(
  row: { exchangeOrderId: string | null; createdAt: Date },
  now: number,
): boolean {
  return !row.exchangeOrderId && now - row.createdAt.getTime() < ACK_GRACE_MS;
}

export interface OptionSyncOutcome {
  /**
   * On sync success (or throttled skip), the time of the latest successful
   * sync (ms)
   */
  syncedAt?: number;
  simulated?: boolean;
  /**
   * Reason code for not bound/Key invalid/upstream unavailable etc.;
   * internal_error is escalated to 500 by the route layer
   */
  error?: string;
  /**
   * Deterministic upstream/internal detail code (contract_meta_unavailable,
   * exchange business codes, timeout…).
   * `error` folds every non-auth failure into exchange_unavailable, which
   * alone can't distinguish "upstream really down" from "we fail-closed some
   * contract ourselves", so a separate slot surfaces it (see
   * lib/sync-error.ts).
   */
  errorDetail?: string;
}

type AccountRow = typeof exchangeAccounts.$inferSelect;

/**
 * Dedup of concurrent syncs per account: the manual button, read triggers
 * and timer may arrive at once
 */
const inflight = new Map<string, Promise<OptionSyncOutcome>>();
/**
 * The round queued behind the in-flight one that hasn't started yet (at most
 * one per account; see queueAfter)
 */
const queuedSync = new Map<string, Promise<OptionSyncOutcome>>();

/**
 * Latest attempt time (recorded on success or failure): a failed sync
 * doesn't write back options_synced_at, and throttling by success time alone
 * would let every panel poll hammer the exchange for a faulty account.
 */
const lastAttemptAt = new Map<string, number>();

/**
 * Throttle view for read triggers to pre-check before entering the gate
 * (#835): references to the same Maps, not copies
 */
const readThrottle: ReadSyncThrottle = {
  inflight,
  lastAttemptAt,
  minIntervalMs: MIN_SYNC_INTERVAL_MS,
};

/**
 * Cross-process sync cooldown window: `SET NX PX` atomic placeholder, key
 * TTL = MIN_SYNC_INTERVAL_MS.
 * Claimed = the caller syncs this time; not claimed = within cooldown
 * (someone just synced or is syncing).
 *
 * Why it's needed: `lastAttemptAt` / `inflight` above are **in-process**
 * Maps; with multiple api instances each instance syncs the same account
 * once, multiplying private REST calls by the instance count.
 *
 * force (the panel's "同步" (Sync) button) passes through the placeholder
 * but **isn't exempt from renewing the window** — it renews the TTL
 * directly, otherwise repeated clicks would saturate upstream. Redis
 * unavailable always passes (fail-open): sync is a data freshness matter and
 * shouldn't stop refreshing because the cache layer blips; in-process
 * throttling remains as a fallback when degraded.
 */
async function claimSyncWindow(
  accountId: string,
  force: boolean,
): Promise<boolean> {
  const key = `option-sync:window:${accountId}`;
  try {
    if (force) {
      await redis.set(key, '1', 'PX', MIN_SYNC_INTERVAL_MS);
      return true;
    }
    return (
      (await redis.set(key, '1', 'PX', MIN_SYNC_INTERVAL_MS, 'NX')) === 'OK'
    );
  } catch (e) {
    console.warn(`[option-sync] window claim failed (fail-open): ${errMsg(e)}`);
    return true;
  }
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function optionRef(symbol: string, exchange: ExchangeId): InstrumentRef {
  return { exchange, marketType: 'option', symbol };
}

/**
 * Reconcile once with the exchange: fetch open orders + held contracts,
 * write back the local orders table and rebuild the position snapshot.
 * Failures return business reason codes (no throw); success writes back
 * exchange_accounts.options_synced_at.
 */
export async function syncOptionActivity(
  userId: string,
  exchange: ExchangeId,
  /**
   * accountId (audit L11): the original account the scheduler found via
   * in-flight orders; passing it down is what makes the match exact —
   * without it resolveOptionAccount takes only the first account by (userId,
   * exchange, active), and with multiple accounts or an unbound original
   * account those in-flight orders never sync and the timer idles every 60s.
   */
  opts?: {
    force?: boolean;
    accountId?: string;
    /**
     * Paths without the user present (timer) pass true: only then are
     * auth-type failures notified to the user (#416).
     * On panel read / manual sync failures the error is already shown in
     * place; no separate notification
     */
    background?: boolean;
  },
): Promise<OptionSyncOutcome> {
  if (!isOptionTradeExchange(exchange)) {
    return { error: 'exchange_not_supported' };
  }
  const resolved = await resolveOptionAccount(
    userId,
    exchange,
    opts?.accountId,
  );
  if ('ok' in resolved) return { error: resolved.error };
  const { row: account, credentials } = resolved;

  // **Auto** sync during an auth fault period doesn't hit the exchange
  // (#416): an invalid Key / IP not whitelisted won't fix itself, and it used
  // to hit every 60s for two weeks straight. The panel still gets that fault
  // code back
  const blocked = autoSyncBlockedBy(account, opts?.force);
  if (blocked) return { simulated: account.simulated, error: blocked };

  // Throttle: non-force and just attempted (success or failure) → report the
  // current state directly (the manual button's force passes through).
  // This and the in-flight check below are copied with the same definition
  // into the read trigger's pre-gate check (readTriggerWouldStart in
  // sync-trigger-gate, #835): change these two steps together with that one
  const last = account.optionsSyncedAt?.getTime();
  const attempted = lastAttemptAt.get(account.id);
  if (
    !opts?.force &&
    attempted &&
    Date.now() - attempted < MIN_SYNC_INTERVAL_MS
  ) {
    return { syncedAt: last, simulated: account.simulated };
  }

  /**
   * In-process dedup first: when a sync is already running for the account,
   * concurrent callers share the same Promise and get the real result
   * (rather than being blocked by the cooldown window below into "report the
   * current state").
   *
   * **But force never rides along on the in-flight round** (Issue #369,
   * isomorphic on the perp side; see perp-activity's syncPerpActivity and
   * syncPerpPositions): the force sync the frontend pushes right after a
   * successful write most likely collides with a round already running;
   * riding along gets a read sent **before the change landed**, and since the
   * snapshot is rebuilt wholesale the freshly written value gets overwritten
   * by the old one — the UI "turns new, then jumps back to old".
   */
  const running = inflight.get(account.id);
  if (running) {
    if (!opts?.force) return running;
    // A force colliding with an in-flight round shares the same successor
    // round (at most one queued); reason in lib/sync-queue.ts
    return queueAfter(queuedSync, account.id, running, () =>
      syncOptionActivity(userId, exchange, opts),
    );
  }

  // Cross-process cooldown window: the Maps above only work in this process,
  // and with multiple instances the same account gets synced once by each
  // (private REST calls × instances). When Redis is unavailable it fails
  // open, degrading to in-process throttling only — exactly as before this
  // change, no worse
  if (!(await claimSyncWindow(account.id, opts?.force === true))) {
    return { syncedAt: last, simulated: account.simulated };
  }
  lastAttemptAt.set(account.id, Date.now());
  // Per-account reporting context (Issue #411): exceptions in here carry
  // account_id and the user identity
  const task = inAccountContext(account, () =>
    doSync(account, credentials, opts?.background === true),
  ).finally(() => {
    // Only clear our own entry (same definition as the perp side): this shot,
    // fired after the in-flight round settles, may collide with a round newly
    // started elsewhere, and an unconditional delete would wipe their entry
    if (inflight.get(account.id) === task) inflight.delete(account.id);
  });
  if (!inflight.has(account.id)) inflight.set(account.id, task);
  return task;
}

async function doSync(
  account: AccountRow,
  credentials: ExchangeCredentials,
  /**
   * User not present (timer): only auth-type failures notify the user; see
   * syncXxxActivity's opts
   */
  background: boolean,
): Promise<OptionSyncOutcome> {
  const exchange = account.exchange as OptionTradeExchange;
  // Broker config same as the order path: OKX's clOrdId attribution prefix
  // must be stripped back to the business ID with the same code
  const client = getAdapter(exchange).createPrivateClient(
    credentials,
    optionAdapterConfig(exchange),
  );
  // Segment timing (#834): printed only when a whole round exceeds
  // SLOW_ACCOUNT_SYNC_MS; zero output normally
  const clock = segmentClock();
  try {
    // Ledger reconciliation needs to know "when the snapshot was read": fills
    // after that moment can't be explained by the snapshot
    const snapshotReadAt = Date.now();
    const [exchangeOpen, positions] = await Promise.all([
      withTimeout(client.getOpenOrders('option'), 8_000),
      withTimeout(client.getPositions('option'), 8_000),
    ]);
    clock.lap('read');

    /**
     * Position snapshot **stored first, then orders reconciled** (same
     * definition as perp-activity's doSync): reconcileOrders below changes a
     * just-filled limit order to filled and that panel row disappears at once;
     * previously the position was written only after claim / fills fetch /
     * protection leg reconciliation / settlement entries, and the whole time
     * the panel showed "order gone, position not yet there". Orders and
     * positions were read at the same moment and should hit the screen at the
     * same moment.
     * Snapshot rebuilt wholesale: opens/closes/size changes all happen on the
     * exchange side; row-by-row diff isn't worth it.
     * The option side has only this one writer (no fast path), so
     * delete-then-insert can't collide with anyone.
     */
    const syncedAt = new Date();
    /**
     * A close took effect after this round's read (#512; see
     * snapshot-watermark): don't rebuild, keep the previous copy — deleting
     * and reinserting from the old read would write the closed position back
     * for a beat. The force round the frontend pushes after a close reads
     * later than the close, and that one writes.
     */
    const positionsDeferred = patchedSince(
      'positions',
      account.id,
      snapshotReadAt,
    );
    if (positionsDeferred) {
      console.log(
        `[option-sync] positions changed by a write after this round's read; keeping snapshot account=${account.id}`,
      );
    }
    await db.transaction(async (tx) => {
      if (!positionsDeferred) {
        await tx
          .delete(optionPositions)
          .where(eq(optionPositions.exchangeAccountId, account.id));
        if (positions.length) {
          await tx.insert(optionPositions).values(
            positions.map((p) => ({
              userId: account.userId,
              exchangeAccountId: account.id,
              exchange,
              symbol: p.ref.symbol,
              side: p.side,
              data: p,
              syncedAt,
            })),
          );
        }
      }
      await tx
        .update(exchangeAccounts)
        .set({ optionsSyncedAt: syncedAt })
        .where(eq(exchangeAccounts.id, account.id));
    });

    clock.lap('snapshot');
    await reconcileOrders(account, client, exchangeOpen, snapshotReadAt);
    clock.lap('reconcile');
    // Repair self-contradictory terminal rows: separate from open-order
    // reconciliation, so a failure doesn't take down this sync round
    await repairFilledWithZeroQty(account, client).catch((e) => {
      console.warn(
        `[option-sync] filled-zero repair failed account=${account.id}: ${errMsg(e)}`,
      );
    });
    // Protection rebuild for ack_unknown template orders: after reconciliation
    // and zero-fill repair, so it reads this round's converged state and filled
    // qty (anchor from the fill average). Scanned per account every round;
    // reason in the hook's comment
    await runAckUnknownProtectionHook(account.id);
    clock.lap('repair');

    /**
     * Claim child orders the exchange placed on our behalf (definition and
     * call order same as perp-activity): must come before syncFills, so fills
     * fetched this round can match the freshly inserted child order rows.
     *
     * On the option side only OKX currently gets here — neither exchange has
     * exchange-side conditional orders for options (see the header comment of
     * capabilities.conditional), so in theory there should be no child
     * orders; but **settlement and liquidation execution orders are still
     * placed by the exchange**, and this path applies to them too.
     */
    await claimExchangeOrders(account, client, 'option').catch((e) => {
      console.warn(
        `[option-sync] claim exchange-side orders failed account=${account.id}: ${errMsg(e)}`,
      );
    });

    clock.lap('claim');
    // Incremental fills fetching comes **after** order reconciliation (same
    // definition as perp-activity): fills must attach to local order rows, so
    // converge exchange_order_id first or the attribution match rate drops for
    // nothing.
    // Failures only warn and don't advance the cursor, without taking down
    // this round's order/position sync
    await syncFills(account, client);
    clock.lap('fills');

    // Reconciliation of exchange-side attached protection legs (audit M3).
    // Failures only warn: it fixes the panel's view, and taking down sync
    // would leave orders and positions stuck stale along with it
    await reconcileAttachedTpsl(account, client, positions).catch((e) => {
      console.warn(
        `[option-sync] attached tpsl reconcile failed account=${account.id}: ${errMsg(e)}`,
      );
    });

    clock.lap('tpsl');
    // Settlement entries for option expiry delivery/exercise (TODO
    // "到期交割结算入账" (book expiry settlements)). In ordering, it's
    // **deliberately independent of the position snapshot above**: the
    // snapshot is delete-then-insert, so rows of expired contracts simply
    // vanish after the rebuild, while settlement entries are backfilled by a
    // 7-day window regardless of what's left in the snapshot. Has its own
    // per-account hourly throttle; failures only warn, never throw — doesn't
    // affect the success verdict of this round's order/position sync.
    await syncOptionSettlements(account, client);
    clock.lap('settlements');

    // Same reason as perp-activity: the ledger projection comes after the
    // snapshot rebuild (reconciliation uses this round's snapshot); failures
    // only warn, no throw
    await projectAccountLots(
      { ...account, optionsSyncedAt: syncedAt },
      { snapshotReadAt },
    ).catch((e) => {
      console.warn(
        `[option-sync] lot projection failed account=${account.id}: ${errMsg(e)}`,
      );
    });

    clock.lap('lots');
    lastSyncError.delete(account.id);
    noteSyncSuccess(account);
    return { syncedAt: syncedAt.getTime(), simulated: account.simulated };
  } catch (err) {
    // Exchange errors were already reported at construction; this only adds
    // stdout location info (account id) without re-reporting under another
    // fingerprint (Issue #405). Unreported ones such as DB errors are reported
    // as usual
    warnUnlessReported(
      err,
      `[option-sync] failed account=${account.id}: ${errMsg(err)}`,
    );
    noteSyncFailure(account.id, err, background);
    const codes = syncErrorCodes(err);
    lastSyncError.set(account.id, codes);
    return {
      simulated: account.simulated,
      error: codes.error,
      ...(codes.detail ? { errorDetail: codes.detail } : {}),
    };
  } finally {
    await client.close().catch(() => {});
    logSlowSync('[option-sync]', account.id, background, clock);
  }
}

/**
 * Local orders table reconciliation:
 * - local orders still in the exchange's open list → write back fill
 *   progress/price/qty (amends from elsewhere converge too);
 * - local in-flight orders that left the list → look up each order's
 *   terminal state (filled or cancelled only a lookup can answer); not found
 *   (beyond the 7-day retention/never accepted) closes out as cancelled.
 * Audit M2: local rows without exchangeOrderId (order timeout/network
 * unknown, status left pending + rejectReason=ack_unknown) are also in scope
 * — the open list matches by clientOrderId, and when not in the list the
 * lookup is by clientOrderId too, so these "outcome unknown" rows get their
 * real terminal state here (or are judged never accepted and closed out as
 * canceled).
 * Resting orders the exchange has but we don't (placed elsewhere, e.g. the
 * OKX app) are deliberately not backfilled — a product decision (recorded in
 * the internal backlog): the panel shows only orders placed via Hoko.
 */
async function reconcileOrders(
  account: AccountRow,
  client: ReturnType<ReturnType<typeof getAdapter>['createPrivateClient']>,
  exchangeOpen: Order[],
  /**
   * When `exchangeOpen` was read (the moment the request was sent), for the
   * orders watermark check
   */
  readAt: number,
): Promise<void> {
  const local = await db.query.orders.findMany({
    where: and(
      eq(orders.exchangeAccountId, account.id),
      eq(orders.marketType, 'option'),
      inArray(orders.status, [...OPEN_STATUSES]),
    ),
  });

  const byOrdId = new Map(exchangeOpen.map((o) => [o.orderId, o]));
  const byClOrdId = new Map(
    exchangeOpen
      .filter((o) => o.clientOrderId)
      .map((o) => [o.clientOrderId, o]),
  );

  /**
   * A price/qty amend of an in-flight order took effect after this round's
   * read (#512, same definition as perp-activity): `exchangeOpen` still has
   * the pre-amend price, and comparing against it to find "changed" would
   * write the old price back into the local row. This round skips only the
   * step of writing fields back from the open list; per-order lookups of
   * vanished orders are fresh reads and still run.
   */
  const staleForFields = patchedSince('orders', account.id, readAt);
  if (staleForFields) {
    console.log(
      `[option-sync] orders amended after this round's read; not writing fields from the open list account=${account.id}`,
    );
  }

  for (const row of local) {
    const match =
      (row.exchangeOrderId && byOrdId.get(row.exchangeOrderId)) ||
      byClOrdId.get(row.clientOrderId);
    if (match) {
      if (staleForFields) continue;
      const changed =
        row.exchangeOrderId !== match.orderId ||
        row.status !== match.status ||
        row.filledQuantity !== match.filledQuantity ||
        (row.avgFillPrice ?? undefined) !== match.avgFillPrice ||
        (row.price ?? undefined) !== match.price ||
        row.quantity !== match.quantity ||
        // Placeholder rows written at order time often already have
        // exchangeOrderId/status etc. right (synchronous write), so the items
        // above alone never detect "changed" and exchangeCreatedAt never makes
        // it into the UPDATE — this item exists for exactly that "only one new
        // field missing" case
        (!row.exchangeCreatedAt && !!match.createdTs);
      if (!changed) continue;
      await db
        .update(orders)
        .set({
          exchangeOrderId: match.orderId,
          status: match.status,
          filledQuantity: match.filledQuantity,
          avgFillPrice: match.avgFillPrice ?? null,
          price: match.price ?? row.price,
          quantity: match.quantity,
          // Write once, never overwrite (same as how exchangeOrderId is
          // written in the "per-order terminal lookup" branch below): the
          // exchange-side order time never changes, so if the row already has
          // a value there's no need to write it again
          ...(row.exchangeCreatedAt || !match.createdTs
            ? {}
            : { exchangeCreatedAt: new Date(match.createdTs) }),
          updatedAt: new Date(),
        })
        .where(eq(orders.id, row.id));
      // Fill reports hang off **this scheduled scan path** (not only
      // read-triggered syncs): fills are still discovered after the user
      // closes the app, which is exactly push's main use case
      await notifyOrderFill(row, {
        filledQuantity: match.filledQuantity,
        avgFillPrice: match.avgFillPrice,
        status: match.status,
        filledAt: match.updatedTs,
      });
      continue;
    }

    // Audit R3: rows just placed without an exchange order id yet are left
    // alone — "no such order" at this moment could mean never accepted, or
    // the request still in transit (see ACK_GRACE_MS); closing out too early
    // would leave a late-landing real order unmanaged. After the grace, go
    // through the per-order terminal lookup below.
    if (withinAckGrace(row, Date.now())) continue;

    // Locally in flight but absent from the exchange's open list → reached a
    // terminal state; look up each order to tell filled from cancelled
    try {
      const final = await withTimeout(
        client.getOrder(
          optionRef(row.symbol, row.exchange),
          row.exchangeOrderId
            ? { orderId: row.exchangeOrderId }
            : { clientOrderId: row.clientOrderId },
        ),
        8_000,
      );
      await db
        .update(orders)
        .set({
          exchangeOrderId: row.exchangeOrderId ?? final.orderId,
          status: final.status,
          filledQuantity: final.filledQuantity,
          avgFillPrice: final.avgFillPrice ?? null,
          ...(row.exchangeCreatedAt || !final.createdTs
            ? {}
            : { exchangeCreatedAt: new Date(final.createdTs) }),
          updatedAt: new Date(),
        })
        .where(eq(orders.id, row.id));
      // Terminal state found after leaving the open list: the last fill only
      // shows up on this path
      await notifyOrderFill(row, {
        filledQuantity: final.filledQuantity,
        avgFillPrice: final.avgFillPrice,
        status: final.status,
        filledAt: final.updatedTs,
      });
    } catch (err) {
      if (err instanceof OrderGoneError) {
        // Exchange has no such order (beyond retention/never accepted): close
        // out as cancelled and stop looking it up.
        // Audit R3: the close-out UPDATE is no longer unconditional — (1) the
        // WHERE includes the in-flight status set, since during the lookup
        // round trip the IOC terminal read-back/reconciliation may already
        // have written the row's real terminal state (filled etc.), which must
        // not be changed back to canceled; (2) rows looked up by clientOrderId
        // (no order id at read time) additionally require **still** having no
        // order id at write time: a row concurrently written back with
        // exchangeOrderId + open by the order ack means the order is actually
        // alive; leave it this round and reconcile normally by order id next
        // round.
        await db
          .update(orders)
          .set({ status: 'canceled', updatedAt: new Date() })
          .where(
            and(
              eq(orders.id, row.id),
              inArray(orders.status, [...OPEN_STATUSES]),
              ...(row.exchangeOrderId ? [] : [isNull(orders.exchangeOrderId)]),
            ),
          );
        console.warn(
          `[option-sync] order gone, closed as canceled order=${row.id} exOrdId=${row.exchangeOrderId ?? '-'}`,
        );
      } else {
        // A single lookup failure doesn't take down the whole sync round;
        // retried next round
        console.warn(
          `[option-sync] getOrder failed order=${row.id}: ${errMsg(err)}`,
        );
      }
    }
  }
}

/**
 * Hook that **rebuilds protection** after reconciliation for template orders
 * whose placement outcome was unknown (ack_unknown) (2026-09-25 review item
 * 20). The body lives in tpsl-amend.ts
 * (`rebuildAckUnknownProtectionForAccount`): it goes through
 * attachOrderTpsl, and tpsl-amend already imports this module
 * (catchUpOptionFills), so importing back would form a cycle (biome
 * noImportCycles); hence injected in the style of account-fault-hooks.
 * tpsl-amend registers at module load; the api process's routes necessarily
 * load it.
 *
 * **Per account, every round**, no longer hung off reconcileOrders' per-row
 * loop (Issue #523): that only scans in-flight rows; once an order is
 * advanced to filled it never comes back, so a transient failure (lock
 * conflict, Redis blip, position lookup timeout) has no "next round"; rows
 * written as filled first by another path never get in even once.
 */
type AckUnknownProtectionHook = (accountId: string) => Promise<void>;
let ackUnknownProtectionHook: AckUnknownProtectionHook | undefined;
export function setAckUnknownProtectionHook(fn: AckUnknownProtectionHook) {
  ackUnknownProtectionHook = fn;
}
async function runAckUnknownProtectionHook(accountId: string): Promise<void> {
  if (!ackUnknownProtectionHook) return;
  try {
    await ackUnknownProtectionHook(accountId);
  } catch (e) {
    console.error(
      `[ALERT][option-sync] ack_unknown protection hook threw account=${accountId}: ${errMsg(e)}`,
    );
  }
}

/**
 * Backfill window: the exchange's order lookup retention (Deribit ~7 days);
 * older rows can't be fetched back anyway
 */
/**
 * Exchanges capable of option fill queries.
 *
 * **A separate allowlist rather than a try/catch fallback**: for exchanges
 * off the list (`getFills` unimplemented, throws TODO), relying on catch
 * would log a warn for every such account every sync round, drowning real
 * failures. Off-list exchanges skip quietly, and their lot ledger degrades
 * to "local opening orders + external remainder", labeled truthfully on the
 * page (see the reconciliation branch in position-lots.ts).
 *
 * Deribit was integrated with "Deribit 成交同步" (Deribit fill sync)
 * (private/get_user_trades_by_currency_and_time). Before that it was always
 * off the list, so the review page of Deribit accounts was **entirely
 * blank** — no fills means no `position_lot_closes`, neither realized PnL
 * nor lot attribution.
 */
const OPTION_FILLS_EXCHANGES: readonly ExchangeId[] = ['okx', 'deribit'];

/**
 * Incremental option fills fetching.
 *
 * An isomorphic implementation of `syncFills` in `lib/perp-activity.ts`
 * (same cursor semantics, same attribution definition, same reason for
 * "advance the cursor to the moment this round's query was issued"); two
 * copies rather than a shared function for the same reason the two sync
 * pipelines are split. Only two differences: the product is `option`, and
 * the cursor column is `options_fills_cursor_at`.
 *
 * The option side previously had **no** fill sync at all — so the option lot
 * ledger could only be derived from local opening orders and couldn't see a
 * single close. This hole was one of Phase 2's prerequisites.
 */
async function syncFills(
  account: AccountRow,
  client: ReturnType<ReturnType<typeof getAdapter>['createPrivateClient']>,
): Promise<void> {
  if (!OPTION_FILLS_EXCHANGES.includes(account.exchange)) return;

  const now = Date.now();
  // Backfill window by the exchange's declared capabilities (reasons for the
  // two tiers in lib/history-window.ts)
  const plan = planFillsWindow({
    exchange: account.exchange,
    now,
    cursorAt: account.optionsFillsCursorAt?.getTime(),
    overlapMs: FILLS_OVERLAP_MS,
  });
  if (!plan) return;

  let list: Fill[];
  try {
    list = await withTimeout(
      client.getFills({ since: plan.since, type: 'option', deep: plan.deep }),
      plan.deep ? DEEP_READ_TIMEOUT_MS : 8_000,
    );
  } catch (e) {
    console.warn(
      `[option-sync] fills unavailable account=${account.id}: ${errMsg(e)}`,
    );
    return;
  }

  if (list.length > 0) {
    const rows = await matchFillsToOrders(account, list);
    if (rows.length > 0) {
      await db.insert(fills).values(rows).onConflictDoNothing();
      // Terminal rows (canceled/expired) that have fills: correct them per the
      // fill entries and revive wrongly cancelled protection legs (#438).
      // Reconciliation only scans in-flight rows; this is the only place such
      // rows get looked at again
      await repairTerminalOrdersFromFills(
        rows.flatMap((r) => (r.orderId ? [r.orderId] : [])),
      );
    }
  }
  await db
    .update(exchangeAccounts)
    .set({ optionsFillsCursorAt: new Date(now) })
    .where(eq(exchangeAccounts.id, account.id));
}

/**
 * Catch up fills in place (for the re-attach gate). Isomorphic to
 * perp-activity's `catchUpPerpFills`: fetch fills only, consume without
 * reconciling; reasons in the comment there.
 */
export async function catchUpOptionFills(
  account: AccountRow,
  client: ReturnType<ReturnType<typeof getAdapter>['createPrivateClient']>,
): Promise<void> {
  const fresh = await db.query.exchangeAccounts.findFirst({
    where: eq(exchangeAccounts.id, account.id),
  });
  await syncFills(fresh ?? account, client);
  await projectAccountLots(account, { reconcile: false });
}

/**
 * Fills → local order row matching. Definition verbatim the same as the perp
 * copy, including **storing fills from elsewhere as `source='external'`**:
 * closes triggered on the exchange side (the user closing manually in the
 * app, hedges after expiry exercise) can't match local orders, and dropping
 * them means the lot ledger never reconciles with the position snapshot.
 *
 * The attribution definition is unchanged, just moved onto the `source`
 * column: the option panel doesn't read fills (the fill history tab is
 * perp-only), but if one is added in the future it **must** filter by
 * `source='hoko'`.
 */
async function matchFillsToOrders(
  account: AccountRow,
  list: Fill[],
): Promise<(typeof fills.$inferInsert)[]> {
  const exOrderIds = [...new Set(list.map((f) => f.orderId).filter(Boolean))];
  const clOrderIds = [
    ...new Set(
      list.map((f) => f.clientOrderId).filter((v): v is string => !!v),
    ),
  ];
  const conds = [
    ...(exOrderIds.length ? [inArray(orders.exchangeOrderId, exOrderIds)] : []),
    ...(clOrderIds.length ? [inArray(orders.clientOrderId, clOrderIds)] : []),
  ];
  const localOrders = conds.length
    ? await db.query.orders.findMany({
        where: and(
          eq(orders.exchangeAccountId, account.id),
          eq(orders.marketType, 'option'),
          conds.length === 1 ? conds[0] : or(...conds),
        ),
        columns: {
          id: true,
          exchangeOrderId: true,
          clientOrderId: true,
          simulated: true,
          reduceOnly: true,
          execKind: true,
        },
      })
    : [];
  const byExId = new Map(
    localOrders.flatMap((o) =>
      o.exchangeOrderId ? [[o.exchangeOrderId, o]] : [],
    ),
  );
  const byClId = new Map(localOrders.map((o) => [o.clientOrderId, o]));

  return list.map((f) => {
    const local =
      byExId.get(f.orderId) ??
      (f.clientOrderId ? byClId.get(f.clientOrderId) : undefined);
    return {
      orderId: local?.id ?? null,
      source: local ? ('hoko' as const) : ('external' as const),
      reduceOnly: local ? local.reduceOnly : null,
      // Options are always cross margin (both exchanges' options use cross;
      // position_lots also always writes cross for options)
      marginMode: 'cross' as const,
      userId: account.userId,
      exchangeAccountId: account.id,
      exchange: account.exchange,
      marketType: 'option' as const,
      symbol: f.ref.symbol,
      side: f.side,
      simulated: local ? local.simulated : account.simulated,
      exchangeFillId: f.fillId,
      exchangeOrderId: f.orderId,
      price: f.price,
      quantity: f.quantity,
      fee: f.fee,
      feeCurrency: f.feeCurrency,
      liquidity: f.liquidity,
      // Fill nature: what the fill row says first, the order row as fallback;
      // same reason as perp-activity
      execKind: f.kind ?? local?.execKind ?? null,
      positionEffect: f.effect ?? null,
      exchangeRealizedPnl: f.realizedPnl ?? null,
      exchangeRealizedPnlCcy: f.realizedPnlCurrency ?? null,
      // Index price at fill time: the basis for converting coin-margined
      // option PnL to USD (#774)
      indexPrice: f.indexPrice ?? null,
      // Cursor precision contract as in fills.ts: exchange millisecond
      // timestamp, stored as an exact millisecond
      ts: new Date(f.ts),
    };
  });
}

const FILLED_ZERO_REPAIR_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Max rows repaired per round: this is a fallback repair and shouldn't turn a
 * sync round into a batch job
 */
const FILLED_ZERO_REPAIR_LIMIT = 20;
/**
 * Only fills that "just happened" get a catch-up push. In steady state this
 * repair fires on the next sync round (minutes) and the catch-up is exactly
 * the push that should have gone out; but the first rollout must correct all
 * existing rows within the backfill window at once — pushing "已成交"
 * (Filled) at midnight for an order filled days ago is pure annoyance, so the
 * correction runs and the push doesn't.
 */
const FILLED_ZERO_NOTIFY_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Rows with "`status='filled'` but `filled_quantity=0`" — **self-
 * contradictory, necessarily wrong**; a fully filled order can't have zero
 * fills.
 *
 * Cause: the order ack wrote only status, not filled qty: OKX's ack is always
 * `open`/0 (fills are written back by reconciliation), while Deribit's
 * private/buy|sell ack is a complete order state, returning `filled` on the
 * spot when a limit order sweeps the book. The write side is fixed (see
 * option-order / engine executor), but existing rows can't be saved that way
 * — and `reconcileOrders` only picks up in-flight statuses, so nobody ever
 * revisits terminal rows.
 *
 * The damage of these rows goes beyond "filled qty shown as 0":
 *   · `isProtectable` judges there's nothing to protect → the order can't
 *     get TP/SL attached;
 *   · coverage misses it entirely → the contract is labeled "非本平台建立的
 *     仓位" (position not opened on this platform), and the batch re-attach
 *     entry hits 422 `position_lots_ambiguous`;
 *   · for orders placed with a template, protection legs are built but can
 *     never activate because `filled>0` doesn't hold.
 *
 * Only repairs rows within the retention window (older ones the exchange
 * can't find either), limited per round, skipping what can't be found — no
 * "guess filled qty from quantity"; better to leave it visible.
 */
async function repairFilledWithZeroQty(
  account: AccountRow,
  client: ReturnType<ReturnType<typeof getAdapter>['createPrivateClient']>,
): Promise<void> {
  const since = new Date(Date.now() - FILLED_ZERO_REPAIR_WINDOW_MS);
  const broken = await db.query.orders.findMany({
    where: and(
      eq(orders.exchangeAccountId, account.id),
      eq(orders.marketType, 'option'),
      eq(orders.status, 'filled'),
      eq(sql`${orders.filledQuantity}::numeric`, 0),
      gte(orders.updatedAt, since),
    ),
    orderBy: (t, { desc }) => desc(t.updatedAt),
    limit: FILLED_ZERO_REPAIR_LIMIT,
  });
  for (const row of broken) {
    try {
      const final = await withTimeout(
        client.getOrder(
          optionRef(row.symbol, row.exchange),
          row.exchangeOrderId
            ? { orderId: row.exchangeOrderId }
            : { clientOrderId: row.clientOrderId },
        ),
        8_000,
      );
      if (!(Number(final.filledQuantity) > 0)) continue;
      await db
        .update(orders)
        .set({
          status: final.status,
          filledQuantity: final.filledQuantity,
          avgFillPrice: final.avgFillPrice ?? row.avgFillPrice,
          updatedAt: new Date(),
        })
        .where(eq(orders.id, row.id));
      console.warn(
        `[option-sync] repaired filled-with-zero-qty order=${row.id} exOrdId=${row.exchangeOrderId ?? '-'} filled=${final.filledQuantity}`,
      );
      // The fill report was never sent (locally it was always 0 filled); send
      // it once now — fresh rows only
      if (
        Date.now() - row.updatedAt.getTime() >
        FILLED_ZERO_NOTIFY_MAX_AGE_MS
      ) {
        continue;
      }
      await notifyOrderFill(row, {
        filledQuantity: final.filledQuantity,
        avgFillPrice: final.avgFillPrice,
        status: final.status,
        filledAt: final.updatedTs,
      });
    } catch (err) {
      // Beyond the retention window; can't be saved
      if (err instanceof OrderGoneError) continue;
      console.warn(
        `[option-sync] repair getOrder failed order=${row.id}: ${errMsg(err)}`,
      );
    }
  }
}

// ---------- Local reads (data source for panel endpoints) ----------

export interface LocalOptionPositionsResult {
  positions: OptionPanelPosition[];
  /**
   * Same as above: an aggregate; environment comes from the row's
   * `OptionPanelPosition.simulated`
   */
  simulated?: boolean;
  syncedAt?: number;
  syncError?: string;
  syncErrorDetail?: string;
  error?: string;
}

/**
 * Cross-account panel metadata (definition in activity-meta.accountsMeta;
 * fixed to the option pipeline here)
 */
function accountsMeta(accounts: AccountRow[]) {
  return accountsMetaOf(accounts, 'option');
}

/**
 * When data is stale (or never synced), run a background sync round; the
 * read request itself doesn't wait for it.
 * Staleness is judged per syncable account — accounts' sync times are
 * independent.
 * Also fires once when there are no accounts at all: outside production
 * resolveOptionAccount auto-provisions the dev hosted account, so the next
 * read has data; in production it fails quietly (no_exchange_account).
 *
 * Every trigger passes the process-level concurrency gate (#835,
 * lib/sync-trigger-gate.ts): when full this one is skipped, not queued; the
 * next read triggers again.
 */
function syncIfStale(userId: string, accounts: AccountRow[]): void {
  const targets = accounts.filter((a) => isSyncable(a.exchange));
  const warn = (e: unknown) =>
    console.warn(`[option-sync] background sync failed: ${errMsg(e)}`);
  if (targets.length === 0) {
    if (accounts.length === 0) {
      admitReadTriggeredSync('option', () =>
        syncOptionActivity(userId, 'okx'),
      )?.catch(warn);
    }
    return;
  }
  for (const account of targets) {
    const last = account.optionsSyncedAt?.getTime();
    if (last && Date.now() - last < STALE_AFTER_MS) continue;
    // Pass the account id (#829): without it resolution goes by exchange, and
    // with two accounts on the same exchange the first syncs twice and the
    // second never. Triggers during in-flight / throttle periods don't enter
    // the gate (pre-check in sync-trigger-gate's readTriggerWouldStart)
    admitStaleReadSync('option', account.id, readThrottle, () =>
      syncOptionActivity(userId, account.exchange, {
        accountId: account.id,
      }),
    )?.catch(warn);
  }
}

type OrderRow = typeof orders.$inferSelect;

/**
 * **The effective spec of one managed leg** → single-tier rule text (the
 * prefill source for rebind's "自定义" (Custom) form).
 *
 * Why derive from legs rather than give the frozen text: a leg may have been
 * amended by the user, raised by the breakeven ratchet, or re-anchored as
 * fills advanced — prefilling from the frozen text means having the user edit
 * stale data, wiping all those changes on submit.
 *
 * Only **single-tier, non-trailing** legs are derived: the custom form only
 * expresses that shape anyway (ladders/trailing are built on the template
 * management page); other shapes return undefined so the caller falls back
 * to the original text.
 *
 * The trigger source is restored from facts on the leg (Discussion #260):
 * the two premium-axis legs (premium option mark price / premium_last option
 * last price) anchor on anchorPremium, cross-contract sources anchor on the
 * `trigger.refPrice` (USD) snapshotted at creation; engine's
 * `perp + basis:'mark'` is restored to the template's `perp_mark`.
 * Previously only premium was recognized, non-premium legs all returned
 * undefined → the caller fell back to the frozen text, and if the leg had
 * been amended, the prefill was the old value.
 */
/**
 * The trigger price a leg row shows on the option panel, through the shared
 * readers (#1487) so legacy- and new-shape rows read alike. Output kept as
 * before the split: a fixed leg's effective line (user price combined with
 * the breakeven floor); a trailing leg's breakeven floor once ratcheted,
 * otherwise its activation price.
 */
function panelLegTriggerPrice(
  spec: Extract<ConditionalSpec, { kind: 'tp' | 'sl' }>,
  state: TriggerLineState | null,
): string | undefined {
  return spec.trailing
    ? (legBreakevenFloor(state) ?? legActivationPrice(spec))
    : legEffectiveTriggerPrice(spec, state);
}

const optionalTriggerPrice = (
  price: string | undefined,
): { triggerPrice?: string } => (price ? { triggerPrice: price } : {});

function ruleFromLiveSpec(
  kind: 'tp' | 'sl',
  spec: ConditionalSpec,
  effectiveTriggerPrice?: string,
): TpslRule | undefined {
  if (spec.kind !== 'tp' && spec.kind !== 'sl') return undefined;
  if (spec.stageIndex !== undefined || spec.trailing) return undefined;
  if (!spec.trigger) return undefined;
  const engineSource = spec.trigger.source ?? 'premium';
  const source: TpslRule['triggerPriceSource'] =
    /**
     * `premium_last` (option last price) **must have its own explicit
     * branch**. This ternary chain used to end with `: undefined` (caller
     * falls back to frozen text), and the lesson around here is #267's
     * **silent source switch**: deriving a leg judged by trade price into
     * "option mark price" means one confirm in the amend dialog moves the leg
     * onto another price track. Both tracks share axis and anchor, the
     * derived offset is identical, and the UI shows nothing amiss — so only
     * this line guards it.
     */
    engineSource === 'premium' || engineSource === 'premium_last'
      ? engineSource
      : engineSource === 'perp'
        ? spec.trigger.basis === 'mark'
          ? 'perp_mark'
          : 'perp'
        : engineSource === 'underlying' || engineSource === 'spot'
          ? engineSource
          : undefined;
  if (!source) return undefined;
  // Axis criterion: both premium-axis sources anchor on anchorPremium
  // (cross-contract sources anchor on the snapshot's refPrice)
  const premiumAxis = isPremiumAxisSource(source);
  const anchor = Number(
    premiumAxis ? spec.anchorPremium : spec.trigger.refPrice,
  );
  const trigger = Number(effectiveTriggerPrice ?? spec.trigger.price);
  if (!(trigger > 0)) return undefined;
  // The execution half is shared by both prefill kinds; fetched **lazily** —
  // existing / test legs may lack execution, and it used to be read only
  // after anchor and trigger price both validated; same order kept here
  const executionOf = () => ({
    execution: spec.execution.type,
    ...(spec.execution.limitOffsetPct !== undefined
      ? { limitOffset: spec.execution.limitOffsetPct }
      : {}),
  });
  /**
   * Legs the user filled with an absolute price (`trigger.absolute`, Issue
   * #492) are prefilled by **price**, not converted to an offset: the
   * conversion gives a two-decimal percentage, the user confirms it unchanged
   * in "修改" (Edit), the planner multiplies it back by the reference price at
   * submit time, and the leg moves from 82000 to 82013 — though the user
   * changed nothing.
   */
  if (spec.trigger.absolute) {
    return {
      triggerType: 'market_trigger',
      triggerPriceSource: source,
      triggerPrice: String(trigger),
      ...executionOf(),
    };
  }
  if (!(anchor > 0)) return undefined;
  /**
   * Offset is positive: a premium leg's TP is always above the anchor and SL
   * always below; cross-contract sources depend on call/put for the
   * favorable direction (a put's TP is below the anchor); the contract
   * direction isn't known here, so take the absolute **distance from the
   * anchor** — the planner re-derives direction by optionType, matching the
   * original leg.
   */
  const pct = premiumAxis
    ? kind === 'tp'
      ? trigger / anchor - 1
      : 1 - trigger / anchor
    : Math.abs(trigger / anchor - 1);
  if (!(pct > 0)) return undefined;
  return {
    triggerType: 'market_trigger',
    triggerPriceSource: source,
    value: String(Math.round(pct * 10000) / 100),
    ...executionOf(),
  };
}

/**
 * Prefill rules for rebind's "自定义" (Custom) form: **effective values
 * first, frozen text as fallback**.
 * Each leg decides separately — for an order where only the SL was amended,
 * the TP should still be prefilled from the original text.
 *
 * The fallback is allowed **only when something actually backs that
 * direction** (`backed`): the frozen text describes the order's rules in some
 * historical round, which may no longer hold. Without this gate, after
 * "re-attach custom (two legs) → cancel → re-attach a TP-only template",
 * the SL direction has no leg at all, yet the old SL was still dug out of the
 * frozen text and reported to the panel — the amend dialog prefilled it into
 * the rebind form, and one confirm conjured an SL leg the user never
 * configured. Template-to-template can hit it too (an existing gap this gate
 * closes).
 *
 * "Something backs it" = that direction has platform legs (**any shape**:
 * tiered legs, trailing legs, pending legs not yet anchored to an absolute
 * trigger price — exactly what `ruleFromLiveSpec` can't derive and must rely
 * on the text for), or the protection rests on the exchange side
 * (`attached`; the platform side has no legs to read — the near-expiry decay
 * warning depends on this; see the web's summaryHasPremiumSlExposure).
 *
 * Exported only for tests (it's a pure function, while the read endpoint
 * running it needs a whole DB).
 */
export function currentRulesOf(
  row: OrderRow,
  allLiveLegs: (typeof conditionalOrders.$inferSelect)[],
): OptionPanelTpslSummary['currentRules'] {
  const stored = row.tpsl?.currentRules ?? row.tpsl?.rules;
  const frozen = stored ? frozenPanelRules(stored) : undefined;
  // The breakeven backstop (#1488) isn't a user rule: once armed it has a
  // line at the floor, and raising it would prefill "stop at breakeven, 100%"
  // into the custom form as if the user had set it
  const liveLegs = allLiveLegs.filter((l) => !isBreakevenBackstop(l.spec));
  const attachedKinds = new Set(
    (row.tpsl?.attached ?? []).map((a) =>
      a.leg === 'takeProfit' ? 'tp' : 'sl',
    ),
  );
  const backed = (kind: 'tp' | 'sl') =>
    attachedKinds.has(kind) || liveLegs.some((l) => l.kind === kind);
  const pick = (kind: 'tp' | 'sl'): TpslRule | undefined => {
    const leg = liveLegs.find(
      (l) =>
        l.kind === kind &&
        (l.spec.kind === 'tp' || l.spec.kind === 'sl') &&
        l.spec.stageIndex === undefined,
    );
    const live = leg
      ? ruleFromLiveSpec(
          kind,
          leg.spec,
          // Fixed legs only reach the conversion (trailing returns early);
          // their effective line per the shared reader (#1487)
          leg.spec.kind === 'tp' || leg.spec.kind === 'sl'
            ? legEffectiveTriggerPrice(leg.spec, leg.state)
            : undefined,
        )
      : undefined;
    if (live) return live;
    if (!backed(kind)) return undefined;
    return kind === 'tp' ? frozen?.takeProfit : frozen?.stopLoss;
  };
  const takeProfit = pick('tp');
  const stopLoss = pick('sl');
  if (!takeProfit && !stopLoss) return undefined;
  return {
    ...(takeProfit ? { takeProfit } : {}),
    ...(stopLoss ? { stopLoss } : {}),
    breakevenAfterTp: frozen?.breakevenAfterTp ?? false,
  };
}

/**
 * `currentRules` speaks the single-leg rule shape (`tpslRule`): it is an
 * **output** web reads per side (the near-expiry notice reads the stop's
 * source), and `ruleFromLiveSpec` answers in it for live legs. The frozen
 * text is a stored rule list, so its fallback is written here from the
 * list's side shapes (`optionRuleListVerdict`), field for field what the
 * lowering view gave before #1619 (key order too: the panel payload is
 * compared as JSON). A list the verdict refuses (a dirty row) has no
 * fallback, as before.
 */
function frozenPanelRules(stored: StoredOptionStrategyRead): {
  takeProfit?: TpslRule;
  stopLoss?: TpslRule;
  breakevenAfterTp: boolean;
} {
  const verdict = stored.optionRules
    ? optionRuleListVerdict(stored.optionRules)
    : undefined;
  if (!verdict?.ok) {
    if (verdict)
      console.error(
        `[ALERT][tpsl] stored option rule list refused (${verdict.side}: ${verdict.reason})`,
      );
    return { breakevenAfterTp: false };
  }
  const tp = panelRuleOfSide(verdict.tp, 'tp', verdict.sources.tp);
  const sl = panelRuleOfSide(verdict.sl, 'sl', verdict.sources.sl);
  return {
    ...(tp ? { takeProfit: tp } : {}),
    ...(sl ? { stopLoss: sl } : {}),
    breakevenAfterTp: verdict.breakeven,
  };
}

/** One side's shape in the panel's single-leg rule shape (see above) */
function panelRuleOfSide(
  shape: RulesSideShape,
  side: 'tp' | 'sl',
  source: OptionTriggerPriceSource,
): TpslRule | undefined {
  const trigger = (r: PerpFixedRule) =>
    r.basis === 'price' ? { triggerPrice: r.value } : { value: r.value };
  // A stop trails from entry (#734): no activation size
  const fromEntry = side === 'sl';
  if (shape.mode === 'none') return undefined;
  if (shape.mode === 'trailing') {
    const t = shape.rule;
    return {
      triggerType: 'market_trigger',
      execution: 'trailing',
      ...(fromEntry || t.act === undefined ? {} : { value: t.act }),
      trailingOffset: t.cb,
      triggerPriceSource: source,
    };
  }
  if (shape.mode === 'single') {
    const f = shape.rule;
    return {
      triggerType: 'market_trigger',
      execution: f.exec,
      ...trigger(f),
      ...(f.exec === 'limit' && f.offsetPct !== undefined
        ? { limitOffset: f.offsetPct }
        : {}),
      triggerPriceSource: source,
    };
  }
  const t = shape.tail;
  return {
    triggerType: 'market_trigger',
    execution: 'staged',
    stages: shape.stages.map((r) => ({
      ...trigger(r),
      ratio: r.ratio,
      ...(r.exec === 'limit'
        ? {
            execution: 'limit' as const,
            ...(r.offsetPct !== undefined ? { limitOffset: r.offsetPct } : {}),
          }
        : {}),
    })),
    ...(t
      ? {
          trailingTail: {
            value: fromEntry ? '' : (t.act ?? ''),
            trailingOffset: t.cb,
            ratio: t.ratio,
          },
        }
      : {}),
    triggerPriceSource: source,
  };
}

/**
 * A batch of orders → panel TP/SL summaries.
 *
 * The "已设置" (Set) judgment **shares one layer of criteria** with
 * protection ratio and re-attach eligibility: managed legs (pending/active)
 * **or** an in-flight child order placed on our behalf (the leg may be long
 * done while the GTC sell it placed is still on the exchange). Exchange-side
 * attached orders are flagged separately — the platform can't take them
 * over, and the panel must truthfully say "protection is on the exchange
 * side".
 */
export async function loadOrderTpslSummaries(
  rows: OrderRow[],
): Promise<Map<string, OptionPanelTpslSummary>> {
  const out = new Map<string, OptionPanelTpslSummary>();
  if (!rows.length) return out;
  const legs = await db.query.conditionalOrders.findMany({
    where: and(
      inArray(
        conditionalOrders.sourceOrderId,
        rows.map((r) => r.id),
      ),
      inArray(conditionalOrders.kind, ['tp', 'sl']),
    ),
  });
  const inFlight = new Set(
    (
      await childOrdersForLegs(
        db,
        legs.map((l) => l.id),
      )
    ).map((c) => c.conditionalOrderId),
  );
  const templateIds = [
    ...new Set(
      rows.map((r) => r.templateId).filter((id): id is string => !!id),
    ),
  ];
  const templates = templateIds.length
    ? await db.query.tpslTemplates.findMany({
        where: inArray(tpslTemplates.id, templateIds),
        columns: { id: true, name: true, adhoc: true },
      })
    : [];
  const nameOf = new Map(templates.map((t) => [t.id, t.name]));
  // An ad-hoc strategy's row name is hardcoded "自定义" (Custom) (a data
  // fallback, not for display): pass the name through with a flag, and the
  // frontend prints localized copy from it; otherwise the English UI prints
  // the Chinese original (Issue #470)
  const adhocIds = new Set(templates.filter((t) => t.adhoc).map((t) => t.id));

  for (const row of rows) {
    const mine = legs.filter((l) => l.sourceOrderId === row.id);
    const attached = (row.tpsl?.attached?.length ?? 0) > 0;
    const canceled =
      row.tpsl?.amendments?.some((a) => a.kind === 'tpsl_canceled') ?? false;
    const visible = mine.filter(
      (l) =>
        l.status === 'pending' || l.status === 'active' || inFlight.has(l.id),
    );
    if (!visible.length && !attached && !row.tpsl) continue;
    // After rebinding to custom the attribution column is set null, and the
    // current state lives on orders.tpsl.currentTemplate
    const custom = row.tpsl?.currentTemplate === 'custom';
    const currentRules = currentRulesOf(row, visible);
    out.set(row.id, {
      ...(custom ? { custom: true } : {}),
      ...(row.templateId ? { templateId: row.templateId } : {}),
      ...(row.templateId && nameOf.get(row.templateId)
        ? { templateName: nameOf.get(row.templateId) as string }
        : {}),
      ...(row.templateId && adhocIds.has(row.templateId)
        ? { templateAdhoc: true as const }
        : {}),
      ...(row.templateVersion !== null
        ? { templateVersion: row.templateVersion }
        : {}),
      legs: visible.map((l) => ({
        conditionalOrderId: l.id,
        kind: l.kind as 'tp' | 'sl',
        status: l.status,
        ...(l.spec.kind === 'tp' || l.spec.kind === 'sl'
          ? {
              // Raised by the breakeven ratchet → the panel shows the
              // **effective** trigger price
              ...optionalTriggerPrice(panelLegTriggerPrice(l.spec, l.state)),
              ...(l.spec.stageIndex !== undefined
                ? { stageIndex: l.spec.stageIndex }
                : {}),
              ratioPct: l.spec.ratioPct,
              ...(l.spec.kind === 'sl' && l.spec.role
                ? { role: l.spec.role }
                : {}),
            }
          : {}),
        revision: l.revision,
        ...(inFlight.has(l.id) ? { inFlightChild: true } : {}),
      })),
      ...(attached ? { exchangeAttached: true } : {}),
      ...(canceled && !visible.length ? { canceled: true } : {}),
      ...(mine.some((l) => l.amendedAt) ? { amended: true } : {}),
      // Prefill source for rebind's "自定义" (Custom) (the frontend fills
      // <CustomTpslForm initial=…/> with it): without it the user would
      // retype the current params from an empty form on every custom rebind
      ...(currentRules ? { currentRules } : {}),
    });
  }
  return out;
}

/**
 * Current positions: read the local option_positions snapshot (likewise
 * across all active accounts), not the exchange
 */
export async function listLocalOptionPositions(
  userId: string,
): Promise<LocalOptionPositionsResult> {
  const accounts = await findActiveAccounts(userId);
  syncIfStale(userId, accounts);
  const meta = accountsMeta(accounts);
  if (meta.error) return { positions: [], ...meta };

  const rows = await db.query.optionPositions.findMany({
    where: inArray(
      optionPositions.exchangeAccountId,
      accounts.map((a) => a.id),
    ),
    // Account id is the tie-break: the same contract may have a position on
    // each of two accounts, and sorting by symbol alone leaves those two rows
    // in heap order (the snapshot is rebuilt with delete + insert every round,
    // so heap order changes every round)
    orderBy: (t, { asc }) => [asc(t.symbol), asc(t.exchangeAccountId)],
  });
  // Positions have no frozen environment column and don't need one: this
  // table is rebuilt per account wholesale on every sync, so rows can only
  // come from the account's **current** environment. The query already
  // filters by these account ids, so a miss is an impossible branch
  const simByAccount = new Map(accounts.map((a) => [a.id, a.simulated]));
  // Trade-reason anchor + notes per position (#1981); never fails the list
  const noteOf = rows.length
    ? await openPositionNotesSafe(
        userId,
        'option',
        accounts.map((a) => a.id),
      )
    : new Map<string, OpenPositionNotes>();
  const positions: OptionPanelPosition[] = [];
  for (const r of rows) {
    // Snapshot stored and read as is; ref.exchange is written by the adapter
    // that produced it, same source as the row's exchange column
    const simulated = simByAccount.get(r.exchangeAccountId) ?? false;
    const coverage = await loadPositionCoverage(
      r.exchangeAccountId,
      r.data,
      simulated,
    );
    positions.push({
      ...r.data,
      ...coverage,
      simulated,
      accountId: r.exchangeAccountId,
      // Option lots are always 'cross' (position_lots.margin_mode)
      ...positionNoteFieldsFor(
        noteOf,
        r.exchangeAccountId,
        r.symbol,
        r.data.side,
        'cross',
      ),
    });
  }
  return { positions, ...meta };
}

/**
 * Max orders with attached legs looked up per round (one order detail query
 * each)
 */
const ATTACHED_RECONCILE_MAX = 20;

/**
 * Reconciliation of exchange-side **attached** protection legs (audit M3,
 * 2026-09-02).
 *
 * `orders.tpsl.attached` is read back once at placement and holds forever,
 * with nobody looking at it again. If the user cancels the attached SL in the
 * OKX app, or it triggers/expires, we know nothing locally:
 * - protection ratio still counts `full`, the panel says "已全额保护" (Fully
 *   protected), while that direction is actually naked;
 * - `hasExchangeAttachedLegs` judges the order as "protection on the exchange
 *   side", so the re-attach / cancel / rebind entries **always** reject it —
 *   the user can't even add one.
 *
 * So each sync round reads it back: if the exchange says a leg is gone,
 * remove it from the snapshot. Three convergence rules:
 * - **only contracts still holding a position**: for orders whose position is
 *   gone, whether their attached legs live or die affects no decision;
 * - **capped at 20 orders** per round, the rest continue next round — one
 *   order detail query each;
 * - **subtraction only**: what the exchange says "exists" isn't written back
 *   as existing. A leg not in the snapshot wasn't declared by us, and adding
 *   one on upstream's word would acknowledge a protection of unknown origin.
 *
 * Unreadable (adapter lacks the capability / query failed) always **stays
 * as is**: treating "couldn't read" as "cancelled" would manufacture false
 * gaps in reverse, luring the user into placing a second set on a position
 * that's actually protected.
 */
async function reconcileAttachedTpsl(
  account: AccountRow,
  client: ReturnType<ReturnType<typeof getAdapter>['createPrivateClient']>,
  positions: Position[],
): Promise<void> {
  if (!client.getAttachedTpslState) return;
  const liveSymbols = new Set(
    positions.filter((p) => Number(p.quantity) > 0).map((p) => p.ref.symbol),
  );
  if (liveSymbols.size === 0) return;

  // "Only contracts still holding a position" must live in SQL, not
  // fetch-then-filter (re-review 2026-09-02): this query caps at 20 rows by
  // updatedAt descending, and filtered-out rows are **never** written back,
  // so their updatedAt never moves — once 20 old orders with attached legs on
  // already-closed contracts pile up, they take all 20 slots every round, the
  // one still holding a position never gets in, and attached-leg
  // reconciliation effectively stalls.
  const rows = await db.query.orders.findMany({
    where: and(
      eq(orders.exchangeAccountId, account.id),
      eq(orders.marketType, 'option'),
      isNotNull(orders.exchangeOrderId),
      inArray(orders.symbol, [...liveSymbols]),
      sql`jsonb_array_length(coalesce(${orders.tpsl} -> 'attached', '[]'::jsonb)) > 0`,
    ),
    columns: {
      id: true,
      symbol: true,
      exchange: true,
      exchangeOrderId: true,
      tpsl: true,
    },
    orderBy: (t, { desc }) => desc(t.updatedAt),
    limit: ATTACHED_RECONCILE_MAX,
  });

  for (const row of rows) {
    if (!row.exchangeOrderId) continue;
    const snapshot = row.tpsl;
    const attached = snapshot?.attached ?? [];
    if (!snapshot || !attached.length) continue;
    let state: { takeProfit?: boolean; stopLoss?: boolean };
    try {
      state = await withTimeout(
        client.getAttachedTpslState(
          { exchange: row.exchange, marketType: 'option', symbol: row.symbol },
          row.exchangeOrderId,
        ),
        8_000,
      );
    } catch {
      continue; // Unreadable → keep as is (see the function comment)
    }
    const kept = attached.filter((l) => state[l.leg] !== false);
    if (kept.length === attached.length) continue;
    const gone = attached
      .filter((l) => state[l.leg] === false)
      .map((l) => l.leg);
    await db
      .update(orders)
      .set({
        tpsl: { ...snapshot, attached: kept },
        updatedAt: new Date(),
      })
      .where(eq(orders.id, row.id));
    console.log(
      `[audit] attached tpsl gone order=${row.id} symbol=${row.symbol} legs=${gone.join(',')} (交易所侧已不在，快照已摘除)`,
    );
  }
}

/**
 * Position protection tri-state + coverage breakdown.
 *
 * **The numerator uses executor's target close qty definition, clamped to
 * the position**: local filled qty and the exchange position snapshot come
 * from different sources, and after a manual partial close it would compute
 * "已保护 10/4" (Protected 10/4). Base qty throughout; "张" (contracts) is
 * only converted on output (by the contracts ratio of the same position
 * snapshot, without introducing a second source of truth).
 */
/**
 * Coverage ratio of an order whose TP/SL legs the exchange holds (attached
 * at entry). Only historical rows have them: options stopped attaching
 * natively on 2026-09-02 and the native half was deleted in #1481. Those legs
 * were always the **single-tier whole-leg** shape (ladders / trailing /
 * cross-source went to deferred), and `AttachedTpSl` has no qty / ratio
 * field — so 100% per present side is the only correct value, not a
 * placeholder.
 *
 * Read off the snapshot's rule list (#1491 phase ③ backfilled every
 * snapshot into one), per side: a side with a rule had an attached leg. A
 * list the verdict refuses counts as no legs, as it always did.
 *
 * Exported only for tests.
 */
export function attachedRatioPctOf(
  rules: NonNullable<OrderRow['tpsl']>['rules'],
): { tp?: number; sl?: number } {
  const verdict = rules.optionRules
    ? optionRuleListVerdict(rules.optionRules)
    : undefined;
  if (!verdict?.ok) return {};
  return {
    ...(verdict.tp.mode !== 'none' ? { tp: 100 } : {}),
    ...(verdict.sl.mode !== 'none' ? { sl: 100 } : {}),
  };
}

type CoverageLegRow = typeof conditionalOrders.$inferSelect;

/**
 * Does this tp/sl leg count toward coverage right now — **one rule for
 * order-level and position-level legs** (#1492), so the two kinds can't
 * drift into different notions of "protected":
 * - pending/active, **or** with an in-flight child order placed on our
 *   behalf (the leg may be long done while the GTC sell it placed is still
 *   on the exchange — protection is still in place);
 * - but not a dormant breakeven backstop (#1488): it covers nothing until
 *   the first TP arms it, and counting its 100% would show the uncovered
 *   part as stopped.
 */
function coverageLegIsLive(
  l: CoverageLegRow,
  inFlight: ReadonlySet<string>,
): boolean {
  if (inFlight.has(l.id)) return true;
  if (l.status !== 'pending' && l.status !== 'active') return false;
  return !(
    isBreakevenBackstop(l.spec) &&
    !breakevenBackstopArmed(
      l.spec as TriggerLineSpec,
      l.state as TriggerLineState | null,
    )
  );
}

/**
 * Position-level tp/sl legs on this (account, contract) — #1492: no opening
 * order (`source_order_id IS NULL`), they protect the position as a whole.
 * No writer produces them for options yet; reading them now means coverage
 * is already right on the day one does, instead of silently showing those
 * positions as unprotected.
 *
 * Candidates are the managed ones plus any leg with a child order still in
 * flight on this contract — the same "live" set as the order legs
 * (coverageLegIsLive), without scanning the account's whole terminal history.
 * A plan-order leg (`plan_request_id` set) still belongs to an order — it
 * just hasn't been claimed yet — so it's excluded. The leg's side must match
 * the position's (option position legs are written for the long side).
 */
async function loadPositionLevelLegs(
  exchangeAccountId: string,
  pos: Position,
): Promise<CoverageLegRow[]> {
  const scope = and(
    eq(conditionalOrders.exchangeAccountId, exchangeAccountId),
    eq(conditionalOrders.marketType, 'option'),
    eq(conditionalOrders.symbol, pos.ref.symbol),
    inArray(conditionalOrders.kind, ['tp', 'sl']),
    isNull(conditionalOrders.sourceOrderId),
    isNull(conditionalOrders.planRequestId),
  );
  const [managed, children] = await Promise.all([
    db.query.conditionalOrders.findMany({
      where: and(
        scope,
        inArray(conditionalOrders.status, ['pending', 'active']),
      ),
    }),
    childOrdersForSymbol(db, { exchangeAccountId, symbol: pos.ref.symbol }),
  ]);
  const seen = new Set(managed.map((l) => l.id));
  const others = [...new Set(children.map((c) => c.conditionalOrderId))].filter(
    (id) => !seen.has(id),
  );
  const settled = others.length
    ? await db.query.conditionalOrders.findMany({
        where: and(scope, inArray(conditionalOrders.id, others)),
      })
    : [];
  return [...managed, ...settled].filter(
    (l) =>
      (l.spec.kind === 'tp' || l.spec.kind === 'sl') &&
      (l.spec.positionSide ?? 'long') === pos.side,
  );
}

/**
 * Position-level legs → coverage inputs (#1492): same liveness rule as the
 * order legs (coverageLegIsLive), base = the frozen spec.baseQty. A leg
 * without one is skipped: the executor has no base for it either
 * (loadCloseBase → no_source_order), so it would never close anything.
 *
 * No candidate rows (every position today) → no further queries.
 * Exported for the real-database test only.
 */
export async function loadPositionLevelCoverageLegs(
  exchangeAccountId: string,
  pos: Position,
): Promise<CoveragePositionLegInput[]> {
  const rows = await loadPositionLevelLegs(exchangeAccountId, pos);
  if (!rows.length) return [];
  const ids = rows.map((l) => l.id);
  const [children, closed] = await Promise.all([
    childOrdersForLegs(db, ids),
    closedSoFarForLegs(db, ids),
  ]);
  const inFlight = new Set(children.map((c) => c.conditionalOrderId));
  return rows
    .filter((l) => coverageLegIsLive(l, inFlight))
    .flatMap((l) =>
      (l.spec.kind === 'tp' || l.spec.kind === 'sl') &&
      Number(l.spec.baseQty) > 0
        ? [
            {
              kind: l.kind as 'tp' | 'sl',
              ratioPct: Number(l.spec.ratioPct),
              closedSoFar: closed.get(l.id) ?? 0,
              baseQty: Number(l.spec.baseQty),
            },
          ]
        : [],
    );
}

async function loadPositionCoverage(
  exchangeAccountId: string,
  pos: Position,
  simulated: boolean,
): Promise<
  Pick<OptionPanelPosition, 'protection' | 'partialReasons' | 'coverage'>
> {
  // Same criterion as the re-attach entry (`isProtectable`): filtering by
  // status alone misses orders that land in `canceled` after an IOC/FOK
  // partial fill; the position they built counts in the denominator but not
  // the numerator, showing up as `foreignPosition` ("非本平台建立的仓位"
  // (position not opened on this platform)) — though it was built by an
  // order placed on this very platform.
  // All three consumers must share the definition, otherwise the gate passes
  // while attach finds nothing, or vice versa.
  const allLocalOrders = (
    await db.query.orders.findMany({
      where: and(
        eq(orders.exchangeAccountId, exchangeAccountId),
        eq(orders.marketType, 'option'),
        eq(orders.symbol, pos.ref.symbol),
        eq(orders.side, 'buy'),
        protectableOrderSql(),
      ),
      orderBy: (t, { asc }) => asc(t.createdAt),
    })
  ).filter((o) =>
    isProtectable({ status: o.status, filledBaseQty: o.filledQuantity }),
  );
  /**
   * Ledger remainder attribution: **only the opening orders still holding a
   * position** count toward the numerator (audit M1, 2026-09-02).
   *
   * Previously `localOrders` was every buy on the contract with
   * `filledQuantity>0`, regardless of whether that order's position still
   * existed. After an old order of 10 contracts (with attached or leftover
   * managed legs) is fully closed manually, the user buys 10 again with zero
   * protection → covered = min(10 + 0, 10) = 10 → `full`, the panel says
   * "已全额保护" (Fully protected), and `gapOrderIds` stops being output. The
   * user concludes no re-attach is needed, while the new position actually
   * has no protection at all (or is "protected" only by legs computed from
   * the old anchor).
   *
   * Same source as the candidate criterion of the re-attach entry's
   * `scope:'all'` (tpsl-amend's liveOrderIds): only the opening orders owning
   * lots with remaining qty in the ledger truly still hold this position.
   * When the ledger hasn't started (empty ledger) no filtering, falling back
   * to the old definition — the status quo before the ledger rolled out.
   */
  const ledger = (
    await loadLedgerPosition(exchangeAccountId, pos.ref.symbol)
  ).find((l) => l.side === pos.side);
  const liveOrderIds = ledger
    ? new Set(ledger.lots.flatMap((l) => (l.orderId ? [l.orderId] : [])))
    : undefined;
  const localOrders = liveOrderIds
    ? allLocalOrders.filter((o) => liveOrderIds.has(o.id))
    : allLocalOrders;

  const legs = localOrders.length
    ? await db.query.conditionalOrders.findMany({
        where: and(
          inArray(
            conditionalOrders.sourceOrderId,
            localOrders.map((o) => o.id),
          ),
          inArray(conditionalOrders.kind, ['tp', 'sl']),
        ),
      })
    : [];
  const legIds = legs.map((l) => l.id);
  const [children, closed, positionLegs] = await Promise.all([
    childOrdersForLegs(db, legIds),
    closedSoFarForLegs(db, legIds),
    loadPositionLevelCoverageLegs(exchangeAccountId, pos),
  ]);
  const inFlight = new Set(children.map((c) => c.conditionalOrderId));
  const coversNow = (l: CoverageLegRow) => coverageLegIsLive(l, inFlight);
  const inputs: CoverageOrderInput[] = localOrders.map((o) => {
    const mine = legs.filter((l) => l.sourceOrderId === o.id);
    const attached = (o.tpsl?.attached?.length ?? 0) > 0;
    return {
      localOrderId: o.id,
      filledBaseQty: Number(o.filledQuantity),
      exchangeAttached: attached,
      // Exchange-side attached legs have no rows in conditional_orders: the
      // ratio comes from the **frozen text** of orders.tpsl.rules, and
      // closedSoFar is always 0 (no algo reconciliation, so only the most
      // conservative "still fully in effect" can be counted)
      ...(attached && o.tpsl
        ? { attachedRatioPct: attachedRatioPctOf(o.tpsl.rules) }
        : {}),
      // Managed legs only (see coverageLegIsLive)
      legs: mine.filter(coversNow).flatMap((l) =>
        l.spec.kind === 'tp' || l.spec.kind === 'sl'
          ? [
              {
                kind: l.kind as 'tp' | 'sl',
                ratioPct: Number(l.spec.ratioPct),
                closedSoFar: closed.get(l.id) ?? 0,
              },
            ]
          : [],
      ),
    };
  });
  // `foreignPosition` switches its source to the lot ledger: once the ledger
  // has started, "how much of this position we can't explain" is a definite
  // number (the genesis remainder), no longer inferred from "local filled
  // qty ≠ position qty" — which also misreported "an order of this platform
  // partly closed manually" as a position from elsewhere.
  // When the ledger hasn't started, no ledger is passed, falling back to the
  // old criterion (see the CoverageLedgerInput comment)
  // (the ledger was already read above when filtering localOrders by
  // remainder attribution; the same copy is reused here)
  const r = computeCoverage({
    orders: inputs,
    ...(positionLegs.length ? { positionLegs } : {}),
    totalBaseQty: Number(pos.quantity),
    ...(pos.contracts !== undefined
      ? {
          contracts: Number(pos.contracts),
          // Contract count display rounds with the same ruler as executor (see
          // computeCoverage.lotBaseQty)
          lotBaseQty: await optionLotBaseQty(
            pos.ref.exchange,
            pos.ref.symbol,
            simulated,
          ),
        }
      : {}),
    // A non-empty `ledger` already implies the ledger has started
    // (loadLedgerPosition found lot rows), so no extra hasLedger query; an
    // empty ledger falls back to the old criterion anyway and doesn't need it
    ...(ledger
      ? {
          ledger: {
            knownBaseQty: ledger.knownQty,
            genesisBaseQty: ledger.genesisQty,
          },
        }
      : {}),
  });
  const summaries = await loadOrderTpslSummaries(localOrders);
  /**
   * Each order's premium anchor, **definition copied from tpsl-amend's
   * anchorPremium** (fill average if filled, order price otherwise). Both
   * places must share the source: the frontend converts percentages with it
   * and the server restores absolute prices with it, and different anchors
   * would place trigger prices higher/lower than what the user entered (4c
   * review #2).
   */
  const anchorOf = new Map<string, string>();
  for (const o of localOrders) {
    const useAvg = Number(o.filledQuantity) > 0 && Number(o.avgFillPrice) > 0;
    const anchor = useAvg ? (o.avgFillPrice as string) : (o.price ?? '');
    if (Number(anchor) > 0) anchorOf.set(o.id, anchor);
  }
  return {
    protection: r.protection,
    ...(r.partialReasons.length ? { partialReasons: r.partialReasons } : {}),
    coverage: {
      coveredBaseQty: decStr(r.coveredBaseQty),
      totalBaseQty: decStr(r.totalBaseQty),
      ...(r.coveredContracts !== undefined
        ? { coveredContracts: decStr(r.coveredContracts) }
        : {}),
      ...(r.totalContracts !== undefined
        ? { totalContracts: decStr(r.totalContracts) }
        : {}),
      tp: {
        baseQty: decStr(r.tp.baseQty),
        ...(r.tp.contracts !== undefined
          ? { contracts: decStr(r.tp.contracts) }
          : {}),
      },
      sl: {
        baseQty: decStr(r.sl.baseQty),
        ...(r.sl.contracts !== undefined
          ? { contracts: decStr(r.sl.contracts) }
          : {}),
      },
      // Positions opened elsewhere have no local opening order rows: they
      // count in the denominator but not the numerator; label truthfully
      // (showing partial with the hint "含非本平台建立的仓位" (includes
      // positions not opened on this platform) is safer than silently
      // claiming full)
      ...(r.foreignPosition ? { foreignPosition: true } : {}),
      orders: inputs.map((o) => ({
        localOrderId: o.localOrderId,
        filledBaseQty: decStr(o.filledBaseQty),
        ...(anchorOf.get(o.localOrderId)
          ? { anchorPremium: anchorOf.get(o.localOrderId) }
          : {}),
        covered: !r.gapOrderIds.includes(o.localOrderId),
        ...(o.exchangeAttached ? { exchangeAttached: true } : {}),
        ...(summaries.get(o.localOrderId)
          ? { tpsl: summaries.get(o.localOrderId) }
          : {}),
      })),
    },
  };
}

/**
 * The panel's "同步" (Sync) button: reconcile all of the user's syncable
 * accounts with exchanges at once (the panel is a cross-exchange view, and
 * the button shouldn't sync just one exchange). Any account failing reports
 * its reason; on success the earliest sync time is taken.
 */
export async function syncAllOptionActivity(
  userId: string,
): Promise<OptionSyncOutcome> {
  const accounts = await findActiveAccounts(userId);
  const targets = accounts.filter((a) => isSyncable(a.exchange));
  // No syncable accounts: still take the single-account path, so the dev
  // hosted account can be auto-provisioned outside production
  if (targets.length === 0) {
    return syncOptionActivity(userId, 'okx', { force: true });
  }
  const results = await Promise.all(
    targets.map((a) =>
      syncOptionActivity(userId, a.exchange, {
        force: true,
        accountId: a.id,
      }),
    ),
  );
  const failed = results.find((r) => r.error);
  const syncedAts = results.map((r) => r.syncedAt);
  const allSynced = syncedAts.every((t) => t !== undefined);
  return {
    simulated: accounts.every((a) => a.simulated),
    ...(allSynced ? { syncedAt: Math.min(...(syncedAts as number[])) } : {}),
    ...(failed?.error ? { error: failed.error } : {}),
    ...(failed?.errorDetail ? { errorDetail: failed.errorDetail } : {}),
  };
}

// ---------- Scheduled fallback ----------

/**
 * Audit L11 (2): local option orders still in flight beyond the exchange's
 * lookup retention (7 days) are closed out as canceled in bulk, with one warn
 * for the whole batch (a warn per order would flood).
 * Note this is a **local close-out**, not an exchange fact: orders this old
 * are either long terminal on the exchange or never accepted, the lookup API
 * can no longer find them, and keeping them locally only makes the timer
 * idle a round every 60s and makes the close in-flight reservation count
 * them as resting orders that might still fill.
 */
async function closeStaleOpenOrders(): Promise<void> {
  const cutoff = new Date(Date.now() - OPEN_ORDER_MAX_AGE_MS);
  const closed = await db
    .update(orders)
    .set({
      status: 'canceled',
      rejectReason: 'stale_beyond_lookup_window',
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(orders.marketType, 'option'),
        inArray(orders.status, [...OPEN_STATUSES]),
        lt(orders.createdAt, cutoff),
      ),
    )
    .returning({ id: orders.id });
  if (closed.length) {
    console.warn(
      `[option-sync] closed ${closed.length} stale open order(s) beyond ${OPEN_ORDER_MAX_AGE_MS}ms lookup window (local close-out, not an exchange fact)`,
    );
  }
}

/**
 * Fixed-size worker pool: consumes items with `concurrency` workers; a single
 * item failing doesn't affect the rest (fn swallows its own exceptions; not
 * caught here — a throw would end the whole pool early). Uses fixed worker
 * loops sharing a cursor rather than slicing into groups: when item
 * durations vary widely (some accounts need per-order terminal lookups, some
 * return instantly) grouping gets held back by the slowest group, while a
 * worker pool balances load naturally.
 */
export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length)) },
    async () => {
      for (let i = next++; i < items.length; i = next++) {
        const item = items[i];
        if (item !== undefined) await fn(item);
      }
    },
  );
  await Promise.all(workers);
}

/**
 * Whether the previous scheduled scan is still running. As the account count
 * grows a round may not finish within SCHEDULED_SYNC_INTERVAL_MS, and without
 * protection the next round stacks on top, rescanning the same accounts —
 * the per-account MIN_SYNC_INTERVAL_MS throttle blocks most duplicate
 * requests, but that's a fallback, not the design (and rounds keep piling
 * up).
 */
let scheduledPassRunning = false;

/**
 * Cross-instance leader lock for the scheduled scan: only one api instance
 * actually scans at a time
 */
const SCHEDULER_LOCK_KEY = 'lock:option-sync:scheduler';

/**
 * Leader lock TTL. 2× the scan interval: a normal round takes far less (150
 * accounts at concurrency 6 ≈ a dozen-plus seconds), leaving ample margin so
 * a slow round doesn't lose the lock midway to another instance; if the
 * holder crashes, leadership changes at most this long after. The scheduled
 * scan itself is a **fallback** layer (read triggers and manual sync don't go
 * through it), so a slower leader change doesn't affect user-visible
 * freshness.
 */
const SCHEDULER_LOCK_TTL_MS = SCHEDULED_SYNC_INTERVAL_MS * 2;

/**
 * Observation of per-round duration / account count / skipped ticks (#834;
 * definitions in scheduler-metrics)
 */
const schedulerMetrics = createSchedulerMetrics({
  scheduler: 'option',
  tag: '[option-sync]',
  exchanges: OPTION_SYNC_EXCHANGES,
  intervalMs: SCHEDULED_SYNC_INTERVAL_MS,
  concurrency: SCHEDULED_SYNC_CONCURRENCY,
  triggeredSkips: () => ({
    triggered_sync_skips: triggeredSyncSkipCounts().option,
  }),
});

/**
 * One scheduled fallback round: close out stale orphan orders → find
 * accounts with in-flight orders → sync concurrently
 */
async function runScheduledPass(pass: PassRecorder): Promise<void> {
  // Audit L11 (2): in-flight orders beyond the exchange's lookup retention
  // (7 days for both OKX/Deribit) only ever get OrderGone/not found on
  // lookup; close them out locally as canceled and warn once.
  // Otherwise these orphans would be carried along by the scheduled scan
  // below forever (an idle round every 60s), and would also take part in the
  // in-flight reservation of closable qty (reservedCloseQty).
  await closeStaleOpenOrders();

  // Accounts with only positions and no resting orders must also be in the
  // scan set (same as the perp side's union, for verbatim the same reason):
  // the fills backfill window is only 3 days, and if the user doesn't open
  // the app for a few days while closing in the exchange app, anything past
  // the window is lost forever — the lot ledger is a pure projection of
  // fills, so a missed scan means the ledger and snapshot diverge for good
  const [byOpenOrder, byPosition] = await Promise.all([
    db
      .selectDistinct({
        userId: orders.userId,
        accountId: orders.exchangeAccountId,
        exchange: orders.exchange,
      })
      .from(orders)
      .where(
        and(
          inArray(orders.exchange, [...OPTION_SYNC_EXCHANGES]),
          eq(orders.marketType, 'option'),
          inArray(orders.status, [...OPEN_STATUSES]),
          // Audit L11 (1): only scan orders within the retention window;
          // older ones were handled by the close-out above
          gte(orders.createdAt, new Date(Date.now() - OPEN_ORDER_MAX_AGE_MS)),
        ),
      ),
    // Leftover snapshots of unbound accounts don't enter the scan set: the
    // credentials were long destroyed, and scanning would only report
    // invalid_key every round (same criterion as the perp side's
    // runScheduledPass)
    db
      .selectDistinct({
        userId: optionPositions.userId,
        accountId: optionPositions.exchangeAccountId,
        exchange: optionPositions.exchange,
      })
      .from(optionPositions)
      .innerJoin(
        exchangeAccounts,
        eq(optionPositions.exchangeAccountId, exchangeAccounts.id),
      )
      .where(
        and(
          inArray(optionPositions.exchange, [...OPTION_SYNC_EXCHANGES]),
          eq(exchangeAccounts.status, 'active'),
          isNull(exchangeAccounts.unboundAt),
        ),
      ),
  ]);

  /**
   * Third criterion: **the ledger still has open lots**.
   *
   * On the expiry settlement path, the first two criteria fail at once:
   * contract expires → resting orders are cancelled by the exchange, and the
   * position snapshot simply vanishes after the next rebuild → the account
   * drops out of the scan set. And the backfill window for expiry settlement
   * entries is only 7 days, with a per-account hourly throttle — with the
   * account out of the scan set, that settlement PnL **can never be fetched
   * back** (unless the user opens the option panel).
   *
   * The ledger rather than a time window like "had a snapshot recently":
   * expiring lots are kept un-offset by the settlement grace
   * (SETTLEMENT_GRACE_MS), so the account naturally stays in the scan set
   * until the settlement entry arrives and the lot is written off — then it
   * drops out by itself. The criterion shares a source with the very thing
   * it waits for, with no extra grace parameter to tune.
   */
  const byOpenLot = await db
    .selectDistinct({
      userId: positionLots.userId,
      accountId: positionLots.exchangeAccountId,
      exchange: positionLots.exchange,
    })
    .from(positionLots)
    .innerJoin(
      exchangeAccounts,
      eq(positionLots.exchangeAccountId, exchangeAccounts.id),
    )
    .where(
      and(
        inArray(positionLots.exchange, [...OPTION_SYNC_EXCHANGES]),
        eq(positionLots.marketType, 'option'),
        gt(sql`${positionLots.remainingQty}::numeric`, 0),
        eq(exchangeAccounts.status, 'active'),
        isNull(exchangeAccounts.unboundAt),
      ),
    );

  // Dedup by accountId: an account hit by multiple criteria should be scanned
  // only once
  const targets = [
    ...new Map(
      [...byOpenOrder, ...byPosition, ...byOpenLot].map((t) => [
        t.accountId,
        t,
      ]),
    ).values(),
  ];

  pass.targetsDone();

  await runPool(targets, SCHEDULED_SYNC_CONCURRENCY, async (t) => {
    const startedAt = performance.now();
    // Wall clock (same clock as syncedAt): for telling throttle reports apart;
    // see classifyAccountSync
    const calledAt = Date.now();
    // Audit L11 (3): pass the account id found down, so resolution doesn't
    // fall back to "the first active account"
    const r = await syncOptionActivity(t.userId, t.exchange, {
      accountId: t.accountId,
      // Timer = user not present: the first discovery of an auth-type fault
      // must notify the user (#416)
      background: true,
    }).catch((e) => {
      // Reaching here means syncOptionActivity threw itself (didn't go into
      // its internal catch); nobody has reported this failure yet, so report
      // as usual
      console.warn(
        `[option-sync] scheduled sync account=${t.accountId} threw: ${errMsg(e)}`,
      );
      return null;
    });
    pass.record({
      exchange: t.exchange,
      ms: performance.now() - startedAt,
      outcome: classifyAccountSync(r, calledAt),
    });
    // The returned error code restates an already reported fact: sync
    // failures were reported at the internal catch (the undecryptable
    // ciphertext case has its own console.error), and the rest (no bound
    // account, missing trade permission, unsupported exchange) are account
    // states, not failures. Reporting again would be the third of "one failure,
    // three reports" (Issue #405); stdout only
    if (r?.error) {
      warnLocal(
        `[option-sync] scheduled sync account=${t.accountId} error=${r.error}`,
      );
    }
  });
}

/**
 * In-process timer in api: scans accounts with "in-flight local orders ∪
 * positions" — fills/cancels of resting orders happen on the exchange side,
 * and terminal states must converge locally even with the user offline
 * (engine's TTL/chase later read them); accounts with positions are scanned
 * even without resting orders, or closes from elsewhere beyond the fills
 * backfill window are lost forever.
 * Position snapshots are rebuilt along with the same sync round; accounts
 * with no in-flight orders, no positions and nobody watching the panel
 * produce no requests.
 *
 * Multiple instances: this timer starts unconditionally in every api process
 * (index.ts), so each round first grabs the Redis leader lock — only one
 * instance actually scans at a time and the rest skip. The two guards each
 * cover one side: `scheduledPassRunning` prevents stacking within this
 * process (still effective when Redis is degraded), the leader lock prevents
 * duplication across processes. The lock fails open; with Redis unavailable
 * it degrades to "each instance scans a round", converged by the
 * per-account cooldown window (claimSyncWindow, also fail-open) — i.e. the
 * pre-change behavior, no worse.
 */
export function startOptionActivityScheduler(): void {
  schedulerTimer = setInterval(() => {
    if (scheduledPassRunning) {
      // The skipped tick count is emitted with the event when the running
      // round finishes (#834). The warn below still goes to reporting rather
      // than stdout: if that round hangs and never returns, it never reaches
      // the reporting and drift alert step, and this is the only signal that
      // enters Error tracking then
      schedulerMetrics.noteSkippedTick();
      console.warn(
        '[option-sync] previous scheduled pass still running, skipping this tick',
      );
      return;
    }
    scheduledPassRunning = true;
    scheduledPass = withLock(
      SCHEDULER_LOCK_KEY,
      SCHEDULER_LOCK_TTL_MS,
      // Reported on success or failure (failure carries pass_failed); the
      // error is rethrown as is to the catch below (#834)
      () => schedulerMetrics.measurePass(runScheduledPass),
    )
      .catch((e) => {
        console.warn(`[option-sync] scheduled pass failed: ${errMsg(e)}`);
      })
      .finally(() => {
        scheduledPassRunning = false;
        scheduledPass = undefined;
      });
  }, SCHEDULED_SYNC_INTERVAL_MS);
  console.log(
    `[option-sync] scheduler started interval=${SCHEDULED_SYNC_INTERVAL_MS}ms concurrency=${SCHEDULED_SYNC_CONCURRENCY}`,
  );
}

/**
 * Timer handle and current round: shutdown must stop the timer and wait for
 * this round to settle
 */
let schedulerTimer: ReturnType<typeof setInterval> | undefined;
let scheduledPass: Promise<unknown> | undefined;

/**
 * Drain at shutdown (graceful exit, see index.ts): stop the timer → wait for
 * in-flight syncs to settle.
 *
 * In-flight syncs can't just be dropped: a sync is "reconciliation requests
 * already sent to the exchange + the local write-back after", and killing it
 * midway leaves local orders in their old state (stale in-flight orders on
 * the panel) until the next timer round or a manual sync converges them.
 *
 * The drain covers background syncs started fire-and-forget by read
 * endpoints too — they're registered in `inflight` as well. The loop
 * re-fetches because the HTTP side is still draining and may start new
 * syncs meanwhile; at `deadline` it lets go (shutdown can't hang
 * indefinitely), and whatever hasn't settled converges via the next timer
 * round/read trigger.
 */
export async function stopOptionActivityScheduler(
  deadlineMs = 10_000,
): Promise<void> {
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = undefined;
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const pending: Promise<unknown>[] = [...inflight.values()];
    if (scheduledPass) pending.push(scheduledPass);
    if (pending.length === 0) return;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, deadline - Date.now())),
      ),
    ]);
  }
  if (inflight.size > 0 || scheduledPass) {
    console.warn(
      `[option-sync] drain timed out, ${inflight.size} sync(s) still in flight`,
    );
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms),
    ),
  ]);
}
