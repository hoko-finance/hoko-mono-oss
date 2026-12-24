import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  jsonb,
  numeric,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { exchangeAccounts } from './exchange-accounts';
import { exchangeIdEnum, hoko, marketTypeEnum } from './hoko';
import { optionSettlements } from './option-settlements';
import { fills, orders } from './orders';
import { tpslTemplates } from './tpsl-templates';
import { users } from './users';

/**
 * Position lot ledger — the core of the position management module.
 *
 * ## Why it's needed
 * Exchange-side positions are **netted**: the row `BTC-USDT-PERP long 0.5`
 * doesn't remember which opens made it up. So "this position's cost
 * distribution", "which lot gets which TP tier" and "how much this round of
 * closes earned" are all unanswerable — that is exactly why
 * `tpsl-amend.ts`'s `scope:'all'` always returns 422 (error code
 * `position_lots_ambiguous`): "without a lot model the position ↔ opening
 * order mapping is itself a guess". This table is that model.
 *
 * ## It is not a third source of truth for positions
 * `perp_positions` / `option_positions` remain the only mirror of positions,
 * and the close chain still goes "live position query → reduceOnly → Redis
 * lock". This table is a **pure projection of fills** (a ledger) answering
 * only attribution questions. When they disagree the snapshot wins, and
 * reconciliation writes the difference as `genesis` rows or close rows with
 * `pnl_basis='unknown'` — **never the other way round, rewriting positions
 * from the ledger**.
 *
 * ## Projection is idempotent via a watermark, not per-row upserts
 * Each account has a `(lots_cursor_ts, lots_cursor_fill_id)` cursor, and
 * "consume a batch of fills → update lots → advance the cursor" runs in **one
 * transaction**. A crash rolls back everything, and a rerun continues from
 * the cursor. This is also why writes to this table **must** go over a 5432
 * direct connection rather than the 6543 transaction pooler: the pooler
 * silently rolls back transactions, and the ledger would lose lots without
 * any error.
 */
