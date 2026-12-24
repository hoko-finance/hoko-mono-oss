import { schema } from '@hoko/db';
import type {
  ActivityFill,
  ActivityFillsResult,
  ActivityOrder,
  ActivityOrderHistoryResult,
  ActivityOrdersResult,
  ActivityTriggerOrdersResult,
  ConditionalOrderView,
  ExchangeId,
  FillAttribution,
  InstrumentRef,
  MarketType,
  OptionPanelTpslSummary,
  PerpTpslLeg,
  TradeNoteView,
} from '@hoko/schemas';
import { readPerpChase } from '@hoko/schemas';
import { and, desc, eq, inArray, notInArray, type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  type ActivityAccount,
  accountsMeta,
  findActiveAccounts,
} from './activity-meta';
import {
  listPanelConditionals,
  listTerminatedConditionalsPage,
} from './conditional-orders';
import { db } from './db';
import {
  livePlatformLegsByOrder,
  overlayPlanPlatformLegs,
} from './inflight-legs';
import {
  decodeCursor,
  encodeCursor,
  keysetAfter,
  pageSize,
  type TimeRange,
  timeRange,
} from './keyset';
import { loadOrderTpslSummaries } from './option-activity';
import { readFrozenTpslLegs } from './perp-order';
import { syncAllIfStale } from './portfolio-positions';
import { spentPlanHidden } from './spent-plan-overlay';
import { notesForOrders, notesForPlanRows } from './trade-notes';

const { conditionalOrders, fills, orders, perpPlanOrders } = schema;

/**
 * The **only data-fetch layer** for the cross-product activity feed: open
 * orders / order history / fill history / conditional orders.
 *
 * ## What it replaces
 * Before, the same query was written once per product line:
 * `/perps/open-orders` and `/options/open-orders` hit the same `orders`
 * table, with the same cursor semantics and the same "active accounts only"
 * definition, just living separately in `perp-activity.ts` and
 * `option-activity.ts`. The cost wasn't the duplicated lines; it was **the
 * two sides drifting apart**: the option half still had no order history or
 * fill history endpoint to this day — not for lack of data, but because
 * nobody wrote that query a second time.
 *
 * Now both trading panels and the position management page read the same
 * path, and product is just an optional predicate on `WHERE market_type`:
 * `marketType` absent = perp ∪ option. Option history thus isn't "a new
 * feature added" but a natural result of this consolidation.
 *
 * ## Three definitions that must not change
 * 1. **Open lists see active accounts only; history lists span all
 *    accounts.** After unbinding, that account no longer enters any sync, and
 *    its open rows would become never-reconciled zombies — pressing cancel is
 *    bound to fail. History is the opposite: it should remain visible after
 *    unbinding.
 * 2. **Fills default to `source='hoko'` only.** Since the lot ledger landed,
 *    fills from elsewhere are also stored in the `fills` table; miss this
 *    filter and private orders the user placed in the exchange app show up in
 *    Hoko's fill history, and **it doesn't look like a bug**, just "why are
 *    there extra fills". Seeing everything requires explicitly passing
 *    `attribution='all'`.
 * 3. **Environment (simulated) is sent per row, from the column frozen at
 *    storage time.** Rebinding flips the flag on the account, and joining the
 *    account table would retroactively rewrite the order's environment at the
 *    time.
 */

/**
 * Open = these three statuses (verbatim match with the orders table's partial
 * index predicate; change one, change both)
 */
const OPEN_STATUSES = ['pending', 'open', 'partiallyFilled'] as const;

export interface ActivityListOpts extends TimeRange {
  limit?: number;
  cursor?: string;
  /** Absent = perp ∪ option */
  marketType?: MarketType;
  /** Absent = no contract filter */
  symbol?: string;
  /**
   * Absent = every exchange. Only the agent API passes it (#2183); the
   * panels filter by account on the page instead
   */
  exchange?: ExchangeId;
}

