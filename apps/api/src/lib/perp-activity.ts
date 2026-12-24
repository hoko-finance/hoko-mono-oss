import { schema } from '@hoko/db';
import {
  type ExchangeCredentials,
  getAdapter,
  OrderGoneError,
  type PrivateTradingClient,
} from '@hoko/exchange-adapters';
import {
  endPositionRounds,
  holdPositionRoundsFromSnapshot,
  perpPositionKey,
} from '@hoko/notifications';
import type {
  ExchangeId,
  Fill,
  InstrumentRef,
  Order,
  PerpFillsResult,
  PerpPanelPosition,
  PerpPositionsResult,
  Position,
  PositionTpsl,
  PositionTpslLeg,
  TriggeredTpslOrder,
  TriggerLineSpec,
  TriggerLineState,
} from '@hoko/schemas';
import {
  isBreakevenBackstop,
  legActivationPrice,
  legBreakevenFloor,
  legEffectiveTriggerPrice,
} from '@hoko/schemas';
import { warnLocal, warnUnlessReported } from '@hoko/telemetry';
import { LIVE_LEG_STATUSES } from '@hoko/tpsl-domain';
import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  type SQL,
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
  isPerpSyncable as isSyncable,
  lastPerpSyncError as lastSyncError,
} from './activity-meta';
import {
  type ClaimOpts,
  claimExchangeOrders,
  claimFromHistory,
} from './claim-orders';
import { db } from './db';
import { syncExchangePositionHistory } from './exchange-position-history';
import { syncFundingPayments } from './funding-payments';
import { fillsFloor, planFillsWindow } from './history-window';
import { withLock } from './lock';
import { notifyOrderFill } from './notify-events';
import { runPool } from './option-activity';
import {
  OPEN_STATUSES,
  optionAdapterConfig,
  resolveOptionAccount,
  withTimeout,
} from './option-order';
import { reapClosedPositionPlatformLegs } from './perp-closed-position-legs';
import {
  isPerpTradeExchange,
  PERP_TRADE_EXCHANGES,
  type PerpTradeExchange,
  readFrozenTpslLegs,
} from './perp-order';
import {
  confirmPlanOrderAcked,
  reapOrphanedPlanLegs,
  reapPositionlessProtectionLegs,
  reapSpentOcoGroups,
  resolvePlanLedger,
  toPerpPlanOrder,
} from './perp-plan';
import { projectAccountLots } from './position-lots';
import { redis } from './redis';
import {
  classifyAccountSync,
  createSchedulerMetrics,
  logSlowSync,
  type PassRecorder,
} from './scheduler-metrics';
import { segmentClock } from './segment-clock';
import { patchedSince } from './snapshot-watermark';
import { hideSpentPlans } from './spent-plan-overlay';
import { syncErrorCodes } from './sync-error';
import { queueAfter } from './sync-queue';
import {
  admitPositionsFastLane,
  admitReadTriggeredSync,
  admitStaleReadSync,
  type ReadSyncThrottle,
  triggeredSyncSkipCounts,
} from './sync-trigger-gate';
import { repairTerminalOrdersFromFills } from './terminal-order-fill-repair';
import {
  algoTriggerLegs,
  recordTpslLegSightings,
  withAlgoTriggerLegs,
} from './tpsl-leg-sightings';
import {
  type OpenPositionNotes,
  openPositionNotesSafe,
  positionNoteFieldsFor,
} from './trade-notes';
import { inAccountContext, privyDidOf } from './user-identity';

const {
  conditionalOrders,
  exchangeAccounts,
  fills,
  orders,
  perpPlanOrderRequests,
  perpPlanOrders,
  perpPositions,
  positionLots,
} = schema;

/**
 * Local reads + exchange reconciliation for perp orders / positions /
 * conditional orders / fills.
 *
 * This pipeline is an isomorphic implementation of lib/option-activity.ts —
 * three triggers (background backfill on stale reads, the manual sync
 * button, an in-process timer fallback), Redis cooldown windows and
 * cross-instance leader election, wrap-up of orphan orders beyond the
 * retention window, all on the same basis. Each product type has its own copy
 * rather than one generic abstraction because the differences are scattered
 * across every step (perps have an extra plan order snapshot, an extra
 * incremental fill pull, and a margin mode dimension in the position unique
 * key); an abstracted common skeleton would be torn apart by three ifs.
 *
 * **Why it moved away from "reading the exchange live"** (original design in
 * git history): live reads structurally can't paginate. The panel is a
 * cross-exchange view; N exchanges each return their full list, with no
 * global order and no mergeable cursor, so the second page re-hits every
 * exchange's private API. Once in local tables, cross-exchange merging is a
 * single `ORDER BY created_at DESC, id DESC` and cursor pagination works. It
 * also solves the history window: OKX order queries keep only 7 days and
 * fills only 3; whatever isn't stored locally is lost forever.
 *
 * The price is maintaining "local matches the exchange" — that's all the
 * reconciliation code below is about.
 *
 * Ownership basis (product decision, same as options):
 * - **Orders / plan orders / fills mirror only orders placed through this
 *   platform**. Orders the user placed themselves in the exchange app aren't
 *   backfilled — the panel only answers for orders it sent.
 * - **Exception: the trigger order that closed a local position**
 *   (2026-09-21, #347). Positions are mirrored in full, and the protection
 *   legs on them may have been placed by the user in the exchange app; once
 *   such a leg triggers, the position visible in-product **vanishes out of
 *   nowhere**, with no row in order history explaining where it went. This
 *   kind is backfilled by the fourth key of `claimExchangeOrders` (criteria:
 *   reduce-only + real fill + trigger price matching a leg resting on that
 *   position at the time + unique candidate). Backfilled rows have an empty
 *   `template_id` — they belong to no strategy and aren't counted when
 *   reviews group by strategy. **This is the only exception**: regular and
 *   opening orders the user placed in the exchange app are still never
 *   backfilled.
 * - **Positions are mirrored in full**. Positions have no notion of ownership
 *   on the exchange side; one contract's position is made up of platform and
 *   other-client orders together, so filtering by source is impossible and
 *   would also distort account-level numbers like liquidation price and
 *   margin.
 */

/**
 * Minimum interval for non-force syncs: converges request volume to the
 * exchange when panel polling / timers trigger from several paths
 */
const MIN_SYNC_INTERVAL_MS = 10_000;

/**
 * When a read endpoint finds the snapshot older than this, it triggers a
 * background sync (with the frontend's 10s polling ≈ converges within half a
 * minute)
 */
const STALE_AFTER_MS = 20_000;

/**
 * Position fast lane (#352): only reads getPositions to write the snapshot,
 * no orders / fills / claiming.
 *
 * Positions are written in the **last step** of the full sync (doSync),
 * paying for the time spent on order reconciliation, child order claiming,
 * and fill and funding pulls; watching the market wants "position size
 * changes visible within seconds", so it gets its own lane, its own
 * staleness threshold and its own timestamp (`perps_positions_synced_at`).
 *
 * The threshold is set **slightly below** the frontend's 3s polling period on
 * the positions tab (one beat measured ≈ 3.3s including request time): that
 * way every read is just expired and triggers just one round, so snapshot
 * refresh cadence = polling period + one upstream round trip. At exactly 3s
 * half the reads would land "a few hundred ms short of expiry", degrading
 * refresh to every other beat (measured: moved only every 6s). Upstream quota
 * (skill mirror): OKX `/api/v5/account/positions` 10 req/2s per UID, Bitget
 * `/api/v3/position/current-position` 20 req/s per UID — one call every 3s
 * is an order of magnitude below the limit; multiple tabs / instances are
 * converged by in-process dedupe and the Redis cooldown window.
 */
const POSITIONS_STALE_AFTER_MS = 2_500;
/**
 * Cross-process cooldown window of the fast lane: slightly shorter than the
 * staleness threshold; the read endpoint's own cadence is the cap
 */
const POSITIONS_MIN_SYNC_INTERVAL_MS = 2_000;
/**
 * How long a read endpoint **waits** for the fast lane at most. If it
 * finishes in time, return the freshly refreshed snapshot (one upstream round
 * trip, a few hundred ms); otherwise return the old snapshot at hand, so one
 * slow exchange can't stall the panel. The full sync is still
 * fire-and-forget — it runs for several seconds, which a read request can't
 * afford to wait for.
 */
const POSITIONS_SOFT_WAIT_MS = 1_500;
/**
 * Slow-read alert line for the positions read endpoint = the frontend's fast
 * beat (`POSITIONS_POLL_FAST_MS`, #357).
 *
 * react-query's `refetchInterval` is a fixed-beat setInterval: if the
 * previous request is still in flight when the beat comes, it reuses that one
 * and the beat is wasted — so as soon as one read exceeds 3s, the panel's
 * actual beat jumps to 6s, 9s (rounded up to a multiple of 3s), and "at most
 * 3s" no longer holds. Over the line, one line of per-segment timing is
 * logged; normally zero output.
 */
const POSITIONS_SLOW_READ_MS = 3_000;

/**
 * Timer fallback interval: only scans accounts with in-flight local orders,
 * converging final states even when the user is offline
 */
const SCHEDULED_SYNC_INTERVAL_MS = 60_000;

/**
 * Account concurrency for the scheduled fallback scan (same reasoning as
 * option-activity)
 */
const SCHEDULED_SYNC_CONCURRENCY = 6;

/** Timeout of a single exchange read, same tier as reads on the order path */
const READ_TIMEOUT_MS = 8_000;

/**
 * Maximum reconciliation age of in-flight orders: OKX / Bitget order history
 * queries both retain 7 days; older orders can't be fetched and further scans
 * never converge, so closeStaleOpenOrders wraps them up locally as canceled.
 */
const OPEN_ORDER_MAX_AGE_MS = 7 * 86_400_000;

/**
 * Wrap-up grace for "outcome unknown" rows: pending rows without an
 * exchange_order_id stored for less than this long are **not** wrapped up as
 * "order not found → canceled".
 *
 * Without the grace there's a real race: the order path first stores a
 * pending placeholder, then hits the exchange — a sync round starting right
 * between the two steps finds no such order in the in-flight list snapshot,
 * and getOrder (by clientOrderId) can't find it either (the exchange hasn't
 * accepted yet) → it's wrapped up as canceled here; if that wrap-up's DB
 * write lands after the order ack write-back, the row is stuck at canceled
 * forever and leaves the reconciliation set — a real order rests on the
 * exchange invisible locally. The grace is several times the order timeout
 * (10s), covering the whole "placeholder stored, being accepted" window;
 * genuine orphan rows are just wrapped up one round later, at no cost.
 */
const RECONCILE_PENDING_GRACE_MS = 60_000;

/**
 * Timeout for deep history reads (the path taken on the first backfill /
 * when the cursor has fallen too far behind).
 *
 * Separate from `READ_TIMEOUT_MS`: deep endpoints have tighter rate limits
 * (OKX fills-history 10 req/2s, Bitget needs several rounds of 30-day slices),
 * so 8 seconds routinely isn't enough, and the consequence of a timeout isn't
 * just slowness — the cursor doesn't advance and the next round restarts from
 * the same point, never catching up.
 */
const DEEP_READ_TIMEOUT_MS = 30_000;

/**
 * **Overlap window** of each round's incremental fill pull.
 *
 * The cursor moves by time, and there's a delay between "a fill happens" and
 * "the fill becomes queryable": pulling seamlessly from the last cursor would
 * miss orders whose fill time is earlier than the cursor but which hadn't yet
 * appeared in the exchange's response during the previous query. Looking
 * back an extra 5 minutes covers it; duplicates are dropped in place by fills'
 * unique constraint (onConflictDoNothing), costing only a few extra insert
 * attempts per round.
 */
const FILLS_OVERLAP_MS = 5 * 60_000;

/**
 * Default lookback window for fill points on candles (the chart's default
 * visible range)
 */
const CHART_FILLS_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Row cap for a single chart fill query: stop before the picture gets too
 * dense to read; this isn't pagination. Bar replay (#1252) asks from its
 * oldest loaded bar, up to the ~90-day floor; one account's Hoko fills on one
 * contract rarely reach this there, and when they do the newest are kept and
 * `truncated` says so
 */
const CHART_FILLS_MAX_ROWS = 1000;

export interface PerpSyncOutcome {
  /**
   * When the sync succeeded (or was throttled and skipped): the time of the
   * last successful sync (ms)
   */
  syncedAt?: number;
  simulated?: boolean;
  /** Reason code such as not bound / Key invalid / upstream unavailable */
  error?: string;
  /**
   * Deterministic sub-code of the failure (see lib/sync-error.ts); after error
   * is folded, it's what locates the real cause
   */
  errorDetail?: string;
}

type AccountRow = typeof exchangeAccounts.$inferSelect;

/**
 * Same-account concurrent sync dedupe: the manual button, read triggers and
 * the timer may arrive at once
 */
const inflight = new Map<string, Promise<PerpSyncOutcome>>();
/**
 * The round queued behind the in-flight one that hasn't started yet (at most
 * one per account; see queueAfter)
 */
const queuedSync = new Map<string, Promise<PerpSyncOutcome>>();

/**
 * Time of the last attempt (recorded whether successful or not): a failed
 * sync doesn't write back perps_synced_at, and throttling only by success
 * time would make a failing account hit the exchange on every panel poll.
 */
const lastAttemptAt = new Map<string, number>();

/**
 * Throttle view for pre-checking before a read trigger enters the gate
 * (#835): references to the same Maps, not copies
 */
const readThrottle: ReadSyncThrottle = {
  inflight,
  lastAttemptAt,
  minIntervalMs: MIN_SYNC_INTERVAL_MS,
};

/**
 * Same-account dedupe and last attempt time for the position fast lane (same
 * semantics as the two maps above, one copy per lane)
 */
const positionsInflight = new Map<string, Promise<PerpSyncOutcome>>();
/**
 * The round the fast lane has queued that hasn't started yet (at most one per
 * account; see queueAfter)
 */
const queuedPositions = new Map<string, Promise<PerpSyncOutcome>>();
const positionsLastAttemptAt = new Map<string, number>();

/**
 * **Write guard** for position snapshots (per account, in-process): when the
 * last stored snapshot was read (`readAt` = when getPositions was sent) and
 * when it finished writing.
 *
 * Why it's needed: position snapshots have three writes — one at the start
 * of the full sync, one at the end of the full sync (recomputing "triggered,
 * pending fill" after claiming child orders), and the fast lane — and the
 * fast lane **no longer waits for the full round to settle** (see
 * syncPerpPositions). Each writing on its own leads to "read earlier, written
 * later" overwrites: in the full round's Promise.all, getPositions may return
 * two seconds early but has to wait for the slowest path (OKX 4–6s) to write
 * together; meanwhile the fast lane has stored the post-fill position, and
 * the full round writing then overwrites a new reading with an old one — the
 * user sees the position "appear, then vanish for a beat".
 *
 * The criterion is **read time**, not write time: the newer reading wins,
 * regardless of write order. The same read time passes (the full round's two
 * writes share one readAt; the last one only adds "triggered, pending fill").
 * Check and write are chained on the same per-account chain, so no other
 * writer can slip in between check-then-write. Across processes (another api
 * instance) one beat may still be overwritten — a one-round window that
 * self-heals on the next; a real fix would store readAt as a column with a
 * migration, to be done when it actually shows up.
 */
interface PositionsWriteMark {
  readAt: number;
  syncedAt: number;
}
const positionsWriteMark = new Map<string, PositionsWriteMark>();
/**
 * Read time of the two protection leg columns (`tpsl` / `triggered_tpsl`),
 * tracked **separately** from the one above.
 *
 * Only the full sync reads these two columns (getPositionTpsl / claiming);
 * the fast lane never touches them (tpsl 'keep', triggered absent). If only
 * the positions map adjudicated, a fast-lane update to the position reading
 * would make the full round's two writes be skipped wholesale **including the
 * protection legs** — and with the panel ticking every 3s, the fast lane
 * almost always lands before the full round, so the protection leg mirror
 * routinely went un-updated, and new position rows' tpsl stayed NULL
 * (2026-09-26 release review, introduced by #497). Losing on the position
 * reading doesn't mean losing on the protection leg reading: that compares
 * against other full rounds.
 */
const protectionWriteMark = new Map<string, number>();
const positionsWriteChain = new Map<string, Promise<unknown>>();

/**
 * A snapshot row's identity → size; identity is the three dimensions of the
 * unique index (account fixed)
 */
function quantityByKey(
  rows: readonly {
    symbol: string;
    side: string;
    marginMode: string;
    quantity: string | null;
  }[],
): Map<string, string> {
  return new Map(
    rows.map((r) => [
      `${r.symbol}|${r.side}|${r.marginMode}`,
      r.quantity ?? '',
    ]),
  );
}

/**
 * Stores a position snapshot and advances `perps_positions_synced_at` — all
 * three writers go through here, so the guard covers every write path.
 * Returns the stored time of this snapshot (or of a newer one).
 *
 * `changed`: compared with the snapshot before storing, the **size** changed
 * (including new / vanished rows). Size only changes through fills /
 * liquidation / ADL, so it's the signal that "order rows likely changed too"
 * (#498). Mark price, PnL and other numbers that move every beat don't
 * count. Compared within the serialized section, so two writers can't each
 * "discover" the same change. A write skipped by the guard is always false
 * (it wrote nothing).
 * Exported only for the real-DB test (tests/perp-positions-fast-sync).
 */
