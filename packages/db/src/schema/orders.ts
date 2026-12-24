import type { OrderTpslSnapshot } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { exchangeAccounts } from './exchange-accounts';
import { exchangeIdEnum, hoko, marketTypeEnum, orderStatusEnum } from './hoko';
import { tpslTemplates } from './tpsl-templates';
import { users } from './users';

/**
 * Platform-side order ledger (execution relies on the user's bound exchange
 * account; this table serves queries / attribution / risk control)
 */
export const orders = hoko.table(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    exchangeAccountId: uuid('exchange_account_id')
      .notNull()
      .references(() => exchangeAccounts.id),
    exchange: exchangeIdEnum('exchange').notNull(),
    // Snapshot of the account environment at placement (true = demo trading).
    // Frozen on the order row rather than joined from accounts: a rebind can
    // flip exchange_accounts.simulated, and a join would retroactively rewrite
    // how historical orders are classified
    simulated: boolean('simulated').notNull().default(false),
    marketType: marketTypeEnum('market_type').notNull(),
    symbol: text('symbol').notNull(), // unified symbol (InstrumentRef.symbol)
    exchangeOrderId: text('exchange_order_id'),
    clientOrderId: text('client_order_id').notNull().unique(), // idempotency key
    side: text('side', { enum: ['buy', 'sell'] }).notNull(),
    type: text('type', { enum: ['market', 'limit'] }).notNull(),
    price: numeric('price'),
    quantity: numeric('quantity').notNull(),
    filledQuantity: numeric('filled_quantity').notNull().default('0'),
    avgFillPrice: numeric('avg_fill_price'),
    status: orderStatusEnum('status').notNull().default('pending'),
    rejectReason: text('reject_reason'),
    reduceOnly: boolean('reduce_only').notNull().default(false),

    // —— Perp leverage / margin mode snapshot (values at placement) ——
    /**
     * Margin mode used when this order was placed. **Nullable**: not
     * applicable to option/spot rows, and absent on historical perp rows from
     * before this column shipped.
     *
     * Why a column rather than computing from a position join: the panel used
     * to fall back to "this contract's current position row" for these two
     * values, so (1) with the opening order unfilled and no position on the
     * contract the badge vanished entirely (the user couldn't see whether they
     * placed cross or isolated), and (2) if leverage changed meanwhile it
     * showed the new value while the order was sent with the old multiplier —
     * in both cases the panel described something unrelated to this order.
     * Frozen on the order row is "how this order was sent".
     *
     * Nor is `raw.marginMode` parsed: raw is the raw response for
     * troubleshooting, its fields vary by adapter, and it's not a dependable
     * read contract (same reason order_intent / request_digest are their own
     * columns).
     */
    marginMode: text('margin_mode', { enum: ['cross', 'isolated'] }),
    /**
     * Leverage declared at placement (`perpLeverage` is an integer, hence
     * integer).
     *
     * **Nullable, and independent of margin_mode in both directions**:
     * leverage is optional in the request (absent = keep the exchange's
     * existing setting untouched), and close orders / placed child orders know
     * only the mode, not the multiplier. When absent the panel prints only the
     * mode rather than inventing a multiplier.
     */
    leverage: integer('leverage'),

    // —— Strategy (TP/SL template) attribution ——
    // Indexable foreign key + version: stats/joins use these two columns. All
    // three order-producing paths write them: immediate panel placement, entry
    // trigger orders placed by engine, and close orders placed by conditional
    // orders (inheriting the opening order's strategy).
    templateId: uuid('template_id').references(() => tpslTemplates.id),
    templateVersion: integer('template_version'),
    /**
     * Strategy snapshot: verbatim rules at placement + where the two legs
     * finally landed (exchange / platform side / absent).
     * Templates bump versions in place (no version history table), so storing
     * only id@version can't recover the rules later; hence frozen whole on the
     * order row. Written only for opening orders; close orders placed by
     * conditional orders don't write it (they are the strategy's execution,
     * with params in conditional_orders.spec, traced via raw.conditionalId).
     * Historical orders predating this column recorded the same info in
     * raw.tpsl (no longer written).
     */
    tpsl: jsonb('tpsl').$type<OrderTpslSnapshot>(),

    // —— Novice-mode placement attribution ——
    matchRecordId: uuid('match_record_id'),
    ttlMinutes: integer('ttl_minutes'), // order TTL; engine cancels on expiry

    raw: jsonb('raw'), // raw exchange response (troubleshooting/reconciliation)
    /**
     * Precision narrowed to milliseconds (timestamptz(3)): this column is the
     * panel's cursor pagination sort key, and cursors are encoded from JS
     * `Date.getTime()` (ms), while `now()` writes microseconds by default —
     * microsecond rows never match the keyset `created_at = cursor` branch,
     * silently dropping rows at page boundaries. With storage precision
     * aligned to cursor precision, comparisons need no date_trunc.
     */
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    /**
     * When the exchange actually registered this order (`Order.createdTs`
     * read back by reconciliation). **Nullable, no default**: `created_at` is
     * sampled when the local placeholder row is stored, before the actual
     * HTTP call to the exchange (with steps like setLeverage in between), so
     * it's a different time source from when the exchange's matching engine
     * received the order and normally differs by a little network/processing
     * latency — exactly what users ask about when the order time in the
     * exchange app doesn't match the Hoko panel.
     * Written only when reconciliation matches exchange-side data (written
     * once, never overwritten, same policy as `exchangeOrderId`); historical
     * rows stay null forever, with no backfill.
     */
    exchangeCreatedAt: timestamp('exchange_created_at', { withTimezone: true }),

    // —— Order shape (product layer) ——
    /** Exchange time-in-force (null = gtc): gtc | ioc | fok | postOnly */
    timeInForce: text('time_in_force'),
    /**
     * **The tab the user picked** ('limit' | 'market', null = limit).
     *
     * Deliberately not named `order_type`: the `type` column above is already
     * enum('market','limit') with the same domain, and two near-synonymous
     * columns are a trap for whoever comes next. The split is fixed —
     * `type` = "what was sent to the exchange" (always limit for options; a
     * market-limit order is also a limit order at the exchange layer);
     * `order_intent` = "which tab the user picked".
     * External contracts (request / ack / panel row) always call it
     * `orderType`; only this column is named order_intent.
     *
     * Why a column rather than parsing raw: the panel's
     * listLocalOpenOptionOrders returns type but not raw, and a tif=gtc
     * market-limit order is indistinguishable by type from "limit + best ask",
     * so the badge can only rely on the column.
     */
    orderIntent: text('order_intent'),
    /**
     * Idempotent request digest (sha256(canonical(effectiveRequest))).
     * **Its own column, not in raw**: raw is overwritten whole on both the
     * success and failure write-back paths, so a digest in it would be gone a
     * second later, and the loss silently fails open — falling back to "same
     * key, different payload gets the old order's ack", precisely the scenario
     * this column guards against. Written once at insert, never touched by
     * write-backs.
     */
    requestDigest: text('request_digest'),
    /**
     * Link from a placed child order → conditional order leg (order rows
     * placed when engine triggers a leg point back to it).
     *
     * **A logical foreign key, deliberately without an FK constraint**:
     * conditional_orders already references orders in the other direction
     * (source_order_id / triggered_order_id); a real FK would form a cycle and
     * force reordering deletes on account unbind — not worth the risk.
     *
     * Why not keep using `conditional_orders.triggered_order_id`: that column
     * is **single-valued** and overwritten on reactivate, while a leg can
     * place **multiple generations** of child orders (attemptClientOrderId,
     * one clientOrderId per generation). Judging "any in-flight child orders"
     * by it inevitably misses a previous generation's GTC sell order still
     * resting on the exchange. **Checks are always keyed on this column**
     * (helpers: hasInFlightChildOrders / childOrdersForLegs);
     * triggered_order_id is downgraded to a "latest-generation child order
     * pointer", only for panel navigation and troubleshooting, and **must not
     * appear in any WHERE/JOIN check**.
     */
    conditionalOrderId: uuid('conditional_order_id'),

    // —— Who sent this order ——
    /**
     * `user` = placed by the user in the panel; `engine` = placed by our engine
     * after deciding a trigger; `exchange` = **placed by the exchange** — the
     * execution order the exchange itself generated when an attached TP/SL /
     * plan order Hoko rested on the exchange triggered, claimed back by
     * reconciliation (see lib/claim-orders.ts).
     *
     * Why this column is needed instead of telling them apart by
     * `conditional_order_id is not null`: that only distinguishes engine
     * placements, and the `exchange` kind **wasn't stored at all before**.
     * When a stop-loss the user set in Hoko was hit by the exchange, there was
     * no order row on-site and the fill was classified as other-client —
     * nothing showed in the panel, and the user could only conclude "you
     * didn't sync".
     *
     * All three are "my order" to the user, but what can be done with them
     * differs completely (an `exchange` order is usually already terminal when
     * claimed, with no cancel/amend entry), so it must reach the frontend
     * rather than stay in the database.
     */
    origin: text('origin', { enum: ['user', 'engine', 'exchange'] })
      .notNull()
      .default('user'),
    /**
     * Order nature as labeled by the exchange: `normal` / `trigger`
     * (conditional order triggered) / `liquidation` / `adl` / `delivery`.
     * Sourced from OKX order `category`, Bitget `execType` + `delegateType`.
     *
     * **Null = upstream didn't say**, not `normal`: writing "unknown" as
     * "normal" would have the panel tell the user a liquidation was "closed by
     * you" (same as the tpsl leg's registered tri-state).
     */
    execKind: text('exec_kind'),
    /**
     * Claim source one: which **local order's** attached TP/SL triggered this
     * child order.
     *
     * The OKX key is `algoClOrdId` — at placement `attachAlgoClOrdId` sends the
     * main order's clOrdId (= local `client_order_id`), and on trigger the
     * exchange backfills it onto the child order.
     *
     * **A logical foreign key without an FK constraint** (same reason as
     * conditional_order_id: an orders self-reference would complicate delete
     * order on account unbind — not worth the risk).
     */
    parentOrderId: uuid('parent_order_id'),
    /**
     * Claim source two: which **plan order ledger row**
     * (`perp_plan_order_requests.id`) this child order came from. Re-attached
     * position protection legs and plan orders go this way. Also a logical
     * foreign key (that table is cleaned on account unbind and shouldn't
     * block deletes of orders in reverse).
     */
    planRequestId: uuid('plan_request_id'),
  },
  (t) => [
    // Defense against invalid writes outside the app layer (request_digest is
    // an opaque hash, unconstrained)
    check(
      'orders_time_in_force_chk',
      sql`${t.timeInForce} is null or ${t.timeInForce} in ('gtc','ioc','fok','postOnly')`,
    ),
    check(
      'orders_order_intent_chk',
      sql`${t.orderIntent} is null or ${t.orderIntent} in ('limit','market')`,
    ),
    check(
      'orders_margin_mode_chk',
      sql`${t.marginMode} is null or ${t.marginMode} in ('cross','isolated')`,
    ),
    // Only positive integer multipliers make sense; 0/negative means upstream
    // miscalculated, so don't let it reach the panel
    check(
      'orders_leverage_chk',
      sql`${t.leverage} is null or ${t.leverage} > 0`,
    ),
    check(
      'orders_origin_chk',
      sql`${t.origin} in ('user','engine','exchange')`,
    ),
    check(
      'orders_exec_kind_chk',
      sql`${t.execKind} is null or ${t.execKind} in ('normal','trigger','liquidation','adl','delivery')`,
    ),
    /**
     * Pivot of claim idempotency: one plan order ledger row should yield only
     * **one** claimed child order. Without it, two instances reconciling at
     * once (or a sync rerun) would each insert one, and the same stop-loss
     * would appear twice in the user's order history — the hardest kind of
     * "data mismatch" to explain.
     * Partial index: this column is null for the vast majority of order rows.
     */
    uniqueIndex('orders_plan_request_uq')
      .on(t.planRequestId)
      .where(sql`${t.planRequestId} is not null`),
    /** Reverse lookup of "child orders related to this position/main order" */
    index('orders_parent_order_idx')
      .on(t.parentOrderId)
      .where(sql`${t.parentOrderId} is not null`),
    // Join key for the six "placed child order in flight" checks
    index('orders_conditional_order_idx')
      .on(t.conditionalOrderId)
      .where(sql`${t.conditionalOrderId} is not null`),
    // Inflight scan for template propagation (PG doesn't auto-index FKs)
    index('orders_template_idx')
      .on(t.templateId)
      .where(sql`${t.templateId} is not null`),
    // Main panel/reconciliation query: this table previously had no business
    // index at all, so these were full scans
    index('orders_account_market_status_idx').on(
      t.exchangeAccountId,
      t.marketType,
      t.status,
    ),
    /**
     * **Cursor pagination** indexes for panel lists, two of them for two kinds
     * of query.
     *
     * The sort key is always `(created_at DESC, id DESC)` rather than
     * created_at alone: two rows stored in the same millisecond (batch child
     * order placement does this) have unstable relative order under a
     * single-column sort, so cursor paging drops or repeats rows. id is the
     * primary key, so adding it yields a total order.
     *
     * No OFFSET: the panel polls and new rows keep inserting at the **head**,
     * so OFFSET 20 points at a different row on the next request — users see
     * duplicate entries when paging. A cursor means "continue after this row",
     * unaffected by head inserts.
     */
    // The three open-order tabs: fixed status set, so a partial index
    // (in-flight rows are a tiny fraction of the table)
    index('orders_user_market_open_idx')
      .on(t.userId, t.marketType, t.createdAt.desc(), t.id.desc())
      .where(sql`${t.status} in ('pending','open','partiallyFilled')`),
    // Order history tab: no status filter, pages through everything by time
    // descending
    index('orders_user_market_created_idx').on(
      t.userId,
      t.marketType,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    /**
     * Cross-product default view (marketType absent = perp ∪ option, with
     * **no** market_type predicate in SQL): the two above put market_type
     * between user_id and the sort key, so they can't provide (created_at, id)
     * order for predicate-less queries, and every page degrades to a top-N
     * sort over the user's whole history.
     */
    index('orders_user_created_idx').on(
      t.userId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    /**
     * Database-level guard for novice mode "one card, one order" (round 9
     * audit blocker). The app layer's audit_already_used precheck is
     * check-then-act, so a double click / two tabs passing concurrently within
     * the precheck window would each place a real order. The condition matches
     * the precheck verbatim: anything not rejected/canceled counts as used
     * (including expired — an order for an audit card expiring doesn't allow
     * re-placement either; re-placing requires re-matching).
     * matchRecordId is the audit card uuid, globally unique, so no user
     * dimension is needed.
     */
    uniqueIndex('orders_match_record_pending_uq')
      .on(t.matchRecordId)
      .where(
        sql`${t.matchRecordId} is not null and ${t.status} not in ('rejected','canceled')`,
      ),
  ],
);

/**
 * Fill ledger: read source for broker fee-share attribution, copy-trading
 * signals and the panel's "历史成交" (Fill history) tab, and **the only
 * upstream of the lot ledger (position_lots)**.
 *
 * ## Other-client fills are stored too (hence order_id became nullable)
 * In the original design order_id was a NOT NULL foreign key, and fills not
 * matching a local order row (orders the user placed in the exchange app)
 * were dropped at sync. That matched the product rule "orders show only Hoko
 * orders", but at a cost: exchange-side triggered closes (plan orders,
 * attached TP/SL, manual closes by the user) were **completely invisible**
 * locally, so the lot ledger could never match the position snapshot.
 *
 * Other-client fills are now stored faithfully as `source='external'`, with
 * attribution expressed by the `source` column: **every panel query must
 * include `source='hoko'`** (fill history tab, chart buy/sell markers). Miss
 * one, and the user's private orders from the exchange app show up in Hoko's
 * fill history.
 *
 * The redundant columns below (user_id / market_type / symbol / side /
 * simulated) are deliberately not computed via a join on orders: fill history
 * is a **cursor-paginated** list whose sort key must sit on a single-table
 * index; a cross-table join sort makes PG materialize then sort, with cost
 * growing linearly with offset on deep pages. simulated is frozen for the
 * same reason as orders.simulated — a rebind flips the environment, and a
 * join would yield rewritten history.
 */
export const fills = hoko.table(
  'fills',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /**
     * Local order row primary key. **Nullable**: other-client fills have no
     * local order row (see the table comment). Attribution always looks at
     * `source`; don't use `order_id is null` as the check — the two are
     * currently equivalent but semantically different, and Hoko orders may in
     * future have windows where they can't yet attach to an order row.
     */
    orderId: uuid('order_id').references(() => orders.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    exchangeAccountId: uuid('exchange_account_id')
      .notNull()
      .references(() => exchangeAccounts.id),
    exchange: exchangeIdEnum('exchange').notNull(),
    marketType: marketTypeEnum('market_type').notNull(),
    symbol: text('symbol').notNull(),
    side: text('side', { enum: ['buy', 'sell'] }).notNull(),
    simulated: boolean('simulated').notNull().default(false),
    exchangeFillId: text('exchange_fill_id').notNull(),
    /**
     * Exchange-side order id. **Both columns are needed** alongside order_id
     * (local order row primary key): orderId in the Fill contract means the
     * exchange id, and storing only the local uuid would leave panel rows,
     * troubleshooting and checks against the exchange all unable to match up.
     */
    exchangeOrderId: text('exchange_order_id'),
    price: numeric('price').notNull(),
    quantity: numeric('quantity').notNull(),
    fee: numeric('fee').notNull(),
    feeCurrency: text('fee_currency').notNull(),
    liquidity: text('liquidity', { enum: ['maker', 'taker'] }).notNull(),
    /**
     * Attribution: `hoko` = fills of orders placed via this platform
     * (attachable to orders rows); `external` = fills of orders the user
     * placed elsewhere, e.g. the exchange app.
     *
     * The panel is only responsible for orders it sent, so **every panel query
     * must include `source='hoko'`**; the lot ledger is the opposite and must
     * ingest both — positions are a full mirror, and the ledger must keep up
     * with them.
     */
    source: text('source', { enum: ['hoko', 'external'] })
      .notNull()
      .default('hoko'),
    /**
     * Reduce-only flag, **frozen from the matched order row**; null (unknown)
     * for other-client fills.
     *
     * The ledger's FIFO doesn't depend on it (under the net model "offset
     * opposite lots first, open a new lot with the remainder" is a
     * deterministic rule, see position-lots.ts); it's only for consistency
     * checks and troubleshooting: a reduceOnly fill opening a new lot in the
     * ledger means the ledger missed an earlier open.
     */
    reduceOnly: boolean('reduce_only'),
    /**
     * Which margin mode's position this fill landed on (#586). **The fourth
     * projection key segment of the lot ledger**: the ledger buckets by
     * `(account, contract, side, margin mode)`, and in OKX net mode cross and
     * isolated on the same contract are two independent positions (verified
     * on demo trading 2026-09-27: with an existing isolated short, a cross buy
     * opened a separate cross long instead of offsetting); without this
     * dimension a cross buy would be recorded as closing isolated short lots,
     * conjuring an `attributed` realized PnL out of nothing.
     *
     * Three sources, **writing only what is known for certain**:
     * - Hoko orders: frozen from the order row's `orders.margin_mode` — the
     *   tdMode we sent to the exchange, the exact same source the exchange
     *   received;
     * - Options: always `cross` (both exchanges' options are cross-margined);
     * - Other-client perp fills: fill endpoints don't return margin mode (OKX
     *   fills / Bitget fills both lack it); OKX looks up the order's tdMode by
     *   ordId only when the contract **currently has both modes at once**, and
     *   leaves NULL otherwise.
     *
     * NULL = **unknown**. Projection resolves it from the modes present in the
     * contract's snapshot and existing lots: if only one, it goes there; only
     * with both is it truly ambiguous, in which case quantity is still offset
     * FIFO and PnL is always unknown (see resolveFillMarginMode in
     * position-lots.ts). Don't write NULL as cross.
     */
    marginMode: text('margin_mode', { enum: ['cross', 'isolated'] }),
    /**
     * Fill **nature** (stated by the exchange, not inferred by us): `normal` /
     * `trigger` / `liquidation` / `adl` / `delivery`.
     *
     * Two sources: OKX has `subType` on the fill row (3/4 open long/short,
     * 104–107 liquidation, 112/113 delivery, 125–128 ADL); Bitget fill rows
     * lack it, the nature being on the **order's** `delegateType`/`execType`,
     * so reconciliation copies down the matched order row's kind.
     *
     * Orthogonal to `source` (attribution): a liquidation may land on a Hoko
     * order or on a position the user opened themselves in the app.
     *
     * **Null = upstream didn't say**; the frontend must not assume normal.
     */
    execKind: text('exec_kind'),
    /**
     * Open / close (exchange's definition: OKX `subType`, Bitget `tradeSide`).
     *
     * **Never drives the lot ledger's FIFO**: under the net model "offset
     * opposite lots first, open a new lot with the remainder" is a
     * deterministic rule (see position-lots.ts); trusting this column instead,
     * the ledger would silently go wrong the day upstream changes its
     * definition. Its purpose is to **report immediately when the projection
     * disagrees with it**, rather than waiting for the user to notice wrong
     * review numbers.
     */
    positionEffect: text('position_effect'),
    /**
     * This fill's realized PnL by the exchange's definition (OKX `fillPnl` /
     * Bitget `execPnl`); set only on closing fills.
     *
     * **Not used in our own PnL calculation**: the exchange computes from
     * position average price, the ledger from lot cost, two different
     * definitions; mixing them produces a number nobody can explain. It's kept
     * for two things — products where we can't compute USD PnL, like
     * coin-margined, at least have the exchange's number, and reconciliation
     * can point out "where ours differs from the exchange's".
     */
    exchangeRealizedPnl: numeric('exchange_realized_pnl'),
    exchangeRealizedPnlCcy: text('exchange_realized_pnl_ccy'),
    /**
     * USD index price of the underlying at fill time (OKX `fillIdxPx` /
     * Deribit `index_price`). Coin-margined option close PnL is converted to
     * USD with it (#774); null = upstream didn't provide it (Bitget, rows from
     * before this column shipped), and that PnL honestly stays unknown;
     * existing rows are backfilled from public endpoints by a script (#775).
     */
    indexPrice: numeric('index_price'),
    /**
     * Set when the lot ledger left this fill out on purpose: it was stored
     * behind the projection cursor, after reconciliation had already settled
     * the ledger past it, so booking it would invent a position (see
     * reconcileAgainstSnapshot in apps/api position-lots.ts). Such a fill has
     * no lot and no close row pointing at it; the mark is what keeps it from
     * being projected again every sync round. Null for every other fill
     */
    lotsSkippedAt: timestamp('lots_skipped_at', { withTimezone: true }),
    ts: timestamp('ts', { withTimezone: true }).notNull(),
  },
  (t) => [
    /**
     * Pivot of sync idempotency: fills are an append-only ledger, and each
     * incremental fetch window always overlaps the previous one (the cursor
     * moves by time, and the exchange may have several fills in one
     * millisecond). An insert hitting the constraint means "already have it",
     * converging via onConflictDoNothing with no query-then-insert.
     * The key must include symbol: OKX tradeId is a sequence incrementing
     * **per contract**, so ids collide across contracts within one account —
     * dedup by (account, fill_id) alone would silently drop another
     * contract's real fills as duplicates (fees / fill history permanently
     * missing, unrecoverable once past the retention window).
     */
    uniqueIndex('fills_account_symbol_fill_uq').on(
      t.exchangeAccountId,
      t.symbol,
      t.exchangeFillId,
    ),
    // Cursor pagination for the fill history tab (sort key rationale as for
    // the two orders indexes)
    index('fills_user_market_ts_idx').on(
      t.userId,
      t.marketType,
      t.ts.desc(),
      t.id.desc(),
    ),
    // Pagination key for the cross-product default view (no market_type
    // predicate), same rationale as orders_user_created_idx
    index('fills_user_ts_idx').on(t.userId, t.ts.desc(), t.id.desc()),
    // Order detail looks up its fills (PG doesn't auto-index FKs)
    index('fills_order_idx').on(t.orderId),
    /**
     * Watermark scan key for the lot ledger projection: fetches the next batch
     * of fills with `(ts, id) > cursor` per account, consumed ascending.
     * **Can't share the panel index above** — the panel pages by (user,
     * market_type) descending, the ledger advances by (account) ascending,
     * with different prefix columns.
     * **market_type must not sit in the key**: the projection query
     * (consumeBatch) filters only by account + cursor, and market_type in the
     * middle would prevent the index from providing (ts, id) order, forcing a
     * top-N sort over all fills after the cursor for every batch — and the
     * projection runs on the lock-holding hot path at the end of every doSync.
     */
    index('fills_account_ts_idx').on(t.exchangeAccountId, t.ts, t.id),
    check(
      'fills_exec_kind_chk',
      sql`${t.execKind} is null or ${t.execKind} in ('normal','trigger','liquidation','adl','delivery')`,
    ),
    check(
      'fills_position_effect_chk',
      sql`${t.positionEffect} is null or ${t.positionEffect} in ('open','close')`,
    ),
    check(
      'fills_margin_mode_chk',
      sql`${t.marginMode} is null or ${t.marginMode} in ('cross','isolated')`,
    ),
  ],
);