export const positionLots = hoko.table(
  'position_lots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    exchangeAccountId: uuid('exchange_account_id')
      .notNull()
      .references(() => exchangeAccounts.id),
    exchange: exchangeIdEnum('exchange').notNull(),
    marketType: marketTypeEnum('market_type').notNull(),
    symbol: text('symbol').notNull(),
    /**
     * Lot side (position side, not order side): a buy opening a long → long
     */
    side: text('side', { enum: ['long', 'short'] }).notNull(),
    /**
     * Margin mode, same basis as the `perp_positions` unique key (always
     * 'cross' for options).
     *
     * **The fourth matching key segment** (#586; previously "a frozen value,
     * not a matching key"). FIFO consumption and reconciliation always go by
     * `(account, symbol, side, margin_mode)`: in OKX net mode cross and
     * isolated on the same contract are two independent positions (verified
     * on demo trading, no offsetting); projecting on a three-segment key would
     * close a cross buy against isolated short lots, conjuring an attributed
     * PnL, and reconciliation would then backfill both positions as genesis —
     * losing the entry cost on both sides.
     *
     * The original concern against a matching key was "fills lack this
     * dimension, so one wrong inference splits off an unreconcilable bucket".
     * Now this column comes from `fills.margin_mode`: for Hoko orders it's the
     * declared value frozen from the order row (not inferred); for
     * other-client fills where it's unknown, projection resolves it from the
     * modes present on the contract at the time (see resolveFillMarginMode in
     * position-lots.ts), marking unknown only when it can't. Even if a lot's
     * mode is still copied wrong, mode-bucketed reconciliation force-flattens
     * the wrong bucket as unknown and backfills genesis in the right one — a
     * one-time cost, never a permanent split.
     */
    marginMode: text('margin_mode', { enum: ['cross', 'isolated'] })
      .notNull()
      .default('cross'),
    /**
     * Frozen environment, same reason as `orders.simulated`: a rebind flips the
     * flag on the account
     */
    simulated: boolean('simulated').notNull().default(false),
    /**
     * Lot source:
     * - `hoko`     — created by fills of orders placed via this platform
     *   (attributable to orders rows);
     * - `external` — created by other-client fills (positions the user added
     *   in the exchange app);
     * - `genesis`  — **seed/backfill** rows: generated from the current
     *   snapshot when the ledger starts, or added when reconciliation finds
     *   "snapshot exceeds ledger". Its `entry_price` is always null — we
     *   **truly don't know** the cost of this part of the position, and every
     *   statistic must exclude it.
     */
    source: text('source', { enum: ['hoko', 'external', 'genesis'] }).notNull(),

    /** Opened quantity (base), always positive */
    openQty: numeric('open_qty').notNull(),
    /**
     * Quantity not yet closed (base). 0 = the lot is fully closed (closed_at
     * set at the same time)
     */
    remainingQty: numeric('remaining_qty').notNull(),
    /**
     * Entry price; null for `genesis` rows (unknown is unknown — don't fill in
     * markPrice)
     */
    entryPrice: numeric('entry_price'),
    /**
     * Opening fee (for the full open_qty; allocated pro rata on partial
     * closes)
     */
    entryFee: numeric('entry_fee').notNull().default('0'),
    feeCurrency: text('fee_currency'),

    /** The fill that created this lot; null for `genesis` rows */
    openFillId: uuid('open_fill_id').references(() => fills.id),
    /**
     * Attribution entry: the local order row the fill belongs to (null for
     * other-client fills / genesis)
     */
    orderId: uuid('order_id').references(() => orders.id),
    /**
     * Strategy attribution, frozen from the opening order (the only basis for
     * grouping the review by strategy)
     */
    templateId: uuid('template_id').references(() => tpslTemplates.id),

    /**
     * Open time. Millisecond precision: this column is the FIFO sort key and
     * half of the cursor watermark, with the same precision contract as
     * `fills.ts` (see the orders.created_at comment).
     */
    openedAt: timestamp('opened_at', {
      withTimezone: true,
      precision: 3,
    }).notNull(),
    /** When fully closed; null while quantity remains */
    closedAt: timestamp('closed_at', { withTimezone: true, precision: 3 }),
  },
  (t) => [
    /**
     * Pivot of projection idempotency: a fill can create only one lot.
     * genesis rows with null `open_fill_id` aren't constrained (PG NULLs never
     * equal each other) — which is correct: each discovered "snapshot exceeds
     * ledger" is an independent backfill.
     */
    uniqueIndex('position_lots_open_fill_uq').on(
      t.exchangeAccountId,
      t.symbol,
      t.side,
      t.marginMode,
      t.openFillId,
    ),
    /**
     * Scan key for FIFO consumption: fetches lots with remaining quantity by
     * `(account, symbol, side)`, consumed in ascending opened_at. Partial
     * index — fully closed lots are the vast majority, and consumption never
     * scans them.
     */
    index('position_lots_open_scan_idx')
      .on(t.exchangeAccountId, t.symbol, t.side, t.openedAt, t.id)
      .where(sql`${t.remainingQty}::numeric > 0`),
    /**
     * For the page's "which lots make up this position" and reconciliation's
     * per-account reads
     */
    index('position_lots_user_symbol_idx').on(t.userId, t.marketType, t.symbol),
    /**
     * "Did any lot open from this fill": the live projection asks it every
     * round for recent fills behind its cursor (consumeLateFills in
     * apps/api position-lots.ts). The unique key above leads with
     * (account, symbol, side, mode), which a fill id alone can't use.
     * Partial: genesis rows have no fill
     */
    index('position_lots_open_fill_idx')
      .on(t.openFillId)
      .where(sql`${t.openFillId} is not null`),
  ],
);

/**
 * Close records: the other half of the round trip, and the review page's read
 * source.
 *
 * The redundant columns (user_id / exchange / market_type / symbol / side /
 * simulated) are deliberately not computed via a join on `position_lots`, for
 * exactly the same reason as the same redundant columns on `fills`: the
 * review is a **cursor-paginated** list whose sort key must sit on a
 * single-table index; a cross-table join sort makes PG materialize then sort,
 * with cost growing linearly with offset on deep pages.
 */