/**
 * Product predicate: absent (no product named) = perp ∪ option, i.e. no
 * predicate.
 */
function marketScope(opts: Pick<ActivityListOpts, 'marketType'>): {
  markets: MarketType[];
} {
  return { markets: opts.marketType ? [opts.marketType] : [] };
}

/**
 * Which pipeline sync and metadata look at: if the caller named a product,
 * only that one.
 *
 * Single-product endpoints can't look at both: the option panel would show a
 * warning about a perp sync failure it can do nothing about, and vice versa;
 * likewise background sync — hitting options' private REST while the user
 * pages through perp history wastes upstream quota. `spot` isn't in any sync
 * pipeline yet and is treated as cross-product.
 */
function pipelineScope(
  marketType: MarketType | undefined,
): 'perp' | 'option' | 'both' {
  return marketType === 'perp' || marketType === 'option' ? marketType : 'both';
}

/** Empty markets = no predicate (both kinds) */
function marketFilter(
  col: AnyPgColumn,
  markets: MarketType[],
): SQL | undefined {
  return markets.length ? inArray(col, markets) : undefined;
}

function refOf(
  exchange: ExchangeId,
  marketType: MarketType,
  symbol: string,
): InstrumentRef {
  return { exchange, marketType, symbol };
}

/**
 * **Last fill time** of each order on the page (`max(fills.ts)`, exchange
 * basis).
 *
 * Why not just `orders.updated_at`: that's the moment the local row was last
 * written — only when sync polling observes the terminal state, a whole sync
 * interval off from the matching time. Printing it as "成交时间" (Fill time)
 * passes off "when we found out" as "when it filled", and this is exactly the
 * column users reconcile against the exchange app.
 *
 * Only queries rows with filled quantity: orders with no fills at all
 * (cancelled/rejected/expired) have no rows in `fills` anyway, so filter
 * them out first instead of scanning the index for the whole page; if
 * nothing on the page has fills, no query is sent at all.
 *
 * `source='hoko'` is this repo's hard constraint on **all panel queries**
 * (see the fills table comment). Here data is fetched by local order_id and
 * in theory can't pick up fills from elsewhere (those rows have a null
 * order_id), but attribution is always judged by source, never by
 * `order_id is null`.
 */
async function loadLastFillTimes(
  rows: (typeof orders.$inferSelect)[],
): Promise<Map<string, number>> {
  const ids = rows.filter((r) => Number(r.filledQuantity) > 0).map((r) => r.id);
  if (ids.length === 0) return new Map();
  const agg = await db
    .select({
      orderId: fills.orderId,
      lastTs: sql<Date | null>`max(${fills.ts})`,
    })
    .from(fills)
    .where(and(inArray(fills.orderId, ids), eq(fills.source, 'hoko')))
    .groupBy(fills.orderId);
  const out = new Map<string, number>();
  for (const r of agg) {
    if (!r.orderId || !r.lastTs) continue;
    const ts = new Date(r.lastTs).getTime();
    if (Number.isFinite(ts)) out.set(r.orderId, ts);
  }
  return out;
}

/**
 * Which platform protection leg placed each engine order on the page
 * (`orders.conditional_order_id` → `conditional_orders.kind`).
 *
 * Why the list needs it: a limit-execution TP/SL leg that Hoko monitors
 * triggers by placing an ordinary reduce-only limit order. If the price ran
 * past the limit, that order rests unfilled while the leg is already spent —
 * the position shows no stop-loss and the chart shows a plain "买 只减"
 * (2026-12-19: a short's stop triggered, the buy limit sat under the market,
 * and the user read it as "my stop-loss turned into some other order"). The
 * row has to say it **is** the triggered stop.
 *
 * Only `tp` / `sl` legs give a value; entry / timed-close children are left
 * unmarked. One primary-key query, only when such a row is on the page.
 */
