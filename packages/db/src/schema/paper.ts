import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { exchangeIdEnum, hoko, orderStatusEnum } from './hoko';
import { users } from './users';

/**
 * Paper trading's books (epic #1904, Discussion #1895, #1897).
 *
 * ## Where these tables live and who may touch them
 * Paper trading is a **separate deployment** of the same code (own Postgres
 * and Redis, `HOKO_PAPER=1`). The same migrations run everywhere, so the
 * live database also carries these tables — created empty and never
 * written. That is the price of one migration history: a second, paper-only
 * migration folder would drift from this one the first time someone
 * forgot to generate into both.
 *
 * To keep live code from ever reading or writing them by accident they are
 * **not** in the main schema barrel (`schema/index.ts`, what `@hoko/db`
 * and `createDb`'s relational schema expose): they are reachable only
 * through the subpath `@hoko/db/paper`, which Biome lets only
 * `packages/paper-venue` (and tests / tooling) import. drizzle-kit still
 * sees them because drizzle.config.ts lists this file next to the barrel.
 *
 * ## Money and quantities
 * `numeric` without precision, read back as strings, like every other
 * money column in this schema. The arithmetic itself lives in
 * `@hoko/paper-exchange` (numbers rounded to MONEY_DP); the storage layer
 * converts at the boundary so the database never rounds on its own.
 *
 * ## Epochs
 * A reset starts a new epoch on the wallet (ledger.ts `startEpoch`). Rows of
 * older epochs are kept for per-epoch analysis (#1902) and never count
 * toward the current balance; every table below carries `epoch` so reads
 * filter on it instead of guessing from timestamps.
 */

/**
 * Row shape of `paper_liquidity_consumption.consumed`: structurally
 * `ConsumedLevel` from `@hoko/paper-exchange`. Spelled out here because
 * `@hoko/db` must not depend on the paper core (Biome keeps that package to
 * api / engine). paper-venue reads this column into `ConsumedLevel[]` and
 * writes `ConsumedLevel[]` back into it, so a required field added on
 * either side fails that assignment at compile time.
 */
export interface PaperConsumedLevelRow {
  book: 'bids' | 'asks';
  price: number;
  size: number;
  ts: number;
}

/**
 * Currencies a ledger entry may be in (paper-exchange `PAPER_CURRENCIES`,
 * epic #1997): USDT for perps, BTC / ETH for coin-margined options.
 */
const PAPER_CURRENCIES_SQL = sql.raw(`('USDT','BTC','ETH')`);

/**
 * Market types a paper order / position / fill can be (epic #1997). The
 * column defaults to `perp` so every row written before options — and every
 * perp write, which never names one — reads as a perp; perp readers filter
 * on it so an option never enters perp margin or liquidation.
 */
const PAPER_MARKET_TYPES_SQL = sql.raw(`('perp','option')`);
const paperMarketType = () =>
  text('market_type', { enum: ['perp', 'option'] })
    .notNull()
    .default('perp');

/**
 * Price sources a paper position can follow (one wallet across all of them;
 * paper-venue `PAPER_SOURCES`). Deribit since epic #1997: options only.
 */
const PAPER_SOURCES_SQL = sql.raw(`('okx','bitget','deribit')`);

/**
 * One wallet per user, shared by every price source: the paper account is a
 * single USDT wallet whether a position's prices come from OKX or Bitget
 * (margin.ts' money model), so a loss on one feed eats margin for the other.
 *
 * **No cash / balance column.** The balance is the sum of the current
 * epoch's `paper_ledger` entries (ledger.ts). A cached copy here would be a
 * second source of truth that a replayed fill or a half-applied write could
 * push out of step, and the ledger's unique key is what makes those writes
 * idempotent in the first place.
 *
 * This row is also the **lock**: every write that changes what the account
 * owns (place, fill, reset, funding) runs under `SELECT … FOR UPDATE` on it,
 * so the balance read for a margin check cannot change before the order
 * that relied on it is written (paper-venue store.ts `withWalletLock`).
 */