export async function commitPositionSnapshot(
  account: Pick<AccountRow, 'id' | 'userId' | 'exchange'>,
  positions: Position[],
  readAt: number,
  opts: Parameters<typeof writePositionSnapshot>[4],
): Promise<{
  syncedAt: number;
  written: boolean;
  changed: boolean;
  /**
   * The protection legs this write brings are **held back** (tpsl stored as
   * 'keep'): the amend path patched the mirror after this round's reading
   * (see snapshot-watermark), and writing this round's reading would
   * overwrite the new value with the old one. Positions themselves are still
   * written. Callers should accordingly not record sightings from this
   * round's legs.
   */
  tpslDeferred: boolean;
}> {
  const prev = positionsWriteChain.get(account.id) ?? Promise.resolve();
  const run = prev
    // The previous write's success or failure doesn't affect whether this one
    // should be written
    .catch(() => {})
    .then(async () => {
      const mark = positionsWriteMark.get(account.id);
      if (mark && mark.readAt > readAt) {
        // Positions yield to the newer reading; the two protection leg columns
        // are judged separately (see protectionWriteMark)
        const tpslDeferred = await writeProtectionOnly(
          account,
          positions,
          readAt,
          opts,
        );
        return {
          syncedAt: mark.syncedAt,
          written: false,
          changed: false,
          tpslDeferred,
        };
      }
      /**
       * A close / reverse / margin adjustment took effect after this round's
       * reading (#509): skip the whole write. Position rows have no "partial
       * write" shape; writing the old reading would bring a closed position
       * back for a beat.
       */
      if (patchedSince('positions', account.id, readAt)) {
        console.log(
          `[perp-sync] positions changed by a write after this round's read; skipping snapshot account=${account.id}`,
        );
        const syncedAt =
          mark?.syncedAt ??
          (
            await db.query.exchangeAccounts.findFirst({
              where: eq(exchangeAccounts.id, account.id),
              columns: { perpsPositionsSyncedAt: true },
            })
          )?.perpsPositionsSyncedAt?.getTime() ??
          Date.now();
        return {
          syncedAt,
          written: false,
          changed: false,
          tpslDeferred: false,
        };
      }
      const tpslDeferred =
        opts.tpsl !== 'keep' && patchedSince('tpsl', account.id, readAt);
      if (tpslDeferred) {
        console.log(
          `[perp-sync] tpsl mirror patched after this round's read; keeping mirror account=${account.id}`,
        );
      }
      const effective = tpslDeferred
        ? { ...opts, tpsl: 'keep' as const }
        : opts;
      const before = quantityByKey(
        await db
          .select({
            symbol: perpPositions.symbol,
            side: perpPositions.side,
            marginMode: perpPositions.marginMode,
            quantity: sql<string | null>`${perpPositions.data}->>'quantity'`,
          })
          .from(perpPositions)
          .where(eq(perpPositions.exchangeAccountId, account.id)),
      );
      const after = quantityByKey(
        positions.map((p) => ({
          symbol: p.ref.symbol,
          side: p.side,
          marginMode: p.marginMode ?? 'cross',
          quantity: p.quantity,
        })),
      );
      const changed =
        before.size !== after.size ||
        [...after].some(([k, q]) => before.get(k) !== q);
      const syncedAt = new Date();
      await db.transaction(async (tx) => {
        await writePositionSnapshot(tx, account, positions, syncedAt, {
          ...effective,
          readAt,
        });
        await tx
          .update(exchangeAccounts)
          .set({ perpsPositionsSyncedAt: syncedAt })
          .where(eq(exchangeAccounts.id, account.id));
      });
      positionsWriteMark.set(account.id, {
        readAt,
        syncedAt: syncedAt.getTime(),
      });
      if (effective.tpsl !== 'keep' || effective.triggered) {
        protectionWriteMark.set(account.id, readAt);
      }
      return {
        syncedAt: syncedAt.getTime(),
        written: true,
        changed,
        tpslDeferred,
      };
    });
  positionsWriteChain.set(account.id, run);
  run
    .catch(() => {})
    .finally(() => {
      if (positionsWriteChain.get(account.id) === run) {
        positionsWriteChain.delete(account.id);
      }
    });
  return run;
}

/**
 * When the position reading loses to a newer one (most likely the fast
 * lane), **write only the two protection leg columns**, and only to the rows
 * this round read that are still in the DB now. Called inside
 * commitPositionSnapshot's serialized chain, so no other writer can slip in
 * between check-then-write.
 *
 * - Position rows aren't added or deleted, `data` untouched: the newer
 *   reading rules there; positions read this round but already deleted (later
 *   closed) update no rows, and positions in the DB but not read this round
 *   (opened later) aren't touched — their legs weren't read this round, left
 *   for the next full round;
 * - The leg reading itself still compares times: if another full round has
 *   already stored a **newer** leg reading, this one isn't written; if a
 *   close-type write or the amend path patched the mirror after this round's
 *   reading (snapshot-watermark), skip the whole write / hold tpsl back
 *   respectively, on the same basis as the path where positions are written.
 *
 * Return value is the same as commitPositionSnapshot's `tpslDeferred`.
 */