async function triggerLegsByOrder(
  rows: (typeof orders.$inferSelect)[],
): Promise<Map<string, 'tp' | 'sl'>> {
  const byCond = new Map<string, string[]>();
  for (const r of rows) {
    if (r.marketType !== 'perp' || !r.conditionalOrderId) continue;
    const list = byCond.get(r.conditionalOrderId) ?? [];
    list.push(r.id);
    byCond.set(r.conditionalOrderId, list);
  }
  if (byCond.size === 0) return new Map();
  const conds = await db
    .select({ id: conditionalOrders.id, kind: conditionalOrders.kind })
    .from(conditionalOrders)
    .where(inArray(conditionalOrders.id, [...byCond.keys()]));
  const out = new Map<string, 'tp' | 'sl'>();
  for (const c of conds) {
    if (c.kind !== 'tp' && c.kind !== 'sl') continue;
    for (const id of byCond.get(c.id) ?? []) out.set(id, c.kind);
  }
  return out;
}

/**
 * DB order row → unified order row (`orderId` is the exchange id; the local
 * id gets its own column)
 */
function toActivityOrder(
  row: typeof orders.$inferSelect,
  tpsl?: OptionPanelTpslSummary,
  filledTs?: number,
  /**
   * Live platform legs of an open perp order on the platform carrier
   * (`livePlatformLegsByOrder`, #1666): replace the frozen copy
   */
  livePerpTpsl?: PerpTpslLeg[],
  note?: TradeNoteView,
  /** The platform TP/SL leg that placed this order (triggerLegsByOrder) */
  triggerLeg?: 'tp' | 'sl',
): ActivityOrder {
  return {
    accountId: row.exchangeAccountId,
    ref: refOf(row.exchange, row.marketType, row.symbol),
    // An order that hasn't reached the exchange has no exchange id. **Never
    // make one up** — the frontend's cancel/amend buttons take it as a param,
    // and a made-up id would have the user cancel a nonexistent order (while
    // the real one stays resting)
    orderId: row.exchangeOrderId ?? '',
    hasExchangeId: row.exchangeOrderId !== null,
    ...(row.exchangeCreatedAt
      ? { exchangeCreatedTs: row.exchangeCreatedAt.getTime() }
      : {}),
    localOrderId: row.id,
    clientOrderId: row.clientOrderId,
    side: row.side,
    type: row.type,
    ...(row.price !== null ? { price: row.price } : {}),
    quantity: row.quantity,
    filledQuantity: row.filledQuantity,
    ...(row.avgFillPrice !== null ? { avgFillPrice: row.avgFillPrice } : {}),
    status: row.status,
    reduceOnly: row.reduceOnly,
    simulated: row.simulated,
    ...(row.orderIntent
      ? { orderType: row.orderIntent as 'limit' | 'market' }
      : {}),
    ...(row.timeInForce
      ? { timeInForce: row.timeInForce as 'gtc' | 'ioc' | 'fok' | 'postOnly' }
      : {}),
    // Order TTL: open rows use it for time remaining, terminal rows use it to
    // explain "已过期" (Expired). The base is createdTs (the line below), the
    // same source as orders.created_at judged by engine's ttlScan — not
    // exchangeCreatedTs; see the activityOrder.ttlMinutes comment
    ...(row.ttlMinutes !== null ? { ttlMinutes: row.ttlMinutes } : {}),
    ...(tpsl ? { tpsl } : {}),
    // Perp rows: the protection legs this order **declared** (including the
    // read-back-verified registered tri-state).
    // Option rows don't go here — their protection is separate conditional
    // orders, aggregated in the tpsl summary above
    ...(() => {
      if (row.marketType !== 'perp') return {};
      if (livePerpTpsl) {
        return livePerpTpsl.length ? { perpTpsl: livePerpTpsl } : {};
      }
      const legs = readFrozenTpslLegs(row.raw);
      return legs ? { perpTpsl: legs } : {};
    })(),
    // The chase flag only means something on open rows: a flag left on a
    // terminal row (engine didn't get to delete it before the fill) must not
    // make the history list print "追单中" (Chasing)
    ...(row.marketType === 'perp' &&
    (OPEN_STATUSES as readonly string[]).includes(row.status) &&
    readPerpChase(row.raw)
      ? { chasing: true }
      : {}),
    // Leverage/margin mode frozen at placement (source of the panel badges).
    // Neither implies the other: close orders and child orders placed on our
    // behalf only know the mode, and when leverage is absent from the request
    // there's only the mode too.
    // Both columns are always null on option rows; no per-product branch
    // needed
    ...(row.marginMode ? { marginMode: row.marginMode } : {}),
    ...(row.leverage !== null ? { leverage: row.leverage } : {}),
    /**
     * Who sent it (user / engine / **exchange**). The `exchange` kind is a
     * child order placed by the exchange on our behalf, claimed back by
     * reconciliation — when a stop-loss the user set in Hoko gets hit, this is
     * what shows up in order history. The frontend badges it accordingly and
     * renders no cancel/amend buttons for it.
     *
     * Rows placed by engine **don't trust this column's default**: those rows
     * predate the column and were stored with the default 'user'. This derives
     * it on the fly from conditional_order_id, so historical rows aren't all
     * marked as the user's own orders (backfilling the whole orders table
     * isn't worth it, and this derivation is unambiguous).
     */
    origin:
      row.origin === 'user' && row.conditionalOrderId ? 'engine' : row.origin,
    ...(row.execKind ? { kind: row.execKind as ActivityOrder['kind'] } : {}),
    ...(triggerLeg ? { triggerLeg } : {}),
    createdTs: row.createdAt.getTime(),
    updatedTs: row.updatedAt.getTime(),
    // Fill time comes from fill entries; absent = no fills at all, or entries
    // not yet synced back (see filledTs)
    ...(filledTs !== undefined ? { filledTs } : {}),
    ...(note ? { note } : {}),
  };
}