export const paperWallets = hoko.table(
  'paper_wallets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .unique()
      .references(() => users.id),
    /** Current epoch, starts at 1, +1 per reset */
    epoch: integer('epoch').notNull().default(1),
    /**
     * What a reset credits. Stored per wallet rather than read from the
     * constant at reset time so a later change of `PAPER_INITIAL_BALANCE`
     * does not silently change what an existing account resets to
     */
    initialBalance: numeric('initial_balance').notNull(),
    /**
     * What a reset credits in BTC / ETH (epic #1997: coin-margined options
     * pay and settle in the coin). Per wallet for the same reason as
     * `initial_balance`. The defaults are `PAPER_INITIAL_COIN_BALANCES`
     * at the time of the migration, so wallets that existed before get
     * the same amounts new ones do
     */
    initialBtc: numeric('initial_btc').notNull().default('10'),
    initialEth: numeric('initial_eth').notNull().default('100'),
    /** Last reset; NULL = never reset (still in epoch 1) */
    resetAt: timestamp('reset_at', { withTimezone: true, precision: 3 }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check('paper_wallets_epoch_chk', sql`${t.epoch} >= 1`),
    check('paper_wallets_initial_balance_chk', sql`${t.initialBalance} > 0`),
    check(
      'paper_wallets_initial_coins_chk',
      sql`${t.initialBtc} >= 0 and ${t.initialEth} >= 0`,
    ),
  ],
);

/**
 * Paper orders: regular orders, plan (trigger) orders, TP/SL attached to an
 * entry order, and position TP/SL — one table, told apart by `kind`, because
 * the open-orders list, cancel-all and the reset all have to see every one
 * of them, and a kind living in its own table is the one a reset forgets.
 *
 * Status reuses the live `order_status` enum on purpose: PaperTradingClient
 * (#1898) answers the same `PrivateTradingClient` contract, and a second
 * vocabulary would need a mapping that can drift. `pending` = not yet
 * triggered (plan / TP/SL legs) or attached legs waiting for their parent.
 */