async function writeProtectionOnly(
  account: Pick<AccountRow, 'id'>,
  positions: Position[],
  readAt: number,
  opts: Parameters<typeof writePositionSnapshot>[4],
): Promise<boolean> {
  const carriesTpsl = opts.tpsl !== 'keep';
  if (!carriesTpsl && !opts.triggered) return false;
  if (
    (protectionWriteMark.get(account.id) ?? Number.NEGATIVE_INFINITY) >
      readAt ||
    // A close / reverse / margin adjustment took effect after this round's
    // reading: skip the whole write, same basis as the path where positions
    // are written — legs read before the close attached to the post-close row
    // would leave a stale stop-loss on the panel for a beat
    patchedSince('positions', account.id, readAt)
  ) {
    return false;
  }
  const tpslDeferred = carriesTpsl && patchedSince('tpsl', account.id, readAt);
  const writeTpsl = carriesTpsl && !tpslDeferred;
  if (!writeTpsl && !opts.triggered) return tpslDeferred;
  const tpslMap = opts.tpsl === 'keep' ? undefined : opts.tpsl;
  const byKey = new Map<string, Position>();
  for (const p of positions) {
    byKey.set(`${p.ref.symbol}|${p.side}|${p.marginMode ?? 'cross'}`, p);
  }
  await db.transaction(async (tx) => {
    for (const p of byKey.values()) {
      const key = positionKey(p.ref.symbol, p.side);
      await tx
        .update(perpPositions)
        .set({
          // Same basis as writePositionSnapshot: absent from the Map / whole
          // batch read failed = NULL unknown
          ...(writeTpsl ? { tpsl: tpslMap?.get(key) ?? null } : {}),
          ...(opts.triggered
            ? { triggeredTpsl: opts.triggered.get(key) ?? [] }
            : {}),
        })
        .where(
          and(
            eq(perpPositions.exchangeAccountId, account.id),
            eq(perpPositions.symbol, p.ref.symbol),
            eq(perpPositions.side, p.side),
            eq(perpPositions.marginMode, p.marginMode ?? 'cross'),
          ),
        );
    }
  });
  protectionWriteMark.set(account.id, readAt);
  return tpslDeferred;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function perpRef(exchange: ExchangeId, symbol: string): InstrumentRef {
  return { exchange, marketType: 'perp', symbol };
}

/**
 * Cross-process sync cooldown window (atomic `SET NX PX` placeholder). Same
 * reasoning as the function of the same name in option-activity: in-process
 * Maps are meaningless across instances, and private REST calls would scale
 * linearly with instance count. force punches through the placeholder but
 * still renews the window (otherwise mashing "同步" (Sync) would saturate
 * upstream); passes when Redis is unavailable.
 */
async function claimSyncWindow(
  accountId: string,
  force: boolean,
): Promise<boolean> {
  const key = `perp-sync:window:${accountId}`;
  try {
    if (force) {
      await redis.set(key, '1', 'PX', MIN_SYNC_INTERVAL_MS);
      return true;
    }
    return (
      (await redis.set(key, '1', 'PX', MIN_SYNC_INTERVAL_MS, 'NX')) === 'OK'
    );
  } catch (e) {
    console.warn(`[perp-sync] window claim failed (fail-open): ${errMsg(e)}`);
    return true;
  }
}

/**
 * Fast lane cooldown window: key separate from the full sync, each lane on its
 * own cadence
 */
async function claimPositionsWindow(
  accountId: string,
  force: boolean,
): Promise<boolean> {
  const key = `perp-sync:positions:${accountId}`;
  try {
    if (force) {
      await redis.set(key, '1', 'PX', POSITIONS_MIN_SYNC_INTERVAL_MS);
      return true;
    }
    return (
      (await redis.set(
        key,
        '1',
        'PX',
        POSITIONS_MIN_SYNC_INTERVAL_MS,
        'NX',
      )) === 'OK'
    );
  } catch (e) {
    console.warn(
      `[perp-sync] positions window claim failed (fail-open): ${errMsg(e)}`,
    );
    return true;
  }
}

function privateClient(
  exchange: PerpTradeExchange,
  credentials: ExchangeCredentials,
): PrivateTradingClient {
  return getAdapter(exchange).createPrivateClient(
    credentials,
    optionAdapterConfig(exchange),
  );
}

/**
 * Reconciles with the exchange once: pulls in-flight orders / open contracts
 * / in-flight plan orders / incremental fills, writes back locally and
 * rebuilds three snapshots. Failures return a business reason code (doesn't
 * throw).
 */
export async function syncPerpActivity(
  userId: string,
  exchange: ExchangeId,
  /**
   * The original account found by the scheduler from in-flight orders; when
   * absent, only the first active account is taken (same as option-activity's
   * L11).
   *
   * `force`: skips the cooldown window and the Redis window's NX check (still
   * renews the window), **and doesn't piggyback on the in-flight round** —
   * the basis is word for word the same as the fast lane `syncPerpPositions`,
   * for the same reasons; see the comment there.
   */
  opts?: {
    force?: boolean;
    accountId?: string;
    /**
     * Paths without the user present (timer) pass true: the user is notified
     * only on auth-type failures (#416). Failures on panel reads / manual sync
     * are already shown in place, so no separate notification
     */
    background?: boolean;
  },
): Promise<PerpSyncOutcome> {
  if (!isPerpTradeExchange(exchange)) {
    return { error: 'exchange_not_supported' };
  }
  const resolved = await resolveOptionAccount(
    userId,
    exchange,
    opts?.accountId,
  );
  if ('ok' in resolved) return { error: resolved.error };
  const { row: account, credentials } = resolved;

  // **Automatic** syncs don't hit the exchange during an auth-type outage
  // (#416): an invalid Key / IP not on the allowlist won't fix itself, yet it
  // used to be hit every 60s for two weeks straight. The panel still gets the
  // same fault code
  const blocked = autoSyncBlockedBy(account, opts?.force);
  if (blocked) return { simulated: account.simulated, error: blocked };

  // The throttle here and the in-flight check below are copied on the same
  // basis into the read trigger's gate pre-check (sync-trigger-gate's
  // readTriggerWouldStart, #835): change these two steps together with that
  const last = account.perpsSyncedAt?.getTime();
  const attempted = lastAttemptAt.get(account.id);
  if (
    !opts?.force &&
    attempted &&
    Date.now() - attempted < MIN_SYNC_INTERVAL_MS
  ) {
    return { syncedAt: last, simulated: account.simulated };
  }

  /**
   * In-process dedupe first: concurrent callers share the same Promise and get
   * the real result, rather than being blocked by the cooldown window below
   * into "report current state".
   *
   * **But force never piggybacks on the in-flight round** (Issue #369). The
   * frontend pushes a force sync right after a successful
   * place/cancel/amend/close, and at that moment a round is most likely
   * already running (stale auto-reconcile from read endpoints every 20s, the
   * scheduled fallback every 60s, and `doSync` itself takes several seconds).
   * Piggybacking gets the readings fired **before the change landed**:
   * `perp_plan_orders` is rebuilt per account via delete + insert, and
   * `perp_positions.tpsl` is overwritten wholesale, so the new trigger price
   * an amend just patched into the mirror is written back with the old value
   * — the UI "turns new, then jumps back to old".
   *
   * This is exactly the rule the fast lane `syncPerpPositions` had already
   * set (#353 review item 1), which the full sync missed at the time. **It's
   * not exchange propagation delay** — that premise was disproven by
   * `scripts/probe-amend-read-lag.ts` with 10 rounds on each exchange's demo
   * trading (the first read after the ack already returned the new value,
   * 0/10 stale).
   *
   * The cost is one extra reconciliation round (the two sync endpoints at 30
   * req/min each), in exchange for "the action the user just took shows its
   * result at the next glance".
   */
  const running = inflight.get(account.id);
  if (running) {
    if (!opts?.force) return running;
    /**
     * Wait for the in-flight round to finish writing, then fire again — this
     * round's readings are guaranteed to be later than that write. Both
     * rounds' snapshot writes are upsert / full rebuild, so write order
     * doesn't matter.
     *
     * **Forces colliding with an in-flight round share one successor round**
     * (at most one queued): each waiting and firing on its own would turn N
     * concurrent forces into N reconciliation rounds. Reasoning and
     * measurements in lib/sync-queue.ts.
     */
    return queueAfter(queuedSync, account.id, running, () =>
      syncPerpActivity(userId, exchange, opts),
    );
  }

  if (!(await claimSyncWindow(account.id, opts?.force === true))) {
    return { syncedAt: last, simulated: account.simulated };
  }
  lastAttemptAt.set(account.id, Date.now());
  // Per-account reporting context (Issue #411): exceptions in here carry
  // account_id and the user identity
  const task = inAccountContext(account, () =>
    doSync(account, credentials, opts?.background === true),
  ).finally(() => {
    // Clear only our own entry: this round, started after the in-flight one
    // settled, may collide with a round newly started elsewhere, and an
    // unconditional delete would erase their registration (same basis as
    // startPositionsFastLane)
    if (inflight.get(account.id) === task) inflight.delete(account.id);
  });
  if (!inflight.has(account.id)) inflight.set(account.id, task);
  return task;
}

async function doSync(
  account: AccountRow,
  credentials: ExchangeCredentials,
  /**
   * User not present (timer): notify the user only on auth-type failures;
   * see syncXxxActivity's opts
   */
  background: boolean,
): Promise<PerpSyncOutcome> {
  const exchange = account.exchange as PerpTradeExchange;
  const client = privateClient(exchange, credentials);
  // Per-segment timing (#834): logged only when the whole round exceeds
  // SLOW_ACCOUNT_SYNC_MS; normally zero output
  const clock = segmentClock();
  try {
    /**
     * Plan orders get their own catch: reading plan orders on a Bitget
     * classic account throws ACCOUNT_MODE_UNSUPPORTED, while orders and
     * positions are readable. Letting it drag down the whole sync would leave
     * the other two tabs' data stale just because one tab can't be read.
     */
    // Ledger reconciliation needs to know "when the snapshot was read": fills
    // after that moment can't be explained by the snapshot
    const snapshotReadAt = Date.now();
    const [exchangeOpen, positions, planOrders, positionTpsl] =
      await Promise.all([
        withTimeout(client.getOpenOrders('perp'), READ_TIMEOUT_MS),
        withTimeout(client.getPositions('perp'), READ_TIMEOUT_MS),
        withTimeout(client.getOpenConditionalOrders('perp'), READ_TIMEOUT_MS)
          .then((r) => ({ ok: true as const, list: r }))
          .catch((e) => {
            console.warn(
              `[perp-sync] plan orders unavailable account=${account.id}: ${errMsg(e)}`,
            );
            return { ok: false as const, list: [] };
          }),
        /**
         * Position-level protection legs: caught separately like plan orders
         * (one unreadable source shouldn't drag down the whole round), but
         * **the failure lands completely differently**. A failed plan order
         * read keeps the previous snapshot; a failure here lands as
         * `ok:false`, and below the whole batch of positions' tpsl is written
         * as NULL = unknown.
         *
         * Why not keep the previous round: protection legs are something users
         * **base decisions on**. Keeping a ten-minute-old "stop-loss placed"
         * when it may already have triggered or been canceled is far more
         * dangerous than saying "couldn't read". The position snapshot itself
         * is rebuilt in full, so staleness only affects numbers; stale
         * protection legs affect "do I need to add another stop-loss".
         */
        client.getPositionTpsl
          ? withTimeout(client.getPositionTpsl('perp'), READ_TIMEOUT_MS)
              .then((r) => ({ ok: true as const, list: r }))
              .catch((e) => {
                console.warn(
                  `[perp-sync] position tpsl unavailable account=${account.id}: ${errMsg(e)}`,
                );
                return { ok: false as const, list: [] };
              })
          : Promise.resolve({ ok: false as const, list: [] }),
      ]);

    clock.lap('read');
    // Read failure → write null for the whole batch (unknown). **Must not
    // store []**: that means "definitely no protection"
    const tpslByPosition = positionTpsl.ok
      ? matchPositionTpsl(positions, positionTpsl.list)
      : undefined;
    /**
     * OKX child orders don't say TP or SL: name them from the leg that was
     * resting under the same algo id (`algoTriggerLegs`), so a limit stop
     * that triggered and rests unfilled shows as "止损已触发" on the position
     * and the chart like Bitget's already do. Only this section reads the
     * annotated copy; reconciliation and claiming keep the raw reading
     */
    const triggerOpen = withAlgoTriggerLegs(
      exchangeOpen,
      await algoTriggerLegs(account.id, exchangeOpen),
    );
    /**
     * Store the position snapshot **first, then reconcile orders**.
     * reconcileOrders below marks just-filled limit orders as filled, and that
     * row disappears from the panel immediately; positions, however, used to
     * be written as the **last step** of the full round: order reconciliation
     * → child order claiming → fill pull → funding pull → build plan order
     * rows, 4–6s all the way on OKX, during which the panel showed "order
     * gone, position not there yet" and users thought the order was lost.
     * Orders and positions were read at the same moment (the Promise.all
     * above), so they should hit the screen at the same moment.
     *
     * `triggered` here uses the local row set from before claiming; after
     * claiming at the end it's recomputed and written once more (same readAt,
     * the guard lets it through), so child orders claimed this round don't
     * hang in both "triggered, pending fill" and the order list for a round.
     */
    await commitPositionSnapshot(account, positions, snapshotReadAt, {
      tpsl: tpslByPosition,
      triggered: triggeredTpslByPosition(
        triggerOpen,
        await localExchangeOrderIds(account.id, triggerOpen),
      ),
    });

    clock.lap('snapshot');
    /**
     * "Plan orders that just vanished from the in-flight list this round" =
     * last round's snapshot mirror − this round's full in-flight set. Must be
     * read **before** `perp_plan_orders` is rebuilt below — that step deletes
     * then inserts, after which last round's mirror is gone for good. Read
     * here, before order reconciliation (which doesn't touch that table), so
     * the plan list can drop them now rather than at the rebuild a few
     * seconds on (spent-plan-overlay.ts): a triggered plan otherwise stayed
     * on the chart beside the position it had become
     */
    const spentPlanOrderIds = planOrders.ok
      ? await spentPlanOrderIdsFor(
          account.id,
          new Set(
            planOrders.list
              .map((o) => o.conditionalOrderId)
              .filter((v): v is string => Boolean(v)),
          ),
        )
      : undefined;
    // Same guard as the rebuild below: a plan seeded / amended after this
    // reading isn't in it and would look spent (its watermark is newer)
    if (
      spentPlanOrderIds &&
      spentPlanOrderIds.size > 0 &&
      !patchedSince('plan', account.id, snapshotReadAt)
    ) {
      hideSpentPlans(account.id, spentPlanOrderIds);
      void publishOrdersChanged(account, 'plan_orders_spent');
    }
    await reconcileOrders(account, client, exchangeOpen, snapshotReadAt);
    clock.lap('reconcile');
    /**
     * Claiming exchange-issued child orders **must come before syncFills**:
     * insert the child orders' order rows first so fills pulled this round can
     * match (matchFillsToOrders finds local rows by exchange_order_id). One
     * step late and this batch of fills lands as other-client fills first,
     * fixable only by claiming's ownership backfill — that's a safety net, not
     * the main path.
     *
     * Failures only warn: claiming is a compensating action that comes again
     * next round; letting it drag down the sync would leave order and position
     * snapshots stale together (same basis as syncFills / OCO reaping).
     */

    const claimOpts: ClaimOpts = {
      /**
       * The full set of **in-flight** plan orders on the exchange side, used
       * to converge claiming's third key (one still resting obviously hasn't
       * produced a child order). **Not passed** when `planOrders.ok=false` —
       * an empty list from a read failure would make every plan order count as
       * "triggered" (same basis as the same check in reapSpentOcoGroups).
       */
      ...(planOrders.ok
        ? {
            livePlanOrderIds: new Set(
              planOrders.list
                .map((o) => o.conditionalOrderId)
                .filter((v): v is string => Boolean(v)),
            ),
          }
        : {}),
      ...(spentPlanOrderIds ? { spentPlanOrderIds } : {}),
    };
    const claimed = await claimExchangeOrders(
      account,
      client,
      'perp',
      claimOpts,
    ).catch((e) => {
      console.warn(
        `[perp-sync] claim exchange-side orders failed account=${account.id}: ${errMsg(e)}`,
      );
      return undefined;
    });
    clock.lap('claim');
    // Fills are pulled after order reconciliation: fills attach to local order
    // rows (order_id foreign key), so converge the order rows'
    // exchange_order_id first, or the match rate drops for nothing
    await syncFills(account, client, claimOpts, claimed?.history);
    clock.lap('fills');

    // Funding fee ledger (the row listed separately on the review page).
    // **Independent of** fills/positions: backfilled over a fixed 7-day window,
    // regardless of which positions remain in this round's snapshot.
    // Internally throttled per account per hour with a capability gate;
    // failures only warn, never throw — they don't affect whether this round
    // of sync counts as success
    await syncFundingPayments(account, client);
    clock.lap('funding');

    // Exchange position lifecycles (#1284): per-position funding for the
    // review page. **Not awaited**: the first round in a process pages the
    // exchange's whole retention (several requests), and this is
    // bookkeeping — it must not stretch the panel's sync round. Throttle,
    // capability gate and never-throws live inside, same as funding
    void syncExchangePositionHistory(account, client);

    const planRows = planOrders.ok
      ? await buildPlanRows(account, planOrders.list)
      : undefined;

    const syncedAt = new Date();
    // After claiming, recompute "triggered, pending fill" and write once more
    // (see the comment on the first write for why). If the fast lane has
    // stored a newer reading meanwhile, the guard skips this write's positions
    // — old positions never overwrite new ones; the fast lane doesn't read the
    // two protection leg columns, so they're still stored (see
    // writeProtectionOnly)
    const committed = await commitPositionSnapshot(
      account,
      positions,
      snapshotReadAt,
      {
        tpsl: tpslByPosition,
        triggered: triggeredTpslByPosition(
          triggerOpen,
          await localExchangeOrderIds(account.id, triggerOpen),
        ),
      },
    );
    /**
     * Same rule for the plan order snapshot (see snapshot-watermark): if the
     * plan order amend path patched `perp_plan_orders` after this round's
     * reading, rebuilding the whole table from this round's reading would
     * overwrite the new trigger price with the old one. Skip the rebuild this
     * round and leave it to a round whose reading postdates the patch (the
     * force round the frontend pushes after an amend).
     */
    const planDeferred =
      planRows !== undefined &&
      patchedSince('plan', account.id, snapshotReadAt);
    if (planDeferred) {
      console.log(
        `[perp-sync] plan snapshot patched after this round's read; keeping snapshot account=${account.id}`,
      );
    }
    await db.transaction(async (tx) => {
      /**
       * The mirror is rebuilt every round and a leg vanishes as soon as it
       * triggers; claiming child orders needs exactly "the price resting
       * before it vanished", so an append-only sighting record is kept at the
       * same moment (#422). Rounds with a read failure don't record; rounds
       * whose protection legs were held back don't either — the prices read
       * this round are already the pre-amend ones.
       */
      if (tpslByPosition && !committed.tpslDeferred) {
        await recordTpslLegSightings(tx, account.id, tpslByPosition, syncedAt);
      }
      // planRows undefined = plan orders weren't read this round (not "there
      // are none"): keep last round's snapshot; don't turn "unreadable" into
      // clearing
      if (planRows && !planDeferred) {
        await tx
          .delete(perpPlanOrders)
          .where(eq(perpPlanOrders.exchangeAccountId, account.id));
        if (planRows.length) {
          await tx
            .insert(perpPlanOrders)
            .values(planRows.map((r) => ({ ...r, syncedAt })));
        }
      }
      // The positions timestamp is advanced by commitPositionSnapshot (see the
      // schema comment for the division of columns)
      await tx
        .update(exchangeAccounts)
        .set({ perpsSyncedAt: syncedAt })
        .where(eq(exchangeAccounts.id, account.id));
    });

    clock.lap('commit');
    /**
     * OCO reaping (audit R4-3): when TP/SL are placed as a group and one leg
     * goes, the other must be canceled. **Must come after `planOrders.ok`** —
     * on a read failure that "full in-flight set" is empty, and judging by it
     * would cancel all of the user's still-resting protection legs at once.
     * Failures only warn: reaping is a compensating action that comes again
     * next sync; letting it drag down the sync would leave order and position
     * snapshots stale together.
     */
    if (planOrders.ok) {
      const livePlanOrderIds = new Set(
        planOrders.list
          .map((o) => o.conditionalOrderId)
          .filter((v): v is string => Boolean(v)),
      );
      /**
       * Positive evidence of triggering (audit H1): a leg vanishing from the
       * in-flight list has two causes, "triggered" and "canceled", and only a
       * position actually being closed means the former. What's passed is the
       * snapshot **actually read this round**, summed across margin modes (same
       * basis as the ledger side).
       *
       * `positions` is the path in Promise.all **without its own catch**: a
       * read failure throws the whole sync, never reaching here. Both reapers
       * therefore treat "absent from the Map" as "definitely no position",
       * and this premise must not be changed (see each method's comment).
       */
      const positionQty = positions.reduce((m, p) => {
        const key = `${p.ref.symbol}:${p.side}`;
        return m.set(key, (m.get(key) ?? 0) + (Number(p.quantity) || 0));
      }, new Map<string, number>());
      await reapSpentOcoGroups({
        account: {
          id: account.id,
          userId: account.userId,
          exchange: account.exchange,
        },
        credentials,
        livePlanOrderIds,
        positionQty,
      }).catch((e) => {
        console.warn(
          `[perp-sync] oco reap failed account=${account.id}: ${errMsg(e)}`,
        );
      });

      /**
       * Orphan platform leg reaping (plan §6 item 2): when the user cancels a
       * plan order carrying platform legs **in the exchange app**, the
       * in-product cancel cascade is never called, so the legs stay pending
       * forever — and the carrier exclusivity gate counts pending legs as
       * "this side already has platform protection", so the user can never
       * attach anything on this contract and side again.
       *
       * **Same premise** as the OCO reaping above (`planOrders.ok`): on a read
       * failure that full in-flight set is empty, and judging by it would
       * cancel all platform legs at once. Failures only warn, for word for
       * word the same reasons.
       */
      await reapOrphanedPlanLegs({
        account: {
          id: account.id,
          userId: account.userId,
          exchange: account.exchange,
        },
        credentials,
        livePlanOrderIds,
      }).catch((e) => {
        console.warn(
          `[perp-sync] orphan plan leg reap failed account=${account.id}: ${errMsg(e)}`,
        );
      });

      /**
       * Positionless protection leg reaping: `reduceOnly` plan orders whose
       * side of the position they'd close is already zero.
       *
       * It **remedies the same consequence as the OCO reaping above but covers
       * different legs**: that one scans by `oco_group_id`, and only "one
       * attach placing two legs at once" goes into a group; SL placed first
       * and TP added later (two single-leg attaches), a leg re-placed alone
       * after canceling one, legs left after an in-product cancel dissolved
       * the group — all ungrouped, and after the SL closes the position they
       * keep resting on the exchange, waiting to close a same-side position
       * the user opens later. In-product closes don't cascade-cancel
       * protection legs either, so they go through here too.
       *
       * Premise and failure handling are word for word the same as above
       * (`planOrders.ok` + this round's real position snapshot + warn only).
       */
      await reapPositionlessProtectionLegs({
        account: {
          id: account.id,
          userId: account.userId,
          exchange: account.exchange,
          simulated: account.simulated,
        },
        credentials,
        livePlanOrderIds,
        positionQty,
      }).catch((e) => {
        console.warn(
          `[perp-sync] positionless leg reap failed account=${account.id}: ${errMsg(e)}`,
        );
      });
    }

    /**
     * Platform legs of a position side that is gone (#1583): closed in the
     * exchange app, so Hoko's own close never cancelled them. Same premise as
     * the reapers above — `positions` is this round's real read (a read
     * failure throws the sync before here) — and the same observe-then-
     * confirm rule, so a transient empty read only starts a timer. Doesn't
     * depend on the plan order read. Failures only warn
     */
    await reapClosedPositionPlatformLegs({
      accountId: account.id,
      positionQty: positions.reduce((m, p) => {
        const key = `${p.ref.symbol}:${p.side}`;
        return m.set(key, (m.get(key) ?? 0) + (Number(p.quantity) || 0));
      }, new Map<string, number>()),
    }).catch((e) => {
      console.warn(
        `[perp-sync] closed-position leg reap failed account=${account.id}: ${errMsg(e)}`,
      );
    });

    clock.lap('reap');
    // The lot ledger projection runs **after** the snapshot rebuild: the
    // reconciliation step needs this round's snapshot as the baseline;
    // reconciling against last round's would misjudge "size filled this
    // round" as an uncaptured open/close.
    // Failures only warn, never throw — the ledger is a book, being a round
    // behind affects no order/close decision, while letting it drag down the
    // sync would also leave order and position snapshots stale
    await projectAccountLots(
      { ...account, perpsSyncedAt: syncedAt },
      { snapshotReadAt },
    ).catch((e) => {
      console.warn(
        `[perp-sync] lot projection failed account=${account.id}: ${errMsg(e)}`,
      );
    });

    clock.lap('lots');
    lastSyncError.delete(account.id);
    noteSyncSuccess(account);
    return { syncedAt: syncedAt.getTime(), simulated: account.simulated };
  } catch (err) {
    // Exchange errors were already reported at construction; here we only add
    // stdout location info (account id) rather than reporting again under
    // another fingerprint (Issue #405). Unreported ones like DB errors are
    // reported as usual
    warnUnlessReported(
      err,
      `[perp-sync] failed account=${account.id}: ${errMsg(err)}`,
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
    logSlowSync('[perp-sync]', account.id, background, clock);
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Stores the position snapshot: upsert by unique index, then delete rows not
 * present this round.
 *
 * It used to be a per-account delete + insert full rebuild. It became upsert
 * because there are now **two writers** (the full sync and the position fast
 * lane, #352): when a full rebuild collided with the other lane's upsert, the
 * rebuild's insert hit the row the other side had just inserted on the unique
 * index, and the whole sync failed. With both upserting, the later arrival's
 * data wins and the next round converges naturally. As a bonus, the heap
 * order problem of "rows changing position on every rebuild" is removed at
 * the root (the read side's ORDER BY stays; see listLocalPerpPositions).
 *
 * `tpsl`:
 * - The full sync passes a Map (read) or undefined (read failed → write NULL
 *   = unknown for the whole batch, same basis as before);
 * - The fast lane passes `'keep'`: it didn't read protection legs, so
 *   existing rows' tpsl stays **completely untouched**, and new position
 *   rows store tpsl as NULL (not read) until the full sync fills it in.
 *   Flushing to [] would be a false "definitely no protection" alarm — the
 *   most expensive bug on this table (see the column comment).
 *
 * Exported only for the real-DB test (tests/perp-positions-fast-sync).
 */
export async function writePositionSnapshot(
  tx: Tx,
  account: Pick<AccountRow, 'id' | 'userId' | 'exchange'>,
  positions: Position[],
  syncedAt: Date,
  opts: {
    tpsl: 'keep' | Map<string, PositionTpslLeg[] | null> | undefined;
    /**
     * Triggered, pending-fill issued orders (#421; see
     * triggeredTpslByPosition). Absent = not computed this round (fast lane):
     * new rows store NULL, existing rows untouched; given a map, positions not
     * in the map store `[]`.
     */
    triggered?: Map<string, TriggeredTpslOrder[]>;
    /**
     * When the positions were read from the exchange (ms). Position rounds
     * (perp_position_epochs) are judged against it, not against the write
     * time: a round opened by a Hoko fill after this reading is newer than
     * anything this snapshot can say about it. Absent → syncedAt.
     */
    readAt?: number;
  },
): Promise<void> {
  const readAt = new Date(opts.readAt ?? syncedAt.getTime());
  // Which slots already had a snapshot row: a slot with no position round on
  // record but a row here was held before rounds existed (legacy)
  const before = new Set(
    (
      await tx
        .select({
          symbol: perpPositions.symbol,
          side: perpPositions.side,
          marginMode: perpPositions.marginMode,
        })
        .from(perpPositions)
        .where(eq(perpPositions.exchangeAccountId, account.id))
    ).map((r) => perpPositionKey(account.id, r.symbol, r.side, r.marginMode)),
  );
  // Dedupe by key (keeping the later one): the same key appearing twice in one
  // multi-row upsert makes PG reject the whole statement with
  // "cannot affect row a second time"
  const byKey = new Map<string, Position>();
  for (const p of positions) {
    byKey.set(`${p.ref.symbol}|${p.side}|${p.marginMode ?? 'cross'}`, p);
  }
  const rows = [...byKey.values()];
  if (rows.length) {
    await tx
      .insert(perpPositions)
      .values(
        rows.map((p) => ({
          userId: account.userId,
          exchangeAccountId: account.id,
          exchange: account.exchange,
          symbol: p.ref.symbol,
          side: p.side,
          // One dimension of the unique index; can't be left empty (see
          // perp_positions' column comment)
          marginMode: p.marginMode ?? ('cross' as const),
          data: p,
          tpsl:
            opts.tpsl === 'keep'
              ? null
              : (opts.tpsl?.get(positionKey(p.ref.symbol, p.side)) ?? null),
          triggeredTpsl: opts.triggered
            ? (opts.triggered.get(positionKey(p.ref.symbol, p.side)) ?? [])
            : null,
          syncedAt,
        })),
      )
      .onConflictDoUpdate({
        target: [
          perpPositions.exchangeAccountId,
          perpPositions.symbol,
          perpPositions.side,
          perpPositions.marginMode,
        ],
        set: {
          data: sql`excluded.data`,
          syncedAt,
          ...(opts.tpsl === 'keep' ? {} : { tpsl: sql`excluded.tpsl` }),
          ...(opts.triggered
            ? { triggeredTpsl: sql`excluded.triggered_tpsl` }
            : {}),
        },
      });
  }
  // Position rounds (perp_position_epochs): every slot shown is held — a new
  // round if it was flat — and every other held round of the account ends
  const heldKeys = rows.map((p) =>
    perpPositionKey(account.id, p.ref.symbol, p.side, p.marginMode ?? 'cross'),
  );
  await holdPositionRoundsFromSnapshot(
    tx,
    heldKeys.map((slotKey) => ({
      positionKey: slotKey,
      preexisting: before.has(slotKey),
    })),
    readAt,
  );
  await endPositionRounds(tx, account.id, heldKeys, readAt);
  await tx.delete(perpPositions).where(
    and(
      eq(perpPositions.exchangeAccountId, account.id),
      rows.length
        ? sql`(${perpPositions.symbol}, ${perpPositions.side}, ${perpPositions.marginMode}) not in (${sql.join(
            rows.map(
              (p) =>
                sql`(${p.ref.symbol}, ${p.side}, ${p.marginMode ?? 'cross'})`,
            ),
            sql`, `,
          )})`
        : undefined,
    ),
  );
}

/**
 * Position fast lane: fires a single getPositions and writes only the
 * position snapshot (#352).
 *
 * Relation to the full sync: neither waits for the other (the full round
 * stores positions right at its start, and its tail seconds have nothing to
 * do with positions; the order of parallel writes is adjudicated by
 * commitPositionSnapshot by read time), each running with its own dedupe and
 * cooldown window. Failures **don't record lastSyncError** — the panel's
 * "上次对账失败" (Last reconciliation failed) explains the full
 * reconciliation; the fast lane just retries on the next beat, and the real
 * rejection reason comes from the full sync.
 */
export async function syncPerpPositions(
  userId: string,
  exchange: ExchangeId,
  /**
   * `force`: skips the attempt cooldown and the Redis window's NX check (still
   * renews the window), **and doesn't piggyback on the in-flight round**. Used
   * for private WS change notifications (#353) — the frame is evidence that
   * "it just changed":
   * - it shouldn't be blocked by "synced within 2.5s";
   * - nor can it ride the round already running: that round's getPositions
   *   may have gone out **before** the change landed and gotten the
   *   pre-change snapshot; pushing to the frontend on that basis would push
   *   an old snapshot as new (review 2026-09-21 item 1; and with read
   *   endpoints ticking every 3s there's almost always a round running, so the
   *   overlap window is common). So when force meets an in-flight round it
   *   waits for it to settle, then fires its own.
   */
  opts?: { accountId?: string; force?: boolean },
): Promise<PerpSyncOutcome> {
  if (!isPerpTradeExchange(exchange)) {
    return { error: 'exchange_not_supported' };
  }
  const resolved = await resolveOptionAccount(
    userId,
    exchange,
    opts?.accountId,
  );
  if ('ok' in resolved) return { error: resolved.error };
  const { row: account, credentials } = resolved;

  // The fast lane is also bound by the auth outage period (#416): the panel
  // ticks every 3s, and firing during an outage means a guaranteed-failing
  // exchange call every 3s. force (private WS frames) punches through — a
  // frame arriving means the connection works
  const blocked = autoSyncBlockedBy(account, opts?.force);
  if (blocked) return { simulated: account.simulated, error: blocked };

  /**
   * Dedupe only against **the fast lane's own** in-flight round, **without
   * waiting for the full sync**. The full sync stores positions as soon as it
   * finishes reading at the start (see doSync); the rest of it (order
   * reconciliation, claiming, fill pulls; several seconds on OKX) has nothing
   * to do with positions. Previously this waited for the full round too,
   * making the panel's 3s polling and private WS change notifications sit
   * idle through that stretch — the other half of the cause of "order gone,
   * position not there yet". The overwrite risk of the two lanes storing in
   * parallel is covered by commitPositionSnapshot's read-time guard.
   */
  const running = positionsInflight.get(account.id);
  if (running) {
    if (!opts?.force) return running;
    /**
     * Wait for the in-flight round to finish writing (success or failure),
     * then fire again — this getPositions is guaranteed to be later than the
     * frame, so it reads the post-change position. Write order is adjudicated
     * by the guard by read time.
     *
     * Frames colliding with the in-flight round **share one successor
     * round**: one partially filled order pushes several frames in a row, and
     * each waiting on its own means each fires its own getPositions (upstream
     * 10 req/2s). Sharing is still correct — that round runs after all those
     * frames. Reasoning in lib/sync-queue.ts.
     */
    return queueAfter(queuedPositions, account.id, running, async () => {
      positionsLastAttemptAt.set(account.id, Date.now());
      await claimPositionsWindow(account.id, true);
      return startPositionsFastLane(account, credentials, exchange);
    });
  }

  const last = (
    account.perpsPositionsSyncedAt ?? account.perpsSyncedAt
  )?.getTime();
  const attempted = positionsLastAttemptAt.get(account.id);
  if (
    !opts?.force &&
    attempted &&
    Date.now() - attempted < POSITIONS_MIN_SYNC_INTERVAL_MS
  ) {
    return { syncedAt: last, simulated: account.simulated };
  }
  if (!(await claimPositionsWindow(account.id, opts?.force === true))) {
    return { syncedAt: last, simulated: account.simulated };
  }
  positionsLastAttemptAt.set(account.id, Date.now());
  return startPositionsFastLane(account, credentials, exchange);
}

/**
 * Starts a fast lane round and registers it as in flight. If one is already
 * in flight (the round fired by force after waiting happens to collide with a
 * round started by a new polling beat), the registration isn't overwritten —
 * two rounds in parallel just cost one more getPositions; storage is upsert
 * and the later one wins.
 */
function startPositionsFastLane(
  account: AccountRow,
  credentials: ExchangeCredentials,
  exchange: PerpTradeExchange,
): Promise<PerpSyncOutcome> {
  const task = runPositionsFastLane(
    account,
    privateClient(exchange, credentials),
    () => void followUpQuantityChange(account, exchange),
  ).finally(() => {
    if (positionsInflight.get(account.id) === task) {
      positionsInflight.delete(account.id);
    }
  });
  if (!positionsInflight.has(account.id)) {
    positionsInflight.set(account.id, task);
  }
  return task;
}

/**
 * The fast lane body. The client type is narrowed to `getPositions`: this
 * lane is **only allowed** to hit this one endpoint; hitting one more
 * degrades it back to full-sync latency. Exported so the real-DB test can
 * inject a stub client.
 */
export async function runPositionsFastLane(
  account: AccountRow,
  client: Pick<PrivateTradingClient, 'getPositions' | 'close'>,
  /**
   * This call found the position **size** changed (see
   * commitPositionSnapshot's changed)
   */
  onQuantityChanged?: () => void,
): Promise<PerpSyncOutcome> {
  try {
    // The guard keys on when the read request was sent, not when it returned
    // (see commitPositionSnapshot)
    const readAt = Date.now();
    const positions = await withTimeout(
      client.getPositions('perp'),
      READ_TIMEOUT_MS,
    );
    const { syncedAt, changed } = await commitPositionSnapshot(
      account,
      positions,
      readAt,
      { tpsl: 'keep' },
    );
    if (changed) onQuantityChanged?.();
    return { syncedAt, simulated: account.simulated };
  } catch (err) {
    console.warn(
      `[perp-sync] positions fast lane failed account=${account.id}: ${errMsg(err)}`,
    );
    // The fast lane is driven by panel reads / WS frames, so it doesn't count
    // as "user not present": record only, don't notify
    noteSyncFailure(account.id, err, false);
    const codes = syncErrorCodes(err);
    return {
      simulated: account.simulated,
      error: codes.error,
      ...(codes.detail ? { errorDetail: codes.detail } : {}),
    };
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * `acct:{did}:orders`: a bare "refetch the order lists" signal to the user's
 * open pages (ws/hub.ts forwards it as `acct:me:orders`). Publish only after
 * what it announces is readable. Never throws: a missed push only means the
 * pages wait for their 10s poll
 */
async function publishOrdersChanged(
  account: Pick<AccountRow, 'id' | 'userId' | 'exchange'>,
  reason: 'position_quantity_changed' | 'plan_orders_spent',
  syncedAt?: number,
): Promise<void> {
  try {
    const did = await privyDidOf(account.userId);
    if (!did) return;
    await redis.publish(
      `acct:${did}:orders`,
      JSON.stringify({
        accountId: account.id,
        exchange: account.exchange,
        reason,
        ...(syncedAt !== undefined ? { syncedAt } : {}),
      }),
    );
  } catch (e) {
    console.warn(
      `[perp-sync] orders push failed account=${account.id}: ${errMsg(e)}`,
    );
  }
}

/**
 * Follow-up after the fast lane finds the position size changed (#498, the
 * reverse of #496).
 *
 * Private WS fill frames make positions appear within a few hundred ms, but
 * order rows only turn final at the next **full** reconciliation (read
 * endpoint staleness 20s / timer 60s), meanwhile the panel shows "position
 * there, order still resting". Size changed = a fill / liquidation / ADL =
 * order rows likely changed too, so push a full round now (force: collisions
 * with an in-flight round are merged by queueAfter into at most one round,
 * so several frames from one partially filled order add only one round),
 * then publish `acct:{did}:orders` once it settles, so the frontend refetches
 * the order list immediately instead of waiting for the 10s poll. The full
 * round's own two writes **don't** take this path (it is that round; it
 * can't trigger itself).
 *
 * The cost is one extra full reconciliation per real fill (four to six
 * private REST calls). Real fills are far sparser than polling, so quota
 * isn't a concern; if a high-frequency account ever hits rate limits, switch
 * to engine's private WS subscribing to the orders channel and re-checking
 * only that order (option B, noted in #498). Failures only warn: this is a
 * nice-to-have head start, and the next staleness reconciliation will come
 * anyway.
 */
async function followUpQuantityChange(
  account: AccountRow,
  exchange: PerpTradeExchange,
): Promise<void> {
  try {
    const outcome = await syncPerpActivity(account.userId, exchange, {
      force: true,
      accountId: account.id,
    });
    if (outcome.error) return;
    // Order must not be reversed: store first, then push, so the frontend's
    // refetch reads the rows just written
    await publishOrdersChanged(
      account,
      'position_quantity_changed',
      outcome.syncedAt,
    );
  } catch (e) {
    console.warn(
      `[perp-sync] follow-up after position change failed account=${account.id}: ${errMsg(e)}`,
    );
  }
}

/**
 * Backfill verification: converge, during sync, the protection legs **that
 * couldn't be verified** at order time.
 *
 * Why this step is required — measured (Bitget demo trading): one of three
 * orders timed out on the post-order read-back, and both legs landed as
 * "unverified". That downgrade is itself correct (unknown doesn't alarm; see
 * verifyAttachedTpsl's invariant 1), but if the order moment were the only
 * chance, the feature would **silently fail**: on the panel "verified" and
 * "never verified" look exactly the same, and users can't tell them apart.
 *
 * The cost of converging is bounded: only orders **still in flight that
 * really have unverified legs** are queried, and once a result is written
 * back it's never queried again (registered having a value means skip).
 * Filled orders aren't queried — by then the protection legs have become
 * position-level algo orders handled by getPositionTpsl; the two read paths
 * don't overlap.
 *
 * A single failure affects no other order, let alone the whole sync: if it
 * can't be verified it stays "unverified", the same as its prior state, and
 * is retried next round.
 */
async function verifyPendingTpsl(
  account: AccountRow,
  client: PrivateTradingClient,
  local: (typeof orders.$inferSelect)[],
): Promise<void> {
  if (!client.getAttachedTpslState) return;
  const pending = local.filter((row) => {
    if (!row.exchangeOrderId) return false;
    const legs = readFrozenTpslLegs(row.raw);
    // Platform-carrier legs have no exchange attachment read-back to verify
    // (registered has a verdict at storage time), so they skip backfill
    // verification — asking getAttachedTpslState about an engine leg only
    // spins on "can't read"
    return !!legs?.some(
      (l) => l.carrier !== 'platform' && l.registered === undefined,
    );
  });
  for (const row of pending) {
    const legs = readFrozenTpslLegs(row.raw);
    if (!legs || !row.exchangeOrderId) continue;
    try {
      const state = await withTimeout(
        client.getAttachedTpslState(
          perpRef(row.exchange, row.symbol),
          row.exchangeOrderId,
        ),
        READ_TIMEOUT_MS,
      );
      const verified = legs.map((l) =>
        // Don't overwrite existing verdicts: failing to read this round
        // shouldn't erase last round's confirmation; platform legs aren't the
        // attachment read-back's business (see above)
        l.carrier === 'platform' ||
        l.registered !== undefined ||
        state[l.leg] === undefined
          ? l
          : { ...l, registered: state[l.leg] },
      );
      if (verified.every((l, i) => l.registered === legs[i]?.registered)) {
        continue; // Nothing was read this round; don't write
      }
      await db
        .update(orders)
        // Add, never overwrite (same as the order path): raw is frozen
        // incrementally
        .set({
          raw: sql`coalesce(${orders.raw}, '{}'::jsonb) || ${JSON.stringify({ tpsl: verified })}::jsonb`,
          updatedAt: new Date(),
        })
        .where(eq(orders.id, row.id));
      const missing = verified.filter((l) => l.registered === false);
      if (missing.length) {
        console.error(
          `[perp-sync] exchange did not register attached tpsl order=${row.id} legs=${missing
            .map((l) => l.leg)
            .join(',')}`,
        );
      }
    } catch (e) {
      console.warn(
        `[perp-sync] tpsl re-verify failed account=${account.id} order=${row.id}: ${errMsg(e)}`,
      );
    }
  }
}

/**
 * Reconciliation of the local orders table (isomorphic to options'
 * reconcileOrders):
 * - Local orders still in the exchange's in-flight list → write back fill
 *   progress / price and size (amends from other clients converge too);
 * - Local in-flight orders gone from the list → query each order's final
 *   state (only a query can answer filled vs canceled); not found (beyond the
 *   retention window / never accepted) wraps up as canceled.
 *
 * "Outcome unknown" rows (order timed out, status=pending without an
 * exchange_order_id) are in scope too: matching and querying fall back to
 * clientOrderId, so such rows get their real final state here. Resting
 * orders on the exchange but not local (placed from other clients) are
 * **deliberately not backfilled**; see the ownership basis in the file
 * header.
 */
async function reconcileOrders(
  account: AccountRow,
  client: PrivateTradingClient,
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
      eq(orders.marketType, 'perp'),
      inArray(orders.status, [...OPEN_STATUSES]),
      // Those beyond the retention window are wrapped up in bulk by
      // closeStaleOpenOrders, no longer queried one by one here
      gte(orders.createdAt, new Date(Date.now() - OPEN_ORDER_MAX_AGE_MS)),
    ),
  });
  if (local.length === 0) return;

  // Backfill verification: legs whose read-back timed out / wasn't wired at
  // order time converge here (see verifyPendingTpsl)
  await verifyPendingTpsl(account, client, local);

  const byOrdId = new Map(exchangeOpen.map((o) => [o.orderId, o]));
  const byClOrdId = new Map(
    exchangeOpen
      .filter((o) => o.clientOrderId)
      .map((o) => [o.clientOrderId, o]),
  );

  /**
   * A price/size amend of a resting order took effect after this round's
   * reading (#509): `exchangeOpen` still has the pre-amend price, and finding
   * "changed" against it below would write the old price back to the local
   * row. This round skips only the **write-back of fields from the in-flight
   * list**; the per-order re-check of vanished orders is a fresh read right
   * now, so it still runs.
   */
  const staleForFields = patchedSince('orders', account.id, readAt);
  if (staleForFields) {
    console.log(
      `[perp-sync] orders amended after this round's read; not writing fields from the open list account=${account.id}`,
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
        // Placeholder rows written at order time often already carry the
        // right exchangeOrderId/status etc. (the sync write completed), so the
        // items above alone could never detect "changed", and
        // exchangeCreatedAt would never make it into the UPDATE — this item
        // specifically covers the case of "only one new field not yet written"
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
          // Write once, don't overwrite (same as how exchangeOrderId is
          // written in the "query final state per order" branch below): the
          // exchange-side order time never changes, so no need to write again
          // once the row has a value
          ...(row.exchangeCreatedAt || !match.createdTs
            ? {}
            : { exchangeCreatedAt: new Date(match.createdTs) }),
          updatedAt: new Date(),
        })
        .where(eq(orders.id, row.id));
      // Fill reports hang off **this scheduled scan path** (not only
      // read-triggered syncs): fills are still discovered after the user closes
      // the app, which is the main use case for push
      await notifyOrderFill(row, {
        filledQuantity: match.filledQuantity,
        avgFillPrice: match.avgFillPrice,
        status: match.status,
        filledAt: match.updatedTs,
      });
      continue;
    }

    // Race grace: a placeholder row just stored, without an exchange order id
    // yet, may be in the "placeholder stored, being accepted" window — a query
    // right now is bound to give OrderGone, but that isn't "the order is gone",
    // it's "the order hasn't arrived yet". Only rows still without an order id
    // after the full grace period enter wrap-up (see
    // RECONCILE_PENDING_GRACE_MS).
    if (
      !row.exchangeOrderId &&
      Date.now() - row.createdAt.getTime() < RECONCILE_PENDING_GRACE_MS
    ) {
      continue;
    }

    // Local in flight but not in the exchange's in-flight list → reached a
    // final state; query each to find filled/canceled
    try {
      const final = await withTimeout(
        client.getOrder(
          perpRef(row.exchange, row.symbol),
          row.exchangeOrderId
            ? { orderId: row.exchangeOrderId }
            : { clientOrderId: row.clientOrderId },
        ),
        READ_TIMEOUT_MS,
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
      // Final state found after leaving the in-flight list: the last fill only
      // ever shows up on this path
      await notifyOrderFill(row, {
        filledQuantity: final.filledQuantity,
        avgFillPrice: final.avgFillPrice,
        status: final.status,
        filledAt: final.updatedTs,
      });
    } catch (err) {
      if (err instanceof OrderGoneError) {
        // The wrap-up UPDATE is conditional rather than a bare write by id:
        // - status still in flight — a concurrent order / IOC re-check may
        //   have just written a more accurate final state (filled/rejected),
        //   which the older "order not found" observation shouldn't overwrite;
        // - a gone found by clientOrderId is trustworthy only while the row
        //   still has no exchange_order_id — if the order ack just filled in
        //   the id, the order was actually accepted and this round's
        //   observation is stale.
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
          `[perp-sync] order gone, closed as canceled order=${row.id} exOrdId=${row.exchangeOrderId ?? '-'}`,
        );
      } else {
        // A single failed order query doesn't drag down the whole sync; leave
        // it for the next round
        console.warn(
          `[perp-sync] getOrder failed order=${row.id}: ${errMsg(err)}`,
        );
      }
    }
  }
}

/**
 * Incremental fill pull.
 *
 * Unlike the three snapshots' "full rebuild", fills are an **append-only
 * ledger**: pulled incrementally per account cursor, inserts hitting the
 * unique constraint are dropped. Fills that don't match a local order row
 * are **no longer dropped** but stored as `source='external'` (order_id
 * empty) — see matchFillsToOrders.
 *
 * The cursor advances to **the moment this round's query was issued**, not
 * "the time of the last fill", nor this round's query start:
 * - Using the last fill's time: in rounds with no new fills the cursor stays
 *   put, the window keeps growing up to the retention cap, and every round
 *   thereafter re-pulls three days of data;
 * - Using this round's query start: the cursor never advances (the next
 *   round computes the same value); same as above.
 * Using `now`, the next round pulls `[now - overlap window, next now]`, a
 * window steady at about 5 minutes.
 */
async function syncFills(
  account: AccountRow,
  client: PrivateTradingClient,
  /**
   * The same plan-order context the round's claim got (claimOrdersSeenFirstInFills
   * claims with it). Absent on the attach gate's catch-up: that path only
   * needs the fills, and the intent key is skipped without it
   */
  claimOpts: ClaimOpts = {},
  /**
   * The order history this round's claim already read and judged (#2173):
   * orders in it aren't looked up again by id. Absent on the attach gate's
   * catch-up and when claim failed — then every unknown order is looked up
   */
  history: readonly Order[] = [],
): Promise<void> {
  const now = Date.now();
  /**
   * The backfill window follows **the exchange's declared capability**
   * instead of a blanket 3 days (see lib/history-window.ts). When the cursor
   * has fallen too far behind or on the first backfill it switches to the
   * deep tier automatically: that's the only remedy for "the user didn't open
   * the app for days, and their closes in the exchange app fall outside the
   * window and are lost forever".
   */
  const plan = planFillsWindow({
    exchange: account.exchange,
    now,
    cursorAt: account.perpsFillsCursorAt?.getTime(),
    overlapMs: FILLS_OVERLAP_MS,
  });
  // The exchange declares no fill window = this stream isn't wired; skip
  // silently
  if (!plan) return;

  let list: Fill[];
  try {
    list = await withTimeout(
      client.getFills({ since: plan.since, type: 'perp', deep: plan.deep }),
      // Deep endpoints have tighter rate limits and more pages, so the timeout
      // is relaxed one tier; the shallow tier keeps the original value
      plan.deep ? DEEP_READ_TIMEOUT_MS : READ_TIMEOUT_MS,
    );
  } catch (e) {
    // A failed fill pull doesn't drag down the whole sync (orders/positions are
    // the panel's backbone; fills are the history tab).
    // The cursor doesn't advance; the next round restarts from the same point.
    console.warn(
      `[perp-sync] fills unavailable account=${account.id}: ${errMsg(e)}`,
    );
    return;
  }

  if (list.length > 0) {
    let rows = await matchFillsToOrders(account, list);
    const seen = await claimOrdersSeenFirstInFills(
      account,
      client,
      rows,
      claimOpts,
      history,
    ).catch((e) => {
      console.warn(
        `[perp-sync] claim from fills failed account=${account.id}: ${errMsg(e)}`,
      );
      return { claimed: 0, modes: new Map<string, 'cross' | 'isolated'>() };
    });
    if (seen.claimed > 0) rows = await matchFillsToOrders(account, list);
    for (const r of rows) {
      const mode = r.exchangeOrderId
        ? seen.modes.get(r.exchangeOrderId)
        : undefined;
      if (r.source === 'external' && !r.marginMode && mode) r.marginMode = mode;
    }
    if (rows.length > 0) {
      await resolveExternalFillMarginModes(account, client, rows);
      await db.insert(fills).values(rows).onConflictDoNothing();
      // Final rows (canceled/expired) that do have fills: correct them per the
      // ledger and revive wrongly canceled protection legs (#438).
      // Reconciliation only scans in-flight rows; this is the only place such
      // rows ever get a second look
      await repairTerminalOrdersFromFills(
        rows.flatMap((r) => (r.orderId ? [r.orderId] : [])),
      );
    }
  }
  await db
    .update(exchangeAccounts)
    .set({ perpsFillsCursorAt: new Date(now) })
    .where(eq(exchangeAccounts.id, account.id));
}

/**
 * Max orders looked up per round whose fills arrived before the order did
 * (#2168; a cap for rate limits and sync duration, not a functional limit —
 * the rest wait for the next round or for order history)
 */
const UNKNOWN_FILL_ORDER_LOOKUPS = 5;

/**
 * Claim an order **from its first fills** when the fills reach us before the
 * order shows in order history (#2168).
 *
 * Claim reads order history, and fills are matched to local order rows right
 * after it; an order the exchange placed for us (a plan order firing, a TP/SL
 * leg) that is in the fills but not yet in history lands as other-client, no
 * margin mode, no reduce-only flag. The lot ledger then has to guess its
 * bucket (production 2026-12-10, Bitget SKHY-USDT-PERP: fills 04:06:59, order
 * in history 04:07:11 — the guess was the `cross` default for an isolated
 * position; #2167 repairs that downstream). The fill already names the order,
 * so ask for it by id (`order-info` / OKX `order`, which answered as soon as
 * the fills did on Bitget demo — probe-2168-plan-child-visibility.ts) and run
 * it through the normal claim before the fills are stored.
 *
 * Only fills **not stored yet** count — the fills window overlaps the last
 * round, and re-asking for every other-client order every round would be a
 * steady stream of lookups for orders that are really someone else's. An
 * order that doesn't claim (placed in the exchange app) still gives its fills
 * the margin mode it read back: that's the other half of #2168 (the guess
 * the projection would otherwise make).
 *
 * Failures per order only skip that order: the fills store as before and the
 * history claim plus #768/#2167 repairs pick it up later.
 *
 * An order **already in this round's order history** isn't asked for again
 * (#2173): claim judged that very row moments ago, and asking by id returns
 * the same row to the same claim with the same keys — so it's someone else's
 * (an order placed in the exchange app, another bot), and every such new
 * order used to cost one wasted `getOrder`. Its fills take the margin mode
 * from the history row; only a history row without a usable mode is still
 * looked up, so the mode #2168 brings back isn't lost.
 *
 * @returns how many orders were claimed (the caller re-matches when > 0) and
 *          the margin mode each looked-up order read back with
 */
export async function claimOrdersSeenFirstInFills(
  account: AccountRow,
  client: PrivateTradingClient,
  rows: readonly (typeof fills.$inferInsert)[],
  claimOpts: ClaimOpts = {},
  history: readonly Order[] = [],
): Promise<{ claimed: number; modes: Map<string, 'cross' | 'isolated'> }> {
  const modes = new Map<string, 'cross' | 'isolated'>();
  const external = rows.filter(
    (r) => r.source === 'external' && r.exchangeOrderId,
  );
  if (!external.length) return { claimed: 0, modes };
  const stored = new Set(
    (
      await db
        .select({ id: fills.exchangeFillId })
        .from(fills)
        .where(
          and(
            eq(fills.exchangeAccountId, account.id),
            inArray(
              fills.exchangeFillId,
              external.map((r) => r.exchangeFillId),
            ),
          ),
        )
    ).map((r) => r.id),
  );
  const seen = new Map(history.map((o) => [o.orderId, o]));
  const symbolOf = new Map<string, string>();
  for (const r of external) {
    if (stored.has(r.exchangeFillId)) continue;
    const id = r.exchangeOrderId as string;
    const mode = seen.get(id)?.marginMode;
    if (mode === 'cross' || mode === 'isolated') {
      modes.set(id, mode);
      continue;
    }
    if (!symbolOf.has(id)) symbolOf.set(id, r.symbol);
  }
  if (!symbolOf.size) return { claimed: 0, modes };

  const found: Order[] = [];
  let lookups = 0;
  for (const [orderId, symbol] of symbolOf) {
    if (lookups >= UNKNOWN_FILL_ORDER_LOOKUPS) {
      console.warn(
        `[perp-sync] claim-from-fills lookups capped account=${account.id} left=${symbolOf.size - lookups}`,
      );
      break;
    }
    lookups += 1;
    try {
      const order = await withTimeout(
        client.getOrder(
          { exchange: account.exchange, marketType: 'perp', symbol },
          { orderId },
        ),
        READ_TIMEOUT_MS,
      );
      found.push(order);
      if (order.marginMode === 'cross' || order.marginMode === 'isolated') {
        modes.set(orderId, order.marginMode);
      }
    } catch (e) {
      console.warn(
        `[perp-sync] claim-from-fills lookup failed account=${account.id} order=${orderId}: ${errMsg(e)}`,
      );
    }
  }
  if (!found.length) return { claimed: 0, modes };
  const outcome = await claimFromHistory(account, 'perp', found, {
    ...claimOpts,
    // The fourth key's hedge exclusion needs the mode and since when; take
    // the account row's (claimExchangeOrders refreshed it moments ago)
    ...(!claimOpts.perpPositionMode &&
    account.perpPositionMode &&
    account.perpPositionModeSince
      ? {
          perpPositionMode: {
            mode: account.perpPositionMode,
            since: account.perpPositionModeSince,
          },
        }
      : {}),
  });
  if (outcome.claimed > 0) {
    console.warn(
      `[audit] perp-sync account=${account.id} claimed ${outcome.claimed} order(s) from fills that arrived before order history`,
    );
  }
  return { claimed: outcome.claimed, modes };
}

/**
 * Max orders re-queried for other-client fills per sync round (a cap for
 * rate limits and sync duration, not a functional limit)
 */
const EXTERNAL_FILL_MODE_LOOKUPS = 10;

/**
 * Margin mode of other-client perp fills (#586).
 *
 * Fill endpoints don't return margin mode (neither OKX fills nor Bitget fills
 * have that dimension), while the lot ledger buckets by `(contract, side,
 * mode)`. Most contracts use only one mode, which the projection resolves
 * from the snapshot (see position-lots' resolveFillMarginMode); only when
 * **the same contract currently has both cross and isolated** is it truly
 * ambiguous — then OKX's order query returns `tdMode`, and one re-query by
 * ordId settles it, better than letting the projection mark this close as
 * "PnL unknown".
 *
 * Re-query only when ambiguous (zero extra requests for ordinary accounts),
 * only for OKX (Bitget UTA sets margin mode per contract, so they can't
 * coexist on one contract; Deribit is always cross), capped per round,
 * failures only warn and leave NULL: this fills in one dimension of
 * information and must not drag down fill sync.
 */
async function resolveExternalFillMarginModes(
  account: AccountRow,
  client: PrivateTradingClient,
  rows: (typeof fills.$inferInsert)[],
): Promise<void> {
  if (account.exchange !== 'okx') return;
  const pending = rows.filter(
    (r) => r.source === 'external' && !r.marginMode && r.exchangeOrderId,
  );
  if (!pending.length) return;
  const symbols = [...new Set(pending.map((r) => r.symbol))];
  const modeRows = await db
    .select({
      symbol: perpPositions.symbol,
      marginMode: perpPositions.marginMode,
    })
    .from(perpPositions)
    .where(
      and(
        eq(perpPositions.exchangeAccountId, account.id),
        inArray(perpPositions.symbol, symbols),
      ),
    );
  // Batches with remaining size count too: right after two positions were
  // closed the snapshot is empty, and this batch of fills is exactly what
  // closed them — the ledger still has both modes coexisting at this moment,
  // and without a query it can only be marked unknown
  const lotModeRows = await db
    .select({
      symbol: positionLots.symbol,
      marginMode: positionLots.marginMode,
    })
    .from(positionLots)
    .where(
      and(
        eq(positionLots.exchangeAccountId, account.id),
        inArray(positionLots.symbol, symbols),
        gt(sql`${positionLots.remainingQty}::numeric`, 0),
      ),
    );
  const modesBySymbol = new Map<string, Set<string>>();
  for (const m of [...modeRows, ...lotModeRows]) {
    const set = modesBySymbol.get(m.symbol) ?? new Set<string>();
    set.add(m.marginMode);
    modesBySymbol.set(m.symbol, set);
  }
  const dual = pending.filter(
    (r) => (modesBySymbol.get(r.symbol)?.size ?? 0) > 1,
  );
  if (!dual.length) return;
  const byOrder = new Map<string, typeof dual>();
  for (const r of dual) {
    const id = r.exchangeOrderId as string;
    byOrder.set(id, [...(byOrder.get(id) ?? []), r]);
  }
  let lookups = 0;
  for (const [exchangeOrderId, group] of byOrder) {
    if (lookups >= EXTERNAL_FILL_MODE_LOOKUPS) {
      console.warn(
        `[perp-sync] external fill margin-mode lookups capped account=${account.id} left=${byOrder.size - lookups}`,
      );
      break;
    }
    lookups += 1;
    const first = group[0];
    if (!first) continue;
    try {
      const order = await withTimeout(
        client.getOrder(
          {
            exchange: account.exchange,
            marketType: 'perp',
            symbol: first.symbol,
          },
          { orderId: exchangeOrderId },
        ),
        READ_TIMEOUT_MS,
      );
      if (order.marginMode) {
        for (const r of group) r.marginMode = order.marginMode;
      }
    } catch (e) {
      // Not found (beyond the 7-day retention window) / rate limited /
      // network: leave NULL; the projection treats it as ambiguous
      console.warn(
        `[perp-sync] external fill margin-mode lookup failed account=${account.id} order=${exchangeOrderId}: ${errMsg(e)}`,
      );
    }
  }
}

/**
 * Catch up on fills in place (for the attach gate; audit T1 re-review).
 *
 * After a successful order the frontend immediately `POST /perps/sync`s and
 * then attaches, but OKX's fills endpoint lags the positions endpoint by
 * 0.4–1s: that sync round got the position snapshot but not the fills, so the
 * ledger is **empty** within the grace — and the gate, seeing "snapshot has a
 * position, ledger has no batches", returns 422. This does only two things:
 * pull fills once more, and only consume without reconciling (the snapshot at
 * hand is last round's; reconciling now would force-close real batches).
 * Failures only warn: if it can't catch up, the gate returns
 * `position_lots_pending` and the user retries later.
 */
export async function catchUpPerpFills(
  account: AccountRow,
  client: PrivateTradingClient,
): Promise<void> {
  const fresh = await db.query.exchangeAccounts.findFirst({
    where: eq(exchangeAccounts.id, account.id),
  });
  await syncFills(fresh ?? account, client);
  await projectAccountLots(account, { reconcile: false });
}

/**
 * Matching fills → local order rows (exchange ordId first, clientOrderId as
 * fallback).
 *
 * ## Unmatched fills are stored too (`source='external'`)
 * The original implementation did `return []` here, dropping entire fills
 * that didn't match a local order. That matched the product basis of "orders
 * mirror only Hoko orders", but **it dropped more than opening orders placed
 * from other clients**: closes triggered on the exchange side (plan orders,
 * attached TP/SL, manual closes in the app) don't match either, so locally
 * nothing was known about "this position was closed". For the lot ledger to
 * keep up with the fully mirrored position snapshot, it must see these fills.
 *
 * **The ownership basis hasn't changed**; it just moved from "stored or not"
 * to the `source` column: the panel's fill history and candle buy/sell
 * markers always filter by `source='hoko'` (listLocalPerpFills /
 * listPerpChartFills). Miss one spot and the user's private orders from the
 * exchange app show up in Hoko's fill history.
 */
/**
 * Reduce-only flag for a fill **without a local order row** (another client's
 * order, or a child order the claim hasn't caught up with yet).
 *
 * Only in **hedge mode**, and only from what the exchange itself says
 * (`Fill.effect`: OKX fills' `subType`, Bitget fills' `tradeSide`). Under
 * hedge mode the lot ledger has no netting rule to fall back on — the same
 * sell can open a short or close a long, and projectFills can only mark every
 * close it can't orient `pnl_basis=unknown`. That's what happened in
 * production on 2026-10-31 (Bitget BTC-USDT-PERP, hedge mode): a stop-loss
 * child order that hadn't been claimed yet landed its fill as external, the
 * fill carried `tradeSide=close` all along, and the review still read
 * "无法归因" (unattributable) because this column was null.
 *
 * In one-way mode the answer stays null: there the ledger's netting rule
 * decides direction on its own (see the PositionEffect comment in
 * @hoko/schemas — the exchange's open/close must not drive FIFO where the
 * rule is deterministic). Legacy accounts whose position mode was never read
 * also stay null: "hedge" must come from the exchange, not from a guess.
 */
export function externalFillReduceOnly(
  positionMode: 'one_way' | 'hedge' | null | undefined,
  effect: 'open' | 'close' | undefined,
): boolean | null {
  if (positionMode !== 'hedge' || effect === undefined) return null;
  return effect === 'close';
}

export async function matchFillsToOrders(
  account: AccountRow,
  list: Fill[],
): Promise<(typeof fills.$inferInsert)[]> {
  const exOrderIds = [...new Set(list.map((f) => f.orderId).filter(Boolean))];
  const clOrderIds = [
    ...new Set(
      list.map((f) => f.clientOrderId).filter((v): v is string => !!v),
    ),
  ];
  const conds: SQL[] = [];
  if (exOrderIds.length)
    conds.push(inArray(orders.exchangeOrderId, exOrderIds));
  if (clOrderIds.length) conds.push(inArray(orders.clientOrderId, clOrderIds));

  // Don't return early even when nothing matches: that batch is all
  // other-client fills and still has to be stored as external
  const localOrders = conds.length
    ? await db.query.orders.findMany({
        where: and(
          eq(orders.exchangeAccountId, account.id),
          eq(orders.marketType, 'perp'),
          conds.length === 1 ? conds[0] : or(...conds),
        ),
        columns: {
          id: true,
          exchangeOrderId: true,
          clientOrderId: true,
          simulated: true,
          reduceOnly: true,
          execKind: true,
          marginMode: true,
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
      // Other-client fills can't attach to a local order row (that's why
      // order_id is nullable)
      orderId: local?.id ?? null,
      source: local ? ('hoko' as const) : ('external' as const),
      // The reduce-only flag is frozen from the order row. For other-client
      // fills it's unknown and stays null — except in hedge mode, where the
      // exchange's own open/close statement decides (see
      // externalFillReduceOnly); don't guess false
      reduceOnly: local
        ? local.reduceOnly
        : externalFillReduceOnly(account.perpPositionMode, f.effect),
      // Margin mode is likewise frozen from the order row (#586, the fourth
      // segment of the lot ledger's projection key); null for other-client
      // fills, re-queried by resolveExternalFillMarginModes on OKX when both
      // modes coexist on the same contract
      marginMode: local ? local.marginMode : null,
      userId: account.userId,
      exchangeAccountId: account.id,
      exchange: account.exchange,
      marketType: 'perp' as const,
      symbol: f.ref.symbol,
      side: f.side,
      // Environment comes from the order row's frozen column, not the
      // account's current value (rebinding flips it); other-client fills have
      // no order row to freeze from, so they can only take the account's
      // current value — the one basis difference from Hoko orders, and
      // unavoidable (that order was never in our hands)
      simulated: local ? local.simulated : account.simulated,
      exchangeFillId: f.fillId,
      exchangeOrderId: f.orderId,
      price: f.price,
      quantity: f.quantity,
      fee: f.fee,
      feeCurrency: f.feeCurrency,
      liquidity: f.liquidity,
      /**
       * Fill nature: **what the fill row itself says wins, with the order row
       * as fallback**.
       * OKX has `subType` on the fill itself (liquidation/ADL/delivery at a
       * glance); Bitget fill rows lack this dimension — the nature lives on the
       * order's `delegateType`/`execType` — so it's filled in from the matched
       * order row's `exec_kind`. If neither has it, leave it empty — "don't
       * know" must never be written as `normal` (that would have the panel
       * tell a liquidation "you closed this yourself").
       */
      execKind: f.kind ?? local?.execKind ?? null,
      positionEffect: f.effect ?? null,
      exchangeRealizedPnl: f.realizedPnl ?? null,
      exchangeRealizedPnlCcy: f.realizedPnlCurrency ?? null,
      // Index price at fill time: the basis for converting coin-margined
      // option PnL to USD (#774)
      indexPrice: f.indexPrice ?? null,
      // Cursor precision contract: f.ts is the exchange's millisecond
      // timestamp, stored as a whole-ms value — fills.ts is the keyset
      // pagination sort key; if the value carried microseconds (e.g. written
      // via now()), the ms-precision cursor would drop rows at same-ms
      // boundaries (see the encodeCursor comment)
      ts: new Date(f.ts),
    };
  });
}

/**
 * In-flight plan orders → snapshot rows (only those placed through this
 * platform; see the ownership basis in the file header).
 *
 * It also does one reconciliation: orders stuck at `ack_unknown` in the
 * ledger (placement timed out; locally unknown whether placed), since they
 * appear in the exchange's in-flight list, are wrapped up as placed (and the
 * ownership check's second key, planOrderId, is backfilled). It's the same
 * thing reconcileOrders does for regular orders — "outcome unknown" is an
 * intermediate state that later reconciliation must resolve.
 *
 * **When the claim ledger can't be read, returns undefined = leave the plan
 * order snapshot alone this round** (exactly the same basis as
 * `planOrders.ok=false`). It must not degrade to "empty ledger + everything
 * is other-client": that gives the caller an empty array that wipes last
 * round's snapshot entirely — one DB blip and the user's conditional orders
 * tab goes from "5 orders" to "none at all", while all of them sit perfectly
 * fine on the exchange.
 * Likewise exceptions must not bubble up: failing to read plan orders
 * shouldn't scrap the same round's position snapshot rebuild with it.
 */
/**
 * "Plan orders that just vanished from the in-flight list this round" = last
 * round's snapshot mirror − this round's full in-flight set (the strong
 * convergence term of claiming's third key; see claim-orders'
 * `spentPlanOrderIds`).
 *
 * It reads `perp_plan_orders` — **the same table `seedPlanSnapshot` seeds
 * when an order ack lands as placed** (the fix for #226). Both sides must be
 * the same table: a Bitget plan order never seen by any sync round from
 * placement to trigger can only enter this difference via that seeded row;
 * otherwise intent matching falls back to the loose criteria, hits a
 * historical placed row with the same parameters, isn't unique, isn't
 * claimed — the position stays open and platform legs stay pending forever.
 * `tests/perp-plan-seed-spent.test.ts` guards this seam with a real DB.
 */
export async function spentPlanOrderIdsFor(
  exchangeAccountId: string,
  livePlanOrderIds: ReadonlySet<string>,
): Promise<Set<string>> {
  const prev = await db
    .select({ planOrderId: perpPlanOrders.planOrderId })
    .from(perpPlanOrders)
    .where(eq(perpPlanOrders.exchangeAccountId, exchangeAccountId));
  return new Set(
    prev
      .map((r) => r.planOrderId)
      .filter((id): id is string => Boolean(id) && !livePlanOrderIds.has(id)),
  );
}

async function buildPlanRows(
  account: AccountRow,
  list: Awaited<ReturnType<PrivateTradingClient['getOpenConditionalOrders']>>,
): Promise<(typeof perpPlanOrders.$inferInsert)[] | undefined> {
  if (list.length === 0) return [];
  let ledger: Awaited<ReturnType<typeof resolvePlanLedger>>;
  try {
    ledger = await resolvePlanLedger(account, list);
  } catch (e) {
    console.warn(
      `[perp-sync] plan ledger unavailable account=${account.id}: ${errMsg(e)}`,
    );
    return undefined;
  }
  // Claim check: an order is ours only if the ledger has it (any of the three
  // keys hits — clientOrderId / exchange-side planOrderId / order intent
  // snapshot; Bitget trigger orders don't read back clientOid and timed-out
  // rows have no planOrderId; see resolvePlanLedger).
  // Unclaimed ones are orders the user placed themselves in the exchange app,
  // which per the product basis don't enter the local snapshot.
  const claimed = list.flatMap((o) => {
    const entry = ledger.claim(o);
    return entry ? [{ o, entry }] : [];
  });
  // Wrap up ack_unknown: planOrderId is taken from **this order's id in the
  // exchange's in-flight list** (that ledger column is necessarily empty now —
  // it's stuck at ack_unknown precisely because no ack arrived). Deduped by
  // clientOrderId: one ledger row never matches two in-flight orders, and if
  // it somehow did it's wrapped up only once
  const acked = new Map<
    string,
    { clientOrderId: string; planOrderId: string }
  >();
  for (const { o, entry } of claimed) {
    if (!entry.ackUnknown || !o.conditionalOrderId) continue;
    if (!acked.has(entry.clientOrderId)) {
      acked.set(entry.clientOrderId, {
        clientOrderId: entry.clientOrderId,
        planOrderId: o.conditionalOrderId,
      });
    }
  }
  await confirmPlanOrderAcked([...acked.values()]);
  return claimed.map(({ o, entry }) => ({
    userId: account.userId,
    exchangeAccountId: account.id,
    exchange: account.exchange,
    symbol: o.ref.symbol,
    planOrderId: o.conditionalOrderId,
    // When the exchange doesn't read back clientOid, fall back to the ledger's
    // idempotency key: this snapshot column aligns with the ledger, and
    // writing an empty string would lose that alignment at the sync step
    clientOrderId: o.clientOrderId || entry.clientOrderId,
    simulated: account.simulated,
    data: toPerpPlanOrder(account.exchange, o, entry),
    // Cursor precision contract same as fills.ts: createdTs is the exchange's
    // millisecond timestamp, stored as a whole-ms value
    exchangeCreatedAt: o.createdTs ? new Date(o.createdTs) : null,
  }));
}

/** Pairing key of positions and protection legs: contract + position side */
function positionKey(symbol: string, side: 'long' | 'short'): string {
  return `${symbol}|${side}`;
}

/**
 * Protection legs read back from the exchange → paired by position.
 *
 * The return value has **one entry for every position**, with three states
 * mapping one-to-one to perp_positions.tpsl:
 * - `[...]` this position has these legs;
 * - `[]`    read succeeded and no leg matched = definitely no protection;
 * - `null`  **can't be paired** (the two ambiguities below), stored as
 *   unknown.
 *
 * Two ambiguities, both of which must store null rather than guess:
 *
 * 1. **In net mode the exchange returns no posSide**. Then the contract can
 *    only have one position, and assigning to it is safe — unless this local
 *    batch has several rows for the symbol on that side (cross + isolated can
 *    coexist; see the marginMode dimension in perp_positions' unique index),
 *    in which case there's really no telling which position the leg is on.
 *    Guessing wrong draws the isolated one's stop-loss onto the cross
 *    position, and the user believes the cross position is protected.
 * 2. **Several rows for the same symbol and side**, as above.
 *
 * Conversely, "read succeeded but this position matched no leg" must be `[]`,
 * not null — that's the whole point of this change: let users see "this
 * position has no protection".
 */
export function matchPositionTpsl(
  positions: Position[],
  groups: PositionTpsl[],
): Map<string, PositionTpslLeg[] | null> {
  // How many rows share the position key: >1 is ambiguous (cross/isolated
  // coexisting)
  const counts = new Map<string, number>();
  for (const p of positions) {
    const k = positionKey(p.ref.symbol, p.side);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  // How many local positions this symbol has (the pairing basis when net
  // mode gives no side)
  const bySymbol = new Map<string, Position[]>();
  for (const p of positions) {
    const list = bySymbol.get(p.ref.symbol);
    if (list) list.push(p);
    else bySymbol.set(p.ref.symbol, [p]);
  }

  const out = new Map<string, PositionTpslLeg[] | null>();
  for (const p of positions) {
    out.set(
      positionKey(p.ref.symbol, p.side),
      counts.get(positionKey(p.ref.symbol, p.side)) === 1 ? [] : null,
    );
  }

  for (const g of groups) {
    let key: string | undefined;
    if (g.positionSide) {
      key = positionKey(g.symbol, g.positionSide);
    } else {
      // No side: only claim when the symbol has exactly one position
      const candidates = bySymbol.get(g.symbol) ?? [];
      if (candidates.length === 1) {
        const only = candidates[0] as Position;
        key = positionKey(only.ref.symbol, only.side);
      } else {
        // Ownership can't be determined: mark all these candidate positions
        // unknown, rather than dropping this batch of legs as if unseen
        for (const c of candidates)
          out.set(positionKey(c.ref.symbol, c.side), null);
        continue;
      }
    }
    const existing = out.get(key);
    // Leg present, position gone (just closed): don't conjure a position row
    if (existing === undefined) continue;
    if (existing === null) continue; // Already ruled ambiguous; don't pile on
    existing.push(...g.legs);
  }
  return out;
}

/**
 * Among open orders, **exchange-issued protection leg close orders not yet
 * fully filled** → grouped by the position they close (#421; display basis
 * in schemas' triggeredTpslOrder).
 *
 * The criteria all come from exchange labels, with no price matching:
 * - `kind === 'trigger'` and the leg is named (`triggerLeg`) — by the
 *   exchange itself (Bitget `delegateType`), or for OKX by the leg resting
 *   under the child's `algoId` (`withAlgoTriggerLegs`, done by the caller).
 *   Plain limit close orders the user placed by hand in the app are
 *   `delegateType=normal` / have no algoId and naturally drop out here;
 * - Reduce-only: a protection leg's execution order is always a close order;
 * - No local row for this order: ones already claimed as child orders
 *   (claimed after a partial fill) are already visible in open orders, so
 *   they aren't reported again on the position row.
 *
 * Close side is opposite to position side: a sell closes a long. Key same as
 * positionKey.
 */
export function triggeredTpslByPosition(
  open: readonly Order[],
  localExIds: ReadonlySet<string>,
): Map<string, TriggeredTpslOrder[]> {
  const out = new Map<string, TriggeredTpslOrder[]>();
  for (const o of open) {
    if (o.kind !== 'trigger' || !o.triggerLeg || !o.reduceOnly) continue;
    if (o.status !== 'open' && o.status !== 'partiallyFilled') continue;
    if (localExIds.has(o.orderId)) continue;
    const key = positionKey(o.ref.symbol, o.side === 'sell' ? 'long' : 'short');
    const list = out.get(key) ?? [];
    list.push({
      leg: o.triggerLeg === 'tp' ? 'takeProfit' : 'stopLoss',
      orderId: o.orderId,
      ...(o.price ? { price: o.price } : {}),
      quantity: o.quantity,
      filledQuantity: o.filledQuantity,
      ...(o.createdTs ? { createdTs: o.createdTs } : {}),
    });
    out.set(key, list);
  }
  return out;
}

/**
 * Which open orders already have local rows (by exchange order id). Queries
 * only the few that might show up in the section
 */
async function localExchangeOrderIds(
  accountId: string,
  open: readonly Order[],
): Promise<Set<string>> {
  const ids = open
    .filter((o) => o.kind === 'trigger' && o.triggerLeg && o.reduceOnly)
    .map((o) => o.orderId);
  if (!ids.length) return new Set();
  const rows = await db
    .select({ id: orders.exchangeOrderId })
    .from(orders)
    .where(
      and(
        eq(orders.exchangeAccountId, accountId),
        inArray(orders.exchangeOrderId, ids),
      ),
    );
  return new Set(rows.flatMap((r) => (r.id ? [r.id] : [])));
}

// ---------- Local reads (data source for panel endpoints) ----------

/**
 * Cross-account panel meta info (basis in activity-meta.accountsMeta; fixed
 * to the perp pipeline here)
 */
function accountsMeta(accounts: AccountRow[]) {
  return accountsMetaOf(accounts, 'perp');
}

/**
 * When data is stale (or never synced), backfill a sync in the background;
 * the read request itself doesn't wait for it.
 * Judged per syncable account — accounts' sync times are independent.
 *
 * Every trigger goes through the process-level concurrency gate (#835,
 * lib/sync-trigger-gate.ts; one full-round quota shared with options): when
 * full, this trigger is skipped, not queued; the next read triggers again.
 */
function syncIfStale(userId: string, accounts: AccountRow[]): void {
  const targets = accounts.filter((a) => isSyncable(a.exchange));
  const warn = (e: unknown) =>
    console.warn(`[perp-sync] background sync failed: ${errMsg(e)}`);
  if (targets.length === 0) {
    // Fire once even when there's no syncable account: in non-production
    // resolveOptionAccount auto-provisions a dev custodial account, and the
    // next read has data
    if (accounts.length === 0) {
      admitReadTriggeredSync('perp', () =>
        syncPerpActivity(userId, 'okx'),
      )?.catch(warn);
    }
    return;
  }
  for (const account of targets) {
    const last = account.perpsSyncedAt?.getTime();
    if (last && Date.now() - last < STALE_AFTER_MS) continue;
    // Triggers during in-flight / throttle periods don't enter the gate
    // (pre-check in sync-trigger-gate's readTriggerWouldStart)
    admitStaleReadSync('perp', account.id, readThrottle, () =>
      syncPerpActivity(userId, account.exchange, {
        accountId: account.id,
      }),
    )?.catch(warn);
  }
}

/**
 * If the position snapshot is stale, run one fast lane round and return
 * "account → the time this round refreshed to" (the read endpoint reports
 * syncedAt as the refreshed value accordingly, not the time on the old
 * account row from when the read request came in). Judged by
 * `perps_positions_synced_at`; when absent (accounts from before the column
 * shipped) it falls back to the full-round time.
 */
async function syncPositionsIfStale(
  userId: string,
  accounts: AccountRow[],
): Promise<Map<string, number>> {
  const fresh = new Map<string, number>();
  const targets = accounts.filter((a) => {
    if (!isSyncable(a.exchange)) return false;
    const last = (a.perpsPositionsSyncedAt ?? a.perpsSyncedAt)?.getTime();
    return !(last && Date.now() - last < POSITIONS_STALE_AFTER_MS);
  });
  await Promise.all(
    targets.map(async (a) => {
      /**
       * Passes the fast lane's own small gate (#835). When full, **return
       * immediately**: the read request is awaiting here, and queueing for a
       * slot would stall the panel; fresh isn't recorded, so the read endpoint
       * naturally falls back to the old snapshot's syncedAt and the next beat
       * 3s later retries.
       *
       * Unlike the full-round side, there's no in-flight check first here: a
       * non-force read riding the in-flight call gets a freshly refreshed
       * syncedAt, which is useful for this read; a call takes only a few
       * hundred ms, so the slot used by riding along is returned quickly. The
       * private WS force path doesn't come through here and isn't bound by
       * this gate.
       */
      const admitted = admitPositionsFastLane(() =>
        syncPerpPositions(userId, a.exchange, { accountId: a.id }),
      );
      if (!admitted) return;
      const r = await admitted.catch(
        (e): PerpSyncOutcome => ({ error: errMsg(e) }),
      );
      if (r.syncedAt !== undefined) fresh.set(a.id, r.syncedAt);
    }),
  );
  return fresh;
}

/**
 * Waits for `p` at most `ms`; on timeout it isn't canceled (keeps running in
 * the background and writes to the DB), the read request just stops waiting.
 * Returns whether `p` settled in time (segment timing distinguishes "waited
 * it out" from "timed out and let through").
 */
async function softWait(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    p.then(
      () => true,
      () => true,
    ),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    }),
  ]);
  if (timer) clearTimeout(timer);
  return settled;
}