export const positionLotCloses = hoko.table(
  'position_lot_closes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    lotId: uuid('lot_id')
      .notNull()
      .references(() => positionLots.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    exchangeAccountId: uuid('exchange_account_id')
      .notNull()
      .references(() => exchangeAccounts.id),
    exchange: exchangeIdEnum('exchange').notNull(),
    marketType: marketTypeEnum('market_type').notNull(),
    symbol: text('symbol').notNull(),
    /** Side of the closed lot (long = closing a long) */
    side: text('side', { enum: ['long', 'short'] }).notNull(),
    simulated: boolean('simulated').notNull().default(false),

    /**
     * The fill that triggered this close.
     * Null for reconciliation force-closes (beyond the lookback window / no
     * fills capability) and **expiry settlement** closes — the latter's
     * evidence is in `settlement_id`, see `close_kind`.
     */
    closeFillId: uuid('close_fill_id').references(() => fills.id),
    /**
     * **How** this close happened:
     * - `fill`       — a real closing fill exists (`close_fill_id` set);
     * - `settlement` — **option expiry delivery/exercise** (`settlement_id`
     *   set);
     * - `reconcile`  — ledger exceeded the snapshot, the difference
     *   force-flattened (both ids null).
     *
     * ## Why settlement must be its own kind
     * At expiry the exchange cancels all resting orders and settles positions
     * at the settlement price, **producing no fills at all**. The three local
     * chains only "finalize": resting orders become canceled, conditional
     * orders expired, and the position row simply vanishes after the snapshot
     * rebuild. The ledger then finds "ledger > snapshot" and force-flattens
     * these lots as `reconcile` with `pnl_basis` always `unknown` — the review
     * page counts an expiry settlement with a definite PnL as "无法归因"
     * (Unattributable), and it's missing from cumulative PnL and the win-rate
     * denominator.
     *
     * Yet that PnL **does exist**: `option_settlements` holds the exchange's
     * booked value. As its own kind, settlements close via this path and
     * `pnl_basis` rises to `attributed`, making review and statistics
     * complete.
     */
    closeKind: text('close_kind', {
      enum: ['fill', 'settlement', 'reconcile'],
    })
      .notNull()
      .default('fill'),
    /**
     * Evidence row for an expiry settlement close (set when
     * `close_kind='settlement'`)
     */
    settlementId: uuid('settlement_id').references(() => optionSettlements.id),
    /**
     * The **local order row** that closed this lot (redundant copy of
     * `fills.order_id`).
     *
     * Redundant rather than computed via a join on fills, for exactly the same
     * reason as this table's other redundant columns: the review is a
     * cursor-paginated list, and each extra join is an extra materialization.
     * It's the lower half of the "position ↔ order" chain — the upper half is
     * `position_lots.order_id` (which order opened it). With both ends, the
     * user can click into "which order opened this lot, and which closed it".
     * Null = the closing fill can't attach to a local order row (other-client
     * fill), or a non-fill close.
     */
    closeOrderId: uuid('close_order_id').references(() => orders.id),
    /** Quantity closed by this record (base) */
    qty: numeric('qty').notNull(),
    /**
     * Close price; null for reconciliation force-closes (`pnl_basis` is then
     * unknown)
     */
    closePrice: numeric('close_price'),
    /**
     * Fees allocated to this close (opening fee allocated by quantity +
     * closing fee); currency in fee_currency
     */
    fee: numeric('fee').notNull().default('0'),
    feeCurrency: text('fee_currency'),

    /**
     * Realized PnL (USD, **net** = price-difference PnL − allocated fees).
     * Set only when `pnl_basis='attributed'`, see below.
     */
    realizedPnlUsd: numeric('realized_pnl_usd'),
    /**
     * Fees included in realized_pnl_usd (USD); lets the page state "已扣手续费"
     * (Fees deducted)
     */
    feeUsd: numeric('fee_usd'),
    /**
     * **Original value** and currency of coin-margined PnL (#774): premium and
     * fees of coin-margined options are in BTC/ETH, and `realized_pnl_usd` is
     * this multiplied by `pnl_usd_rate`. The three columns are all set or all
     * null; null for rows natively priced in USD.
     *
     * Why both the original value and the rate are stored: the converted value
     * comes from **the index price at a given moment**, not a USD number given
     * by the exchange. The page must be able to say "converted at close-time
     * index price X, original Y BTC", and troubleshooting must be able to
     * recompute — storing only the converted value allows neither.
     */
    realizedPnlCcy: numeric('realized_pnl_ccy'),
    pnlCcy: text('pnl_ccy'),
    /**
     * USD index price used for conversion: the closing fill's
     * `fills.index_price`, or the settlement price for settlements
     */
    pnlUsdRate: numeric('pnl_usd_rate'),
    /**
     * PnL confidence. **Product rule: `unknown` rows never take part in any
     * statistic** (win rate, average PnL ratio, cumulative PnL), and the page
     * explicitly shows "另有 N 笔无法归因" (N more unattributable).
     *
     * Four necessary conditions for `attributed` (missing any → unknown, never
     * estimated):
     * 1. The contract is priced in the USD family (coin-margined products'
     *    price difference is in the underlying coin, and this layer has no
     *    index price);
     * 2. The lot's `entry_price` is known (`genesis` rows never satisfy this);
     * 3. `close_price` is known (reconciliation force-close rows don't);
     * 4. Fee currencies on both sides are in the USD family (or fees are 0).
     */
    pnlBasis: text('pnl_basis', { enum: ['attributed', 'unknown'] }).notNull(),
    /**
     * Close time (millisecond precision: the cursor pagination sort key, same
     * precision contract as fills.ts)
     */
    closedAt: timestamp('closed_at', {
      withTimezone: true,
      precision: 3,
    }).notNull(),
    /**
     * Grouping key for "one close action" (#781 / #785): one review row = one
     * close, merging multiple fills × multiple lots of the same order into
     * one row. By evidence strength, it takes `o:<close_order_id>` /
     * `x:<account>:<fills.exchange_order_id>` / `s:<settlement_id>` /
     * `f:<close_fill_id>` / `r:<account>:<symbol>:<side>:<closed_at ms>`,
     * defined in api's lib/close-group-key.ts (the write side and test
     * fixtures share one builder; 0052's backfill SQL is a verbatim copy, and
     * `db:smoke` recomputes to check they haven't drifted).
     *
     * Why a stored column rather than computed on read: the key needs a join
     * on `fills` for the exchange order id, so computing on read means joining
     * all the user's close rows and doing a full `group by` on every page —
     * the list path slowing linearly with history. With the column +
     * `(user_id, close_group_key)` index, the read side fetches rows only for
     * "candidate groups" (see lib/position-history.ts). NOT NULL: the last of
     * the five coalesce tiers depends only on this row's required columns, so
     * every row can compute it.
     */
    closeGroupKey: text('close_group_key').notNull(),
  },
  (t) => [
    /**
     * Pivot of projection idempotency (the other half): one closing fill
     * closes a given lot only once. A large closing fill spans several lots,
     * so the key must include lot_id.
     */
    uniqueIndex('position_lot_closes_lot_fill_uq').on(t.lotId, t.closeFillId),
    /**
     * Idempotency pivot for settlement closes (the other half): one
     * settlement record closes a given lot only once. Separate from the one
     * above because their evidence columns differ, and PG NULLs never equal
     * each other — settlement rows always have null `close_fill_id`, so they
     * can't use the key above.
     */
    uniqueIndex('position_lot_closes_lot_settlement_uq').on(
      t.lotId,
      t.settlementId,
    ),
    /**
     * Cursor pagination for the review list (sort key rationale as for the two
     * orders indexes)
     */
    index('position_lot_closes_user_closed_idx').on(
      t.userId,
      t.closedAt.desc(),
      t.id.desc(),
    ),
    /**
     * Detail lookup for "how was this lot closed" (PG doesn't auto-index FKs)
     */
    index('position_lot_closes_lot_idx').on(t.lotId),
    /**
     * "Did any close row come from this fill" (consumeLateFills, same as
     * position_lots_open_fill_idx): the unique key leads with lot_id.
     * Partial: reconcile and settlement rows have no fill
     */
    index('position_lot_closes_close_fill_idx')
      .on(t.closeFillId)
      .where(sql`${t.closeFillId} is not null`),
    /**
     * Review fetches rows by group (#785): once candidate groups are decided,
     * `close_group_key = any(...)` uses only this index to fetch those groups'
     * rows instead of scanning the user's whole history. user_id is included so
     * it narrows by user first, like the other indexes
     */
    index('position_lot_closes_user_group_idx').on(t.userId, t.closeGroupKey),
    /**
     * Mapping between the three close kinds and the two evidence columns
     * (#770): `fill` must have a fill, `settlement` a settlement record, and
     * `reconcile` neither.
     *
     * Why pin it in the database: when 0035 added `close_kind` the default was
     * `'fill'` with no backfill of existing rows, so all earlier reconcile rows
     * were labeled "has a fill" — the review page showed no "对账冲平"
     * (Reconciliation flatten) badge, looking like missing data (about 70
     * production rows of OKX BEAT on 09-01). This constraint keeps such bad
     * rows from being written again, rather than relying on the next code
     * reader to remember what the three kinds mean.
     */
    check(
      'position_lot_closes_kind_ref_chk',
      sql`(${t.closeKind} = 'fill' and ${t.closeFillId} is not null)
        or (${t.closeKind} = 'settlement' and ${t.settlementId} is not null)
        or (${t.closeKind} = 'reconcile' and ${t.closeFillId} is null
            and ${t.settlementId} is null)`,
    ),
  ],
);