export const paperOrders = hoko.table(
  'paper_orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => paperWallets.id),
    epoch: integer('epoch').notNull(),
    /** Price source the order matches against */
    source: exchangeIdEnum('source').notNull(),
    symbol: text('symbol').notNull(),
    marketType: paperMarketType(),
    /**
     * Caller's id, unique per wallet: the idempotency key of placement. A
     * retried request with the same id hits the unique index and comes
     * back as DUPLICATE_CLIENT_ORDER_ID instead of a second order — the
     * same behavior as the venues, which the order path already relies on
     */
    clientOrderId: text('client_order_id').notNull(),
    kind: text('kind', {
      enum: ['regular', 'plan', 'attached_tpsl', 'position_tpsl'],
    }).notNull(),
    side: text('side', { enum: ['buy', 'sell'] }).notNull(),
    orderType: text('order_type', { enum: ['market', 'limit'] }).notNull(),
    /** Limit orders only; NULL for market */
    timeInForce: text('time_in_force', {
      enum: ['gtc', 'ioc', 'fok', 'post_only'],
    }),
    /** Limit price; NULL for market */
    price: numeric('price'),
    /**
     * Size in coins. NULL only for a position TP/SL that closes **the whole
     * position, whatever its size when it fires** — writing the size at
     * placement would leave a stop that under-closes after the position
     * grows
     */
    quantity: numeric('quantity'),
    triggerPrice: numeric('trigger_price'),
    /** paper-exchange PAPER_TRIGGER_SOURCES; NULL when not a trigger order */
    triggerSource: text('trigger_source', { enum: ['last', 'mark'] }),
    /**
     * Plan orders only: which way the trigger fires, **fixed at placement**
     * from where the reference price stood (paper-exchange triggers.ts
     * `planTriggerDirection`; #1898). It cannot be re-derived later — once
     * the price has moved past the trigger, "which side was it on" is gone,
     * and re-deriving it per tick turns a passed trigger into one waiting
     * the other way. NULL for every other kind: TP/SL legs take their
     * direction from the position side (`tpslTriggerDirection`)
     */
    triggerDirection: text('trigger_direction', { enum: ['rise', 'fall'] }),
    /** TP or SL leg (attached / position TP/SL); NULL otherwise */
    tpslRole: text('tpsl_role', { enum: ['tp', 'sl'] }),
    /** Entry order an attached TP/SL hangs off */
    parentOrderId: uuid('parent_order_id').references(
      (): AnyPgColumn => paperOrders.id,
    ),
    reduceOnly: boolean('reduce_only').notNull().default(false),
    /**
     * Leverage and margin mode **at placement**: a resting order keeps what
     * the user saw when placing it, even if the instrument's setting changes
     * before it fills (the venues behave the same; applyFill takes them as
     * the opening defaults)
     */
    leverage: numeric('leverage').notNull(),
    marginMode: text('margin_mode', { enum: ['cross', 'isolated'] }).notNull(),
    status: orderStatusEnum('status').notNull(),
    /** Why it was rejected / canceled (reject reason or 'reset', 'user' …) */
    statusReason: text('status_reason'),
    filledQuantity: numeric('filled_quantity').notNull().default('0'),
    avgFillPrice: numeric('avg_fill_price'),
    /** Σ fees of its fills (positive) */
    fee: numeric('fee').notNull().default('0'),
    triggeredAt: timestamp('triggered_at', {
      withTimezone: true,
      precision: 3,
    }),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3 })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('paper_orders_wallet_cloid_uq').on(t.walletId, t.clientOrderId),
    // The engine matcher (#1900) scans live orders per instrument
    index('paper_orders_live_instrument_idx')
      .on(t.source, t.symbol)
      .where(sql`${t.status} in ('pending','open','partiallyFilled')`),
    index('paper_orders_wallet_created_idx').on(t.walletId, t.createdAt),
    index('paper_orders_parent_idx')
      .on(t.parentOrderId)
      .where(sql`${t.parentOrderId} is not null`),
    check('paper_orders_source_chk', sql`${t.source} in ${PAPER_SOURCES_SQL}`),
    check(
      'paper_orders_quantity_chk',
      sql`(${t.quantity} is null and ${t.kind} = 'position_tpsl') or ${t.quantity} > 0`,
    ),
    check(
      'paper_orders_limit_price_chk',
      sql`(${t.orderType} = 'limit') = (${t.price} is not null)`,
    ),
    check(
      'paper_orders_trigger_chk',
      sql`(${t.kind} = 'regular') = (${t.triggerPrice} is null)`,
    ),
    check('paper_orders_leverage_chk', sql`${t.leverage} >= 1`),
    check(
      'paper_orders_market_type_chk',
      sql`${t.marketType} in ${PAPER_MARKET_TYPES_SQL}`,
    ),
  ],
);

/**
 * Positions, one-way mode: at most one **open** position per (wallet,
 * source, symbol).
 *
 * Closed rows are kept (`closed_at` set, `qty` 0) instead of deleted:
 * funding eligibility during downtime replay needs `opened_at` /
 * `closed_at` of positions that are already gone (funding.ts
 * `fundingEligible`), and the funding idempotency key is built on the
 * position id — a reopened position must get a new id, which a fresh row
 * gives for free. A flip (fill through zero) therefore closes the old row
 * and opens a new one rather than editing the side in place.
 *
 * Hence the unique index is partial (`closed_at is null`): "one position
 * per instrument" is a rule about open positions only.
 */