/**
 * "更新于" (Updated at) for the positions endpoint: taken from the
 * **position snapshot** time, not the full reconciliation's. Same basis as
 * activity-meta.accountsMeta (given only when all syncable accounts have a
 * value, taking the earliest); accounts refreshed this round use the
 * refreshed time.
 */
function positionsSyncedAt(
  accounts: AccountRow[],
  fresh: Map<string, number>,
): number | undefined {
  const targets = accounts.filter((a) => isSyncable(a.exchange));
  if (targets.length === 0) return undefined;
  const ats = targets.map(
    (a) =>
      fresh.get(a.id) ??
      (a.perpsPositionsSyncedAt ?? a.perpsSyncedAt)?.getTime(),
  );
  if (ats.some((t) => t === undefined)) return undefined;
  return Math.min(...(ats as number[]));
}

/**
 * Platform legs **on duty** on a position (#440: pending legs whose source
 * order hasn't filled / plan order hasn't triggered are excluded; see
 * platformLegProtectsNow). One-click cancel, the position management page
 * and the panel all read this one.
 */
export async function platformTpslByPosition(
  userId: string,
  accountIds: string[],
): Promise<Map<string, NonNullable<PerpPanelPosition['platformTpsl']>>> {
  return (await platformTpslLegsByPosition(userId, accountIds)).protecting;
}

