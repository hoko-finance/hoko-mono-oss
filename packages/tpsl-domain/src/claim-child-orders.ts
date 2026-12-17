import type { Db } from '@hoko/db';
import { schema } from '@hoko/db';
import type { ExchangeId, Order } from '@hoko/schemas';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';

const { conditionalOrders, orders, perpPlanOrderRequests } = schema;

/**
 * The **core** of "an exchange-placed child order → local `orders` row +
 * ledger advance + binding platform legs to the source order": api's sync
 * claim (`claimExchangeOrders`) and engine's OKX fast path share this one
 * implementation.
 *
 * ## Why extract it
 * Today claiming runs only in api's perp/option sync (every 60s, more often
 * while the panel is open). Once plan orders carry platform legs, that cycle
 * becomes a **naked-protection window**: a market-execution plan order is a
 * full position the moment it triggers, and from fill to platform-leg
 * activation is one to two sync cycles at worst, with no stop-loss in
 * between. OKX has a shortcut (`order-algo` details carry `ordIdList`, so
 * engine can `getOrder` the child itself), so engine must be able to claim
 * too.
 *
 * And `apps/engine` **cannot import `apps/api`** (sharing stops at packages,
 * see this package's header). Copying the "row shape" has a concrete cost:
 * if either side misses a column (the derivation rules for `simulated` /
 * `template_id` / `client_order_id`), **the same exchange child order lands
 * as two different local rows depending on the path** — which
 * `orders_plan_request_uq` then collapses to one, so which copy survives
 * depends on who runs first, and strategy attribution, environment badge,
 * and margin mode in reviews all drift with it.
 *
 * ## What is extracted and what isn't
 * Only **row shape and ledger advance** are extracted (this file).
 * **Claim keys are not**: OKX's `algoClOrdId` lookup and Bitget's intent
 * triple + "just disappeared this round" convergence (`matchPlanByIntent`)
 * stay in api — they rely on context only a full sync round has (the full
 * order history, all in-flight plan orders, the previous snapshot mirror),
 * which engine's fast path neither has nor needs; moving them here would
 * only make this package depend on the sync chain. Each caller matches the
 * keys itself and hands the **resolved result** (parent order / ledger row)
 * to the core.
 *
 * ## Idempotency
 * Each of the three writes converges on its own, so repeated calls (two
 * instances claiming the same child concurrently, or a sync round re-run)
 * never leave a second copy:
 * - Row insert: `orders_plan_request_uq` (one ledger row claims only one
 *   child) + the UNIQUE on `client_order_id` (derived from the exchange
 *   order id); a key collision means `onConflictDoNothing`;
 * - Ledger: advances only `status in ('placed','ack_unknown')`; rows already
 *   `triggered` stay put;
 * - Leg binding: writes only when `source_order_id is null`, so a bound leg
 *   isn't bumped by a second `revision+1` (which would make a concurrent
 *   amend CAS miss for no reason).
 */

export interface ClaimAccountRef {
  id: string;
  userId: string;
  exchange: ExchangeId;
  /**
   * The account's current environment. Used as the child row's `simulated`
   * **only when there is no parent** — with a parent, environment is frozen
   * from the parent (rebinding flips this bit on the account, and historical
   * orders' basis must not be rewritten retroactively; see the
   * orders.simulated comment).
   */
  simulated: boolean;
}

/**
 * The local parent order resolved (present only when the attached-with-order
 * key hits). The child inherits environment and strategy attribution from
 * it: the trade a stop-loss closed must be attributed to the template that
 * placed it, so reviews grouped by strategy line up.
 */
export interface ClaimParentRef {
  id: string;
  simulated: boolean;
  templateId: string | null;
  templateVersion: number | null;
  marginMode: 'cross' | 'isolated' | null;
}

export interface ClaimCandidate {
  /** The exchange-side child order (adapter-normalized Order) */
  order: Order;
  /** Local parent order resolved by the first key; empty if none */
  parent?: ClaimParentRef | null;
  /**
   * Plan-order ledger row id resolved by the second/third key; empty if none
   */
  planRequestId?: string | null;
  /**
   * Which path this child was claimed through, stored in
   * `orders.raw.claimedFrom` (for debugging). Default `orderHistory` = found
   * by api sync scanning order history; engine passes `planTriggerProbe`
   * when it found it by probing OKX `ordIdList` — both paths produce the
   * same row shape, but their sources shouldn't be conflated.
   */
  claimedFrom?: 'orderHistory' | 'planTriggerProbe';
}