export const paperPositions = hoko.table(
  'paper_positions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => paperWallets.id),
    epoch: integer('epoch').notNull(),
    source: exchangeIdEnum('source').notNull(),
    symbol: text('symbol').notNull(),
    /**
     * Options are long only and paid in full (paper-exchange options.ts):
     * they are stored as `long`, `cross`, leverage 1, no isolated margin,
     * and carry no margin — perp readers skip them by this column
     */
    marketType: paperMarketType(),
    side: text('side', { enum: ['long', 'short'] }).notNull(),
    qty: numeric('qty').notNull(),
    entryPrice: numeric('entry_price').notNull(),
    marginMode: text('margin_mode', { enum: ['cross', 'isolated'] }).notNull(),
    leverage: numeric('leverage').notNull(),
    /** Margin held by an isolated position (USDT); 0 for cross */
    isolatedMargin: numeric('isolated_margin').notNull().default('0'),
    /** Σ realized PnL of fills that reduced this position (fees excluded) */
    realizedPnl: numeric('realized_pnl').notNull().default('0'),
    openedAt: timestamp('opened_at', {
      withTimezone: true,
      precision: 3,
    }).notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true, precision: 3 }),
    closeReason: text('close_reason', {
      // expired: an option settled at expiry (epic #1997)
      enum: ['closed', 'flipped', 'liquidated', 'reset', 'expired'],
    }),
    updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3 })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('paper_positions_open_uq')
      .on(t.walletId, t.source, t.symbol)
      .where(sql`${t.closedAt} is null`),
    // Liquidation / funding sweeps read open positions per instrument
    index('paper_positions_open_instrument_idx')
      .on(t.source, t.symbol)
      .where(sql`${t.closedAt} is null`),
    check(
      'paper_positions_source_chk',
      sql`${t.source} in ${PAPER_SOURCES_SQL}`,
    ),
    check(
      'paper_positions_open_qty_chk',
      sql`(${t.closedAt} is null and ${t.qty} > 0) or (${t.closedAt} is not null and ${t.qty} = 0)`,
    ),
    check(
      'paper_positions_close_reason_chk',
      sql`(${t.closedAt} is null) = (${t.closeReason} is null)`,
    ),
    check('paper_positions_leverage_chk', sql`${t.leverage} >= 1`),
    check(
      'paper_positions_market_type_chk',
      sql`${t.marketType} in ${PAPER_MARKET_TYPES_SQL}`,
    ),
  ],
);

/**
 * Fills. The id is **deterministic** and supplied by the matcher (e.g.
 * order id + sequence): api and engine may both evaluate the same resting
 * order around a restart or failover, and the primary key is what turns the
 * second write into a no-op instead of a second fill (store.ts recordFill
 * inserts the fill first and stops when it already exists, so the position
 * and ledger are never applied twice either).
 */