type PlatformTpslItem = NonNullable<PerpPanelPosition['platformTpsl']>[number];
type PlatformTpslAwaitingItem = NonNullable<
  PerpPanelPosition['platformTpslAwaiting']
>[number];
type PlatformBackstopItem = NonNullable<
  PerpPanelPosition['platformBackstops']
>[number];

/**
 * Whether a platform leg counts as **protecting the position** right now
 * (#440; pure function, exported for unit tests).
 *
 * There are two kinds of pending legs, neither protecting the current
 * position:
 * - Attached legs waiting for the source order to fill — they protect "the
 *   slice that order will fill in the future"; with zero fill on the source
 *   order they're 0 for the current position;
 * - Plan order legs waiting for the trigger (no source order bound).
 * The only exception is when **the source order already has fills** and
 * engine just hasn't activated yet (polling every 3s): that slice is already
 * in the position, so it counts as on duty, lest the panel report "未设止盈止损"
 * (No TP/SL set) in the few seconds right after the fill.
 *
 * Prod instance: 3 resting limit orders each carrying 2 SL tiers were drawn
 * as 6 tiers of protection on a position **with no stop-loss at all**;
 * "一键撤销保护" (one-click cancel protection), cancelling from the same
 * list, would also cancel those 6 — and once those 3 orders filled, the
 * position would be naked.
 */