/**
 * One entry of `equity_snapshots.accounts`: a single live account's equity at
 * the daily cut (#230)
 */
export interface EquitySnapshotAccount {
  /** exchange_accounts.id */
  accountId: string;
  /**
   * The account's USD equity (2-decimal string, same basis as equityUsd)
   */
  equityUsd: string;
  /**
   * Currencies with non-zero balance at the daily cut. Exchanges that query
   * transfer history per currency (Deribit) rely on it to cover "a whole
   * currency withdrawn today, balance now 0" — looking only at the current
   * balance would miss it.
   */
  currencies: string[];
}

/**
 * Daily equity snapshot: the baseline for the equity curve and "今日盈亏"
 * (Today's PnL).
 *
 * "Today's PnL = current equity − today's snapshot − net transfers in since
 * the snapshot" — **the net transfer term can't be omitted**: if the user
 * deposited 1000U today, not subtracting it would have the panel say they
 * earned 1000U today. Net transfers are fetched live from the exchange **at
 * read time** relative to the snapshot time (lib/today-pnl.ts in apps/api),
 * not stored in this table: at the daily cut there are no "later deposits /
 * withdrawals" to write yet.
 *
 * One row per day (UTC day boundary, consistent with exchange bills); `day`
 * is a date rather than a timestamp so the unique constraint naturally
 * expresses "one baseline per day".
 */