export const paperFills = hoko.table(
  'paper_fills',
  {
    id: text('id').primaryKey(),
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => paperWallets.id),
    epoch: integer('epoch').notNull(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => paperOrders.id),
    /** Position this fill was applied to (the new one on a flip) */
    positionId: uuid('position_id').references(() => paperPositions.id),
    source: exchangeIdEnum('source').notNull(),
    symbol: text('symbol').notNull(),
    marketType: paperMarketType(),
    side: text('side', { enum: ['buy', 'sell'] }).notNull(),
    price: numeric('price').notNull(),
    qty: numeric('qty').notNull(),
    /** Fee charged (positive; USDT for perps, the settlement coin for options) */
    fee: numeric('fee').notNull(),
    liquidity: text('liquidity', { enum: ['maker', 'taker'] }).notNull(),
    /**
     * Mid price of the book the fill was matched against: slippage = price
     * vs ref_mid, the number #1902's analysis shows per trade. NULL when no
     * book was involved (liquidation at mark)
     */
    refMid: numeric('ref_mid'),
    /** Realized PnL of the part that closed a position (fee excluded) */
    realizedPnl: numeric('realized_pnl').notNull().default('0'),
    ts: timestamp('ts', { withTimezone: true, precision: 3 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('paper_fills_wallet_epoch_ts_idx').on(t.walletId, t.epoch, t.ts),
    index('paper_fills_order_idx').on(t.orderId),
    check('paper_fills_qty_chk', sql`${t.qty} > 0 and ${t.price} > 0`),
    check('paper_fills_fee_chk', sql`${t.fee} >= 0`),
    check(
      'paper_fills_market_type_chk',
      sql`${t.marketType} in ${PAPER_MARKET_TYPES_SQL}`,
    ),
  ],
);

/**
 * The ledger (ledger.ts): every PnL-affecting event is one entry, the
 * balance is the sum of the current epoch's entries.
 *
 * Unique on **(wallet, key)**, not on the key alone: `ledgerKey` is
 * `epoch:type:ref`, and the reset entry's ref is the epoch number — every
 * wallet's first reset has the key `1:reset:1`. A global unique key would
 * let only the first user ever open an account.
 */
export const paperLedger = hoko.table(
  'paper_ledger',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => paperWallets.id),
    epoch: integer('epoch').notNull(),
    type: text('type', {
      enum: [
        'fee',
        'funding',
        'realized',
        'liquidation',
        'reset',
        // Options (epic #1997): premium paid / received, expiry payout
        'premium',
        'settlement',
      ],
    }).notNull(),
    /** Signed amount in `currency`: + credit, − debit */
    amount: numeric('amount').notNull(),
    /**
     * Balances are summed per currency, never across (epic #1997). The
     * default keeps every pre-existing entry — and every perp write — USDT
     */
    currency: text('currency').notNull().default('USDT'),
    /** ledger.ts `ledgerKey` */
    key: text('key').notNull(),
    /** `exchange:symbol`, NULL for reset */
    instrument: text('instrument'),
    /** Fill that caused it (fee / realized) */
    fillId: text('fill_id').references(() => paperFills.id),
    /** Position it belongs to (funding / liquidation / realized) */
    positionId: uuid('position_id').references(() => paperPositions.id),
    ts: timestamp('ts', { withTimezone: true, precision: 3 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('paper_ledger_wallet_key_uq').on(t.walletId, t.key),
    index('paper_ledger_wallet_epoch_idx').on(t.walletId, t.epoch),
    check(
      'paper_ledger_currency_chk',
      sql`${t.currency} in ${PAPER_CURRENCIES_SQL}`,
    ),
    // Sign rules mirror ledger.ts' SIGN table: a wrong sign there is a bug,
    // and the database refusing it is cheaper than a balance off by 2×fee
    check(
      'paper_ledger_sign_chk',
      sql`(${t.type} <> 'fee' or ${t.amount} <= 0) and (${t.type} <> 'reset' or ${t.amount} >= 0)`,
    ),
  ],
);

/**
 * Expired options settled by the paper venue (epic #1997, #2001): one row
 * per settled position, written with the position's close and its ledger
 * entries in one locked transaction.
 *
 * Why a table and not just the ledger: the api's option sync reads
 * settlements as records with a quantity and a delivery price
 * (`getOptionSettlements` → `option_settlements`), and both are gone from
 * the closed position row (qty 0, CHECKed). The primary key on the position
 * is also what makes the expiry task idempotent across processes — a second
 * settlement of the same position hits it and books nothing.
 */
export const paperOptionSettlements = hoko.table(
  'paper_option_settlements',
  {
    positionId: uuid('position_id')
      .primaryKey()
      .references(() => paperPositions.id),
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => paperWallets.id),
    epoch: integer('epoch').notNull(),
    source: exchangeIdEnum('source').notNull(),
    symbol: text('symbol').notNull(),
    /** Settlement coin of the amounts below (BTC / ETH) */
    currency: text('currency').notNull(),
    /** Quantity settled (coins of the underlying) */
    qty: numeric('qty').notNull(),
    /** The venue's published delivery price (underlying, USD) */
    deliveryPrice: numeric('delivery_price').notNull(),
    /** Payout before the exercise fee; 0 out of the money */
    gross: numeric('gross').notNull(),
    /** Exercise fee charged (positive) */
    fee: numeric('fee').notNull(),
    ts: timestamp('ts', { withTimezone: true, precision: 3 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('paper_option_settlements_wallet_ts_idx').on(t.walletId, t.ts),
    check(
      'paper_option_settlements_source_chk',
      sql`${t.source} in ${PAPER_SOURCES_SQL}`,
    ),
    check(
      'paper_option_settlements_amounts_chk',
      sql`${t.qty} > 0 and ${t.deliveryPrice} > 0 and ${t.gross} >= 0 and ${t.fee} >= 0`,
    ),
  ],
);

/**
 * Equity curve points per wallet (#1902's chart). Written by the engine on
 * its own schedule; unique per (wallet, epoch, ts) so a retried tick does
 * not draw a point twice.
 */
export const paperEquitySnapshots = hoko.table(
  'paper_equity_snapshots',
  {
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => paperWallets.id),
    epoch: integer('epoch').notNull(),
    ts: timestamp('ts', { withTimezone: true, precision: 3 }).notNull(),
    /** Ledger balance (includes isolated margin) */
    balance: numeric('balance').notNull(),
    /** balance + Σ unrealized PnL */
    equity: numeric('equity').notNull(),
    unrealizedPnl: numeric('unrealized_pnl').notNull(),
  },
  (t) => [primaryKey({ columns: [t.walletId, t.epoch, t.ts] })],
);

/**
 * How far the paper engine has processed each instrument's market data.
 * After downtime the engine replays 1m candles from here (replay.ts), so
 * triggers and liquidations that would have fired while it was down still
 * fire, in order. Advanced only forward (store.ts `advanceMarketCursor`):
 * a late writer must not rewind it and replay the same minutes again.
 */
export const paperMarketCursors = hoko.table(
  'paper_market_cursors',
  {
    source: exchangeIdEnum('source').notNull(),
    symbol: text('symbol').notNull(),
    cursorTs: timestamp('cursor_ts', {
      withTimezone: true,
      precision: 3,
    }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.source, t.symbol] }),
    check(
      'paper_market_cursors_source_chk',
      sql`${t.source} in ${PAPER_SOURCES_SQL}`,
    ),
  ],
);