export function platformLegProtectsNow(leg: {
  status: string;
  /**
   * The source order's filled size when a source order is bound; source
   * order row unreadable = undefined
   */
  sourceFilled: number | undefined;
  hasSource: boolean;
}): boolean {
  if (leg.status !== 'pending') return true;
  return leg.hasSource && (leg.sourceFilled ?? 0) > 0;
}

/**
 * Platform-side protection legs (engine conditional orders) grouped by
 * position, split into **on duty** and **awaiting duty** (#440; criteria in
 * platformLegProtectsNow). Exchange read-backs never see them; relying only
 * on the snapshot's tpsl, position rows carrying a trailing stop / staged
 * template would still show "未设止盈止损" (No TP/SL set) (a false alarm that
 * induces stacking, exactly the shape plan §6 acceptance guards against).
 * The local conditional orders table is the authoritative read source,
 * computed on read and not stored in the snapshot. Not mixed into the tpsl
 * array: legs there carry the exchange algo orderId by contract
 * (cancel/amend routes by it), which platform legs don't have. A trailing
 * leg's triggerPrice is the **activation price**; rows carry a trailing flag
 * so the display layer labels it faithfully.
 *
 * **Every "does this position have protection" decision may read only
 * `protecting`** (panel captions, lists, one-click cancel, allocated ratios
 * of custom rules); `awaiting` is only for showing as a separate group in
 * lists.
 *
 * Keys come in two layers (audit P-L2, 2026-09-02), generated by
 * platformTpslKey:
 * - three segments `${accountId}:${symbol}:${positionSide}`: **all** legs on
 *   that position side. Callers that don't know the margin mode (the
 *   position management page portfolio-positions) still read by it, as
 *   before;
 * - four segments `…:${marginMode}`: only legs whose spec.marginMode matches,
 *   **plus** legacy legs without marginMode (old specs don't know which mode
 *   they protect, so both rows must show them). OKX allows cross + isolated
 *   on the same contract and side; reading both rows by the three-segment key
 *   would draw each other's legs on their own row — the user sees "已有止损"
 *   (Has stop-loss) on the isolated row and doesn't attach, while that stop
 *   only reduces the cross position. Callers that know marginMode
 *   (listLocalPerpPositions) take the four-segment key.
 *   Four-segment keys for both modes are **built whenever the three-segment
 *   key has legs**: an isolated row with no legs of its own still needs to get
 *   the legacy legs, rather than falling back to the three-segment key because
 *   its key doesn't exist and pulling in the cross legs too.
 */