export interface ClaimChildOutcome {
  /**
   * Child rows actually inserted this time (duplicate claims hitting the
   * unique key are not counted)
   */
  claimed: number;
  /**
   * The rows actually inserted this time (detail of `claimed`). Callers use
   * it to send notifications — "the stop-loss the user set in Hoko closed
   * the position" must be pushed, and the **only** check that guarantees a
   * single push is "it really got inserted this round": duplicate claims
   * hitting the unique key get no row, so they don't notify again (same
   * basis as emitNotification's "send only if the insert succeeded").
   */
  claimedRows: { id: string; exchangeOrderId: string | null }[];
  /** Ledger rows advanced to `triggered` */
  ledgerAdvanced: number;
  /**
   * Platform legs that got `source_order_id` filled in (plan-order platform
   * legs, see the comment below)
   */
  legsBound: number;
}

const EMPTY: ClaimChildOutcome = {
  claimed: 0,
  claimedRows: [],
  ledgerAdvanced: 0,
  legsBound: 0,
};

/**
 * Child orders have **no clOrdId of their own** on the exchange side, while
 * this local column is NOT NULL + UNIQUE (idempotency key). Derive a
 * deterministic value from the exchange order id: the `x:` prefix separates
 * it from the business ids we generate (those are dashless uuids), and a
 * repeated claim hitting the unique key means "already claimed", converging
 * via `onConflictDoNothing` — the same idempotency scheme as fills.
 *
 * **The derivation rule lives only here**: if api and engine each wrote it,
 * the same child would land as two different client_order_ids depending on
 * who ran first, the unique key couldn't stop it, and the same close would
 * appear twice in order history.
 */
export function exchangeChildClientOrderId(
  accountId: string,
  exchangeOrderId: string,
): string {
  return `x:${accountId.slice(0, 8)}:${exchangeOrderId}`;
}

/**
 * Candidate → `orders` row to insert. **The single shape definition of
 * claimed rows** (exported so callers can peek at what will be inserted when
 * needed, not as a hook for modifying it again).
 */
export function claimedChildOrderRow(
  account: ClaimAccountRef,
  candidate: ClaimCandidate,
): typeof orders.$inferInsert {
  const { order: o, parent, planRequestId } = candidate;
  return {
    userId: account.userId,
    exchangeAccountId: account.id,
    exchange: account.exchange,
    // Environment frozen from the claimed parent / ledger's account; with no
    // parent, use the account's current value
    simulated: parent?.simulated ?? account.simulated,
    marketType: o.ref.marketType,
    symbol: o.ref.symbol,
    exchangeOrderId: o.orderId,
    clientOrderId: exchangeChildClientOrderId(account.id, o.orderId),
    side: o.side,
    type: o.type,
    price: o.price ?? null,
    quantity: o.quantity,
    filledQuantity: o.filledQuantity,
    avgFillPrice: o.avgFillPrice ?? null,
    status: o.status,
    reduceOnly: o.reduceOnly,
    origin: 'exchange' as const,
    execKind: o.kind ?? null,
    parentOrderId: parent?.id ?? null,
    planRequestId: planRequestId ?? null,
    // Strategy attribution inherited from the parent: when reviews group by
    // strategy, the trade a stop-loss closed belongs to the template that
    // placed it (same basis as close orders placed by engine)
    templateId: parent?.templateId ?? null,
    templateVersion: parent?.templateVersion ?? null,
    /**
     * Parent first, then the child order's own read-back. A TP/SL set on the
     * position after opening has **no parent**; with only the parent here the
     * row (and, via repairFillAttribution, its fills) stayed null, and the
     * #768 recompute — which requires a known fill mode — never upgraded the
     * closes its fills had projected as unknown before the claim (production
     * 2026-10-15, Bitget MUBARAK isolated short: 3 of 4 close rows stuck
     * "无法归因").
     */
    marginMode: parent?.marginMode ?? o.marginMode ?? null,
    exchangeCreatedAt: o.createdTs ? new Date(o.createdTs) : null,
    raw: {
      claimedFrom: candidate.claimedFrom ?? 'orderHistory',
      algoClOrdId: o.algoClientOrderId,
    },
  };
}

/**
 * Batch claim: insert child rows → advance ledger → bind plan-order
 * platform legs to the source order.
 *
 * Callers have already matched the keys (`candidate.parent` /
 * `candidate.planRequestId`); no ownership decision happens here — a wrong
 * decision inserts **someone else's order**, an error that must be stopped
 * where the context exists, not backstopped at this layer.
 */