/**
 * Book liquidity consumed by recent paper fills, per instrument
 * (matching.ts `ConsumedLevel`, window `PAPER_LIQUIDITY_WINDOW_MS`).
 *
 * ## Why Postgres and not Redis
 * The book is shared by **every** paper user: two users sweeping the same
 * best ask within the window must see each other's consumption. That needs
 * the read-modify-write of this state serialized across wallets, and it
 * must commit **together with** the fill it priced — in Redis, a fill whose
 * transaction rolls back would still have eaten liquidity, and without a
 * separate lock two concurrent sweeps would both get the full level.
 * Locking this row (`FOR UPDATE`, after the wallet row — the fixed order
 * that keeps the two locks deadlock-free) inside the fill transaction
 * gives both for free. The state is tiny (pruned to the window on every
 * write) and paper volume is low, so one hot row per instrument is fine.
 */
export const paperLiquidityConsumption = hoko.table(
  'paper_liquidity_consumption',
  {
    source: exchangeIdEnum('source').notNull(),
    symbol: text('symbol').notNull(),
    consumed: jsonb('consumed').$type<PaperConsumedLevelRow[]>().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.source, t.symbol] }),
    check(
      'paper_liquidity_source_chk',
      sql`${t.source} in ${PAPER_SOURCES_SQL}`,
    ),
  ],
);

/**
 * Which kind of instance this database belongs to: `live` or `paper`.
 *
 * The paper deployment runs the same code against its own database. The
 * failure this guards against is a configuration mix-up — a paper process
 * pointed at the live database (or the reverse) would happily read real
 * users' accounts and keys, or write fake fills next to real ones. Each
 * process compares its own `HOKO_PAPER` with this stamp at boot and refuses
 * to start on a mismatch (paper-venue `assertInstanceKind`).
 *
 * **Not seeded by the migration**: the paper database runs the very same
 * migrations, so a seeded row would stamp it `live`. An absent row reads as
 * `live` (every database that predates this table is live), and the paper
 * deployment stamps itself once (`stampInstanceKind`).
 *
 * Single row: the primary key is a boolean that a CHECK pins to `true`, so a
 * second row is a primary-key violation rather than a convention.
 */
export const instanceIdentity = hoko.table(
  'instance_identity',
  {
    singleton: boolean('singleton').primaryKey().default(true),
    kind: text('kind', { enum: ['live', 'paper'] }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check('instance_identity_singleton_chk', sql`${t.singleton}`),
    check('instance_identity_kind_chk', sql`${t.kind} in ('live','paper')`),
  ],
);