export async function platformTpslLegsByPosition(
  userId: string,
  accountIds: string[],
): Promise<{
  protecting: Map<string, PlatformTpslItem[]>;
  awaiting: Map<string, PlatformTpslAwaitingItem[]>;
  /** On-duty breakeven backstops (#1488), same keys */
  backstops: Map<string, PlatformBackstopItem[]>;
}> {
  const protecting = new Map<string, PlatformTpslItem[]>();
  const awaiting = new Map<string, PlatformTpslAwaitingItem[]>();
  const backstops = new Map<string, PlatformBackstopItem[]>();
  if (accountIds.length === 0) return { protecting, awaiting, backstops };
  const legRows = await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.userId, userId),
      inArray(conditionalOrders.exchangeAccountId, accountIds),
      eq(conditionalOrders.marketType, 'perp'),
      inArray(conditionalOrders.kind, ['tp', 'sl']),
      inArray(conditionalOrders.status, LIVE_LEG_STATUSES),
    ),
    columns: {
      id: true,
      exchangeAccountId: true,
      symbol: true,
      kind: true,
      status: true,
      sourceOrderId: true,
      planRequestId: true,
      spec: true,
      state: true,
    },
  });
  // For pending legs, see what they're waiting for: whether the source order
  // filled, which plan order it is
  const pending = legRows.filter((l) => l.status === 'pending');
  const sourceIds = [
    ...new Set(
      pending.flatMap((l) => (l.sourceOrderId ? [l.sourceOrderId] : [])),
    ),
  ];
  const planIds = [
    ...new Set(
      pending.flatMap((l) =>
        !l.sourceOrderId && l.planRequestId ? [l.planRequestId] : [],
      ),
    ),
  ];
  const [sources, plans] = await Promise.all([
    sourceIds.length
      ? db.query.orders.findMany({
          where: inArray(orders.id, sourceIds),
          columns: {
            id: true,
            side: true,
            type: true,
            price: true,
            quantity: true,
            filledQuantity: true,
          },
        })
      : [],
    planIds.length
      ? db.query.perpPlanOrderRequests.findMany({
          where: inArray(perpPlanOrderRequests.id, planIds),
          columns: { id: true, request: true },
        })
      : [],
  ]);
  const sourceOf = new Map(sources.map((o) => [o.id, o]));
  const planOf = new Map(plans.map((p) => [p.id, p]));

  // Group by the three-segment key first (each carrying marginMode), then
  // derive four-segment keys
  const protectingBy = new Map<string, ModeEntry<PlatformTpslItem>[]>();
  const awaitingBy = new Map<string, ModeEntry<PlatformTpslAwaitingItem>[]>();
  const backstopsBy = new Map<string, ModeEntry<PlatformBackstopItem>[]>();
  for (const legRow of legRows) {
    const spec = legRow.spec as
      | (TriggerLineSpec & {
          positionSide?: 'long' | 'short';
          marginMode?: 'cross' | 'isolated';
        })
      | null;
    if (!spec) continue;
    const state = legRow.state as TriggerLineState | null;
    /**
     * Breakeven backstop (#1488): its own list, never `platformTpsl` — the
     * editor seeds user legs from that list, and a dormant backstop protects
     * nothing yet. Awaiting-duty ones (unfilled source order) aren't listed
     * at all: their user legs are in `platformTpslAwaiting` already.
     */
    if (isBreakevenBackstop(spec)) {
      const src = legRow.sourceOrderId
        ? sourceOf.get(legRow.sourceOrderId)
        : undefined;
      if (
        platformLegProtectsNow({
          status: legRow.status,
          hasSource: !!legRow.sourceOrderId,
          sourceFilled: src ? Number(src.filledQuantity) : undefined,
        })
      ) {
        const effective = legEffectiveTriggerPrice(spec, state);
        const key = platformTpslKey(
          legRow.exchangeAccountId,
          legRow.symbol,
          spec.positionSide ?? 'long',
        );
        const list = backstopsBy.get(key) ?? [];
        list.push({
          item: {
            conditionalId: legRow.id,
            ...(effective ? { effectiveTriggerPrice: effective } : {}),
          },
          ...(spec.marginMode ? { marginMode: spec.marginMode } : {}),
        });
        backstopsBy.set(key, list);
      }
      continue;
    }
    // Trailing: the activation price (stored only under trailing since
    // #1487); fixed: the user's trigger price
    const triggerPrice = spec.trailing
      ? legActivationPrice(spec)
      : spec.trigger?.price;
    if (!triggerPrice) continue;
    /**
     * Effective line lifted by the breakeven ratchet (audit W-L2): for fixed
     * legs, emitted only when different from the original trigger price (the
     * panel labels it "保本线" (break-even floor)); for trailing legs, emitted
     * whenever present — before activation this line is all engine guards,
     * and reporting only the activation price would hide the one stop-loss.
     * Read through the shared readers (#1487): the fixed leg's line combined
     * with the floor, the trailing leg's floor.
     */
    const effective = spec.trailing
      ? legBreakevenFloor(state)
      : legEffectiveTriggerPrice(spec, state);
    const effectiveOut =
      effective && (spec.trailing || effective !== triggerPrice)
        ? { effectiveTriggerPrice: effective }
        : {};
    const key = platformTpslKey(
      legRow.exchangeAccountId,
      legRow.symbol,
      spec.positionSide ?? 'long',
    );
    /**
     * #1511: the fixed SL's breakeven floor on its own (read-only), so the
     * panel can tell "floor in effect, your stop is triggerPrice" from a
     * legacy row whose effective line was a user amend
     */
    const floor =
      legRow.kind === 'sl' && !spec.trailing
        ? legBreakevenFloor(state)
        : undefined;
    const item: PlatformTpslItem = {
      leg: legRow.kind === 'tp' ? 'takeProfit' : 'stopLoss',
      triggerPrice,
      ...(spec.trailing ? { trailing: true } : {}),
      ...effectiveOut,
      ...(floor !== undefined && Number(floor) > 0
        ? { breakevenFloorPrice: floor }
        : {}),
      conditionalId: legRow.id,
    };
    const mode = spec.marginMode ? { marginMode: spec.marginMode } : {};
    const src = legRow.sourceOrderId
      ? sourceOf.get(legRow.sourceOrderId)
      : undefined;
    if (
      platformLegProtectsNow({
        status: legRow.status,
        hasSource: !!legRow.sourceOrderId,
        sourceFilled: src ? Number(src.filledQuantity) : undefined,
      })
    ) {
      const list = protectingBy.get(key) ?? [];
      list.push({ item, ...mode });
      protectingBy.set(key, list);
      continue;
    }
    const list = awaitingBy.get(key) ?? [];
    list.push({
      item: {
        ...item,
        awaiting: awaitingSourceOf(
          src,
          legRow.planRequestId ? planOf.get(legRow.planRequestId) : undefined,
        ),
      },
      ...mode,
    });
    awaitingBy.set(key, list);
  }
  fanOutByMarginMode(protectingBy, protecting);
  fanOutByMarginMode(awaitingBy, awaiting);
  fanOutByMarginMode(backstopsBy, backstops);
  return { protecting, awaiting, backstops };
}

type ModeEntry<T> = { item: T; marginMode?: 'cross' | 'isolated' };

/**
 * Derives three-segment + two four-segment keys from the three-segment
 * grouping (basis in the platformTpslLegsByPosition comment)
 */
function fanOutByMarginMode<T>(
  by: Map<string, ModeEntry<T>[]>,
  out: Map<string, T[]>,
): void {
  for (const [key, entries] of by) {
    out.set(
      key,
      entries.map((e) => e.item),
    );
    for (const m of ['cross', 'isolated'] as const) {
      out.set(
        `${key}:${m}`,
        entries
          .filter((e) => e.marginMode === undefined || e.marginMode === m)
          .map((e) => e.item),
      );
    }
  }
}

/**
 * What a leg awaiting duty is waiting for. With a source order, report it
 * (execution orders claimed back after a plan order triggers also take this
 * branch); without one, the plan order hasn't triggered yet, so report the
 * order intent from the ledger. If neither can be read, report an empty plan
 * summary — better to be unable to say which order it waits for than to move
 * it back to "on duty".
 */
function awaitingSourceOf(
  src:
    | {
        side: 'buy' | 'sell';
        type: 'market' | 'limit';
        price: string | null;
        quantity: string;
      }
    | undefined,
  plan: { request: unknown } | undefined,
): PlatformTpslAwaitingItem['awaiting'] {
  if (src) {
    return {
      kind: 'order',
      side: src.side,
      ...(src.type === 'limit' && src.price ? { price: src.price } : {}),
      quantity: src.quantity,
    };
  }
  const req = (plan?.request ?? {}) as {
    side?: 'buy' | 'sell';
    triggerPrice?: string;
    triggerDirection?: 'risesTo' | 'fallsTo';
    quantity?: string;
  };
  return {
    kind: 'plan',
    ...(req.side ? { side: req.side } : {}),
    ...(req.triggerPrice ? { triggerPrice: req.triggerPrice } : {}),
    ...(req.triggerDirection ? { triggerDirection: req.triggerDirection } : {}),
    ...(req.quantity ? { quantity: req.quantity } : {}),
  };
}

/**
 * Key for platformTpslByPosition. With marginMode, the four-segment key (only
 * legs of that mode plus unmarked ones); without, the three-segment key (all
 * legs on that position side) — see the function comment for the trade-off
 * between the two layers.
 */
export function platformTpslKey(
  accountId: string,
  symbol: string,
  positionSide: 'long' | 'short',
  marginMode?: 'cross' | 'isolated',
): string {
  const base = `${accountId}:${symbol}:${positionSide}`;
  return marginMode ? `${base}:${marginMode}` : base;
}

/**
 * TP/SL classification of plan order protection legs (audit M1; reference
 * price basis in 4c review #1).
 *
 * A plan order itself has no "this is a TP or an SL" field — only a trigger
 * price. Classification can only go by which side of the reference price the
 * trigger falls: for longs above is TP and below is SL; shorts the reverse.
 *
 * The reference is the **mark price**, not the average entry price. This
 * isn't a matter of taste: the breakeven ratchet (or a manual move up) pushes
 * a long's SL **above** the entry price, and judged by entry price it would
 * become a "TP" — while it triggers in exactly the opposite direction. The
 * exchange judges trigger direction by the current price too; aligning with
 * it avoids "the panel calls it TP, yet it closes on the way down". When mark
 * price is unavailable fall back to average entry (better than nothing); if
 * neither is available always record stopLoss — mislabeling a TP as an SL
 * costs the user at most a second look, the reverse makes them think
 * there's protection below.
 *
 * ⚠️ This label is **the amend dialog's classification source**
 * (PerpLegAmendTarget's comment says "照抄清单行" (copied from the list
 * row)): the dialog doesn't judge again, so changing it here changes the
 * label written on the dialog.
 */
export function planLegsFor(
  legs:
    | {
        planOrderId: string;
        triggerPrice: string;
        positionSide: 'long' | 'short';
      }[]
    | undefined,
  position: Position,
): NonNullable<PerpPanelPosition['planTpsl']> {
  if (!legs?.length) return [];
  const mark = Number(position.markPrice);
  const entry = Number(position.entryPrice);
  const ref =
    Number.isFinite(mark) && mark > 0
      ? mark
      : Number.isFinite(entry) && entry > 0
        ? entry
        : undefined;
  return legs.map((l) => ({
    leg:
      ref !== undefined
        ? Number(l.triggerPrice) > ref === (l.positionSide === 'long')
          ? ('takeProfit' as const)
          : ('stopLoss' as const)
        : ('stopLoss' as const),
    triggerPrice: l.triggerPrice,
    planOrderId: l.planOrderId,
  }));
}

/**
 * Protection legs on the **plan order carrier**, grouped by (account,
 * contract, position side) (audit M1, 2026-09-02).
 *
 * Native attach lands as reduceOnly trigger-type plan orders, which are
 * **not** in the exchange's position-level protection leg list (those are
 * the oco/conditional order types), nor in the platform-side conditional
 * orders table. So after a successful attach the position row still showed
 * "未设止盈止损" (No TP/SL set) — and the user's first reaction to that is to
 * attach again. Same template and version is blocked by the idempotency key,
 * but switching templates or bumping the version gives a brand-new set of
 * idempotency keys and OCO groups, placing a second full set of stops per
 * batch; after the first set triggers and closes the batch the second is
 * still in flight, later cutting other batches or newly opened same-side
 * positions.
 *
 * Criterion: the snapshot row's `reduceOnly === true`. Position side is
 * inferred from the close side (a sell closes a long). The read source is
 * `perp_plan_orders` (the in-flight mirror rebuilt wholesale from the
 * exchange every sync round), so this section naturally shows only orders
 * **really still resting right now**.
 */
export async function planTpslByPosition(
  userId: string,
  accountIds: string[],
): Promise<
  Map<
    string,
    {
      planOrderId: string;
      triggerPrice: string;
      positionSide: 'long' | 'short';
    }[]
  >
> {
  const out = new Map<
    string,
    {
      planOrderId: string;
      triggerPrice: string;
      positionSide: 'long' | 'short';
    }[]
  >();
  if (accountIds.length === 0) return out;
  const rows = await db.query.perpPlanOrders.findMany({
    where: and(
      eq(perpPlanOrders.userId, userId),
      inArray(perpPlanOrders.exchangeAccountId, accountIds),
    ),
    columns: { exchangeAccountId: true, symbol: true, data: true },
  });
  for (const r of rows) {
    const d = r.data;
    if (d.reduceOnly !== true || !d.side) continue;
    const positionSide =
      d.side === 'sell' ? ('long' as const) : ('short' as const);
    const key = `${r.exchangeAccountId}:${r.symbol}:${positionSide}`;
    const list = out.get(key) ?? [];
    list.push({
      planOrderId: d.planOrderId,
      triggerPrice: d.triggerPrice,
      positionSide,
    });
    out.set(key, list);
  }
  return out;
}

/**
 * Protection leg → the local order that placed it (`clientOrderId` equality
 * match).
 *
 * The key's origin is in schemas' `positionTpslLeg.clientOrderId`: when
 * placing on OKX we send the main order's clOrdId as is into attachAlgoOrds,
 * and the exchange echoes it on the protection legs, so "which order carried
 * this stop" has a definite answer. **Written only when it matches**;
 * otherwise always absent — the panel then shows "—" (unknown) rather than
 * "无归属" (Unattributed).
 *
 * Why not store it in the snapshot at sync time: attribution is a
 * relationship between local tables, and order rows persist (unaffected by
 * snapshot rebuilds), so computing once on read goes stale less easily than
 * freezing it into the snapshot; and that snapshot column means "what the
 * exchange says right now", so mixing in platform-side inference would
 * pollute its three states.
 */
async function attributeTpslLegs(
  userId: string,
  rows: { tpsl: PositionTpslLeg[] | null }[],
): Promise<Map<string, string>> {
  const ids = [
    ...new Set(
      rows.flatMap((r) =>
        (r.tpsl ?? [])
          .map((l) => l.clientOrderId)
          .filter((v): v is string => Boolean(v)),
      ),
    ),
  ];
  if (ids.length === 0) return new Map();
  const found = await db.query.orders.findMany({
    where: and(eq(orders.userId, userId), inArray(orders.clientOrderId, ids)),
    columns: { id: true, clientOrderId: true },
  });
  return new Map(found.map((o) => [o.clientOrderId, o.id]));
}

/**
 * Current positions: reads the local perp_positions snapshot across all
 * active accounts.
 *
 * **Not paginated**: positions are naturally bounded (capped by the number
 * of listed contracts on the exchange, in practice single digits to a few
 * dozen), and pagination would only make cross-row totals like "total
 * unrealized PnL" impossible to compute. The output still carries a
 * nextCursor field so the four list endpoints share one shape; here it's
 * always absent.
 */
export async function listLocalPerpPositions(
  userId: string,
): Promise<PerpPositionsResult> {
  const clock = segmentClock();
  const result = await readLocalPerpPositions(userId, clock);
  const total = clock.total();
  if (total > POSITIONS_SLOW_READ_MS) {
    console.warn(
      `[perp-positions] slow read ${total}ms rows=${result.positions.length} ${clock.summary()}`,
    );
  }
  return result;
}

async function readLocalPerpPositions(
  userId: string,
  clock: ReturnType<typeof segmentClock>,
): Promise<PerpPositionsResult> {
  const accounts = await findActiveAccounts(userId);
  clock.lap('accounts');
  const meta = accountsMeta(accounts);
  if (meta.error) return { positions: [], ...meta };
  syncIfStale(userId, accounts);
  // **Soft wait** for the position fast lane: one upstream round trip makes
  // this read fresh (#352); if it doesn't finish within
  // POSITIONS_SOFT_WAIT_MS, return the old snapshot first, and the background
  // round still writes to the DB
  const fresh = new Map<string, number>();
  const settled = await softWait(
    syncPositionsIfStale(userId, accounts).then((m) => {
      for (const [k, v] of m) fresh.set(k, v);
    }),
    POSITIONS_SOFT_WAIT_MS,
  );
  clock.lap('softWait', settled ? 'settled' : 'timeout');
  // Read only **currently active accounts'** snapshots, not everything by
  // userId: unbinding only sets the account status without deleting snapshot
  // rows, and unbound accounts never sync again — reading by userId would
  // leave unbound accounts' positions on the panel forever, and the simulated
  // mapping below, failing to find the account, would fall back to labeling
  // demo trading rows as live. The mirror snapshot's lifecycle must follow the
  // account's active status.
  const rows = await db.query.perpPositions.findMany({
    where: and(
      eq(perpPositions.userId, userId),
      inArray(
        perpPositions.exchangeAccountId,
        accounts.map((a) => a.id),
      ),
    ),
    /**
     * **Must sort explicitly**: this snapshot table is rebuilt per account
     * via delete + insert every sync round (see the transaction above), and
     * without ORDER BY rows come back in heap order — which hole a new row
     * lands in is up to Postgres, so **every sync round the panel's rows
     * change position**; with two accounts each on their own sync cadence,
     * it's especially visible across exchanges.
     *
     * That's not just "visually jarring": users click "平仓/减仓" (Close/
     * Reduce) or "撤销" (Cancel) by row position, and if rows reorder an
     * instant before the click, they hit a different position (measured
     * twice hitting the other exchange's row).
     *
     * The sort key is the four dimensions of the unique index (contract →
     * side → margin mode → account), a **total order** determined only by row
     * identity: it involves no market-driven numbers (notional, unrealized PnL
     * and the like would swap two rows with every tick), so without a refresh
     * nothing moves. Long/short and cross/isolated of the same contract sit
     * next to each other, which also reads well.
     */
    orderBy: (t, { asc }) => [
      asc(t.symbol),
      asc(t.side),
      asc(t.marginMode),
      asc(t.exchangeAccountId),
    ],
  });
  clock.lap('snapshot');
  const bySimulated = new Map(accounts.map((a) => [a.id, a.simulated]));
  const sourceOf = await attributeTpslLegs(userId, rows);
  clock.lap('attribute');
  const [platformLegs, planOf, noteOf] = rows.length
    ? await Promise.all([
        clock.time(
          'platformLegs',
          platformTpslLegsByPosition(
            userId,
            accounts.map((a) => a.id),
          ),
        ),
        clock.time(
          'planLegs',
          planTpslByPosition(
            userId,
            accounts.map((a) => a.id),
          ),
        ),
        // Trade-reason anchor + notes per position (#1981); never fails the
        // list (the Safe variant logs and returns none)
        clock.time(
          'notes',
          openPositionNotesSafe(
            userId,
            'perp',
            accounts.map((a) => a.id),
          ),
        ),
      ])
    : [
        {
          protecting: new Map<
            string,
            NonNullable<PerpPanelPosition['platformTpsl']>
          >(),
          awaiting: new Map<
            string,
            NonNullable<PerpPanelPosition['platformTpslAwaiting']>
          >(),
          backstops: new Map<
            string,
            NonNullable<PerpPanelPosition['platformBackstops']>
          >(),
        },
        new Map<
          string,
          {
            planOrderId: string;
            triggerPrice: string;
            positionSide: 'long' | 'short';
          }[]
        >(),
        new Map<string, OpenPositionNotes>(),
      ];
  clock.lap('legs');
  return {
    positions: rows.map((r) => {
      const p = r.data as Position;
      const key = `${r.exchangeAccountId}:${r.symbol}:${p.side}`;
      // Platform legs by the four-segment key (audit P-L2): cross and
      // isolated coexisting on the same side each get their own legs, old
      // specs without a mode show on both rows; when p.marginMode is absent,
      // fall back to the three-segment key (all legs)
      const legKey = platformTpslKey(
        r.exchangeAccountId,
        r.symbol,
        p.side,
        p.marginMode,
      );
      const platformTpsl = platformLegs.protecting.get(legKey);
      // Legs awaiting duty listed separately (#440): not this position's
      // current protection; the panel groups them separately
      const platformTpslAwaiting = platformLegs.awaiting.get(legKey);
      const platformBackstops = platformLegs.backstops.get(legKey);
      const planTpsl = planLegsFor(planOf.get(key), p);
      return {
        ...p,
        accountId: r.exchangeAccountId,
        simulated: bySimulated.get(r.exchangeAccountId) ?? false,
        // NULL = protection legs weren't read this round. **Must be absent,
        // not []**: by contract [] means "definitely no protection", and the
        // frontend prompts to attach on that basis (see perpPanelPosition.tpsl)
        ...(r.tpsl
          ? {
              tpsl: r.tpsl.map((l) => {
                const src = l.clientOrderId
                  ? sourceOf.get(l.clientOrderId)
                  : undefined;
                return src ? { ...l, sourceOrderId: src } : l;
              }),
            }
          : {}),
        ...(r.triggeredTpsl?.length ? { triggeredTpsl: r.triggeredTpsl } : {}),
        ...(platformTpsl?.length ? { platformTpsl } : {}),
        ...(platformTpslAwaiting?.length ? { platformTpslAwaiting } : {}),
        ...(platformBackstops?.length ? { platformBackstops } : {}),
        ...(planTpsl.length ? { planTpsl } : {}),
        ...positionNoteFieldsFor(
          noteOf,
          r.exchangeAccountId,
          r.symbol,
          p.side,
          p.marginMode,
        ),
      };
    }),
    ...meta,
    // "更新于" (Updated at) reports the position snapshot time (the fast lane
    // runs every few seconds, the full reconciliation every few dozen)
    ...(() => {
      const at = positionsSyncedAt(accounts, fresh);
      return at !== undefined ? { syncedAt: at } : {};
    })(),
  };
}