export async function claimChildOrders(
  db: Db,
  account: ClaimAccountRef,
  candidates: ClaimCandidate[],
): Promise<ClaimChildOutcome> {
  if (candidates.length === 0) return EMPTY;

  const rows = candidates.map((c) => claimedChildOrderRow(account, c));
  const inserted = await db
    .insert(orders)
    .values(rows)
    .onConflictDoNothing()
    .returning({ id: orders.id, exchangeOrderId: orders.exchangeOrderId });

  const planIds = [
    ...new Set(
      candidates
        .map((c) => c.planRequestId)
        .filter((v): v is string => typeof v === 'string'),
    ),
  ];
  if (planIds.length === 0) {
    return {
      claimed: inserted.length,
      claimedRows: inserted,
      ledgerAdvanced: 0,
      legsBound: 0,
    };
  }

  /**
   * Advance the ledger to `triggered`. **Only placed / ack_unknown advance**:
   * `pending` is the in-flight state of "placeholder written, no ack yet";
   * advancing it to triggered would leave the real ack unable to find its
   * row when it arrives (same reasoning as resolvePlanLedger refusing to
   * intent-match on pending).
   *
   * Advance by the **candidates'** ledger ids, not only the rows actually
   * inserted this time: a unique-key collision means this child was claimed
   * last round, which already advanced the ledger, so this UPDATE hits 0
   * rows with the same result; conversely, going by `inserted` only, under
   * concurrent claims the later party would neither insert nor advance —
   * and it may be precisely the party holding the ledger id.
   */
  const advanced = await db
    .update(perpPlanOrderRequests)
    .set({ status: 'triggered' })
    .where(
      and(
        inArray(perpPlanOrderRequests.id, planIds),
        inArray(perpPlanOrderRequests.status, ['placed', 'ack_unknown']),
      ),
    )
    .returning({ id: perpPlanOrderRequests.id });

  const legsBound = await bindPlanLegsToChildOrder(db, planIds);
  return {
    claimed: inserted.length,
    claimedRows: inserted,
    ledgerAdvanced: advanced.length,
    legsBound,
  };
}

/**
 * **Claim a single child order** — the entry for engine's OKX fast path.
 *
 * Usage: for platform legs whose ledger row is `placed` with a
 * `planOrderId`, query `GET /trade/order-algo` every 60s; when
 * `state=effective` and `ordIdList` is non-empty, probe `getOrder` with
 * `ordIdList[0]` and feed the resulting child in here. When racing api's
 * sync claim, `orders_plan_request_uq` + `onConflictDoNothing` guarantee a
 * single row.
 *
 * @returns `claimed` false means "already claimed" — not a failure; the
 *   caller carries on (ledger and leg binding were done last round, and both
 *   UPDATEs here hit 0 rows).
 */
export async function claimChildOrder(
  db: Db,
  account: ClaimAccountRef,
  candidate: ClaimCandidate,
): Promise<ClaimChildOutcome> {
  return claimChildOrders(db, account, [candidate]);
}

/**
 * Fill in `source_order_id` on plan-order platform legs (plan §6, item 1).
 *
 * These legs are pre-created as `pending` when the plan order is placed,
 * carrying only `plan_request_id` — before the exchange-side trigger there
 * is no local `orders` row to hang them on. The moment the claim inserts the
 * child, "who is the source order" has an answer for the first time, so it
 * is backfilled in place: once bound, activation, re-anchoring on the fill
 * average price, and base freezing all go through the existing chain,
 * identical to attached-with-order platform legs.
 *
 * Engine has a fallback too (`checkActivation`, on seeing the ledger already
 * `triggered`, finds and binds the child by `plan_request_id` itself); this
 * step narrows the window by another round: claiming and engine's DB scan
 * run on independent cadences, and binding a round earlier means a round
 * less without protection.
 *
 * Three rules for how it's written:
 * - **Write only when `source_order_id is null`**: bound legs aren't rebound
 *   (rebinding bumps revision and makes a concurrent amend CAS miss for no
 *   reason);
 * - **Always `revision + 1`** (same convention as monitor's casUpdate and
 *   executor's linkEntryGroup): a concurrent amend misses rather than
 *   "amend succeeded but the leg had actually been moved";
 * - The join key is `orders.plan_request_id`, and `orders_plan_request_uq`
 *   guarantees at most one child per ledger row, so this UPDATE…FROM never
 *   pairs one leg with two source orders.
 *
 * When step 1 landed, **no leg carried plan_request_id yet** (leg creation
 * is step 2), so this was a harmless no-op — it landed first because it
 * shares transaction semantics with the claim core; splitting it across two
 * PRs would have meant editing the same code twice.
 */
async function bindPlanLegsToChildOrder(
  db: Db,
  planRequestIds: string[],
): Promise<number> {
  if (planRequestIds.length === 0) return 0;
  const bound = await db
    .update(conditionalOrders)
    .set({
      sourceOrderId: sql`${orders.id}`,
      revision: sql`${conditionalOrders.revision} + 1`,
      updatedAt: new Date(),
    })
    .from(orders)
    .where(
      and(
        inArray(conditionalOrders.planRequestId, planRequestIds),
        isNull(conditionalOrders.sourceOrderId),
        eq(orders.planRequestId, conditionalOrders.planRequestId),
      ),
    )
    .returning({ id: conditionalOrders.id });
  return bound.length;
}