/**
 * `notesForOrders` for the order lists, which must never fail because of
 * notes: on error, log and attach none
 */
async function notesForOrdersSafe(
  userId: string,
  rows: readonly { id: string; createdAt: Date }[],
): Promise<Map<string, TradeNoteView>> {
  try {
    return await notesForOrders(userId, rows);
  } catch (e) {
    console.error(
      `[trade-notes] order notes failed user=${userId}: ${e instanceof Error ? `${e.name}: ${e.message}` : e}`,
    );
    return new Map();
  }
}

/**
 * Order list (open / history share one query, differing only in the status
 * predicate and account scope).
 *
 * The TP/SL summary is **computed only for option rows**: perp protection
 * hangs on the position dimension (`perp_plan_orders` and position-level
 * TP/SL), not the order dimension; computing an inevitably empty summary for
 * perp rows would make the frontend read "absent" as "this order has no
 * protection". Absent in the contract means "this product doesn't express it
 * here".
 */
async function listOrdersPage(
  userId: string,
  scope: 'open' | 'history',
  opts: ActivityListOpts,
  accounts: ActivityAccount[],
): Promise<{ rows: ActivityOrder[]; nextCursor?: string }> {
  const limit = pageSize(opts.limit);
  const cursor = decodeCursor(opts.cursor);
  const { markets } = marketScope(opts);

  const rows = await db
    .select()
    .from(orders)
    .where(
      and(
        eq(orders.userId, userId),
        marketFilter(orders.marketType, markets),
        scope === 'open'
          ? inArray(orders.status, [...OPEN_STATUSES])
          : notInArray(orders.status, [...OPEN_STATUSES]),
        // Open sees active accounts only (definition 1); history spans all
        // accounts, so no predicate here
        ...(scope === 'open'
          ? [
              inArray(
                orders.exchangeAccountId,
                accounts.map((a) => a.id),
              ),
            ]
          : []),
        ...(opts.symbol ? [eq(orders.symbol, opts.symbol)] : []),
        ...(opts.exchange ? [eq(orders.exchange, opts.exchange)] : []),
        ...timeRange(orders.createdAt, opts),
        ...(cursor ? [keysetAfter(orders.createdAt, orders.id, cursor)] : []),
      ),
    )
    // Fetch one extra row to tell whether there's a next page — cheaper than
    // another count(*), and concurrent writes can't produce "says there's a
    // next page but it's empty"
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  // The TP/SL summary is computed **only for open option rows**:
  // - options only, because perp protection goes through perpTpsl / the
  //   position dimension (see toActivityOrder);
  // - open only, because "managed legs" don't apply to a terminal order (the
  //   legs ended along with the parent), and it costs two extra queries per
  //   page — computing a summary nobody renders for the history list is
  //   paying for paging for nothing.
  const summaryRows =
    scope === 'open' ? page.filter((r) => r.marketType === 'option') : [];
  const summaries = summaryRows.length
    ? await loadOrderTpslSummaries(summaryRows)
    : new Map<string, OptionPanelTpslSummary>();
  // Fill time: both open and history carry it. Open pages are mostly resting
  // orders with no fills, in which case `loadLastFillTimes` sends no query
  // at all, so this costs nothing on the polling hot path
  const fillTimes = await loadLastFillTimes(page);
  // Open perp orders on the platform carrier: their legs as they are now
  // (a dragged line / the in-flight protection set moved the rows, not the
  // frozen copy; #1666). One query, only when such an order is on the page
  const liveLegs =
    scope === 'open'
      ? await livePlatformLegsByOrder(page)
      : new Map<string, PerpTpslLeg[]>();
  // Trade reasons (#1981): both lists, the history one is where an order
  // that filled at once is found to add one later. One indexed query
  const notes = await notesForOrdersSafe(userId, page);
  // Both lists: open rows say "止损已触发，限价未成交", history rows say which
  // leg closed the position
  const triggerLegs = await triggerLegsByOrder(page);
  const last = page.at(-1);
  return {
    rows: page.map((r) =>
      toActivityOrder(
        r,
        summaries.get(r.id),
        fillTimes.get(r.id),
        liveLegs.get(r.id),
        notes.get(r.id),
        triggerLegs.get(r.id),
      ),
    ),
    ...(rows.length > limit && last
      ? { nextCursor: encodeCursor(last.createdAt, last.id) }
      : {}),
  };
}

