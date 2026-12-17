import { schema } from '@hoko/db';
import {
  getAdapter,
  type PerpPositionMode,
  type PrivateTradingClient,
} from '@hoko/exchange-adapters';
import {
  claimedChildPositionSlot,
  claimedChildPositionThread,
  type PositionSlot,
  type PositionThread,
} from '@hoko/notifications';
import type {
  ExecKind,
  MarketType,
  Order,
  PerpTpslLeg,
  PositionTpslLeg,
} from '@hoko/schemas';
import {
  type ClaimCandidate,
  claimChildOrders,
  contributesToPositionSql,
} from '@hoko/tpsl-domain';
import {
  and,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from './db';
import { planOrderHistoryPasses } from './history-window';
import { notifyExchangeTriggerExecuted } from './notify-events';
import { withTimeout } from './option-order';
import { readFrozenTpslLegs } from './perp-order';
import { type PerpPlanIntent, sameDecimal } from './perp-plan';

const {
  exchangeAccounts,
  fills,
  orders,
  perpPlanOrderRequests,
  perpPositions,
  perpTpslAmendments,
  perpTpslLegSightings,
  positionLotCloses,
  positionLots,
} = schema;

/**
 * Claim **child orders placed by the exchange on our behalf** — the core of
 * this change, and the only real gap behind the user feedback "order
 * history / fill history aren't synced".
 *
 * ## What the gap looks like
 * The user attaches TP/SL in Hoko, or places a plan order. On trigger **the
 * exchange itself** generates an execution order to close, and that order:
 * - isn't in our `orders` table (we never sent it);
 * - has an empty `clOrdId`, so its fills match no local order row → marked
 *   `source='external'` (filled elsewhere) by `matchFillsToOrders`;
 * - while fill history shows only `source='hoko'` by default.
 *
 * The three together: **a stop-loss the user set in Hoko took out their
 * position, and nothing shows in-app**. Order history lacks the close order,
 * fill history lacks the fill. The only conclusion the user can draw is "you
 * didn't sync" — and they're right; it was their order all along.
 *
 * ## The claim keys
 * On trigger the exchange backfills the strategy order's client-defined id
 * onto the child order (OKX's `algoClOrdId`; what we send as
 * `attachAlgoClOrdId` at placement / a plan order's `algoClOrdId` is always
 * Hoko's own clientOrderId). **The fills endpoint doesn't return this field**,
 * so an extra order history query (`getOrderHistory`) is needed to get it.
 *
 * Once obtained, look up by two keys:
 * 1. `orders.client_order_id` — TP/SL attached with the main order (OKX's
 *    `attachAlgoClOrdId` is the main order's clOrdId); what's found is the
 *    **opening order**, stored as `parent_order_id`;
 * 2. `perp_plan_order_requests.client_order_id` — standalone plan orders /
 *    re-attached position protection legs, stored as `plan_request_id`, with
 *    the ledger advanced to `triggered`.
 *
 * ## The row shape isn't here
 * The core of "one child order → an `orders` row (`origin='exchange'`,
 * ownership back-pointer, derived clOrdId) + ledger advanced to `triggered` +
 * platform legs bound to the source order" has been extracted to
 * `claimChildOrders` in `@hoko/tpsl-domain`, shared by engine's OKX fast path
 * (`apps/engine` can't import `apps/api`, and writing it twice would
 * inevitably drift on some column). What stays in this file is **the claim
 * keys** — all three keys depend on context only a full sync round can
 * provide, which the core neither has nor should have.
 *
 * ## Attribution definition
 * What gets claimed is **orders triggered by strategies Hoko itself placed**
 * — the "it was our order all along, just executed by the exchange" kind.
 * **Ordinary orders and opening orders** the user placed in the exchange app
 * **are still not backfilled** (see the attribution definition in
 * perp-activity.ts's file header).
 *
 * **2026-09-21 (#347) added one exception**: the **trigger order** that
 * closed a locally visible position is claimed back even if the protection
 * leg that placed it was set by the user in the exchange app. Reason:
 * positions themselves are fully mirrored — without claiming, the in-app
 * position vanishes out of nowhere with not a single order history row
 * explaining where it went, which is literally the user feedback "you didn't
 * sync". Letting through only our own legs isn't possible:
 * `positionTpslLeg.clientOrderId` (the only ownership key) **exists only on
 * OKX**, Bitget never has it (see that field's schema comment). Backfilled
 * rows have an empty `template_id` and don't enter any strategy's review
 * attribution.
 *
 * ## Failure semantics
 * The whole path **never throws**: claiming is a compensating action;
 * failures only warn and retry next round. Letting it take down sync would
 * leave orders and position snapshots stuck stale together (same definition
 * as syncFills / OCO reaping).
 */

/** Single exchange read timeout, same tier as the sync path's other reads */
const READ_TIMEOUT_MS = 8_000;

/**
 * Deep-tier endpoints have tighter rate limits and more pages, so the timeout
 * is one notch looser (same as perp-activity's same-named constant)
 */
const DEEP_READ_TIMEOUT_MS = 30_000;

/**
 * Max candidates claimed per round (claiming is a compensating action and
 * shouldn't turn a sync round into a batch job)
 */
const CLAIM_LIMIT = 200;

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type AccountRow = typeof exchangeAccounts.$inferSelect;

/**
 * Advance the order history cursor.
 *
 * **Written as two explicit branches rather than `{ [key]: value }`**:
 * drizzle's `.set()` takes **property names** (`perpsOrdersCursorAt`), and a
 * column name (`perps_orders_cursor_at`) is treated as an unknown key and
 * **silently dropped** — the SET clause goes empty, the SQL becomes
 * `update … set  where …`, and it only blows up at runtime on a PG syntax
 * error (hit in a smoke test on 2026-09-12). A computed key also lets the
 * error slip past TS. Hardcoded branches stop it at compile time.
 */
async function advanceCursor(
  accountId: string,
  marketType: 'perp' | 'option',
  at: Date,
): Promise<void> {
  await db
    .update(exchangeAccounts)
    .set(
      marketType === 'perp'
        ? { perpsOrdersCursorAt: at }
        : { optionsOrdersCursorAt: at },
    )
    .where(eq(exchangeAccounts.id, accountId));
}

function cursorValue(
  account: AccountRow,
  marketType: 'perp' | 'option',
): number | undefined {
  const at =
    marketType === 'perp'
      ? account.perpsOrdersCursorAt
      : account.optionsOrdersCursorAt;
  return at?.getTime();
}

/**
 * Whether an exchange-side order can be claimed back: returns its
 * **candidate keys**.
 *
 * `algoClientOrderId` first — that's the id of "the strategy order that
 * triggered me". `clientOrderId` as fallback: Bitget's plan order child
 * orders carry the strategy's clientOid as is in some forms (present on
 * tpsl type, empty on trigger type, measured; see
 * `bitget-plan-clientoid-tpsl-only`). Try both; if neither claims, degrade
 * honestly.
 */
export function claimKeysOf(o: Order): string[] {
  return [o.algoClientOrderId, o.clientOrderId].filter((v): v is string => !!v);
}

export interface ClaimOpts {
  /**
   * The full set of **in-flight** plan order ids read back from the exchange
   * this round (the result of `getOpenConditionalOrders`). Only used to
   * converge the third key: a plan order still resting on the exchange
   * obviously produced no child order, and excluding it from the candidates
   * keeps the intent match tight.
   *
   * **Absent = unknown** (read failed / caller didn't pass it), in which case
   * the third key is skipped entirely — inferring "which ones triggered" from
   * an incomplete "in-flight set" would mistake still-resting orders for
   * triggered ones (same definition as reapSpentOcoGroups: never reap based
   * on a failed read).
   */
  livePlanOrderIds?: ReadonlySet<string>;
  /**
   * **The plan order ids that just disappeared from the in-flight list this
   * round** (last round's snapshot mirror − this round's in-flight set). The
   * strong convergence term for the third key.
   *
   * Why `livePlanOrderIds` alone isn't enough: in the idempotency ledger
   * `placed` means "the exchange accepted it", which **still holds after
   * cancel, with no canceled state to store** (see dropPlanSnapshot's comment
   * — that's the ledger's design, not an oversight). So every time the user
   * places a plan order with the same params, there's one more "placed row
   * not in flight", and the intent match soon always becomes "more than one
   * row → don't claim". Measured on Bitget demo trading 2026-09-12: after
   * three smoke rounds `BTC-USDT-PERP|sell|0.0002` already had 3 candidates.
   *
   * "Just disappeared this round" narrows candidates to **those actually
   * consumed this round**, usually 0 or 1.
   * Absent = unknown; falls back to the loose criterion (still requiring a
   * unique candidate).
   */
  spentPlanOrderIds?: ReadonlySet<string>;
  /**
   * The account's perp position mode **right now**, and when it was first
   * seen locally (#562; see refreshPerpPositionMode). Only used by the fourth
   * key to exclude parent orders that "only hedged, didn't open".
   *
   * Absent = unknown (read failed / exchange doesn't implement / caller
   * didn't pass), in which case nothing is excluded — the pre-#562 behavior,
   * no worse than before the fix.
   */
  perpPositionMode?: { mode: PerpPositionMode; since: Date };
}

/**
 * Read the account's perp position mode once, storing it **only when the mode
 * changes** (along with "when first seen").
 *
 * Why read every round rather than when the fourth key actually needs it:
 * `since` is the lower bound for "orders placed from when on can be judged by
 * the ledger", and it must be established **before** the parent order is
 * placed. If first read only when the stop-loss triggers and a claim is
 * needed, `since` would be that moment, with both the parent and the hedge
 * order earlier, so neither could be judged — every account's first incident
 * would go unfixed. The adapter caches this config for 5 minutes (it's what
 * infers posSide before placing orders), so reading every round hits the
 * exchange once per 5 minutes.
 *
 * Unreadable returns undefined, **not falling back to the stored value**:
 * the caller excludes candidates based on it, and excluding by a "net mode"
 * that may no longer hold could drop a hedge-mode account's opening order as
 * a hedge order. Never throws (same as the rest of this file: claiming is a
 * compensating action).
 */
export async function refreshPerpPositionMode(
  account: AccountRow,
  client: PrivateTradingClient,
): Promise<{ mode: PerpPositionMode; since: Date } | undefined> {
  if (!client.getPerpPositionMode) return undefined;
  try {
    const mode = await withTimeout(
      client.getPerpPositionMode(),
      READ_TIMEOUT_MS,
    );
    if (!mode) return undefined;
    // The vast majority of rounds the mode hasn't changed: the account row
    // read at the start of this round has the answer; no DB access
    if (account.perpPositionMode === mode && account.perpPositionModeSince) {
      return { mode, since: account.perpPositionModeSince };
    }
    // Conditional update: rewrite since only when the mode really changed (or
    // was never read). Don't judge "changed or not" from the account row
    // above: two concurrent sync rounds both hold the old row and would each
    // write since
    const [changed] = await db
      .update(exchangeAccounts)
      .set({ perpPositionMode: mode, perpPositionModeSince: new Date() })
      .where(
        and(
          eq(exchangeAccounts.id, account.id),
          or(
            isNull(exchangeAccounts.perpPositionMode),
            ne(exchangeAccounts.perpPositionMode, mode),
            isNull(exchangeAccounts.perpPositionModeSince),
          ),
        ),
      )
      .returning({ since: exchangeAccounts.perpPositionModeSince });
    if (changed?.since) return { mode, since: changed.since };
    const row = await db.query.exchangeAccounts.findFirst({
      where: eq(exchangeAccounts.id, account.id),
      columns: { perpPositionMode: true, perpPositionModeSince: true },
    });
    return row?.perpPositionMode === mode && row.perpPositionModeSince
      ? { mode, since: row.perpPositionModeSince }
      : undefined;
  } catch (e) {
    console.warn(
      `[claim-orders] position mode unavailable account=${account.id}: ${errMsg(e)}`,
    );
    return undefined;
  }
}

/**
 * Lookback window for the fourth key: how far back local parent orders are
 * considered.
 *
 * Protection attached with an order lives along with the **position**, and a
 * position can be held for a long time — too narrow a window can't claim it
 * back. But the wider the window the more candidates, and this key requires a
 * unique candidate, so past a point it claims nothing at all (the safe
 * direction of degradation, not a bug). 30 days is on the same order as the
 * coverage of both exchanges' deep order history tiers.
 */
const ATTACHED_PARENT_MAX_AGE_MS = 30 * 86_400_000;

/**
 * Allowed relative deviation between the child order's fill price and the
 * trigger price declared on the main order (see matchAttachedParent).
 * 0.5%: market stop slippage + the spread of "trigger on mark, fill on last"
 * are both within this order of magnitude, while it's narrow enough to rule
 * out protection legs placed on other days in the same account.
 */
const ATTACHED_PRICE_TOLERANCE = 0.005;
/**
 * Tolerance when the child order's order type **can't be determined** (the
 * exchange returned an unseen enum; the tier mayBeTriggerChild lets through)
 * (2026-09-25 review item 10): that tier lacks the evidence "it really was
 * triggered", so a user's manual reduceOnly close in the app with a fill
 * price happening to land within 0.5% of some sighted leg would be claimed as
 * "止盈已触发" (Take-profit triggered) and pushed as a notification. One less
 * piece of evidence, so the fingerprint must be twice as tight.
 */
const ATTACHED_PRICE_TOLERANCE_UNKNOWN_KIND = ATTACHED_PRICE_TOLERANCE / 2;

/**
 * Clock slack when comparing amendment audit rows (the third fingerprint
 * source) against the child order's trigger time. An audit row's
 * `created_at` is the **local** storage time (written after the exchange
 * accepts), the child order's `createdTs` is the **exchange** clock: when hit
 * right after an amend, a slight clock skew could judge "the amend before the
 * trigger" as after it. A few seconds of slack only lets in one or two more
 * amended prices, and the fingerprint tolerance still guards the gate.
 */
const AMEND_CLOCK_SLACK_MS = 5_000;

/**
 * Whether a claimed child order still merits a notification: within how long
 * of now its **exchange-side fill time** is.
 * 2 hours — the sync cycle is 60s, so on the normal path it's always claimed
 * within minutes; anything older is backfilling history, and pushing it
 * would just pile months-old events onto the user's phone (see
 * notifyClaimed).
 */
const NOTIFY_MAX_AGE_MS = 2 * 3_600_000;

/**
 * When multiple candidate main orders fall within the trigger price
 * tolerance, how many times closer the nearest must be than the second
 * nearest to count.
 * 2×: when the difference isn't clear it still fails closed (see the tail of
 * matchAttachedParent).
 */
const NEAREST_PARENT_MARGIN = 2;

/**
 * Whether this child order **could possibly** have been triggered by a
 * conditional order.
 *
 * The criterion is "by exclusion" rather than `kind === 'trigger'` — the
 * latter once silently locked up the whole claim path (Issue #344): `kind`
 * comes from the order type the exchange self-reports (Bitget's
 * `delegateType`), an enum table of nearly a hundred values and still
 * growing, and whatever we can't determine falls to `undefined`. For the
 * panel badge `undefined` just means "unknown", **but for claiming it meant
 * "no"** — so order rows, fill attribution and notifications all vanished
 * together, and the user couldn't see a single close.
 *
 * So this only **explicitly rejects the few kinds known not to be trigger
 * orders**: `normal` (ordinary orders the user placed in the exchange app;
 * attribution unchanged, see the file header), `liquidation` / `delivery` /
 * `adl` (the exchange's forced actions, never strategies we placed). The
 * remaining two, `trigger` and "unknown", are let in and converged by the
 * criteria after (reduce-only + real fill + trigger price fingerprint +
 * unique candidate) — those are already tight, and losing the kind check
 * won't misattribute to someone else.
 */
function mayBeTriggerChild(o: Order): boolean {
  return o.kind === undefined || o.kind === 'trigger';
}

/**
 * **Which contracts** this round's child orders that "may have been triggered
 * from attached legs" land on. Empty set = skip fetching for the fourth key
 * entirely (in the vast majority of sync rounds there isn't a single such
 * child order, and two extra queries per round aren't warranted).
 *
 * Returns a set of contracts rather than a bool: fetching candidate parent
 * orders converges on it. Since #347 widened the candidate set from
 * "declared attached legs" to "… ∪ this position currently has legs
 * resting", without convergence all filled orders of an active account in 30
 * days would be pulled back — while the only ones possibly related are **the
 * few contracts where something was actually triggered this round**, usually
 * one.
 *
 * ⚠️ This criterion must be **verbatim the same set** as the first three of
 * `matchAttachedParent`: if this is stricter, however loose the match
 * function is doesn't help (fetching is skipped entirely), and that's
 * exactly the failure shape of #344.
 */
function symbolsForAttachedClaim(list: Order[]): string[] {
  return [
    ...new Set(
      list
        .filter(
          (o) =>
            mayBeTriggerChild(o) &&
            o.reduceOnly &&
            Number(o.filledQuantity) > 0,
        )
        .map((o) => o.ref.symbol),
    ),
  ];
}

/**
 * Native attached legs frozen on the parent order (platform legs don't count
 * — that path is placed by engine, not through the exchange)
 */
function nativeDeclaredLegs(raw: unknown): PerpTpslLeg[] {
  return (readFrozenTpslLegs(raw) ?? []).filter(
    (l) => l.carrier !== 'platform',
  );
}

interface ClaimOutcome {
  /** Number of newly inserted child order rows */
  claimed: number;
  /**
   * Number of historical fill rows given attribution in place (the ones
   * previously marked external)
   */
  repaired: number;
  /**
   * Total order history rows read back from the exchange (for
   * troubleshooting)
   */
  scanned: number;
}

const EMPTY: ClaimOutcome = { claimed: 0, repaired: 0, scanned: 0 };

/**
 * What a round of `claimExchangeOrders` read, besides what it claimed: the
 * order history rows it judged. syncFills right after uses them so an order
 * this round already saw isn't asked for again by id (#2173) — empty when no
 * history shot succeeded, which only means syncFills looks up as before
 */
export interface ExchangeClaimOutcome extends ClaimOutcome {
  history: readonly Order[];
}

const NO_HISTORY: ExchangeClaimOutcome = { ...EMPTY, history: [] };

/**
 * Fetch a round of order history, claim child orders the exchange placed on
 * our behalf, and restore attribution in place for fills previously marked
 * as from elsewhere.
 *
 * The call site must come **before syncFills**: insert the child order rows
 * first so this round's fetched fills can match (`matchFillsToOrders` finds
 * local rows by `exchange_order_id`). One step late and those fills land as
 * external first, recoverable only by the repair below — that path is a
 * safety net, not the main path.
 */
export async function claimExchangeOrders(
  account: AccountRow,
  client: PrivateTradingClient,
  marketType: 'perp' | 'option',
  opts: ClaimOpts = {},
): Promise<ExchangeClaimOutcome> {
  const caps = getAdapter(account.exchange).capabilities;
  // capability-gated: not implemented = this exchange's child orders can't be
  // claimed; skip honestly (no fabricated attribution)
  if (!caps.history?.orderHistory || !client.getOrderHistory) return NO_HISTORY;

  const now = Date.now();
  const passes = planOrderHistoryPasses({
    exchange: account.exchange,
    now,
    cursorAt: cursorValue(account, marketType),
  });
  if (passes.length === 0) return NO_HISTORY;

  /**
   * Merge and dedup multiple shots (by exchange order id). Why there may be
   * two: OKX's deep-tier endpoint, as measured, **doesn't return
   * `algoClOrdId`**, which is the only claim key — the deep tier brings
   * coverage, the shallow tier brings the key; see planOrderHistoryPasses'
   * comment.
   *
   * On merge **later overwrites earlier**: the shots run "deep first, shallow
   * after", so the copy with the key wins. Merging the other way, deep-tier
   * rows without algoClOrdId would overwrite the shallow ones, and the extra
   * shot would add nothing.
   */
  const merged = new Map<string, Order>();
  let okPasses = 0;
  for (const pass of passes) {
    try {
      const rows = await withTimeout(
        client.getOrderHistory({
          since: pass.since,
          type: marketType,
          deep: pass.deep,
        }),
        pass.deep ? DEEP_READ_TIMEOUT_MS : READ_TIMEOUT_MS,
      );
      okPasses += 1;
      for (const o of rows) merged.set(o.orderId, o);
    } catch (e) {
      // One shot failing doesn't abandon the round: if the deep tier fails,
      // the shallow tier still runs (the key is in the shallow tier)
      console.warn(
        `[claim-orders] history unavailable account=${account.id} market=${marketType} deep=${pass.deep}: ${errMsg(e)}`,
      );
    }
  }
  if (okPasses === 0) return NO_HISTORY;
  const list = [...merged.values()];

  // Only read once the order history read succeeded: an account with broken
  // auth doesn't get an extra shot for this (see refreshPerpPositionMode)
  const perpPositionMode =
    marketType === 'perp'
      ? await refreshPerpPositionMode(account, client)
      : undefined;
  const outcome = await claimFromHistory(account, marketType, list, {
    ...opts,
    ...(perpPositionMode ? { perpPositionMode } : {}),
  });

  /**
   * The cursor advances only when **every shot succeeded** (same definition
   * as syncFills).
   *
   * The first round / after a long disconnect it's two shots, "deep +
   * shallow": if the deep tier times out while the shallow succeeds and the
   * cursor still moves to now, the next round is only minutes behind and
   * fires only the shallow tier, so the 8–90 day stretch of history (the
   * nature of liquidations/settlements, child orders to claim) is never
   * backfilled again, with a warn logged only this once.
   * Not advancing means the next round restarts from the same start, and the
   * deep tier keeps retrying until it succeeds.
   */
  if (okPasses === passes.length) {
    await advanceCursor(account.id, marketType, new Date(now));
  } else {
    console.warn(
      `[claim-orders] cursor held account=${account.id} market=${marketType}: ${okPasses}/${passes.length} passes ok`,
    );
  }
  return { ...outcome, history: list };
}

/**
 * The pure DB part of claiming (separate from fetching, so smoke scripts can
 * feed a constructed list directly).
 */
export async function claimFromHistory(
  account: AccountRow,
  marketType: 'perp' | 'option',
  list: Order[],
  opts: ClaimOpts = {},
): Promise<ClaimOutcome> {
  if (list.length === 0) return EMPTY;

  /**
   * First drop **orders we sent ourselves**: their `exchange_order_id` or
   * `client_order_id` is already on a local row, reconciliation
   * (reconcileOrders) advances their state, and inserting another row here
   * would duplicate. Both criteria are needed — a row whose placement timed
   * out may not have exchangeOrderId backfilled yet.
   */
  const exIds = [...new Set(list.map((o) => o.orderId).filter(Boolean))];
  const clIds = [...new Set(list.flatMap((o) => claimKeysOf(o)))];
  const conds: SQL[] = [];
  if (exIds.length) conds.push(inArray(orders.exchangeOrderId, exIds));
  if (clIds.length) conds.push(inArray(orders.clientOrderId, clIds));
  if (conds.length === 0) return EMPTY;

  const known = await db.query.orders.findMany({
    where: and(
      eq(orders.exchangeAccountId, account.id),
      conds.length === 1 ? (conds[0] as SQL) : or(...conds),
    ),
    columns: {
      id: true,
      exchangeOrderId: true,
      clientOrderId: true,
      marketType: true,
      simulated: true,
      templateId: true,
      templateVersion: true,
      marginMode: true,
      // Declared attached legs: claimed child orders use them to judge "was it
      // the TP or the SL that got hit"
      raw: true,
    },
  });
  const localByExId = new Map(
    known.flatMap((o) => (o.exchangeOrderId ? [[o.exchangeOrderId, o]] : [])),
  );
  const localByClId = new Map(known.map((o) => [o.clientOrderId, o]));

  /**
   * Plan order ledger. Two uses:
   * - **the second key** (clientOid hit);
   * - **the third key** (intent match, see matchPlanByIntent) — Bitget's
   *   trigger child order `clientOid` is an exchange-made numeric id, both id
   *   keys fail at once, and only this one is left.
   *
   * So it can't filter by `clIds` alone: that would leave the third key's
   * candidate set forever empty. Fetched by account + "may still trigger"
   * states, the row count is naturally tiny (in-flight plan orders have an
   * account-level cap of 200).
   */
  const ledger = await db.query.perpPlanOrderRequests.findMany({
    where: and(
      eq(perpPlanOrderRequests.exchangeAccountId, account.id),
      inArray(perpPlanOrderRequests.status, ['placed', 'ack_unknown']),
    ),
    columns: {
      id: true,
      clientOrderId: true,
      symbol: true,
      status: true,
      planOrderId: true,
      request: true,
      createdAt: true,
    },
  });
  const planByClId = new Map(ledger.map((r) => [r.clientOrderId, r]));
  /**
   * Ledger rows already claimed by some child order this round: a ledger row
   * triggers only once and can't claim two child orders
   */
  const usedPlanIds = new Set<string>();

  /**
   * **The fourth key: child orders triggered from TP/SL attached with an
   * order** (Bitget's only way out).
   *
   * Measured on Bitget demo trading 2026-09-15: after the stop-loss the user
   * attached at placement was hit, the child order in order history looked
   * like `delegateType="pos_loss_market"`, `clientOid` an exchange-made
   * numeric id (`1483189022470062080`), with no field pointing back to the
   * main order. All three keys fail — and this is exactly the scenario in the
   * user feedback: **"the stop-loss I set in Hoko closed my position, there's
   * nothing in order history, and I got no notification"**.
   *
   * The plan order path (second/third keys) can't rescue it: protection
   * attached with an order **doesn't enter** the `perp_plan_order_requests`
   * ledger (it's `presetStopLossPrice` sent in the same request as the main
   * order, not a standalone strategy order), so there's no row in the ledger
   * at all.
   *
   * That leaves only "match by the main order's intent". Criteria
   * (discipline same as matchPlanByIntent):
   * 1. the child order is **not** of a known non-trigger kind (see
   *    mayBeTriggerChild: `normal` / liquidation / delivery / ADL are all
   *    rejected; `trigger` and "the exchange said a value we've never seen"
   *    are let in);
   * 2. it **really filled**: the point of claiming is bringing "this close"
   *    back in-app, and backfilling a cancelled sibling leg would just add a
   *    history row for something that never happened;
   * 3. reduce-only — a protection leg is necessarily a close order;
   * 4. the local main order **can show protection legs** — the union of two
   *    sources (#347): the declaration frozen at placement
   *    (`orders.raw.tpsl`, carrier not platform) **∪** the legs this position
   *    currently has in last round's snapshot (`perp_positions.tpsl`, see
   *    liveLegsByPosition); with opposite side, same contract, and the child
   *    order no earlier than the main order;
   * 5. when the child order names its leg (`triggerLeg`), that leg must exist
   *    in one of the two sources;
   * 6. **unique candidate**, and that main order not already claimed by
   *    another child order. More than one row → rather not claim —
   *    misattribution would book a close to another strategy, far worse than
   *    one missing row.
   *
   * Why item 4 widened to a second source (#347): **protection attached after
   * placement** — re-attached by the user via the position panel, or placed
   * directly in the exchange app — has not a word in `orders.raw.tpsl`.
   * Recognizing only the frozen declaration, such main orders **never even
   * enter the candidate set**; it's not that the fingerprint doesn't match
   * (that's the half #346 fixed), there's no candidate at all. #346 already
   * brought in the snapshot mirror as a second **fingerprint source**, yet
   * still used the first source as the **candidate gate** — the two ends were
   * inconsistent, and the second source never got a turn at the very orders
   * it was meant to rescue.
   *
   * ⚠️ This step also **widens the attribution definition**: the snapshot
   * mirror is read back from the exchange, and `positionTpslLeg` can't say
   * "who placed this leg" (`clientOrderId` exists only on OKX; Bitget never
   * has it; see that field's comment). So protection the user placed
   * themselves in the exchange app on **a position Hoko opened** is also
   * claimed back after triggering — order row, fill attribution and
   * notification all appear. This was a 2026-09-21 product decision (#347):
   * that close closed a position visible in-app, and what the user wants is
   * an explanation of "where did my position go", not a strict order
   * lineage. Claimed rows have an empty `template_id` (no strategy
   * attribution), so grouping the review by strategy books them to no
   * template. The attribution definitions in both file headers (this file and
   * perp-activity.ts) have been updated accordingly.
   *
   * Note item 6 will **often** degrade to not claiming on Bitget: when several
   * same-side orders with protection were opened on the same contract, the
   * second through fourth fingerprint sources (snapshot mirror, amendment
   * audit, sightings) attach to every candidate main order by **position**,
   * so several main orders are often equally close, and when it can't tell
   * whose it is, it doesn't claim. This is a deliberate trade-off (same
   * definition as the third key).
   * (The reason previously written here was "Bitget's attached presets are
   * position-level, a later one overrides the earlier" — overturned by demo
   * trading measurements in #1012 / PR #1013: presets apply **to the order's
   * own filled qty**, each add-on generates its own tpsl, and earlier ones
   * stay as is (probe script
   * `scripts/probe-bitget-preset-add-on-scope.ts`, measurements in #1012).
   * The conclusion of degrading to not claiming stands; the cause is now the
   * one above, #1014.)
   */
  const attachedSymbols = symbolsForAttachedClaim(list);
  /**
   * **The protection legs that position "currently has" in last round's
   * position snapshot.**
   *
   * Two uses (#346 used only the first, #347 added the second):
   * - **the second trigger price fingerprint source**: the frozen declaration
   *   (`orders.raw.tpsl`) only answers "what this order declared **at the
   *   moment of placement**", while protection legs drift over the position's
   *   life — the user changes trigger prices, cancels one, adds one, and the
   *   local copy knows none of it (`positionTpslLeg`'s schema comment draws
   *   this line clearly). The position-level amend path
   *   (`amendPerpPositionTpsl`) only patches the mirror locally, never the
   *   frozen declaration (intentional, #390). Mirror patches only change
   *   **existing** snapshot rows, so when the snapshot hasn't been built yet
   *   the amended price has nowhere to land — that half is covered by the
   *   third fingerprint source `perp_tpsl_amendments` (#397, see
   *   amendedLegs). Fingerprinting by the frozen value alone means
   *   **protection legs with amended prices can never be claimed after
   *   triggering** (#344's user instance: short opened at 127.75, stop-loss
   *   raised step by step, finally triggering at 127.436, while the frozen SL
   *   was still at 128.39 — 0.74% apart, past the 0.5% tolerance).
   * - **the candidate gate's second source** (#347): protection attached after
   *   placement has not a word in the frozen declaration, and recognizing only
   *   the first source leaves such main orders out of the candidate set
   *   entirely.
   *
   * It reads **last round's** copy: this function runs in the sync path
   * **before** the position snapshot rebuild (delete-then-insert), so what's
   * read here is necessarily last round's mirror — the last look at this
   * protection leg before it was hit, exactly the value we want (discipline
   * same as `spentPlanOrderIds`: reading last round's mirror requires getting
   * there before the rebuild). When the position is already closed and the
   * snapshot was rebuilt in an earlier round it can't be read, and it
   * honestly falls back to the frozen value alone.
   */
  const liveLegsByPosition = new Map<string, PositionTpslLeg[]>();
  if (attachedSymbols.length && marketType === 'perp') {
    const rows = await db.query.perpPositions.findMany({
      where: and(
        eq(perpPositions.exchangeAccountId, account.id),
        inArray(perpPositions.symbol, attachedSymbols),
      ),
      columns: { symbol: true, side: true, tpsl: true },
    });
    for (const r of rows) {
      // The same (contract, side) may have both a cross and an isolated row:
      // merge legs, don't overwrite each other
      const key = `${r.symbol}|${r.side}`;
      const all = liveLegsByPosition.get(key) ?? [];
      // `tpsl` null = protection legs weren't read that round (unknown), not
      // "no protection"
      all.push(...(r.tpsl ?? []));
      liveLegsByPosition.set(key, all);
    }
  }
  /**
   * Contracts with legs to hang on: the candidate gate's second source; when
   * empty, that half of the or-branch below doesn't appear
   */
  const mirroredSymbols = [
    ...new Set(
      [...liveLegsByPosition.entries()]
        .filter(([, legs]) => legs.length > 0)
        .map(([key]) => key.slice(0, key.lastIndexOf('|'))),
    ),
  ];
  /**
   * **The third fingerprint source: amendment audit** (#397).
   *
   * The mirror (second source) has a structural gap:
   * `patchPositionTpslMirror` only patches **existing** snapshot rows. When
   * "open → amend SL → trigger" all fall within one sync interval, the
   * snapshot row hasn't been built yet, and the amended price exists locally
   * only in `perp_tpsl_amendments` — the frozen declaration has the old
   * price, the mirror doesn't exist, and the child order can't be claimed
   * (measured on Bitget demo trading 2026-09-23: declared 2681.54, amended to
   * 2722.37, filled at 2721.99, 1.5% off, past tolerance).
   *
   * Only rows with an "after" value are taken (leg deletions have no price to
   * compare); `ack_unknown` is included too: it says "can't rule out having
   * taken effect", and using it as a fingerprint only adds a candidate price,
   * while attribution still has to pass tolerance and uniqueness. Time and
   * direction are filtered per (parent, child) pair; see amendLegsOf.
   */
  const amendedLegs = attachedSymbols.length
    ? await db
        .select({
          symbol: perpTpslAmendments.symbol,
          leg: perpTpslAmendments.leg,
          target: perpTpslAmendments.target,
          positionSide: perpTpslAmendments.positionSide,
          localOrderId: perpTpslAmendments.localOrderId,
          after: perpTpslAmendments.after,
          createdAt: perpTpslAmendments.createdAt,
        })
        .from(perpTpslAmendments)
        .where(
          and(
            eq(perpTpslAmendments.exchangeAccountId, account.id),
            inArray(perpTpslAmendments.symbol, attachedSymbols),
            isNotNull(perpTpslAmendments.after),
            gte(
              perpTpslAmendments.createdAt,
              new Date(Date.now() - ATTACHED_PARENT_MAX_AGE_MS),
            ),
          ),
        )
    : [];
  /**
   * Contracts with amendments to hang on: together with mirroredSymbols, the
   * candidate gate's second source
   */
  const amendedSymbols = [...new Set(amendedLegs.map((a) => a.symbol))];
  /**
   * **The fourth fingerprint source: protection leg sightings** (#422).
   *
   * The mirror (second source) is only **last round's** instant: a leg
   * disappears from the mirror the moment it triggers, while the child order
   * it places only becomes claimable once **filled** (see
   * symbolsForAttachedClaim). A limit-executed leg rests on the book waiting
   * to fill after triggering, so the two are necessarily several sync rounds
   * apart — by claim time the mirror is long empty. The amendment audit
   * (third source) only records changes initiated by Hoko. So "a limit TP
   * whose price was changed in the exchange app" falls through both,
   * inevitably unclaimable and without notification (production instance
   * 2026-09-24: Bitget WLD, declared 0.4085, changed in the app to 0.411x, the
   * placed limit order rested 6 minutes before filling at 0.4114, 0.71% off,
   * past tolerance, so a +82 USDT TP landed as a fill from elsewhere).
   *
   * Sightings are an append-only record of legs read each round, with time
   * precision of the sync interval. Time and direction are filtered per
   * (parent, child) pair; see sightedLegsOf.
   */
  const sightedLegs =
    attachedSymbols.length && marketType === 'perp'
      ? await db
          .select({
            symbol: perpTpslLegSightings.symbol,
            positionSide: perpTpslLegSightings.positionSide,
            leg: perpTpslLegSightings.leg,
            triggerPrice: perpTpslLegSightings.triggerPrice,
            orderPrice: perpTpslLegSightings.orderPrice,
            firstSeenAt: perpTpslLegSightings.firstSeenAt,
            lastSeenAt: perpTpslLegSightings.lastSeenAt,
          })
          .from(perpTpslLegSightings)
          .where(
            and(
              eq(perpTpslLegSightings.exchangeAccountId, account.id),
              inArray(perpTpslLegSightings.symbol, attachedSymbols),
              gte(
                perpTpslLegSightings.lastSeenAt,
                new Date(Date.now() - ATTACHED_PARENT_MAX_AGE_MS),
              ),
            ),
          )
      : [];
  const sightedSymbols = [...new Set(sightedLegs.map((l) => l.symbol))];
  const legSourceSymbols = [
    ...new Set([...mirroredSymbols, ...amendedSymbols, ...sightedSymbols]),
  ];
  const attachedParents = attachedSymbols.length
    ? await db.query.orders.findMany({
        where: and(
          eq(orders.exchangeAccountId, account.id),
          eq(orders.marketType, marketType),
          // Claimed rows can't be parents themselves (they have no attached
          // legs; this is just defensive)
          ne(orders.origin, 'exchange'),
          /**
           * **Look at filled qty, not status** (#556). A main order whose
           * remainder was cancelled / expired after a partial fill lands as
           * `canceled` / `expired`, while its attached stop-loss lives on,
           * protecting the filled part — measured on both exchanges' demo
           * trading 2026-09-26 (IOC partial fill with the remainder cancelled
           * on the spot; Bitget also tested GTC with the remainder cancelled
           * manually): the conditional in OKX `orders-algo-pending` with
           * `state=live sz=186.41` (= filled qty), the tpsl in Bitget
           * `unfilled-strategy-orders` with `status=pending qty=360`
           * (= filled qty), both hit after tightening.
           * This used to be `status ∈ {filled, partiallyFilled}`: Bitget's stop
           * child order couldn't be claimed (the same child order was claimed
           * after the definition change); OKX was unaffected only because it
           * goes through the first key (`algoClOrdId`), and when the deep-tier
           * shot lacks that field it lands here just the same.
           *
           * Not `protectableOrderSql`: that also takes zero-fill pending /
           * open, while here the parent's filled qty has no second gate — a
           * resting unfilled same-side order would collide with the real main
           * order as two equidistant candidates and be rejected by design.
           * Probe `scripts/probe-556-partial-cancel-attached.ts`.
           *
           * Index (#559 evaluated, not added): with the status whitelist gone
           * only the (account, market) prefix of
           * `orders_account_market_status_idx` remains, and the conditions
           * below are all heap filters. The largest local smoke account (655
           * perp orders) measured 0.28ms, 199 buffers; this query only fires
           * when this round's order history has a "triggered + reduce-only +
           * filled" child order (see symbolsForAttachedClaim). Add
           * (account, market, symbol, created_at) once a single account's perp
           * orders reach the hundred-thousand range — that'd be a migration
           * locking writes to orders.
           */
          contributesToPositionSql(),
          /**
           * **Reduce-only orders aren't parent candidates** (#559). A parent is
           * by definition "the order that opened a position, with protection
           * attached for it"; a close order can't open a position, so it can't
           * be a main order with attached opening protection. Not excluded, it
           * sneaks in from two places:
           * - its fills don't carry `orderId` in the lot ledger (reduce-only
           *   fills only write off, never create lots; see position-lots.ts),
           *   so #397 / #524's "lots closed before the child triggered" above
           *   **never applies to it** — it can't be found in that table;
           * - mirrorLegsOf / amendLegsOf / sightedLegsOf map position side as
           *   `buy → long`, so a buy that **closes a short** inherits all of
           *   the **long** position's position-level fingerprints and passes
           *   the "can show protection legs" candidate gate
           *   (`legSourceSymbols`).
           * Failure shape: close-short IOC for 5, 3 filled, remainder cancelled
           * → open long 10 with SL → manually close 7 → SL triggers on the
           * remaining 3, `sameQty` leaves only that close-short order, and
           * **the wrong parent is claimed** (notification, order history and
           * strategy attribution all booked to a close order). Filled close
           * orders were in the pool before #558; #558 also let in "cancelled
           * after partial fill".
           *
           * **Not excluded by `conditional_order_id`**: that column means
           * "placed by engine", not "close" — engine also places opening
           * orders (the entry order after an option plan order triggers
           * carries it plus the strategy snapshot). Perp close child orders
           * placed by engine already land with `reduce_only = true` and are
           * blocked by this; option close orders placed on our behalf are
           * too (they write `reduce_only = true` since 2026-11-22; older rows
           * don't, but they have no `raw.tpsl` and options have no
           * position-level fingerprint sources, so they can't pass the
           * candidate gate either).
           *
           * In net mode, an order that hedges the position away by trading
           * the opposite side without reduce-only checked is stored as
           * `reduce_only = false`, and this can't block it — it's excluded via
           * the lot ledger by offsetOnlyParents below (#562).
           */
          eq(orders.reduceOnly, false),
          /**
           * Only **the few contracts where something was actually triggered
           * this round** (usually one). Once the candidate set widened to "has
           * legs in the mirror", without convergence all filled orders of an
           * active account in 30 days would be pulled back, none of them
           * related to this round's child order.
           */
          inArray(orders.symbol, attachedSymbols),
          gte(
            orders.createdAt,
            new Date(Date.now() - ATTACHED_PARENT_MAX_AGE_MS),
          ),
          // "Declared ∪ this position currently has legs" — both sources are
          // candidate gates (see the comment above)
          legSourceSymbols.length
            ? or(
                isNotNull(sql`${orders.raw} -> 'tpsl'`),
                inArray(orders.symbol, legSourceSymbols),
              )
            : isNotNull(sql`${orders.raw} -> 'tpsl'`),
        ),
        columns: {
          id: true,
          side: true,
          symbol: true,
          simulated: true,
          templateId: true,
          templateVersion: true,
          marginMode: true,
          createdAt: true,
          exchangeCreatedAt: true,
          filledQuantity: true,
          raw: true,
        },
      })
    : [];
  /**
   * Parent orders already claimed (earlier in this or a previous round).
   * Native attached legs are OCO: one main order's protection hits only once,
   * and once claimed it's no longer a candidate — otherwise the same main
   * order would be claimed repeatedly by later trigger orders from elsewhere.
   *
   * **The reverse lookup is fixed to `parentOrderId ∈ attachedParents`**, not
   * "all claimed rows with a parent on this account": the set's only use is
   * filtering out some of the candidate parents above
   * (`usedParentIds.has(p.id)` in `base`), and parents outside the candidates
   * are of no use. Looking up by candidates, the result set is naturally
   * bounded by the candidate count (the few contracts triggered this round +
   * 30-day window + has legs, a few dozen); a full scan by account would grow
   * linearly with the account's lifetime, and it fires every sync round that
   * has a triggered child order in the list (see symbolsForAttachedClaim).
   * Uses `orders_parent_order_idx`.
   */
  const usedParentIds = new Set<string>(
    attachedParents.length
      ? (
          await db.query.orders.findMany({
            where: and(
              eq(orders.exchangeAccountId, account.id),
              eq(orders.origin, 'exchange'),
              inArray(
                orders.parentOrderId,
                attachedParents.map((p) => p.id),
              ),
            ),
            columns: { parentOrderId: true },
          })
        ).flatMap((r) => (r.parentOrderId ? [r.parentOrderId] : []))
      : [],
  );

  /**
   * **When the parent's opening lots were last fully closed** (#397). Parents
   * with remaining qty aren't in this map.
   *
   * The mirror and amendment audit are both **position-level**: taken by
   * (contract, side), treating all parents in that direction within 30 days
   * alike. So an old parent long closed (its position went to zero last
   * round) gets the same fingerprint as the current position's parent, and
   * with the same qty they collide as two equidistant candidates → rejected
   * by design (measured 2026-09-23: a 0.01 ETH long left over from the
   * previous smoke test knocked out this claim; same-contract same-qty
   * historical orders abound in active accounts).
   *
   * The criterion uses the lot ledger (a projection of fills): if **all** of
   * the parent's lots were closed before the child order triggered, it can't
   * be the position this child order hit. Lots closed by the child order's
   * own fill have `closed_at` no earlier than the trigger, so no false hits.
   * When the ledger has no lots for this parent (not yet projected / orders
   * from before the ledger), it's not excluded on this basis — falling back to
   * the original judgment, not losing one more to ledger lag.
   *
   * **Lots closed ≠ position went to zero** (release #401 review): the ledger
   * writes off FIFO, which is a bookkeeping definition, not what the exchange
   * actually took out. A (with SL) opened first, B later, the user manually
   * closes one share → FIFO writes off A's lots, while the position-level SL
   * still rests on the remaining share and then triggers — excluding A would
   * lose its own child order. So exclusion requires that **the whole
   * (contract, side) went to zero** after A's lots closed and before the child
   * triggered (#397's smoke leftover is exactly this); if it never went to
   * zero, don't exclude on this basis, fall back to the original judgment (at
   * worst a non-unique candidate → rejected, never misattributed).
   *
   * **It judges the interval [A closed, child triggered), not the instant A
   * closed** (#524). It used to look only at that instant: if another lot B
   * happened to be open overlapping when A closed (fast open/close and
   * partial closes both cause this), it judged "didn't go to zero", and A
   * stayed in the candidate pool forever — even if B closed seconds later and
   * the position went to zero many times after. A also inherited **all**
   * later position-level fingerprints by "same contract, same side, after
   * open" (amendment audit / sightings / mirror; see amendLegsOf /
   * sightedLegsOf), equidistant with the real main order → rejected.
   * Measured on Bitget demo trading 2026-09-26: an ETH long from two days
   * earlier, closed within 8 seconds, made every later price-amended attached
   * SL in that direction unclaimable.
   *
   * This gate is also the premise for those position-level fingerprint
   * sources: parents with ledger data left after exclusion have had an
   * unbroken position from their open until the child triggered (the
   * position is non-zero while lots are open, and after they close the
   * interval saw no zero), so the amendments and sightings they inherit all
   * happened on the same position, without re-filtering each source by
   * "was it still there at that moment". Parents without ledger lots are
   * still not excluded on this basis and still inherit all fingerprints
   * (same as above: not losing one more to ledger lag).
   */
  const lotsClosedAt = new Map<string, number>();
  /**
   * Lots of each `contract|side` within [earliest A closed, latest child
   * trigger] (ascending by open time), for wentFlatWithin to compute covered
   * segments. Holds only contracts involved in the parents in lotsClosedAt.
   */
  const lotSpansByPosition = new Map<
    string,
    { openedAt: number; closedAt: number | undefined }[]
  >();
  if (attachedParents.length) {
    const lots = await db
      .select({
        orderId: positionLots.orderId,
        remainingQty: positionLots.remainingQty,
        closedAt: positionLots.closedAt,
      })
      .from(positionLots)
      .where(
        and(
          eq(positionLots.exchangeAccountId, account.id),
          inArray(
            positionLots.orderId,
            attachedParents.map((p) => p.id),
          ),
        ),
      );
    const stillOpen = new Set<string>();
    for (const l of lots) {
      if (!l.orderId) continue;
      if (Number(l.remainingQty) > 0 || !l.closedAt) {
        stillOpen.add(l.orderId);
        continue;
      }
      const at = l.closedAt.getTime();
      lotsClosedAt.set(
        l.orderId,
        Math.max(lotsClosedAt.get(l.orderId) ?? 0, at),
      );
    }
    for (const id of stillOpen) lotsClosedAt.delete(id);

    // Whether the position went to zero within the interval: take this
    // account's same-contract lots intersecting [earliest C, latest trigger],
    // and compute covered segments per (contract, side) (see wentFlatWithin)
    const parentById = new Map(attachedParents.map((p) => [p.id, p]));
    const closes = [...lotsClosedAt.values()];
    if (closes.length) {
      const minC = Math.min(...closes);
      const maxT = Math.max(...list.map((o) => o.createdTs));
      const overlapping = await db
        .select({
          symbol: positionLots.symbol,
          side: positionLots.side,
          openedAt: positionLots.openedAt,
          closedAt: positionLots.closedAt,
        })
        .from(positionLots)
        .where(
          and(
            eq(positionLots.exchangeAccountId, account.id),
            inArray(positionLots.symbol, [
              ...new Set(
                [...lotsClosedAt.keys()].flatMap((id) => {
                  const p = parentById.get(id);
                  return p ? [p.symbol] : [];
                }),
              ),
            ]),
            lte(positionLots.openedAt, new Date(maxT)),
            or(
              isNull(positionLots.closedAt),
              gt(positionLots.closedAt, new Date(minC)),
            ),
          ),
        )
        .orderBy(positionLots.openedAt);
      for (const l of overlapping) {
        const key = `${l.symbol}|${l.side}`;
        const spans = lotSpansByPosition.get(key) ?? [];
        spans.push({
          openedAt: l.openedAt.getTime(),
          closedAt: l.closedAt?.getTime(),
        });
        lotSpansByPosition.set(key, spans);
      }
    }
  }

  /**
   * **Parents that only hedged, opening nothing** (#562).
   *
   * In net mode, when the user places an opposite-side order in the Hoko panel
   * without checking reduce-only, the exchange treats it as a hedge: it closes
   * the existing position and opens nothing new. It's stored as
   * `reduce_only = false`, so the exclusion in the candidate query can't stop
   * it, and it still sneaks in through #559's two gaps (no lots for it in the
   * lot ledger, so the "already closed" gate can't find it; via `buy → long`
   * it inherits all fingerprints of the opposite position), and with matching
   * qty it's the only one in `sameQty` — the wrong parent is claimed.
   *
   * The criterion uses **positive evidence** from the lot ledger: **all** of
   * this order's fills landed as write-off rows (the write-off qty in
   * `position_lot_closes` adds up to its filled qty). No need to check whether
   * it built lots: a fill can't write off more than its own qty, so adding up
   * means nothing was left over to open with; an order that half hedged and
   * half opened doesn't add up and stays a candidate — it really did open.
   * Write-off rows are matched by **fill id**, not `close_order_id`: that
   * column is frozen at projection time, and if the fill was from elsewhere
   * then (attribution only restored later, see repairFillAttribution) it
   * stays empty forever; fill ids never change. When fills aren't fully
   * synced or the ledger hasn't projected yet, it likewise doesn't add up →
   * not excluded on this basis (not losing one more to ledger lag, same as
   * lotsClosedAt). Units: write-off qty comes from `fills.quantity`, the same
   * definition as `orders.filled_quantity` (checked order by order across the
   * 1467 local orders with fills, all equal).
   *
   * **Trust the ledger only when the account is known to be in net mode**: in
   * hedge mode the ledger's "open or close" judgment self-validates against
   * the position snapshot (long and short both with qty), and in a round where
   * the snapshot lags the fill, an open long gets recorded as closing a short
   * — what gets excluded then is precisely the real main order, and the
   * remaining candidate might turn out unique, misattributing again. The
   * position mode comes from the exchange's account setting
   * (refreshPerpPositionMode), and only orders placed **after the current mode
   * was first seen locally** are judged: switching position mode requires
   * clearing positions and resting orders first (OKX 59000), so an earlier
   * order can't be protecting the current position. Mode unreadable, hedge
   * mode, or the parent earlier than since — never excluded on this basis.
   */
  const offsetOnlyParents = await offsetOnlyParentIds({
    account,
    marketType,
    positionMode: opts.perpPositionMode,
    parents: attachedParents,
  });

  /**
   * Whether this (contract, side) had **a moment with no lot open at all**
   * within [from, to) (= the position went to zero). A lot occupies
   * [open, close): from the close moment it's no longer open, so if no other
   * same-side lot exists when A closes, from itself is the zero point (#401's
   * criterion is a special case of this).
   *
   * Right end open: lots closed by the child order itself have `closed_at` no
   * earlier than the trigger, and the real main order's position only goes to
   * zero at the trigger moment, which can't count as "left before the
   * trigger".
   */
  const wentFlatWithin = (
    p: (typeof attachedParents)[number],
    from: number,
    to: number,
  ): boolean => {
    const spans =
      lotSpansByPosition.get(
        `${p.symbol}|${p.side === 'buy' ? 'long' : 'short'}`,
      ) ?? [];
    // The point coverage has advanced to: [from, covered) always has a lot
    // open
    let covered = from;
    for (const s of spans) {
      if (covered >= to) return false;
      if (s.closedAt !== undefined && s.closedAt <= covered) continue;
      if (s.openedAt > covered) return true;
      covered = s.closedAt ?? Number.POSITIVE_INFINITY;
    }
    return covered < to;
  };

  /**
   * Legs resting in last round's snapshot on the position this main order is
   * in (a long-opening main order has side=buy, position side long)
   */
  const mirrorLegsOf = (
    p: (typeof attachedParents)[number],
  ): PositionTpslLeg[] =>
    liveLegsByPosition.get(
      `${p.symbol}|${p.side === 'buy' ? 'long' : 'short'}`,
    ) ?? [];

  /**
   * **Which leg kinds this main order can show**: frozen declaration ∪ last
   * round's snapshot, as a union (#347).
   * None at all = it's unrelated to protection legs, not a candidate.
   */
  /**
   * Amendment audit rows valid for **this pair** (parent, child) (the third
   * fingerprint source, see amendedLegs):
   * - the amend happened after the parent opened and before the child
   *   triggered (with a little clock slack);
   * - position-level protection orders: side matches, or side can't be
   *   determined (undeterminable doesn't mean unrelated);
   * - legs attached to in-flight orders: only if the amended one is this very
   *   parent.
   */
  const amendLegsOf = (
    p: (typeof attachedParents)[number],
    o: Order,
  ): (typeof amendedLegs)[number][] => {
    const openedAt = (p.exchangeCreatedAt ?? p.createdAt).getTime();
    const side = p.side === 'buy' ? 'long' : 'short';
    return amendedLegs.filter((a) => {
      if (a.symbol !== p.symbol) return false;
      const at = a.createdAt.getTime();
      if (at < openedAt || at > o.createdTs + AMEND_CLOCK_SLACK_MS) {
        return false;
      }
      return a.target === 'order_attached'
        ? a.localOrderId === p.id
        : a.positionSide === null || a.positionSide === side;
    });
  };

  /**
   * Sightings valid for **this pair** (parent, child) (the fourth fingerprint
   * source, see sightedLegs):
   * - side matches (sightings always have a side; legs not mappable to a
   *   position are never stored);
   * - seen after the parent opened — legs that stopped appearing before the
   *   open belong to an earlier position;
   * - seen before the child triggered — what appears only after the trigger
   *   is the next protection.
   * Clock slack at both ends is the same as the amendment audit (local storage
   * time vs exchange timestamp).
   */
  const sightedLegsOf = (
    p: (typeof attachedParents)[number],
    o: Order,
  ): (typeof sightedLegs)[number][] => {
    const openedAt = (p.exchangeCreatedAt ?? p.createdAt).getTime();
    const side = p.side === 'buy' ? 'long' : 'short';
    return sightedLegs.filter(
      (l) =>
        l.symbol === p.symbol &&
        l.positionSide === side &&
        l.lastSeenAt.getTime() >= openedAt - AMEND_CLOCK_SLACK_MS &&
        l.firstSeenAt.getTime() <= o.createdTs + AMEND_CLOCK_SLACK_MS,
    );
  };

  /**
   * **Which leg kinds this main order can show**: frozen declaration ∪ last
   * round's snapshot ∪ amendments before the trigger ∪ legs seen before the
   * trigger, as a union (#347 / #397 / #422). None at all = it's unrelated to
   * protection legs, not a candidate.
   */
  const legKindsOf = (
    p: (typeof attachedParents)[number],
    o: Order,
  ): Set<PerpTpslLeg['leg']> =>
    new Set([
      ...nativeDeclaredLegs(p.raw).map((l) => l.leg),
      ...mirrorLegsOf(p).map((l) => l.leg),
      ...amendLegsOf(p, o).map((a) => a.leg),
      ...sightedLegsOf(p, o).map((l) => l.leg),
    ]);

  const matchAttachedParent = (
    o: Order,
  ): (typeof attachedParents)[number] | undefined => {
    if (!mayBeTriggerChild(o)) return undefined;
    if (!o.reduceOnly) return undefined;
    if (Number(o.filledQuantity) <= 0) return undefined;
    const fillPx = Number(o.avgFillPrice ?? o.price ?? Number.NaN);
    /**
     * **All trigger price candidates** on this main order whose leg kind
     * matches the child's: the declaration frozen at placement + the legs the
     * position currently has in last round's snapshot (see
     * liveLegsByPosition).
     * When the leg kind is unknown both legs are candidates (same degraded
     * definition as inferClaimedLeg).
     */
    /**
     * **A limit leg's order price is a fingerprint too** (#423, measured on
     * Bitget demo trading 2026-09-24): after a limit-executed protection leg
     * triggers, the exchange places a limit order with `tpLimitPrice` /
     * `slLimitPrice` as is (`delegateType=pos_profit_limit`, price being the
     * order price).
     * - when the order price "crosses" (a long's TP limit below the trigger,
     *   SL limit below the trigger) it takes liquidity on the spot, filling at
     *   market ≈ trigger price — comparing against the trigger is enough;
     * - when the order price "doesn't cross" it rests on the book and
     *   **ultimately fills at the order price**, as far from the trigger as
     *   the user set it (trigger 0.4085 / order 0.42 is perfectly valid) —
     *   comparing only against the trigger is bound to fail.
     * So both prices are candidates, each checked against tolerance (see
     * fingerprintOf: judged one by one, not nearest first).
     */
    const triggerPricesOf = (p: (typeof attachedParents)[number]): number[] => {
      const wanted = (leg: PerpTpslLeg['leg']): boolean =>
        !o.triggerLeg ||
        leg === (o.triggerLeg === 'tp' ? 'takeProfit' : 'stopLoss');
      const out: number[] = [];
      const add = (
        leg: PerpTpslLeg['leg'],
        triggerPrice: string,
        orderPrice?: string | null,
      ) => {
        if (!wanted(leg)) return;
        out.push(Number(triggerPrice));
        if (orderPrice) out.push(Number(orderPrice));
      };
      for (const l of nativeDeclaredLegs(p.raw)) {
        add(l.leg, l.triggerPrice, l.orderPrice);
      }
      for (const l of mirrorLegsOf(p)) add(l.leg, l.triggerPrice, l.orderPrice);
      for (const a of amendLegsOf(p, o)) {
        if (a.after) add(a.leg, a.after.triggerPrice, a.after.orderPrice);
      }
      for (const l of sightedLegsOf(p, o)) {
        add(l.leg, l.triggerPrice, l.orderPrice);
      }
      return out.filter((v) => Number.isFinite(v) && v > 0);
    };
    /**
     * Fingerprint distance: if the fill price falls within tolerance of
     * **some** candidate trigger price, return the smallest such distance;
     * undefined if none match (= this main order isn't a candidate).
     *
     * Tolerance is judged one by one rather than "take the nearest, then
     * judge": prices from the two sources may differ by orders of magnitude,
     * and gating the others by the nearest one's tolerance makes no sense.
     */
    const fingerprintOf = (
      p: (typeof attachedParents)[number],
    ): number | undefined => {
      let best: number | undefined;
      const tolerance =
        o.kind === undefined
          ? ATTACHED_PRICE_TOLERANCE_UNKNOWN_KIND
          : ATTACHED_PRICE_TOLERANCE;
      for (const px of triggerPricesOf(p)) {
        const d = Math.abs(fillPx - px);
        if (d > px * tolerance) continue;
        if (best === undefined || d < best) best = d;
      }
      return best;
    };
    const base = attachedParents.filter((p) => {
      if (usedParentIds.has(p.id)) return false;
      // Only hedged, opened nothing (#562): it protects no position
      if (offsetOnlyParents.has(p.id)) return false;
      if (p.symbol !== o.ref.symbol) return false;
      // Close side is opposite to open; same-side ones are other openings and
      // can't be its protection leg
      if (p.side === o.side) return false;
      // Opening lots all closed before the child triggered, and the position
      // went to zero after: it's not in the position that got hit
      // (#397 / #524)
      const closedAt = lotsClosedAt.get(p.id);
      if (
        closedAt !== undefined &&
        closedAt < o.createdTs &&
        wentFlatWithin(p, closedAt, o.createdTs)
      ) {
        return false;
      }
      const kinds = legKindsOf(p, o);
      if (!kinds.size) return false;
      if (o.triggerLeg) {
        if (!kinds.has(o.triggerLeg === 'tp' ? 'takeProfit' : 'stopLoss')) {
          return false;
        }
      }
      const openedAt = (p.exchangeCreatedAt ?? p.createdAt).getTime();
      if (o.createdTs < openedAt) return false;
      /**
       * **The trigger price must match the fill price** — this is what keeps
       * "unique candidate" true on real accounts. With just contract + side,
       * an actively traded account accumulates dozens of protected BTC longs
       * in 30 days (measured 2026-09-15: 12 on one demo trading account), the
       * candidate is never unique, and the whole key might as well not exist.
       *
       * And a protection leg's trigger price is naturally **a precise
       * fingerprint**: this SL rests at 76,268.3 and its fill lands at
       * 76,26x; last week's SL at 73,000 is worlds apart. Tolerance is 0.5%:
       * market stop slippage, and the gap between the exchange triggering on
       * mark and filling on last, are both within that order.
       *
       * What's compared is **all fingerprint sources** (frozen declaration +
       * last round's snapshot + amendment audit + sightings; see
       * triggerPricesOf): recognizing only the frozen one, a protection leg
       * amended even once could never be claimed (see the comments on
       * liveLegsByPosition / sightedLegs).
       */
      if (!Number.isFinite(fillPx)) return false;
      return fingerprintOf(p) !== undefined;
    });
    /**
     * Narrow one more notch by **quantity** (discipline same as the third
     * key's spentPlanOrderIds): when a main order's position is closed in one
     * go by its own protection, the two quantities are equal.
     *
     * Why quantity can only be a bonus, not a hard condition: #347 wants child
     * orders triggered by **position-level** protection (whole-position TP/SL
     * the user placed in the exchange app, re-attached position-level
     * protection) claimed back too; such a child order closes the combined
     * position, equal in qty to no single main order, and a hard qty check
     * would make them unclaimable again.
     * Conversely, attached protection Hoko sends with an order takes effect
     * **per the order's own filled qty** on both exchanges (measured in
     * #1012, probe report §8), so the child order it triggers has the same qty
     * as the main order — hence same-qty candidates come first.
     * (The reason here used to be "Bitget's attached presets are
     * position-level", overturned by #1012, #1014.)
     */
    const sameQty = base.filter((p) =>
      sameDecimal(p.filledQuantity, o.filledQuantity),
    );
    const pool = sameQty.length > 0 ? sameQty : base;
    if (pool.length === 1) return pool[0];
    if (pool.length === 0) return undefined;
    /**
     * Still several left: only **the one clearly nearest the fill price**
     * counts.
     *
     * Why it's safe to relax one notch from "only claim if unique" here: most
     * candidates' protection legs are far from this fill (old closed
     * positions, other price levels), the trigger price is itself a precise
     * fingerprint, and the leg that fired this child order usually matches
     * the fill price most tightly. (A case hit on 2026-09-15: two same-qty
     * test positions within two minutes, SLs at 75,689 and 75,621, fill at
     * 75,572 — the strictly-unique criterion would claim neither.)
     *
     * "Clearly" = the runner-up is at least twice as far. When the difference
     * isn't clear it still fails closed: guessing wrong then would book a
     * close to another strategy.
     *
     * **State the residual risk precisely** (#1014): the basis here used to be
     * "Bitget's attached presets are position-level, at most one alive per
     * (contract, side)"; #1012's measurements overturned that — presets take
     * effect per order, several main orders' presets can be **alive at the
     * same time**, and "the nearest" may be a main order whose preset is
     * still resting and never triggered. Most of the time a tie saves it:
     * the snapshot mirror / amendment audit / sightings attach to every
     * candidate by **position**, so several main orders on the same position
     * all get the price that really triggered, distances equal → no claim.
     * Misattribution is left with only a narrow slot: same qty (otherwise the
     * same-qty preference already separates them), trigger prices within
     * tolerance of each other, and those legs **never yet in a snapshot**
     * (triggered right after being placed, leaving each only its frozen
     * declaration as fingerprint).
     */
    const ranked = pool
      .map((p) => ({ p, d: fingerprintOf(p) ?? Number.POSITIVE_INFINITY }))
      .sort((a, b) => a.d - b.d);
    const best = ranked[0];
    const runnerUp = ranked[1];
    if (!best || !runnerUp) return best?.p;
    // `best.d < runnerUp.d` isn't redundant: when two candidates' trigger
    // prices are identical both distances are 0, and the ratio alone
    // (0 × 2 ≤ 0) would judge "clearly nearer", which is precisely the tie
    // that most needs rejecting
    return best.d < runnerUp.d && best.d * NEAREST_PARENT_MARGIN <= runnerUp.d
      ? best.p
      : undefined;
  };

  /**
   * **The third key: match triggered child orders by order intent** (Bitget's
   * only way out).
   *
   * Measured on Bitget demo trading 2026-09-12: after a plan order placed by
   * Hoko triggered, the execution order the exchange placed has
   * `clientOid` = **an exchange-made numeric id** (`1482620457224388609`), not
   * the `hk…` we sent; Bitget has no `algoClOrdId` field at all. Both id keys
   * fail together — and that close stays a fill from elsewhere of unknown
   * origin in-app forever.
   *
   * Criteria (same discipline as planIntentMatches, only the comparison
   * target changes from "in-flight orders" to "triggered child orders"):
   * 1. the child order is **not** of a known non-trigger kind (same as the
   *    fourth key, see mayBeTriggerChild — this also used to hardcode
   *    `kind === 'trigger'`, the same-shaped hole as #344: when the order type
   *    can't be determined the whole key fails silently, and
   *    "undeterminable" only grows as exchanges add new enums);
   * 2. the ledger row's intent snapshot matches on all three of **contract +
   *    side + qty**;
   * 3. the child's creation time is no earlier than when the ledger row was
   *    stored (can't claim an order older than the plan);
   * 4. that plan order is **no longer in the exchange's open list** (it really
   *    was consumed);
   * 5. **unique candidate** — more than one row → rather not claim this round
   *    (same convergence definition as resolvePlanLedger: misattribution is
   *    worse than failing to claim; the latter is just one row fewer, the
   *    former books a close to another strategy); the only exception is
   *    criterion 6's "countable one-to-one correspondence".
   * 6. **N child orders ↔ N ledger rows with identical intent** (#347):
   *    re-attach is **per lot**, and two lots with the same cost price and qty
   *    produce two plan orders identical on (contract, side, qty); their
   *    trigger prices are identical too, so they **get hit together in the
   *    same round**. Criterion 5's "unique" then never holds
   *    (`spentPlanOrderIds` can't converge either — both vanish from the open
   *    list together), and **neither child order can be claimed**, which is
   *    one real shape of "nothing shows in-app after re-attached protection
   *    triggers".
   *
   *    The condition to let it through is **countability**: the number of
   *    child orders reaching this key this round with the same intent
   *    signature = the number of still-claimable ledger rows under that
   *    signature. Equal means a one-to-one correspondence, and which card goes
   *    to which child order makes no difference on any observable dimension
   *    (all three equal = everything we can compare has been compared);
   *    unequal means at least one's counterpart isn't in this round (e.g. one
   *    was cancelled — the ledger has no canceled state, so cancelled rows
   *    stay `placed` forever), and it still fails closed.
   *
   * Without the full in-flight set (read failed/not passed) the whole step is
   * skipped: inferring "which ones triggered" from an incomplete set would
   * mistake still-resting orders for triggered ones (same definition as
   * reapSpentOcoGroups).
   */
  /**
   * Intent signature: the three items the third key compares (contract + side
   * + qty).
   *
   * Qty counts as the same signature only when **exactly equal** after
   * `Number()` normalization, while the match itself uses `sameDecimal`
   * (with a 1e-9 relative tolerance). The two not being exactly equivalent is
   * **intentional**: when two quantities within 1e-9 land in different
   * buckets, the counts don't match → fall back to fail-closed, exactly the
   * safe direction; merging them into one bucket is what would hand out an
   * extra card.
   */
  const intentSignature = (o: Order): string =>
    `${o.ref.symbol}|${o.side}|${Number(o.quantity)}`;

  /**
   * Child orders **that will actually reach the third key** this round,
   * counted per intent signature (criterion 6's denominator).
   *
   * The three pre-filters must be verbatim the same as the preconditions in
   * the claim main loop below, otherwise the count isn't over the same batch:
   * ones with local rows (orders we sent ourselves) and ones taken by the
   * first/second keys never reach here, and counting them would inflate the
   * "one-to-one correspondence" falsely, handing an extra card to a child
   * order that doesn't match.
   */
  const intentChildCount = new Map<string, number>();
  for (const o of list) {
    if (!mayBeTriggerChild(o)) continue;
    if (localByExId.has(o.orderId)) continue;
    if (o.algoClientOrderId && localByClId.has(o.algoClientOrderId)) continue;
    if (claimKeysOf(o).some((k) => planByClId.has(k))) continue;
    const sig = intentSignature(o);
    intentChildCount.set(sig, (intentChildCount.get(sig) ?? 0) + 1);
  }
  /**
   * Cards handed out this round by "one-to-one correspondence", counted per
   * intent signature (see the tail of matchPlanByIntent)
   */
  const handedOut = new Map<string, number>();

  const matchPlanByIntent = (o: Order): (typeof ledger)[number] | undefined => {
    if (!mayBeTriggerChild(o)) return undefined;
    const live = opts.livePlanOrderIds;
    if (!live) return undefined;
    const hits = ledger.filter((r) => {
      if (usedPlanIds.has(r.id)) return false;
      /**
       * Only rows that are **placed with a planOrderId**. Criterion 4's "not in
       * the open list = consumed" presumes we know what it's called on the
       * exchange; `ack_unknown` rows have no planOrderId, and their "not in the
       * open list" is only because they can't be looked up — the order itself
       * may well still be resting.
       * Letting them in as candidates would claim a same-params trigger order
       * the user placed in the exchange app onto them: the row is advanced to
       * triggered, the real ack can never be closed out (resolvePlanLedger
       * only closes out ack_unknown), and the real child order can never be
       * claimed (orders_plan_request_uq).
       */
      if (r.status !== 'placed' || !r.planOrderId) return false;
      if (live.has(r.planOrderId)) return false;
      const intent = r.request as PerpPlanIntent | null;
      if (!intent) return false;
      return (
        intent.symbol === o.ref.symbol &&
        intent.side === o.side &&
        sameDecimal(intent.quantity, o.quantity) &&
        o.createdTs >= r.createdAt.getTime()
      );
    });
    /**
     * First look among "the batch that just vanished this round": cancelled
     * same-params plan orders stay in the ledger forever (`placed` has no
     * canceled state), and under the loose criterion candidates soon stop
     * being unique. Narrowing to those actually consumed this round usually
     * leaves 0 or 1.
     * Only when that can't converge to a unique answer fall back to the loose
     * criterion — which also requires uniqueness; rather not claim than claim
     * wrong.
     */
    const spent = opts.spentPlanOrderIds;
    if (spent) {
      const tight = hits.filter(
        (r) => r.planOrderId && spent.has(r.planOrderId),
      );
      if (tight.length === 1) return tight[0];
      /**
       * One-to-one correspondence (criterion 6). `handedOut` records **the
       * number of cards already handed out via this path this round**: `hits`
       * already filtered out rows in `usedPlanIds`, so `tight.length` shrinks
       * as cards are dealt, and comparing it directly with the child count
       * would mismatch from the second card on.
       *
       * The deal order is sorted deterministically by (storage time, id)
       * **only for reproducibility**, carrying no attribution meaning — rows
       * equal on all three items can't be told apart anyway.
       */
      const sig = intentSignature(o);
      const paired = tight.length + (handedOut.get(sig) ?? 0);
      if (tight.length > 1 && intentChildCount.get(sig) === paired) {
        const pick = [...tight].sort(
          (a, b) =>
            a.createdAt.getTime() - b.createdAt.getTime() ||
            (a.id < b.id ? -1 : 1),
        )[0];
        if (pick) {
          handedOut.set(sig, (handedOut.get(sig) ?? 0) + 1);
          return pick;
        }
      }
    }
    return hits.length === 1 ? hits[0] : undefined;
  };

  /**
   * Whether a claimed parent passes its **strategy attribution**
   * (`template_id` / `template_version`) on to the child: only when this
   * protection leg really was **declared by the parent itself**.
   *
   * The main order the fourth key finds may be **mirror-only** — it never
   * declared a single native leg (`orders.raw.tpsl` empty), and became a
   * candidate because "the position it's in currently has legs" (#347). That
   * leg was attached afterwards, or even placed by the user in the exchange
   * app, and has nothing to do with the template this main order used.
   * Copying its `template_id` would count an unrelated close toward that
   * template's track record when the review groups by strategy — and no place
   * would ever report this error.
   *
   * Environment (`simulated`) and margin mode are inherited as usual: those
   * are facts of "what this position is", not "whose strategy this close
   * counts for".
   */
  const strategyOf = (
    owner:
      | NonNullable<ClaimCandidate['parent']>
      | (typeof attachedParents)[number],
    attachedParent: (typeof attachedParents)[number] | undefined,
  ): NonNullable<ClaimCandidate['parent']> =>
    attachedParent && nativeDeclaredLegs(attachedParent.raw).length === 0
      ? { ...owner, templateId: null, templateVersion: null }
      : owner;

  /**
   * Claim candidates: keys are matched here, **row shape and ledger advance
   * live in the core** (claimChildOrders in @hoko/tpsl-domain, shared with
   * engine's OKX fast path).
   * This layer only decides "whose child order is this" — which needs a full
   * sync round's context (full order history, full in-flight plan order set,
   * last round's snapshot mirror) that the core neither has nor should have.
   */
  const candidates: ClaimCandidate[] = [];
  /**
   * Child order exchange id → which leg was hit (the notification copy needs
   * it; see inferClaimedLeg)
   */
  const legByExId = new Map<string, 'tp' | 'sl'>();
  /**
   * Child order exchange id → the position it closed, for children claimed
   * **without a parent order** (second/third key): the notification threads
   * by position then (see protectionThreadKey)
   */
  const slotByExId = new Map<string, PositionSlot>();
  for (const o of list) {
    if (candidates.length >= CLAIM_LIMIT) break;
    // Already has a local row = an order we sent ourselves; don't insert again
    if (localByExId.has(o.orderId)) continue;
    const keys = claimKeysOf(o);
    /**
     * The first key: the main order's clOrdId. **Valid only when it comes
     * from `algoClientOrderId`** — a `clientOrderId` directly equal to some
     * local order's clOrdId means this row is that order itself (the exId
     * above didn't match only because it isn't backfilled locally yet), not
     * its child.
     * Without this distinction every ordinary order would get another row as
     * "its own child order".
     */
    const parent = o.algoClientOrderId
      ? localByClId.get(o.algoClientOrderId)
      : undefined;
    const planRow =
      keys.map((k) => planByClId.get(k)).find(Boolean) ?? matchPlanByIntent(o);
    // The fourth key is tried only when none of the first three hit (it's the
    // weakest criterion of them)
    const attachedParent =
      parent || planRow ? undefined : matchAttachedParent(o);
    // Unclaimable = truly an order from elsewhere; not backfilled
    if (!parent && !planRow && !attachedParent) continue;
    // This row is the local order itself
    if (localByClId.has(o.clientOrderId)) continue;
    if (planRow) usedPlanIds.add(planRow.id);
    if (attachedParent) usedParentIds.add(attachedParent.id);

    const owner = parent ?? attachedParent;
    // The leg kind is decided here: only at this point do we have the
    // parent's raw and the mirrored legs of its position
    // (the core's ClaimParentRef carries neither)
    const leg =
      inferClaimedLeg(
        o,
        owner?.raw,
        attachedParent ? mirrorLegsOf(attachedParent) : [],
      ) ?? planIntentLeg(o, planRow?.request);
    if (leg) legByExId.set(o.orderId, leg);
    if (!owner) {
      const slot = claimedChildPositionSlot(account.id, o, planRow?.request);
      if (slot) slotByExId.set(o.orderId, slot);
    }
    candidates.push({
      order: o,
      parent: owner ? strategyOf(owner, attachedParent) : null,
      planRequestId: planRow?.id ?? null,
    });
  }

  /**
   * **Also store the nature on our own orders** (not claiming, but it's in
   * the same batch of data).
   *
   * Bitget's fill rows don't carry "liquidation/settlement/conditional
   * trigger" — that's on the order's `delegateType`/`execType` (measured on
   * demo trading 2026-09-12: 32 of 38 order history rows yield a nature,
   * value range normal/trigger). Without this step, if an order Hoko sent was
   * liquidated, neither order history nor fill history would mark it at all.
   *
   * **Only fills empty values** (`exec_kind is null`): existing conclusions
   * aren't overwritten, same as the registered tri-state handling — failing
   * to read it this round shouldn't erase last round's confirmation.
   */
  const kindByLocalId = new Map<string, ExecKind>();
  for (const o of list) {
    if (!o.kind) continue;
    const local =
      localByExId.get(o.orderId) ?? localByClId.get(o.clientOrderId);
    if (local) kindByLocalId.set(local.id, o.kind);
  }
  for (const [localId, kind] of kindByLocalId) {
    await db
      .update(orders)
      .set({ execKind: kind })
      .where(and(eq(orders.id, localId), isNull(orders.execKind)));
    // Fill-side sync: when the fill row itself lacks this dimension, follow
    // the order row
    await db
      .update(fills)
      .set({ execKind: kind })
      .where(and(eq(fills.orderId, localId), isNull(fills.execKind)));
  }

  const { claimed, claimedRows } = await claimChildOrders(
    db,
    {
      id: account.id,
      userId: account.userId,
      exchange: account.exchange,
      simulated: account.simulated,
    },
    candidates,
  );

  await notifyClaimed(account, candidates, claimedRows, legByExId, slotByExId);

  const repaired = await repairFillAttribution(account, marketType);
  return { claimed, repaired, scanned: list.length };
}

/**
 * Claimed child orders → push a notification.
 *
 * ## Why this must exist
 * "The one the exchange executed itself" has **no event source at all**
 * in-app: platform-side conditional orders have `notifyConditionalExecuted`
 * (sent when engine places on our behalf), local orders have fill reports
 * (`notifyOrderFill`, criterion "filled qty went up"), while claimed rows are
 * **inserted directly as terminal in one go** — neither through engine nor
 * seen by reconciliation as "filled qty increased". So after a stop-loss the
 * user set in Hoko takes out the position, the phone stays silent. The
 * 2026-09-15 user feedback "止损触发但没有推送止损消息" (stop-loss triggered
 * but no stop-loss push) is about exactly this.
 *
 * ## Only push the ones really newly inserted
 * The criterion is `claimedRows` (rows really inserted this round), not the
 * candidate set: hitting the unique key means a previous round already
 * claimed and pushed it. This is the same idempotency as
 * `emitNotification`'s "send only if inserted" — each layer holds on its own,
 * with the dedup key as one more backstop.
 *
 * Failures only warn: a notification failing to send must never take down the
 * sync path (same definition as notify-events' safeEmit; the extra layer here
 * is because one item blowing up in a batch shouldn't drag down the rest).
 */
async function notifyClaimed(
  account: AccountRow,
  candidates: ClaimCandidate[],
  claimedRows: { id: string; exchangeOrderId: string | null }[],
  legByExId: ReadonlyMap<string, 'tp' | 'sl'>,
  slotByExId: ReadonlyMap<string, PositionSlot> = new Map(),
): Promise<void> {
  if (claimedRows.length === 0) return;
  const byExId = new Map(candidates.map((c) => [c.order.orderId, c] as const));
  for (const row of claimedRows) {
    const candidate = row.exchangeOrderId
      ? byExId.get(row.exchangeOrderId)
      : undefined;
    if (!candidate) continue;
    const o = candidate.order;
    /**
     * **Only push the recent ones**. Claiming backfills a whole history window
     * (90 days on the first round), so an account running this version for the
     * first time claims dozens of old child orders at once — pushing "止损已
     * 触发" (Stop-loss triggered) for each would bombard the user's phone with
     * months-old events about positions long gone. Order history gets
     * backfilled as it should (those are facts); notifications only serve
     * "now".
     *
     * The criterion is **the exchange-side fill time**, not local storage
     * time: the latter always equals "just now", which would be no criterion
     * at all.
     */
    // updatedTs is the fill/close-out time: a limit child order may rest for
    // hours before filling, and going by placement time would treat "a
    // stop-loss that just filled" as old news and send no notification
    const recent =
      Date.now() - (o.updatedTs ?? o.createdTs) <= NOTIFY_MAX_AGE_MS;
    // Only a parentless entry writes its round; everything else merely reads
    // one, and nothing reads that answer when no notice goes out
    if (!recent && (candidate.parent || o.reduceOnly)) continue;
    try {
      /**
       * Parentless perp children: a filled entry opens its round here (its
       * notice is the round's anchor); protection asks the round whether to
       * speak at all.
       *
       * The entry's round is opened **before** the age gate: after an outage
       * longer than it, the snapshot has already recorded the position this
       * plan order opened as external, and this claim is the only thing that
       * would ever upgrade it (see claimedChildPositionThread).
       *
       * This runs **after** this sync round's snapshot commit
       * (syncPerpActivity commits positions before claiming), so the round
       * may already reflect the position this child changed. What still
       * holds:
       * - a stop-loss that just flattened the position finds its own round:
       *   endPositionRounds keeps the row (held = false), and the thread
       *   lookup reads ended rows too;
       * - an entry the snapshot saw first was recorded as external; the
       *   claim upgrades it to hoko because the round's epoch (the
       *   snapshot's local readAt) is at or after the child's `createdTs`.
       *   That compares the exchange's clock with ours: an exchange clock
       *   running ahead by more than the gap between the child's creation
       *   and our read leaves the round external (muted). Only a child
       *   created within that skew (normally well under a second) of the
       *   snapshot read is exposed; not compensated for, since a fixed
       *   allowance would also adopt positions opened elsewhere just before
       *   a Hoko add.
       *
       * A failure here must not cost the notice (it is the only record the
       * user gets of an exchange-executed order): send it ungrouped, as
       * engine's fast path does.
       */
      const positionThread = candidate.parent
        ? undefined
        : await claimedChildPositionThread(db, {
            slot: slotByExId.get(o.orderId),
            reduceOnly: o.reduceOnly,
            filledQuantity: o.filledQuantity,
            claimedOrderId: row.id,
            filledAt: o.updatedTs,
            placedAt: o.createdTs,
          }).catch((e): PositionThread => {
            console.warn(
              `[claim-orders] position round failed order=${row.id}, notifying ungrouped: ${errMsg(e)}`,
            );
            return { send: true, threadKey: undefined };
          });
      if (!recent) continue;
      await notifyExchangeTriggerExecuted({
        userId: account.userId,
        exchangeAccountId: account.id,
        exchange: account.exchange,
        // Environment from the copy frozen on the parent (same as the claimed
        // row itself); only without a parent fall back to the account's
        // current value
        simulated: candidate.parent?.simulated ?? account.simulated,
        marketType: o.ref.marketType,
        symbol: o.ref.symbol,
        exchangeOrderId: o.orderId,
        ...(legByExId.get(o.orderId)
          ? { leg: legByExId.get(o.orderId) as 'tp' | 'sl' }
          : {}),
        reduceOnly: o.reduceOnly,
        // Side determines the PnL sign (for reduce-only, sell = close long)
        side: o.side,
        filledQuantity: o.filledQuantity,
        ...(o.avgFillPrice ? { avgFillPrice: o.avgFillPrice } : {}),
        status: o.status,
        // Exchange-side fill time: decides whether the position snapshot is
        // old enough (a late claim reads the post-close copy)
        filledAt: o.updatedTs,
        ...(candidate.parent ? { parentOrderId: candidate.parent.id } : {}),
        positionThread,
      });
    } catch (e) {
      console.warn(
        `[claim-orders] notify failed order=${row.id} ex=${row.exchangeOrderId ?? '-'}: ${errMsg(e)}`,
      );
    }
  }
}

/**
 * **Which leg** fired this child order: TP, SL, or can't tell.
 *
 * Two tiers of criteria, rather blank than wrong (saying it backwards is worse
 * than saying nothing — the user would think they're making money):
 * 1. the exchange says it outright (Bitget's `delegateType`, see
 *    bitgetTriggerLeg);
 * 2. fall back to inferring by price: among the legs the parent **can show**,
 *    whichever trigger price the fill is nearer to. With only one leg, that's
 *    the answer (the most common shape: only an SL attached). No parent,
 *    missing fill price, or two legs equally near — always blank.
 *
 * Legs come from **the same two sources** as the trigger price fingerprint
 * (#347): the declaration frozen at placement + the legs the position
 * currently has in last round's snapshot. Without the second source,
 * re-attached protection (empty frozen declaration), even when claimed back,
 * could only say a vague "已触发" (Triggered) in the notification — and that's
 * exactly the newly claimed batch.
 *
 * Exported **only for testability**: getting it backwards raises no error
 * anywhere; just those two words in the notification are reversed.
 */
export function inferClaimedLeg(
  o: Order,
  parentRaw: unknown,
  mirrorLegs: readonly { leg: PerpTpslLeg['leg']; triggerPrice: string }[] = [],
): 'tp' | 'sl' | undefined {
  if (o.triggerLeg) return o.triggerLeg;
  const legs = [...nativeDeclaredLegs(parentRaw), ...mirrorLegs];
  if (legs.length === 0) return undefined;
  if (legs.length === 1) return legs[0]?.leg === 'takeProfit' ? 'tp' : 'sl';
  const px = Number(o.avgFillPrice ?? o.price ?? Number.NaN);
  if (!Number.isFinite(px) || px <= 0) return undefined;
  let best: { leg: 'tp' | 'sl'; d: number } | undefined;
  let tie = false;
  for (const l of legs) {
    const d = Math.abs(Number(l.triggerPrice) - px);
    if (!Number.isFinite(d)) continue;
    if (!best || d < best.d) {
      best = { leg: l.leg === 'takeProfit' ? 'tp' : 'sl', d };
      tie = false;
    } else if (d === best.d) {
      tie = true;
    }
  }
  return tie ? undefined : best?.leg;
}

/**
 * Which leg a child order claimed **through the plan ledger** was: the
 * fallback for inferClaimedLeg, which only knows the exchange's own label,
 * the parent order's declared legs and the position mirror — a Bitget
 * trigger-type plan order placed on the position has none of the three, so
 * every staged take-profit set in Hoko was announced as the generic
 * "保护单已触发" (protection order triggered) (production 2026-10-31, #1337).
 *
 * The ledger's intent snapshot knows the side and the direction inferred at
 * placement (`triggerDirection`, kept in step by amends since #1335): a
 * reduce-only sell closes a long, so rising to the trigger banks profit and
 * falling to it stops a loss; a reduce-only buy closes a short, the other
 * way round. Without a direction (rows stored before it existed) say
 * nothing — the same discipline as inferClaimedLeg: a wrong side is worse
 * than a blank. Pure, exported for unit tests.
 */
export function planIntentLeg(
  o: Pick<Order, 'side' | 'reduceOnly'>,
  request: unknown,
): 'tp' | 'sl' | undefined {
  if (!o.reduceOnly || !request || typeof request !== 'object') {
    return undefined;
  }
  const direction = (request as { triggerDirection?: unknown })
    .triggerDirection;
  if (direction !== 'risesTo' && direction !== 'fallsTo') return undefined;
  const closesLong = o.side === 'sell';
  return (direction === 'risesTo') === closesLong ? 'tp' : 'sl';
}

/**
 * Restore attribution in place for **already stored fills**.
 *
 * Claiming and fill fetching are two independent incremental streams with no
 * fixed order: the fills endpoint is often faster than the order history
 * endpoint, so the child order's fills land first as `source='external'`,
 * and by the time the next round's claim inserts the child order, those fill
 * rows are already in the DB and `onConflictDoNothing` won't touch them.
 *
 * Without this step, "the stop-loss the user set in Hoko took out the
 * position" still doesn't show in fill history — the claim only added the
 * order row, while the fill half remains under "elsewhere".
 *
 * **Only repairs toward hoko, never the reverse**: `external → hoko` is based
 * on "we found our own order row", which is conclusive; the reverse, hoko →
 * external, is never right in any case.
 *
 * ⚠️ For fills already consumed by the lot ledger, `position_lots.source`
 * isn't rewritten along (a lot's source is frozen at creation). This is a
 * deliberate trade-off: the vast majority of claimed child orders are
 * **close** orders, producing only write-off rows, no lots; rewriting
 * historical lots for the rare opening child order would need a
 * "re-projection" path costing far more than it gains.
 */
async function repairFillAttribution(
  account: AccountRow,
  marketType: MarketType,
): Promise<number> {
  const repaired = await db
    .update(fills)
    .set({
      orderId: sql`${orders.id}`,
      source: 'hoko',
      // Store the nature too: Bitget's fill rows carry no
      // liquidation/trigger flag; that's on the order's delegateType (see
      // bitgetOrderKind)
      execKind: sql`coalesce(${fills.execKind}, ${orders.execKind})`,
      reduceOnly: sql`coalesce(${fills.reduceOnly}, ${orders.reduceOnly})`,
      /**
       * Margin mode likewise follows the order row (#768). It's the lot
       * ledger's fourth projection key: it used to be missed here, so a
       * claimed child order's fills restored to hoko still had
       * `margin_mode=null`, and the projection could only guess the bucket
       * from the snapshot; with both cross and isolated present it was
       * ambiguous → PnL overwritten as unknown.
       * 2026-09-30 in production, a Bitget COMP isolated order hit by its own
       * TP left all 38 write-off rows "无法归因" (unattributable), though
       * open price, close price and fees were all present.
       */
      marginMode: sql`coalesce(${fills.marginMode}, ${orders.marginMode})`,
    })
    .from(orders)
    .where(
      and(
        eq(fills.exchangeAccountId, account.id),
        eq(fills.marketType, marketType),
        eq(fills.source, 'external'),
        isNull(fills.orderId),
        eq(orders.exchangeAccountId, account.id),
        eq(orders.origin, 'exchange'),
        eq(sql`${fills.exchangeOrderId}`, orders.exchangeOrderId),
      ),
    )
    .returning({ id: fills.id });
  return repaired.length;
}

/**
 * Ids of parents that "only hedged, opened nothing" (#562's criterion; the
 * offsetOnlyParents comment in claimFromHistory has the full rationale).
 * Exported separately only so probes and tests can call it directly.
 *
 * **A write-off row counts only when the written-off lot has the same margin
 * mode as the parent** (#580). The lot ledger is FIFO per (contract, side),
 * not split by margin mode; while in OKX net mode, cross and isolated on the
 * same contract are two independent positions (measured on demo trading
 * 2026-09-27: with an existing isolated short, a cross buy opens a separate
 * cross long instead of hedging). In a round where the snapshot lags fills
 * (the product path catchUpPerpFills: the re-attach gate projects in place
 * using last round's snapshot) `hedged` can't be determined, so the cross buy
 * is recorded as writing off the isolated short lots, the write-off qty adds
 * up to the filled qty — the real main order is excluded as a hedge, its
 * attached stop-loss child order can't be claimed, with no alert at all;
 * the write-off rows are already stored, so every round after is the same
 * (apps/api/scripts/probe-580-cross-isolated-offset.ts).
 *
 * A lot's margin mode first comes from the order that opened it
 * (`orders.margin_mode`, declared at placement, trustworthy), and only
 * without one (lots from elsewhere) from the snapshot value frozen on the lot
 * row; if either the parent or the lot side doesn't know its mode, that
 * write-off doesn't count — same definition as #562: unreadable means not
 * excluded on this basis.
 */
export async function offsetOnlyParentIds(args: {
  account: { id: string };
  marketType: MarketType;
  positionMode: { mode: PerpPositionMode; since: Date } | undefined;
  parents: readonly {
    id: string;
    createdAt: Date;
    filledQuantity: string;
    marginMode: 'cross' | 'isolated' | null;
  }[];
}): Promise<Set<string>> {
  const out = new Set<string>();
  const positionMode = args.positionMode;
  const judged =
    args.marketType === 'perp' && positionMode?.mode === 'one_way'
      ? args.parents.filter(
          (p) =>
            p.marginMode !== null &&
            p.createdAt.getTime() >= positionMode.since.getTime(),
        )
      : [];
  if (!judged.length) return out;
  const parentFills = await db
    .select({ id: fills.id, orderId: fills.orderId })
    .from(fills)
    .where(
      and(
        eq(fills.exchangeAccountId, args.account.id),
        inArray(
          fills.orderId,
          judged.map((p) => p.id),
        ),
      ),
    );
  const fillIds = parentFills.map((f) => f.id);
  if (!fillIds.length) return out;
  const lotOrders = alias(orders, 'lot_order');
  const closedRows = await db
    .select({
      fillId: positionLotCloses.closeFillId,
      qty: positionLotCloses.qty,
      lotMarginMode: positionLots.marginMode,
      lotOrderMarginMode: lotOrders.marginMode,
    })
    .from(positionLotCloses)
    .innerJoin(positionLots, eq(positionLots.id, positionLotCloses.lotId))
    .leftJoin(lotOrders, eq(lotOrders.id, positionLots.orderId))
    .where(
      and(
        eq(positionLotCloses.exchangeAccountId, args.account.id),
        inArray(positionLotCloses.closeFillId, fillIds),
      ),
    );
  const orderOfFill = new Map(parentFills.map((f) => [f.id, f.orderId]));
  const modeOf = new Map(judged.map((p) => [p.id, p.marginMode]));
  const closedQtyBy = new Map<string, number>();
  for (const c of closedRows) {
    const orderId = c.fillId ? orderOfFill.get(c.fillId) : undefined;
    if (!orderId) continue;
    const lotMode = c.lotOrderMarginMode ?? c.lotMarginMode;
    if (!lotMode || lotMode !== modeOf.get(orderId)) continue;
    closedQtyBy.set(orderId, (closedQtyBy.get(orderId) ?? 0) + Number(c.qty));
  }
  for (const p of judged) {
    const filled = Number(p.filledQuantity);
    const closed = closedQtyBy.get(p.id) ?? 0;
    // Only "all write-offs" when the write-off qty adds up to the filled qty
    // (relative 1e-9 tolerance, same as sameDecimal)
    if (filled > 0 && closed >= filled * (1 - 1e-9)) out.add(p.id);
  }
  return out;
}