/**
 * Fill buy/sell markers on candles: reads local fills, filtered by contract
 * and time window.
 *
 * Same table as the fill history tab, sliced differently (here by contract +
 * time window, there by time descending with paging), so the function isn't
 * shared. The chart wants "all fills in this range"; pagination makes no
 * sense here — drawing fewer points means the chart is wrong. A limit caps
 * it so an overly long range can't blow up one response.
 */
export async function listPerpChartFills(
  userId: string,
  exchange: ExchangeId,
  opts: {
    /**
     * Mark only this account's buy/sell points (#829: with several accounts
     * on one exchange, other accounts' fills mixed into the chart would
     * mislead). Absent = all accounts on that exchange; single-account users
     * and old frontend behavior unchanged
     */
    accountId?: string | undefined;
    symbol?: string | undefined;
    sinceTs?: number | undefined;
  } = {},
): Promise<PerpFillsResult> {
  if (!isPerpTradeExchange(exchange)) {
    return { fills: [], error: 'exchange_not_supported' };
  }
  const accounts = await findActiveAccounts(userId);
  const meta = accountsMeta(accounts);
  if (meta.error) return { fills: [], error: meta.error };
  syncIfStale(userId, accounts);

  const now = Date.now();
  const since = Math.max(
    // How early the local table's fills go is set by the exchange's backfill
    // window (Bitget 90 days, OKX deep tier 90 days); buy/sell markers are no
    // longer cut off at a hard-coded 3 days
    fillsFloor(exchange, now),
    opts.sinceTs && opts.sinceTs > 0
      ? opts.sinceTs
      : now - CHART_FILLS_WINDOW_MS,
  );
  const rows = await db
    .select()
    .from(fills)
    .where(
      and(
        eq(fills.userId, userId),
        eq(fills.marketType, 'perp'),
        eq(fills.exchange, exchange),
        // Ownership basis (invariant 1, same as lib/activity.ts): candle
        // buy/sell markers also show only our own orders
        eq(fills.source, 'hoko'),
        gte(fills.ts, new Date(since)),
        ...(opts.symbol ? [eq(fills.symbol, opts.symbol)] : []),
        ...(opts.accountId
          ? [eq(fills.exchangeAccountId, opts.accountId)]
          : []),
      ),
    )
    .orderBy(desc(fills.ts))
    // One past the cap tells "exactly at the cap" from "cut off" (#1252)
    .limit(CHART_FILLS_MAX_ROWS + 1);
  const truncated = rows.length > CHART_FILLS_MAX_ROWS;
  if (truncated) rows.length = CHART_FILLS_MAX_ROWS;
  // Rows in the window answer it; otherwise one existence probe with the
  // same filter and no time bound (the menu's "show / hide fill markers"
  // stays for a contract traded long ago)
  const everFilled =
    rows.length > 0 ||
    (
      await db
        .select({ one: sql<number>`1` })
        .from(fills)
        .where(
          and(
            eq(fills.userId, userId),
            eq(fills.marketType, 'perp'),
            eq(fills.exchange, exchange),
            eq(fills.source, 'hoko'),
            ...(opts.symbol ? [eq(fills.symbol, opts.symbol)] : []),
            ...(opts.accountId
              ? [eq(fills.exchangeAccountId, opts.accountId)]
              : []),
          ),
        )
        .limit(1)
    ).length > 0;

  return {
    // The contract is a bare adapter Fill (the chart needs price, side, time
    // and open / close for its open-long / close-short labels), without a
    // local order id: markers aren't clickable; there's no detail page to
    // jump to
    fills: rows.map((r) => ({
      ref: perpRef(r.exchange, r.symbol),
      fillId: r.exchangeFillId,
      orderId: r.exchangeOrderId ?? '',
      side: r.side,
      price: r.price,
      quantity: r.quantity,
      fee: r.fee,
      feeCurrency: r.feeCurrency,
      liquidity: r.liquidity,
      ts: r.ts.getTime(),
      // Absent for net mode / Deribit (upstream doesn't say): the chart falls
      // back to buy / sell rather than guessing
      ...(r.positionEffect
        ? { effect: r.positionEffect as Fill['effect'] }
        : {}),
    })),
    ...(truncated ? { truncated: true } : {}),
    everFilled,
    ...(meta.simulated !== undefined ? { simulated: meta.simulated } : {}),
  };
}

/**
 * The panel's "同步" (Sync) button: reconciles all of the user's syncable
 * accounts with the exchange at once.
 * The frontend also takes this path after a successful
 * place/cancel/amend/close — otherwise the snapshot would only update after
 * the staleness threshold + panel polling, and a just-filled position would
 * take half a minute to show up.
 */
export async function syncAllPerpActivity(
  userId: string,
): Promise<PerpSyncOutcome> {
  const accounts = await findActiveAccounts(userId);
  const targets = accounts.filter((a) => isSyncable(a.exchange));
  if (targets.length === 0) {
    // The criterion is "no account bound at all", not "no syncable account"
    // (same basis as syncIfStale): only the former is the entry for
    // auto-provisioning dev custodial accounts; the latter is "bound, but only
    // to unsyncable exchanges" — a user who only bound Deribit would walk into
    // the okx branch, non-production would conjure up an OKX custodial account
    // out of nowhere, and production would return a no_exchange_account
    // unrelated to what they actually bound.
    if (accounts.length === 0) {
      return syncPerpActivity(userId, 'okx', { force: true });
    }
    return {
      simulated: accounts.every((a) => a.simulated),
      error: 'exchange_not_supported',
    };
  }
  const results = await Promise.all(
    targets.map((a) =>
      syncPerpActivity(userId, a.exchange, {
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

// ---------- 定时兜底 ---------- (Scheduled fallback)

/**
 * Bulk-wraps up as canceled local perp orders still in flight beyond the
 * exchange query retention window, with one warn per batch. This is a
 * **local wrap-up**, not an exchange fact: orders this old are either long
 * final on the exchange side or never accepted, the query endpoint can no
 * longer find them, and leaving them local only makes the timer spin every
 * round.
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
        eq(orders.marketType, 'perp'),
        inArray(orders.status, [...OPEN_STATUSES]),
        lt(orders.createdAt, cutoff),
      ),
    )
    .returning({ id: orders.id });
  if (closed.length) {
    console.warn(
      `[perp-sync] closed ${closed.length} stale open order(s) beyond ${OPEN_ORDER_MAX_AGE_MS}ms lookup window (local close-out, not an exchange fact)`,
    );
  }
}

let scheduledPassRunning = false;
let schedulerTimer: ReturnType<typeof setInterval> | undefined;
let scheduledPass: Promise<unknown> | undefined;

/**
 * Cross-instance leader lock for the scheduled scan: only one api instance
 * actually scans at a time
 */
const SCHEDULER_LOCK_KEY = 'lock:perp-sync:scheduler';
const SCHEDULER_LOCK_TTL_MS = SCHEDULED_SYNC_INTERVAL_MS * 2;

/**
 * Observation of per-pass duration / account count / skipped beats (#834;
 * basis in scheduler-metrics)
 */
const schedulerMetrics = createSchedulerMetrics({
  scheduler: 'perp',
  tag: '[perp-sync]',
  exchanges: PERP_TRADE_EXCHANGES,
  intervalMs: SCHEDULED_SYNC_INTERVAL_MS,
  concurrency: SCHEDULED_SYNC_CONCURRENCY,
  triggeredSkips: () => {
    const c = triggeredSyncSkipCounts();
    return {
      triggered_sync_skips: c.perp,
      triggered_positions_skips: c.perpPositions,
    };
  },
});

/**
 * One scheduled fallback scan pass: wrap up expired orphan orders → find the
 * accounts to scan → sync concurrently.
 *
 * ## Scan set = in-flight local orders **∪** position snapshots **∪**
 * in-flight plan orders / plan order platform legs
 *
 * It used to take only the first, so accounts "with positions but no resting
 * orders" were **never synced in the background** — exactly the kind that
 * most needs syncing:
 * - engine's liquidation alert reads `liquidationPrice` from the
 *   `perp_positions` snapshot. Once the resting orders are all canceled that
 *   value freezes at the last sync, possibly days old; after the user adds
 *   margin or changes leverage, the alert still measures distance against the
 *   old liquidation price, and every tier it reports is wrong (or fails to
 *   report when it should).
 * - The lot ledger's fill cursor gets stuck likewise: other-client fills and
 *   exchange-triggered closes are only discovered the next time the user
 *   opens the panel, while fills' backfill window is only 3 days — beyond it
 *   they're lost forever.
 *
 * This fix **would be needed even without the position management module**
 * (it fixes the existing liquidation alert).
 *
 * The cost is bounded: the union adds only the "accounts with positions"
 * class, which is naturally bounded (accounts with positions are far fewer
 * than bound accounts overall), rather than "polling all bound accounts" —
 * the latter being the scheme originally rejected.
 *
 * ## Classes three and four: plan orders (plan §6 item 3)
 *
 * An account **with only plan orders resting** — no positions, no in-flight
 * local orders — never used to enter the scan set. Once plan orders carry
 * platform TP/SL this became a gap: the order triggers on the exchange side,
 * and the issued child order must be claimed (`claimExchangeOrders`) back to
 * local so the legs can bind to the source order and activate. With the
 * account outside the scan set, all of this happens only when the user
 * actively opens the panel.
 *
 * Both criteria are **naturally bounded** and retire on their own:
 * - `perp_plan_orders` is the **mirror** of the exchange's in-flight plan
 *   orders, rebuilt wholesale every sync round — once an order is canceled or
 *   triggers, its row is gone next round and the account drops out of the
 *   scan set;
 * - in-flight legs in `conditional_orders` carrying `plan_request_id` cover
 *   the stretch "plan order already triggered, mirror row already gone, but
 *   legs not yet bound to the source order" — exactly the window the mirror
 *   criterion can't answer, and precisely when syncing is most needed.
 *
 * **Deliberately not taken from the ledger's `status='placed'`**: that
 * column still holds after a cancel, with no canceled state to land in (see
 * the dropPlanSnapshot comment); taking it would keep every account that
 * **ever** placed a plan order in the scan set forever — degrading into
 * "polling all bound accounts".
 */
async function runScheduledPass(pass: PassRecorder): Promise<void> {
  await closeStaleOpenOrders();
  const targets = await scheduledSyncTargets();
  pass.targetsDone();

  await runPool(targets, SCHEDULED_SYNC_CONCURRENCY, async (t) => {
    const startedAt = performance.now();
    // Wall clock (same clock as syncedAt): for classifying throttled reports;
    // see classifyAccountSync
    const calledAt = Date.now();
    const r = await syncPerpActivity(t.userId, t.exchange, {
      accountId: t.accountId,
      // Timer = user not present: the first discovery of an auth-type fault
      // must notify the user (#416)
      background: true,
    }).catch((e) => {
      // Getting here means syncPerpActivity itself threw (didn't enter its
      // internal catch); nobody has reported this failure yet, so report as
      // usual
      console.warn(
        `[perp-sync] scheduled sync account=${t.accountId} threw: ${errMsg(e)}`,
      );
      return null;
    });
    pass.record({
      exchange: t.exchange,
      ms: performance.now() - startedAt,
      outcome: classifyAccountSync(r, calledAt),
    });
    // The returned error code restates an already reported fact: sync failures
    // were reported at the internal catch (undecryptable ciphertext has its
    // own console.error), and the rest (account not bound, missing trade
    // permission, unsupported exchange) are account states, not faults.
    // Reporting again would be the third of "one failure, three reports"
    // (Issue #405); keep only stdout
    if (r?.error) {
      warnLocal(
        `[perp-sync] scheduled sync account=${t.accountId} error=${r.error}`,
      );
    }
  });
}

export interface ScheduledSyncTarget {
  userId: string;
  accountId: string;
  /**
   * The column's type covers all exchanges (the table isn't narrowed by
   * product), while the where clause already filters with
   * `inArray(..., PERP_TRADE_EXCHANGES)` — follow the column here and leave
   * it to `syncPerpActivity`'s own guard, without re-enacting it in types.
   */
  exchange: ExchangeId;
}

/**
 * Which accounts to scan this pass (exported for real-DB unit tests — missing
 * one of the four criteria in the union raises no error, it just makes some
 * class of account **never synced in the background**, and that class is
 * often exactly the one that needs syncing most).
 */
export async function scheduledSyncTargets(): Promise<ScheduledSyncTarget[]> {
  const [byOpenOrder, byPosition, byPlanOrder, byPlanLeg] = await Promise.all([
    db
      .selectDistinct({
        userId: orders.userId,
        accountId: orders.exchangeAccountId,
        exchange: orders.exchange,
      })
      .from(orders)
      .where(
        and(
          inArray(orders.exchange, [...PERP_TRADE_EXCHANGES]),
          eq(orders.marketType, 'perp'),
          inArray(orders.status, [...OPEN_STATUSES]),
          gte(orders.createdAt, new Date(Date.now() - OPEN_ORDER_MAX_AGE_MS)),
        ),
      ),
    // Leftover snapshots of unbound accounts don't enter the scan set:
    // credentials are long destroyed, and scanning would just report
    // invalid_key every pass (same basis as engine liquidation alert's
    // `unbound_at is null`)
    db
      .selectDistinct({
        userId: perpPositions.userId,
        accountId: perpPositions.exchangeAccountId,
        exchange: perpPositions.exchange,
      })
      .from(perpPositions)
      .innerJoin(
        exchangeAccounts,
        eq(perpPositions.exchangeAccountId, exchangeAccounts.id),
      )
      .where(
        and(
          inArray(perpPositions.exchange, [...PERP_TRADE_EXCHANGES]),
          eq(exchangeAccounts.status, 'active'),
          isNull(exchangeAccounts.unboundAt),
        ),
      ),
    // Has in-flight plan orders (exchange mirror table, rebuilt every round →
    // once the order is gone the account retires naturally)
    db
      .selectDistinct({
        userId: perpPlanOrders.userId,
        accountId: perpPlanOrders.exchangeAccountId,
        exchange: perpPlanOrders.exchange,
      })
      .from(perpPlanOrders)
      .innerJoin(
        exchangeAccounts,
        eq(perpPlanOrders.exchangeAccountId, exchangeAccounts.id),
      )
      .where(
        and(
          inArray(perpPlanOrders.exchange, [...PERP_TRADE_EXCHANGES]),
          eq(exchangeAccounts.status, 'active'),
          isNull(exchangeAccounts.unboundAt),
        ),
      ),
    // Has in-flight platform legs of plan orders (covers the stretch
    // "triggered, mirror row gone, legs not yet bound to the source order")
    db
      .selectDistinct({
        userId: conditionalOrders.userId,
        accountId: conditionalOrders.exchangeAccountId,
        exchange: conditionalOrders.exchange,
      })
      .from(conditionalOrders)
      .innerJoin(
        exchangeAccounts,
        eq(conditionalOrders.exchangeAccountId, exchangeAccounts.id),
      )
      .where(
        and(
          isNotNull(conditionalOrders.planRequestId),
          inArray(conditionalOrders.status, [...LIVE_LEG_STATUSES]),
          inArray(conditionalOrders.exchange, [...PERP_TRADE_EXCHANGES]),
          eq(exchangeAccounts.status, 'active'),
          isNull(exchangeAccounts.unboundAt),
        ),
      ),
  ]);

  // Dedupe by accountId: an account hit by several criteria (positions and
  // resting orders) should be scanned only once
  return [
    ...new Map(
      [...byOpenOrder, ...byPosition, ...byPlanOrder, ...byPlanLeg].map((t) => [
        t.accountId,
        t,
      ]),
    ).values(),
  ];
}

/**
 * In-process timer of the api (started unconditionally in every process; see
 * index.ts): each pass first grabs the Redis leader lock, so only one
 * instance actually scans at a time. The two protections each cover one side
 * — `scheduledPassRunning` prevents overlap within this process (still
 * effective when Redis degrades), the leader lock prevents duplicates across
 * processes.
 */
export function startPerpActivityScheduler(): void {
  schedulerTimer = setInterval(() => {
    if (scheduledPassRunning) {
      // Skipped-beat count (#834); why warn without degrading is the same as
      // the same branch in option-activity
      schedulerMetrics.noteSkippedTick();
      console.warn(
        '[perp-sync] previous scheduled pass still running, skipping this tick',
      );
      return;
    }
    scheduledPassRunning = true;
    scheduledPass = withLock(
      SCHEDULER_LOCK_KEY,
      SCHEDULER_LOCK_TTL_MS,
      // Report one either way (failures carry pass_failed); the error is
      // rethrown as is to the catch below (#834)
      () => schedulerMetrics.measurePass(runScheduledPass),
    )
      .catch((e) => {
        console.warn(`[perp-sync] scheduled pass failed: ${errMsg(e)}`);
      })
      .finally(() => {
        scheduledPassRunning = false;
        scheduledPass = undefined;
      });
  }, SCHEDULED_SYNC_INTERVAL_MS);
  console.log(
    `[perp-sync] scheduler started interval=${SCHEDULED_SYNC_INTERVAL_MS}ms concurrency=${SCHEDULED_SYNC_CONCURRENCY}`,
  );
}

/**
 * Graceful drain: stop the timer → wait for in-flight syncs to settle.
 * In-flight syncs can't just be dropped — a sync is "reconciliation requests
 * already sent to the exchange + the local write-back after", and killing it
 * midway would leave local orders in a stale state.
 */
export async function stopPerpActivityScheduler(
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
      `[perp-sync] drain timed out, ${inflight.size} sync(s) still in flight`,
    );
  }
}