/**
 * Open orders (cross-product). Returns early when there are no accounts — the
 * list is always empty, and two queries are saved
 */
export async function listActivityOpenOrders(
  userId: string,
  opts: ActivityListOpts,
): Promise<ActivityOrdersResult> {
  const accounts = await findActiveAccounts(userId);
  const scope = pipelineScope(opts.marketType);
  const meta = accountsMeta(accounts, scope);
  if (meta.error) {
    return { orders: [], ...meta };
  }
  syncAllIfStale(userId, scope);
  const { rows, nextCursor } = await listOrdersPage(
    userId,
    'open',
    opts,
    accounts,
  );
  return {
    orders: rows,
    ...meta,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

/**
 * Order history (cross-product).
 *
 * **Not emptied because "no account is currently bound"**: history should
 * remain visible after unbinding, so unlike open orders this doesn't return
 * early with an error — it just includes the sync metadata so the header can
 * say how fresh the data is.
 */
export async function listActivityOrderHistory(
  userId: string,
  opts: ActivityListOpts & { includeConditionals?: boolean },
): Promise<ActivityOrderHistoryResult> {
  const accounts = await findActiveAccounts(userId);
  const scope = pipelineScope(opts.marketType);
  const { syncedAt, syncError, syncErrorDetail } = accountsMeta(
    accounts,
    scope,
  );
  syncAllIfStale(userId, scope);
  const meta = {
    ...(syncedAt !== undefined ? { syncedAt } : {}),
    ...(syncError ? { syncError } : {}),
    ...(syncErrorDetail ? { syncErrorDetail } : {}),
  };
  if (!opts.includeConditionals) {
    const { rows, nextCursor } = await listOrdersPage(
      userId,
      'history',
      opts,
      accounts,
    );
    return {
      orders: rows,
      ...meta,
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  /**
   * Terminated conditional orders are **merged into the same paginated
   * stream** (plan orders rejected at trigger price, ones that expired
   * without triggering).
   *
   * Each table fetches one page, merged by the same sort key
   * `(created_at ms, id)` and cut to limit — out-of-bounds rows are dropped
   * from this page and fetched again on the next page with the new cursor,
   * the standard keyset merge (can't do "limit/2 from each": when one side
   * has few rows, half a page would be wasted).
   *
   * There's **one** cursor shared by both sides: ids are uuids and won't
   * collide across tables, so `(ts, id)` is a total order. For the sort
   * key's millisecond alignment see the listTerminatedConditionalsPage
   * comment.
   */
  const limit = pageSize(opts.limit);
  const cursor = decodeCursor(opts.cursor);
  const [orderPage, condPage] = await Promise.all([
    listOrdersPage(userId, 'history', { ...opts, limit }, accounts),
    listTerminatedConditionalsPage(userId, {
      limit,
      ...(cursor ? { cursor } : {}),
      ...(opts.marketType ? { marketType: opts.marketType } : {}),
      ...(opts.symbol ? { symbol: opts.symbol } : {}),
      ...(opts.exchange ? { exchange: opts.exchange } : {}),
      fromTs: opts.fromTs,
      toTs: opts.toTs,
    }),
  ]);
  type Merged =
    | { ts: number; id: string; order: ActivityOrder }
    | { ts: number; id: string; conditional: ConditionalOrderView };
  const merged: Merged[] = [
    ...orderPage.rows.map((o) => ({
      ts: o.createdTs,
      id: o.localOrderId,
      order: o,
    })),
    ...condPage.items.map((c) => ({
      ts: c.createdAt,
      id: c.id,
      conditional: c,
    })),
  ].sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const page = merged.slice(0, limit);
  const last = page.at(-1);
  /**
   * There's a next page = either side still has unfetched rows (each side's
   * limit+1 probe), **or** this merge dropped out-of-bounds rows. Missing the
   * latter would make the dropped rows vanish permanently.
   */
  const hasMore =
    orderPage.nextCursor !== undefined ||
    condPage.hasMore ||
    merged.length > page.length;
  return {
    orders: page.flatMap((m) => ('order' in m ? [m.order] : [])),
    conditionals: page.flatMap((m) =>
      'conditional' in m ? [m.conditional] : [],
    ),
    ...meta,
    ...(hasMore && last
      ? { nextCursor: encodeCursor(new Date(last.ts), last.id) }
      : {}),
  };
}

function toActivityFill(row: typeof fills.$inferSelect): ActivityFill {
  return {
    accountId: row.exchangeAccountId,
    ref: refOf(row.exchange, row.marketType, row.symbol),
    fillId: row.exchangeFillId,
    orderId: row.exchangeOrderId ?? '',
    ...(row.orderId !== null ? { localOrderId: row.orderId } : {}),
    side: row.side,
    price: row.price,
    quantity: row.quantity,
    fee: row.fee,
    feeCurrency: row.feeCurrency,
    liquidity: row.liquidity,
    source: row.source,
    simulated: row.simulated,
    ...(row.execKind ? { kind: row.execKind as ActivityFill['kind'] } : {}),
    ...(row.positionEffect
      ? { effect: row.positionEffect as ActivityFill['effect'] }
      : {}),
    ...(row.exchangeRealizedPnl !== null
      ? {
          realizedPnl: row.exchangeRealizedPnl,
          ...(row.exchangeRealizedPnlCcy
            ? { realizedPnlCurrency: row.exchangeRealizedPnlCcy }
            : {}),
        }
      : {}),
    ts: row.ts.getTime(),
  };
}

/**
 * Fill history (cross-product).
 *
 * Attribution defaults to `hoko` (definition 2). `all` also brings out fills
 * from elsewhere — it's **a switch the user turns on explicitly**, not a
 * server default: this choice decides the denominator of every stat on the
 * page.
 */
export async function listActivityFills(
  userId: string,
  opts: ActivityListOpts & { attribution?: FillAttribution },
): Promise<ActivityFillsResult> {
  const attribution: FillAttribution = opts.attribution ?? 'hoko';
  const accounts = await findActiveAccounts(userId);
  const scope = pipelineScope(opts.marketType);
  const { syncedAt, syncError, syncErrorDetail } = accountsMeta(
    accounts,
    scope,
  );
  const { markets } = marketScope(opts);
  syncAllIfStale(userId, scope);

  const limit = pageSize(opts.limit);
  const cursor = decodeCursor(opts.cursor);
  const rows = await db
    .select()
    .from(fills)
    .where(
      and(
        eq(fills.userId, userId),
        marketFilter(fills.marketType, markets),
        ...(attribution === 'hoko' ? [eq(fills.source, 'hoko')] : []),
        ...(opts.symbol ? [eq(fills.symbol, opts.symbol)] : []),
        ...(opts.exchange ? [eq(fills.exchange, opts.exchange)] : []),
        ...timeRange(fills.ts, opts),
        ...(cursor ? [keysetAfter(fills.ts, fills.id, cursor)] : []),
      ),
    )
    .orderBy(desc(fills.ts), desc(fills.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    fills: page.map(toActivityFill),
    attribution,
    ...(syncedAt !== undefined ? { syncedAt } : {}),
    ...(syncError ? { syncError } : {}),
    ...(syncErrorDetail ? { syncErrorDetail } : {}),
    ...(rows.length > limit && last
      ? { nextCursor: encodeCursor(last.ts, last.id) }
      : {}),
  };
}

/**
 * Return cap per conditional order side. Reaching it sets `truncated`, no
 * silent truncation — if an uncancellable protection order got cut off, the
 * user would think it no longer exists.
 */
const TRIGGER_LIST_CAP = 200;

/**
 * Conditional orders (two sources, **each keeping its native shape**).
 *
 * Why not flatten into one table: `perp_plan_orders`' trigger condition is
 * judged **on the exchange side**, `conditional_orders`' in **our engine**.
 * Their cancel paths differ, their failure modes differ, and so does "does it
 * still count if our process dies". Merging can only merge the view — the
 * frontend interleaves by time and marks each row's "executor"; the moment
 * they're flattened, the cancel button can no longer tell the user what it's
 * actually cancelling.
 *
 * Hence also **no pagination**: the two sides' sort keys are fundamentally
 * different (exchange creation time vs local creation time), so a
 * cross-source cursor can't be defined; and managed conditional orders are
 * naturally bounded.
 */
export async function listActivityTriggerOrders(
  userId: string,
  opts: Pick<ActivityListOpts, 'marketType' | 'symbol'> & {
    /**
     * Also include recently terminated conditional orders (within 24h).
     * **Opt-in**: the panel keeps freshly terminated rows in the user's order
     * column, while this endpoint is polled every 10s and shared by the
     * position page and several TP/SL dialogs — callers that don't want it
     * shouldn't pay for the extra query.
     */
    includeTerminated?: boolean;
  },
): Promise<ActivityTriggerOrdersResult> {
  const accounts = await findActiveAccounts(userId);
  const scope = pipelineScope(opts.marketType);
  const meta = accountsMeta(accounts, scope);
  if (!meta.error) syncAllIfStale(userId, scope);

  // Exchange-side trigger orders currently exist only for perps; skip the
  // whole block for options.
  // Also skip when there's no active account (meta.error) — but **still
  // query the platform side**: platform-side conditional orders are triggered
  // in our engine, and cancelling needs only (user, id), regardless of
  // account binding. Unbinding doesn't clean up conditional_orders
  // (intentional); returning early here as a whole would leave leftover
  // platform-side protection legs both invisible and without their only
  // cancel entry
  const wantExchangeSide = opts.marketType !== 'option' && !meta.error;
  const [planRows, platform] = await Promise.all([
    wantExchangeSide
      ? db
          .select()
          .from(perpPlanOrders)
          .where(
            and(
              eq(perpPlanOrders.userId, userId),
              // Only read active accounts' snapshots: mirror rows of unbound
              // accounts are no longer cleaned up by sync, and reading
              // everything by userId would leave them on the panel forever
              inArray(
                perpPlanOrders.exchangeAccountId,
                accounts.map((a) => a.id),
              ),
              ...(opts.symbol ? [eq(perpPlanOrders.symbol, opts.symbol)] : []),
            ),
          )
          .orderBy(
            sql`${perpPlanOrders.exchangeCreatedAt} desc nulls last`,
            desc(perpPlanOrders.id),
          )
          .limit(TRIGGER_LIST_CAP + 1)
      : Promise.resolve([]),
    // Both segments (managed + recently terminated) share one account
    // environment query; see listPanelConditionals
    listPanelConditionals(userId, {
      limit: TRIGGER_LIST_CAP + 1,
      ...(opts.marketType ? { marketType: opts.marketType } : {}),
      ...(opts.symbol ? { symbol: opts.symbol } : {}),
      ...(opts.includeTerminated ? { includeTerminated: true } : {}),
    }),
  ]);

  // Judge the platform side by `nextCursor`: listConditionalOrders clamps
  // limit to its own cap (exactly TRIGGER_LIST_CAP), so
  // `items.length > CAP` is always false — only the cursor knows about real
  // truncation
  const truncated =
    planRows.length > TRIGGER_LIST_CAP || platform.nextCursor !== undefined;

  // Platform legs of plan orders as they are now, not as declared at
  // placement (#1666: a dragged line snapped back to the frozen price).
  // Plans a sync round has just found gone from the exchange are dropped
  // before its mirror rebuild catches up (spent-plan-overlay.ts)
  const planView = await overlayPlanPlatformLegs(
    planRows
      .slice(0, TRIGGER_LIST_CAP)
      .filter((r) => !spentPlanHidden(r.exchangeAccountId, r.planOrderId)),
  );
  // Ledger row (the note anchor) + note per plan row (#1981). This endpoint is
  // polled every 10s by the panels: a failure here leaves the fields off
  // rather than failing the list
  const planNotes = await notesForPlanRows(
    userId,
    planView.map((r) => ({
      accountId: r.exchangeAccountId,
      planOrderId: r.planOrderId,
      clientOrderId: r.clientOrderId ?? undefined,
    })),
  ).catch((e: unknown) => {
    console.error(
      `[trade-notes] plan order notes failed user=${userId}: ${e instanceof Error ? `${e.name}: ${e.message}` : e}`,
    );
    return [];
  });
  return {
    exchangeSide: planView.map((r, i) => ({
      ...r.data,
      simulated: r.simulated,
      accountId: r.exchangeAccountId,
      ...planNotes[i],
    })),
    platformSide: platform.items.slice(0, TRIGGER_LIST_CAP),
    // Terminated rows don't count toward truncated: they're just "the tail of
    // the last day", covered by the order history column if capped, while
    // truncated means "managed orders that can't be cancelled aren't shown"
    ...(platform.terminated.length
      ? { terminatedSide: platform.terminated }
      : {}),
    ...meta,
    ...(truncated ? { truncated: true } : {}),
  };
}