export const equitySnapshots = hoko.table(
  'equity_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    /** UTC date (YYYY-MM-DD) */
    day: text('day').notNull(),
    /**
     * Total account equity at the daily cut (USD, same basis as
     * portfolioSummary.totalUsd)
     */
    equityUsd: numeric('equity_usd').notNull(),
    /**
     * Net deposits for the day (USD). **A non-null value has never been
     * written**, and from #230 on it never will be: net transfers are now
     * fetched live at read time relative to the snapshot time (see the table
     * comment). It's kept only because dropping a column needs a downtime
     * window; don't read it as "no deposits/withdrawals that day".
     */
    netDepositUsd: numeric('net_deposit_usd'),
    /**
     * Per-account detail (#230). With only a total, binding a new live account
     * on a given day would add that account's entire equity to today's PnL
     * out of nowhere (and unbinding would lose it) — the same kind of error as
     * "deposits counted as profit". With per-account baselines, today's PnL
     * subtracts only over accounts "present in the snapshot and still
     * fetchable now".
     *
     * Rows written before #230 are null: those fall back to subtracting totals
     * (same behavior as before).
     */
    accounts: jsonb('accounts').$type<EquitySnapshotAccount[]>(),
    /**
     * Number of accounts whose fetch failed. >0 means this row's equity is
     * incomplete, and the page annotates the curve accordingly rather than
     * drawing a line that drops out of nowhere.
     */
    incompleteAccounts: numeric('incomplete_accounts').notNull().default('0'),
    capturedAt: timestamp('captured_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // One row per day: daily-cut task reruns (backfills, manual triggers)
    // converge into an upsert via this
    uniqueIndex('equity_snapshots_user_day_uq').on(t.userId, t.day),
    index('equity_snapshots_user_day_idx').on(t.userId, t.day.desc()),
  ],
);
