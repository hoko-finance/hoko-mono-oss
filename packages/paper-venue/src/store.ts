/**
 * Storage layer of the paper venue (#1897): the only code that reads and
 * writes the `paper_*` tables. PaperTradingClient in api (#1898) and the
 * engine matcher (#1900) both go through here, so placement, fills and
 * resets follow one set of rules whichever process does the work.
 *
 * ## Concurrency model
 * Every write that changes what an account owns runs inside
 * `withWalletLock`: one transaction holding `SELECT … FOR UPDATE` on the
 * user's `paper_wallets` row. The margin check of an order reads the
 * balance and the open orders; without the lock, two orders placed at the
 * same moment would both see the full balance and both pass. With it, the
 * second waits for the first to commit and then sees its reservation.
 *
 * Instrument-wide state (`paper_liquidity_consumption`) is locked **after**
 * the wallet row, always in that order, so the two locks cannot deadlock.
 *
 * ## Idempotency
 * - Fills: the fill id is deterministic (the matcher's), the primary key
 *   turns a second write into a no-op, and `recordFill` inserts the fill
 *   **first** and stops there on conflict — the position and the ledger are
 *   never applied twice.
 * - Ledger: unique on (wallet, `ledgerKey`), inserts are `ON CONFLICT DO
 *   NOTHING`. That is the database form of `epochBalance`'s "first
 *   occurrence wins", so the SQL sum and the in-memory replay agree.
 * - Orders: unique on (wallet, clientOrderId).
 *
 * ## Numbers
 * Columns are `numeric` read back as strings (schema convention); the
 * paper core computes in numbers rounded by `roundMoney`. Conversion
 * happens here and nowhere else.
 */

import type { Db, Tx } from '@hoko/db';
import {
  paperEquitySnapshots,
  paperFills,
  paperLedger,
  paperLiquidityConsumption,
  paperMarketCursors,
  paperOptionSettlements,
  paperOrders,
  paperPositions,
  paperWallets,
} from '@hoko/db/paper';
import {
  applyFill,
  applyOptionFill,
  type ConsumedLevel,
  coinOpeningEntries,
  type Liquidity,
  ledgerEntry,
  type OrderSide,
  PAPER_CURRENCIES,
  PAPER_INITIAL_BALANCE,
  PAPER_INITIAL_COIN_BALANCES,
  PAPER_QUOTE,
  type PaperCoinCurrency,
  type PaperCurrency,
  type PaperLedgerEntry,
  type PaperPosition,
  type PaperTriggerSource,
  type PositionSide,
  pruneConsumed,
  roundMoney,
  startEpoch,
  type TriggerDirection,
} from '@hoko/paper-exchange';
import { type OrderStatus, type PerpMarginMode, QTY_DP } from '@hoko/schemas';
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  sql,
} from 'drizzle-orm';

type Conn = Db | Tx;

/** Price sources a paper position can follow (CHECKed in the schema). */
export type PaperSource = 'okx' | 'bitget' | 'deribit';

export function isPaperSource(s: string): s is PaperSource {
  return s === 'okx' || s === 'bitget' || s === 'deribit';
}

/**
 * Market type of a paper order / position / fill (schema `market_type`,
 * epic #1997). Perp readers filter on `perp` — an option must never enter
 * perp margin, liquidation, funding or the USDT analysis.
 */
export type PaperMarketType = 'perp' | 'option';

/** Order statuses that can still fill or trigger. */
export const PAPER_LIVE_ORDER_STATUSES = [
  'pending',
  'open',
  'partiallyFilled',
] as const satisfies readonly OrderStatus[];

export interface PaperWallet {
  id: string;
  userId: string;
  epoch: number;
  initialBalance: number;
  /** What a reset credits per coin (epic #1997; schema `initial_btc` / `initial_eth`) */
  initialCoins: Record<PaperCoinCurrency, number>;
  resetAt: Date | null;
}

export type PaperOrderKind =
  | 'regular'
  | 'plan'
  | 'attached_tpsl'
  | 'position_tpsl';

export interface NewPaperOrder {
  source: PaperSource;
  symbol: string;
  /** Perp when absent */
  marketType?: PaperMarketType;
  clientOrderId: string;
  kind: PaperOrderKind;
  side: OrderSide;
  orderType: 'market' | 'limit';
  timeInForce?: 'gtc' | 'ioc' | 'fok' | 'post_only' | null;
  price?: number | null;
  /** null only for a whole-position TP/SL (see the schema) */
  quantity: number | null;
  triggerPrice?: number | null;
  triggerSource?: PaperTriggerSource | null;
  /** Plan orders only (schema comment): fixed at placement */
  triggerDirection?: TriggerDirection | null;
  tpslRole?: 'tp' | 'sl' | null;
  parentOrderId?: string | null;
  reduceOnly?: boolean;
  leverage: number;
  marginMode: PerpMarginMode;
  status: OrderStatus;
  statusReason?: string | null;
}

export interface StoredPaperOrder extends Required<NewPaperOrder> {
  id: string;
  walletId: string;
  epoch: number;
  filledQuantity: number;
  avgFillPrice: number | null;
  fee: number;
  triggeredAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface StoredPaperPosition {
  id: string;
  walletId: string;
  epoch: number;
  source: PaperSource;
  symbol: string;
  marketType: PaperMarketType;
  position: PaperPosition;
  realizedPnl: number;
  openedAt: Date;
}

export interface StoredPaperFill {
  id: string;
  walletId: string;
  epoch: number;
  orderId: string;
  positionId: string | null;
  source: PaperSource;
  symbol: string;
  marketType: PaperMarketType;
  side: OrderSide;
  price: number;
  qty: number;
  fee: number;
  liquidity: Liquidity;
  refMid: number | null;
  realizedPnl: number;
  ts: Date;
}

// —— conversions ————————————————————————————————————————————————

function num(v: string): number {
  return Number(v);
}

function numOrNull(v: string | null): number | null {
  return v === null ? null : Number(v);
}

/**
 * Number → numeric literal. `String` keeps the double's shortest exact
 * representation (Postgres accepts the exponent form it may produce);
 * non-finite values are refused here rather than stored as 'NaN', which
 * numeric would accept and every later sum would inherit.
 */
function dec(n: number): string {
  if (!Number.isFinite(n))
    throw new RangeError(`paper store: ${n} is not finite`);
  return String(n);
}

function decOrNull(n: number | null | undefined): string | null {
  return n === null || n === undefined ? null : dec(n);
}

function roundQty(n: number): number {
  const r = Number(n.toFixed(QTY_DP));
  return r === 0 ? 0 : r;
}

function asCurrency(c: string): PaperCurrency {
  if (!(PAPER_CURRENCIES as readonly string[]).includes(c)) {
    throw new Error(`paper store: unexpected currency '${c}'`);
  }
  return c as PaperCurrency;
}

/** A ledger row as the paper core's entry. */
function toLedgerEntry(r: typeof paperLedger.$inferSelect): PaperLedgerEntry {
  return {
    epoch: r.epoch,
    type: r.type,
    amount: num(r.amount),
    currency: asCurrency(r.currency),
    key: r.key,
    ...(r.instrument === null ? {} : { instrument: r.instrument }),
    ts: r.ts.getTime(),
  };
}

function asSource(s: string): PaperSource {
  if (!isPaperSource(s)) {
    throw new Error(`paper store: unexpected source '${s}'`);
  }
  return s;
}

function toWallet(row: typeof paperWallets.$inferSelect): PaperWallet {
  return {
    id: row.id,
    userId: row.userId,
    epoch: row.epoch,
    initialBalance: num(row.initialBalance),
    initialCoins: { BTC: num(row.initialBtc), ETH: num(row.initialEth) },
    resetAt: row.resetAt,
  };
}

function toOrder(row: typeof paperOrders.$inferSelect): StoredPaperOrder {
  return {
    id: row.id,
    walletId: row.walletId,
    epoch: row.epoch,
    source: asSource(row.source),
    symbol: row.symbol,
    marketType: row.marketType,
    clientOrderId: row.clientOrderId,
    kind: row.kind,
    side: row.side,
    orderType: row.orderType,
    timeInForce: row.timeInForce,
    price: numOrNull(row.price),
    quantity: numOrNull(row.quantity),
    triggerPrice: numOrNull(row.triggerPrice),
    triggerSource: row.triggerSource,
    triggerDirection: row.triggerDirection,
    tpslRole: row.tpslRole,
    parentOrderId: row.parentOrderId,
    reduceOnly: row.reduceOnly,
    leverage: num(row.leverage),
    marginMode: row.marginMode,
    status: row.status,
    statusReason: row.statusReason,
    filledQuantity: num(row.filledQuantity),
    avgFillPrice: numOrNull(row.avgFillPrice),
    fee: num(row.fee),
    triggeredAt: row.triggeredAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toPosition(
  row: typeof paperPositions.$inferSelect,
): StoredPaperPosition {
  return {
    id: row.id,
    walletId: row.walletId,
    epoch: row.epoch,
    source: asSource(row.source),
    symbol: row.symbol,
    marketType: row.marketType,
    position: {
      side: row.side,
      qty: num(row.qty),
      entryPrice: num(row.entryPrice),
      marginMode: row.marginMode,
      leverage: num(row.leverage),
      isolatedMargin: num(row.isolatedMargin),
    },
    realizedPnl: num(row.realizedPnl),
    openedAt: row.openedAt,
  };
}

function toFill(row: typeof paperFills.$inferSelect): StoredPaperFill {
  return {
    id: row.id,
    walletId: row.walletId,
    epoch: row.epoch,
    orderId: row.orderId,
    positionId: row.positionId,
    source: asSource(row.source),
    symbol: row.symbol,
    marketType: row.marketType,
    side: row.side,
    price: num(row.price),
    qty: num(row.qty),
    fee: num(row.fee),
    liquidity: row.liquidity,
    refMid: numOrNull(row.refMid),
    realizedPnl: num(row.realizedPnl),
    ts: row.ts,
  };
}

/** `exchange:symbol`, the instrument key the ledger carries (ledger.ts). */
export function paperInstrumentKey(
  source: PaperSource,
  symbol: string,
): string {
  return `${source}:${symbol}`;
}

// —— wallet & lock ——————————————————————————————————————————————

/**
 * Creates the wallet with its epoch-1 opening credit if the user has none.
 * Must run inside a transaction: a wallet row without its `reset` entry
 * would read as a zero balance forever (the entry is only written here).
 * Concurrent first calls are safe — the loser's insert waits on the unique
 * user_id and then does nothing.
 */
async function createWalletIfMissing(
  tx: Tx,
  userId: string,
  now: number,
): Promise<void> {
  const { epoch, entry } = startEpoch(null, now, PAPER_INITIAL_BALANCE);
  const [created] = await tx
    .insert(paperWallets)
    .values({
      userId,
      epoch,
      initialBalance: dec(PAPER_INITIAL_BALANCE),
      initialBtc: dec(PAPER_INITIAL_COIN_BALANCES.BTC),
      initialEth: dec(PAPER_INITIAL_COIN_BALANCES.ETH),
    })
    .onConflictDoNothing({ target: paperWallets.userId })
    .returning({ id: paperWallets.id });
  if (created) {
    await insertLedger(tx, created.id, entry, {});
    for (const coin of coinOpeningEntries(
      epoch,
      now,
      PAPER_INITIAL_COIN_BALANCES,
    )) {
      await insertLedger(tx, created.id, coin, {});
    }
  }
}

/**
 * Writes the coin credits of the wallet's **current** epoch if they are
 * missing — idempotent on the ledger key.
 *
 * Why at runtime instead of a data migration: wallets that existed before
 * coin balances (epic #1997) are mid-epoch, and the decision was that they
 * get their BTC / ETH right away rather than at their next reset. A
 * migration would have to rebuild `ledgerKey`'s format in SQL, a second
 * definition that could drift from the one every other write uses; here
 * the same `coinOpeningEntries` writes them for old and new wallets alike.
 *
 * **The inserts only ever run under the wallet row lock.** A read path
 * (`ensureWallet`, no lock) racing a writer (`withWalletLock`, row lock
 * held) deadlocked when both wrote the credits: the reader's first insert
 * made the writer wait on the unique key, and the reader's next insert
 * needed the FK's key-share lock on the wallet row the writer held (seen
 * in this file's test, 1-in-3 runs). So a cheap check first — after the
 * backfill it is all a steady-state read costs — and only when something is
 * missing does the caller without the lock take it (and re-read the epoch:
 * a reset may have moved it since the wallet was read).
 */
async function ensureCoinOpening(
  tx: Tx,
  wallet: PaperWallet,
  now: number,
  opts: { locked: boolean },
): Promise<void> {
  const want = (w: PaperWallet) =>
    coinOpeningEntries(w.epoch, now, w.initialCoins);
  const missing = async (w: PaperWallet) => {
    const entries = want(w);
    if (entries.length === 0) return entries;
    const have = await tx
      .select({ key: paperLedger.key })
      .from(paperLedger)
      .where(
        and(
          eq(paperLedger.walletId, w.id),
          inArray(
            paperLedger.key,
            entries.map((e) => e.key),
          ),
        ),
      );
    const got = new Set(have.map((r) => r.key));
    return entries.filter((e) => !got.has(e.key));
  };
  let target = wallet;
  let todo = await missing(target);
  if (todo.length === 0) return;
  if (!opts.locked) {
    const [row] = await tx
      .select()
      .from(paperWallets)
      .where(eq(paperWallets.id, wallet.id))
      .for('update');
    if (!row) return;
    target = toWallet(row);
    todo = await missing(target);
  }
  for (const coin of todo) await insertLedger(tx, target.id, coin, {});
}

/** The user's wallet, created on first use. */
export async function ensureWallet(
  db: Db,
  userId: string,
  now = Date.now(),
): Promise<PaperWallet> {
  return db.transaction(async (tx) => {
    await createWalletIfMissing(tx, userId, now);
    const wallet = await readWallet(tx, userId);
    if (!wallet) throw new Error('paper store: wallet vanished after insert');
    await ensureCoinOpening(tx, wallet, now, { locked: false });
    return wallet;
  });
}

/**
 * Runs `fn` in one transaction holding the user's wallet row lock
 * (`SELECT … FOR UPDATE`); the wallet is created first if missing. All of
 * `fn`'s writes commit or roll back together.
 *
 * Keep `fn` free of network calls: the lock serializes every write of the
 * account, and a slow venue request inside it would stall the user's
 * other orders (and the engine's fills) for as long as it takes.
 */
export async function withWalletLock<T>(
  db: Db,
  userId: string,
  fn: (tx: Tx, wallet: PaperWallet) => Promise<T>,
  opts: { now?: number } = {},
): Promise<T> {
  return db.transaction(async (tx) => {
    await createWalletIfMissing(tx, userId, opts.now ?? Date.now());
    const [row] = await tx
      .select()
      .from(paperWallets)
      .where(eq(paperWallets.userId, userId))
      .for('update');
    if (!row) throw new Error('paper store: wallet vanished after insert');
    const wallet = toWallet(row);
    await ensureCoinOpening(tx, wallet, opts.now ?? Date.now(), {
      locked: true,
    });
    return fn(tx, wallet);
  });
}

export async function readWallet(
  conn: Conn,
  userId: string,
): Promise<PaperWallet | null> {
  const [row] = await conn
    .select()
    .from(paperWallets)
    .where(eq(paperWallets.userId, userId));
  return row ? toWallet(row) : null;
}

// —— ledger ————————————————————————————————————————————————————

async function insertLedger(
  tx: Conn,
  walletId: string,
  entry: PaperLedgerEntry,
  refs: { fillId?: string; positionId?: string },
): Promise<boolean> {
  const inserted = await tx
    .insert(paperLedger)
    .values({
      walletId,
      epoch: entry.epoch,
      type: entry.type,
      amount: dec(entry.amount),
      currency: entry.currency,
      key: entry.key,
      instrument: entry.instrument ?? null,
      fillId: refs.fillId ?? null,
      positionId: refs.positionId ?? null,
      ts: new Date(entry.ts),
    })
    .onConflictDoNothing({ target: [paperLedger.walletId, paperLedger.key] })
    .returning({ id: paperLedger.id });
  return inserted.length > 0;
}

/**
 * Appends one ledger entry (funding, liquidation …), idempotent on its key.
 * Returns false when the key was already booked.
 *
 * The entry must belong to the wallet's **current** epoch: an older
 * epoch's balance never counts again, so a write there is always a caller
 * bug (e.g. funding computed before a reset, written after it) and is
 * refused instead of silently vanishing from every balance.
 */
export async function appendLedger(
  tx: Tx,
  wallet: PaperWallet,
  entry: PaperLedgerEntry,
  refs: { fillId?: string; positionId?: string } = {},
): Promise<boolean> {
  if (entry.epoch !== wallet.epoch) {
    throw new Error(
      `paper store: ledger entry for epoch ${entry.epoch}, wallet is in epoch ${wallet.epoch}`,
    );
  }
  return insertLedger(tx, wallet.id, entry, refs);
}

/**
 * Balance of `epoch` in `currency` — USDT unless asked, which is what every
 * perp caller (margin, liquidation, equity snapshots) means by "balance"
 * (ledger.ts `epochBalance` semantics; the unique key already
 * de-duplicates, so a plain SUM equals the in-memory function — the store
 * test pins the two together).
 */
export async function readBalance(
  conn: Conn,
  walletId: string,
  epoch: number,
  currency: PaperCurrency = PAPER_QUOTE,
): Promise<number> {
  const [row] = await conn
    .select({ sum: sql<string>`coalesce(sum(${paperLedger.amount}), 0)::text` })
    .from(paperLedger)
    .where(
      and(
        eq(paperLedger.walletId, walletId),
        eq(paperLedger.epoch, epoch),
        eq(paperLedger.currency, currency),
      ),
    );
  return roundMoney(Number(row?.sum ?? 0));
}

/** Balance of `epoch` in every currency (0 for one with no entries). */
export async function readBalances(
  conn: Conn,
  walletId: string,
  epoch: number,
): Promise<Record<PaperCurrency, number>> {
  const rows = await conn
    .select({
      currency: paperLedger.currency,
      sum: sql<string>`coalesce(sum(${paperLedger.amount}), 0)::text`,
    })
    .from(paperLedger)
    .where(
      and(eq(paperLedger.walletId, walletId), eq(paperLedger.epoch, epoch)),
    )
    .groupBy(paperLedger.currency);
  const out = Object.fromEntries(PAPER_CURRENCIES.map((c) => [c, 0])) as Record<
    PaperCurrency,
    number
  >;
  for (const r of rows) out[asCurrency(r.currency)] = roundMoney(Number(r.sum));
  return out;
}

/** Entries of `epoch` in booking order, as `PaperLedgerEntry`. */
export async function readLedger(
  conn: Conn,
  walletId: string,
  epoch: number,
): Promise<PaperLedgerEntry[]> {
  const rows = await conn
    .select()
    .from(paperLedger)
    .where(
      and(eq(paperLedger.walletId, walletId), eq(paperLedger.epoch, epoch)),
    )
    .orderBy(asc(paperLedger.ts), asc(paperLedger.createdAt));
  return rows.map(toLedgerEntry);
}

// —— orders ————————————————————————————————————————————————————

export type PlaceOrderResult =
  | { ok: true; order: StoredPaperOrder }
  | { ok: false; reason: 'duplicate_client_order_id' };

/**
 * Writes a new order under the wallet lock. Validation and the margin
 * check are the caller's (they need market data this layer does not
 * have); what this guarantees is that the check and the write happen
 * under the same lock, and that a repeated clientOrderId is reported, not
 * duplicated.
 */
export async function placeOrder(
  tx: Tx,
  wallet: PaperWallet,
  input: NewPaperOrder,
): Promise<PlaceOrderResult> {
  const [row] = await tx
    .insert(paperOrders)
    .values({
      walletId: wallet.id,
      epoch: wallet.epoch,
      source: input.source,
      symbol: input.symbol,
      marketType: input.marketType ?? 'perp',
      clientOrderId: input.clientOrderId,
      kind: input.kind,
      side: input.side,
      orderType: input.orderType,
      timeInForce: input.timeInForce ?? null,
      price: decOrNull(input.price),
      quantity: decOrNull(input.quantity),
      triggerPrice: decOrNull(input.triggerPrice),
      triggerSource: input.triggerSource ?? null,
      triggerDirection: input.triggerDirection ?? null,
      tpslRole: input.tpslRole ?? null,
      parentOrderId: input.parentOrderId ?? null,
      reduceOnly: input.reduceOnly ?? false,
      leverage: dec(input.leverage),
      marginMode: input.marginMode,
      status: input.status,
      statusReason: input.statusReason ?? null,
    })
    .onConflictDoNothing({
      target: [paperOrders.walletId, paperOrders.clientOrderId],
    })
    .returning();
  return row
    ? { ok: true, order: toOrder(row) }
    : { ok: false, reason: 'duplicate_client_order_id' };
}

/**
 * Moves a live order to another status (trigger, cancel, reject, expire).
 * Only live orders move: returns null when the order is already terminal
 * or not this wallet's, so a cancel racing a fill cannot resurrect a
 * filled order as canceled.
 */
export async function setOrderStatus(
  tx: Tx,
  wallet: PaperWallet,
  orderId: string,
  status: OrderStatus,
  opts: { reason?: string | null; triggeredAt?: Date } = {},
): Promise<StoredPaperOrder | null> {
  const [row] = await tx
    .update(paperOrders)
    .set({
      status,
      ...(opts.reason === undefined ? {} : { statusReason: opts.reason }),
      ...(opts.triggeredAt ? { triggeredAt: opts.triggeredAt } : {}),
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(paperOrders.id, orderId),
        eq(paperOrders.walletId, wallet.id),
        inArray(paperOrders.status, PAPER_LIVE_ORDER_STATUSES),
      ),
    )
    .returning();
  return row ? toOrder(row) : null;
}

export async function readOrder(
  conn: Conn,
  walletId: string,
  orderId: string,
): Promise<StoredPaperOrder | null> {
  const [row] = await conn
    .select()
    .from(paperOrders)
    .where(
      and(eq(paperOrders.id, orderId), eq(paperOrders.walletId, walletId)),
    );
  return row ? toOrder(row) : null;
}

/**
 * Live orders (pending / open / partially filled) of the current epoch, of
 * one market type — perps unless asked: every pre-#1997 caller means perps
 * (margin reservations, the matcher's resting limits), and an option order
 * read there would reserve USDT margin for a BTC premium.
 */
export async function readOpenOrders(
  conn: Conn,
  wallet: Pick<PaperWallet, 'id' | 'epoch'>,
  opts: { marketType?: PaperMarketType } = {},
): Promise<StoredPaperOrder[]> {
  const rows = await conn
    .select()
    .from(paperOrders)
    .where(
      and(
        eq(paperOrders.walletId, wallet.id),
        eq(paperOrders.epoch, wallet.epoch),
        inArray(paperOrders.status, PAPER_LIVE_ORDER_STATUSES),
        eq(paperOrders.marketType, opts.marketType ?? 'perp'),
      ),
    )
    .orderBy(asc(paperOrders.createdAt));
  return rows.map(toOrder);
}

// —— positions —————————————————————————————————————————————————

/**
 * Open positions of the wallet, of one market type — perps unless asked
 * (same reason as `readOpenOrders`: margin, liquidation and funding must
 * never see an option).
 */
export async function readOpenPositions(
  conn: Conn,
  walletId: string,
  opts: { marketType?: PaperMarketType } = {},
): Promise<StoredPaperPosition[]> {
  const rows = await conn
    .select()
    .from(paperPositions)
    .where(
      and(
        eq(paperPositions.walletId, walletId),
        isNull(paperPositions.closedAt),
        eq(paperPositions.marketType, opts.marketType ?? 'perp'),
      ),
    )
    .orderBy(asc(paperPositions.openedAt));
  return rows.map(toPosition);
}

async function readOpenPosition(
  tx: Tx,
  walletId: string,
  source: PaperSource,
  symbol: string,
): Promise<StoredPaperPosition | null> {
  const [row] = await tx
    .select()
    .from(paperPositions)
    .where(
      and(
        eq(paperPositions.walletId, walletId),
        eq(paperPositions.source, source),
        eq(paperPositions.symbol, symbol),
        isNull(paperPositions.closedAt),
      ),
    );
  return row ? toPosition(row) : null;
}

// —— fills —————————————————————————————————————————————————————

export interface PaperFillInput {
  /** Deterministic id from the matcher: the idempotency key */
  id: string;
  orderId: string;
  price: number;
  qty: number;
  /** Fee charged, positive */
  fee: number;
  liquidity: Liquidity;
  /** Book mid the fill was priced against; null when no book (liquidation) */
  refMid?: number | null;
  ts: number;
}

export type RecordFillResult =
  | { applied: false }
  | {
      applied: true;
      fill: StoredPaperFill;
      order: StoredPaperOrder;
      /** The position after the fill; null when it closed out */
      position: StoredPaperPosition | null;
      realizedPnl: number;
      closedQty: number;
      openedQty: number;
      isolatedMarginDelta: number;
    };

/**
 * Books one fill of a live order: the fill row, the position change
 * (`applyFill`), the fee and realized-PnL ledger entries, and the order's
 * filled quantity / average / status — in the caller's transaction, which
 * must hold the wallet lock.
 *
 * Returns `{ applied: false }` when this fill id was already booked; in
 * that case nothing else is touched.
 *
 * Position rows follow the schema's lifecycle: a close sets `closed_at`
 * and qty 0, a flip closes the old row ('flipped') and opens a new one, so
 * funding keys built on the position id never span two positions.
 */
export async function recordFill(
  tx: Tx,
  wallet: PaperWallet,
  input: PaperFillInput,
): Promise<RecordFillResult> {
  const order = await readOrder(tx, wallet.id, input.orderId);
  if (!order) {
    throw new Error(`paper store: order ${input.orderId} not in this wallet`);
  }
  if (
    !(PAPER_LIVE_ORDER_STATUSES as readonly string[]).includes(order.status)
  ) {
    // A fill on a terminal order is a matcher bug (it read a stale order);
    // booking it would move money for an order the user saw end.
    throw new Error(
      `paper store: fill ${input.id} on ${order.status} order ${order.id}`,
    );
  }
  const filledQuantity = roundQty(order.filledQuantity + input.qty);
  if (order.quantity !== null && filledQuantity > order.quantity) {
    throw new Error(
      `paper store: fill ${input.id} overfills order ${order.id} (${filledQuantity} > ${order.quantity})`,
    );
  }
  const ts = new Date(input.ts);

  const [fillRow] = await tx
    .insert(paperFills)
    .values({
      id: input.id,
      walletId: wallet.id,
      epoch: wallet.epoch,
      orderId: order.id,
      source: order.source,
      symbol: order.symbol,
      side: order.side,
      price: dec(input.price),
      qty: dec(input.qty),
      fee: dec(input.fee),
      liquidity: input.liquidity,
      refMid: decOrNull(input.refMid),
      ts,
    })
    .onConflictDoNothing({ target: paperFills.id })
    .returning();
  if (!fillRow) return { applied: false };

  const prev = await readOpenPosition(
    tx,
    wallet.id,
    order.source,
    order.symbol,
  );
  const result = applyFill(
    prev?.position ?? null,
    { side: order.side, qty: input.qty, price: input.price },
    { marginMode: order.marginMode, leverage: order.leverage },
  );

  const flipped =
    prev !== null &&
    result.position !== null &&
    result.position.side !== prev.position.side;
  let positionRow: typeof paperPositions.$inferSelect | null = null;

  if (prev && (result.position === null || flipped)) {
    await tx
      .update(paperPositions)
      .set({
        qty: '0',
        isolatedMargin: '0',
        realizedPnl: dec(roundMoney(prev.realizedPnl + result.realizedPnl)),
        closedAt: ts,
        closeReason: flipped ? 'flipped' : 'closed',
        updatedAt: sql`now()`,
      })
      .where(eq(paperPositions.id, prev.id));
  } else if (prev && result.position) {
    const [row] = await tx
      .update(paperPositions)
      .set(
        positionValues(result.position, prev.realizedPnl + result.realizedPnl),
      )
      .where(eq(paperPositions.id, prev.id))
      .returning();
    positionRow = row ?? null;
  }
  if (result.position && (prev === null || flipped)) {
    const [row] = await tx
      .insert(paperPositions)
      .values({
        walletId: wallet.id,
        epoch: wallet.epoch,
        source: order.source,
        symbol: order.symbol,
        openedAt: ts,
        ...positionValues(result.position, 0),
      })
      .returning();
    positionRow = row ?? null;
  }

  // The position the fill ended up in (the new one on a flip, the closed
  // one when it closed out); the realized PnL belongs to the one reduced
  const fillPositionId = positionRow?.id ?? prev?.id ?? null;
  const [updatedFill] = await tx
    .update(paperFills)
    .set({
      positionId: fillPositionId,
      realizedPnl: dec(result.realizedPnl),
    })
    .where(eq(paperFills.id, input.id))
    .returning();

  const instrument = paperInstrumentKey(order.source, order.symbol);
  if (input.fee > 0) {
    await insertLedger(
      tx,
      wallet.id,
      ledgerEntry({
        epoch: wallet.epoch,
        type: 'fee',
        amount: -input.fee,
        ref: input.id,
        instrument,
        ts: input.ts,
      }),
      {
        fillId: input.id,
        ...(fillPositionId ? { positionId: fillPositionId } : {}),
      },
    );
  }
  if (result.closedQty > 0 && prev) {
    await insertLedger(
      tx,
      wallet.id,
      ledgerEntry({
        epoch: wallet.epoch,
        type: 'realized',
        amount: result.realizedPnl,
        ref: input.id,
        instrument,
        ts: input.ts,
      }),
      { fillId: input.id, positionId: prev.id },
    );
  }

  const avgFillPrice =
    (order.filledQuantity * (order.avgFillPrice ?? 0) +
      input.qty * input.price) /
    filledQuantity;
  // quantity null = whole-position TP/SL: the one fill that closed the
  // position is the whole order
  const status: OrderStatus =
    order.quantity === null || filledQuantity >= order.quantity
      ? 'filled'
      : 'partiallyFilled';
  const [orderRow] = await tx
    .update(paperOrders)
    .set({
      filledQuantity: dec(filledQuantity),
      avgFillPrice: dec(avgFillPrice),
      fee: dec(roundMoney(order.fee + input.fee)),
      status,
      updatedAt: sql`now()`,
    })
    .where(eq(paperOrders.id, order.id))
    .returning();
  if (!updatedFill || !orderRow) {
    throw new Error('paper store: fill / order row vanished inside the lock');
  }

  return {
    applied: true,
    fill: toFill(updatedFill),
    order: toOrder(orderRow),
    position: positionRow ? toPosition(positionRow) : null,
    realizedPnl: result.realizedPnl,
    closedQty: result.closedQty,
    openedQty: result.openedQty,
    isolatedMarginDelta: result.isolatedMarginDelta,
  };
}

export type RecordOptionFillResult =
  | { applied: false }
  | {
      applied: true;
      fill: StoredPaperFill;
      order: StoredPaperOrder;
      /** The position after the fill; null when it closed out */
      position: StoredPaperPosition | null;
      realizedPnl: number;
    };

/**
 * Books one fill of a live **option** order (epic #1997): the fill row,
 * the long position, and the cash entries in the settlement coin — the
 * premium (− paid on a buy, + received on a sell, paper-exchange
 * `applyOptionFill`) and the fee. No `realized` entry: the premium entries
 * already are the cash, and booking the PnL again would count it twice;
 * the position's `realized_pnl` keeps it for display.
 *
 * Same idempotency as `recordFill`: the fill row goes in first, and a fill
 * id already booked returns `{ applied: false }` with nothing else touched.
 * The caller holds the wallet lock and has checked the buyer-only rule
 * (`checkOptionSell`) — a sell beyond the position throws here.
 */
export async function recordOptionFill(
  tx: Tx,
  wallet: PaperWallet,
  input: PaperFillInput & { currency: PaperCoinCurrency },
): Promise<RecordOptionFillResult> {
  const order = await readOrder(tx, wallet.id, input.orderId);
  if (!order) {
    throw new Error(`paper store: order ${input.orderId} not in this wallet`);
  }
  if (order.marketType !== 'option') {
    throw new Error(`paper store: ${order.id} is not an option order`);
  }
  if (
    !(PAPER_LIVE_ORDER_STATUSES as readonly string[]).includes(order.status)
  ) {
    throw new Error(
      `paper store: fill ${input.id} on ${order.status} order ${order.id}`,
    );
  }
  const filledQuantity = roundQty(order.filledQuantity + input.qty);
  if (order.quantity !== null && filledQuantity > order.quantity) {
    throw new Error(
      `paper store: fill ${input.id} overfills order ${order.id} (${filledQuantity} > ${order.quantity})`,
    );
  }
  const ts = new Date(input.ts);

  const [fillRow] = await tx
    .insert(paperFills)
    .values({
      id: input.id,
      walletId: wallet.id,
      epoch: wallet.epoch,
      orderId: order.id,
      source: order.source,
      symbol: order.symbol,
      marketType: 'option',
      side: order.side,
      price: dec(input.price),
      qty: dec(input.qty),
      fee: dec(input.fee),
      liquidity: input.liquidity,
      refMid: decOrNull(input.refMid),
      ts,
    })
    .onConflictDoNothing({ target: paperFills.id })
    .returning();
  if (!fillRow) return { applied: false };

  const prev = await readOpenPosition(
    tx,
    wallet.id,
    order.source,
    order.symbol,
  );
  const result = applyOptionFill(
    prev
      ? { qty: prev.position.qty, entryPrice: prev.position.entryPrice }
      : null,
    { side: order.side, qty: input.qty, price: input.price },
  );

  let positionRow: typeof paperPositions.$inferSelect | null = null;
  const realized = roundMoney((prev?.realizedPnl ?? 0) + result.realizedPnl);
  if (prev && result.position === null) {
    await tx
      .update(paperPositions)
      .set({
        qty: '0',
        realizedPnl: dec(realized),
        closedAt: ts,
        closeReason: 'closed',
        updatedAt: sql`now()`,
      })
      .where(eq(paperPositions.id, prev.id));
  } else if (prev && result.position) {
    const [row] = await tx
      .update(paperPositions)
      .set({
        qty: dec(result.position.qty),
        entryPrice: dec(result.position.entryPrice),
        realizedPnl: dec(realized),
        updatedAt: sql`now()`,
      })
      .where(eq(paperPositions.id, prev.id))
      .returning();
    positionRow = row ?? null;
  } else if (result.position) {
    const [row] = await tx
      .insert(paperPositions)
      .values({
        walletId: wallet.id,
        epoch: wallet.epoch,
        source: order.source,
        symbol: order.symbol,
        marketType: 'option',
        side: 'long',
        qty: dec(result.position.qty),
        entryPrice: dec(result.position.entryPrice),
        // Paid in full: no margin, no leverage (options.ts money model)
        marginMode: 'cross',
        leverage: '1',
        isolatedMargin: '0',
        realizedPnl: '0',
        openedAt: ts,
      })
      .returning();
    positionRow = row ?? null;
  }

  const fillPositionId = positionRow?.id ?? prev?.id ?? null;
  const [updatedFill] = await tx
    .update(paperFills)
    .set({
      positionId: fillPositionId,
      realizedPnl: dec(result.realizedPnl),
    })
    .where(eq(paperFills.id, input.id))
    .returning();

  const instrument = paperInstrumentKey(order.source, order.symbol);
  const refs = {
    fillId: input.id,
    ...(fillPositionId ? { positionId: fillPositionId } : {}),
  };
  await insertLedger(
    tx,
    wallet.id,
    ledgerEntry({
      epoch: wallet.epoch,
      type: 'premium',
      amount: result.premium,
      ref: input.id,
      instrument,
      ts: input.ts,
      currency: input.currency,
    }),
    refs,
  );
  if (input.fee > 0) {
    await insertLedger(
      tx,
      wallet.id,
      ledgerEntry({
        epoch: wallet.epoch,
        type: 'fee',
        amount: -input.fee,
        ref: input.id,
        instrument,
        ts: input.ts,
        currency: input.currency,
      }),
      refs,
    );
  }

  const avgFillPrice =
    (order.filledQuantity * (order.avgFillPrice ?? 0) +
      input.qty * input.price) /
    filledQuantity;
  const status: OrderStatus =
    order.quantity === null || filledQuantity >= order.quantity
      ? 'filled'
      : 'partiallyFilled';
  const [orderRow] = await tx
    .update(paperOrders)
    .set({
      filledQuantity: dec(filledQuantity),
      avgFillPrice: dec(avgFillPrice),
      fee: dec(roundMoney(order.fee + input.fee)),
      status,
      updatedAt: sql`now()`,
    })
    .where(eq(paperOrders.id, order.id))
    .returning();
  if (!updatedFill || !orderRow) {
    throw new Error('paper store: fill / order row vanished inside the lock');
  }
  return {
    applied: true,
    fill: toFill(updatedFill),
    order: toOrder(orderRow),
    position: positionRow ? toPosition(positionRow) : null,
    realizedPnl: result.realizedPnl,
  };
}

// —— option expiry (epic #1997, #2001) ——————————————————————————

/** An open option position with its owner, read across wallets. */
export interface OpenOptionPosition {
  wallet: PaperWallet;
  position: StoredPaperPosition;
}

/**
 * Open option positions of every wallet's **current** epoch (the expiry
 * task's scan). Older epochs' rows are closed by the reset already.
 */
export async function readOpenOptionPositionsAll(
  conn: Conn,
): Promise<OpenOptionPosition[]> {
  const rows = await conn
    .select({ p: paperPositions, w: paperWallets })
    .from(paperPositions)
    .innerJoin(
      paperWallets,
      and(
        eq(paperWallets.id, paperPositions.walletId),
        eq(paperWallets.epoch, paperPositions.epoch),
      ),
    )
    .where(
      and(
        isNull(paperPositions.closedAt),
        eq(paperPositions.marketType, 'option'),
      ),
    );
  return rows.map((r) => ({
    wallet: toWallet(r.w),
    position: toPosition(r.p),
  }));
}

/** A live option order with its owner, read across wallets. */
export interface LiveOptionOrder {
  wallet: PaperWallet;
  order: StoredPaperOrder;
}

/**
 * Live option orders of every wallet's current epoch (the engine's resting
 * limits and the expiry task's cancels).
 */
export async function readLiveOptionOrdersAll(
  conn: Conn,
): Promise<LiveOptionOrder[]> {
  const rows = await conn
    .select({ o: paperOrders, w: paperWallets })
    .from(paperOrders)
    .innerJoin(
      paperWallets,
      and(
        eq(paperWallets.id, paperOrders.walletId),
        eq(paperWallets.epoch, paperOrders.epoch),
      ),
    )
    .where(
      and(
        inArray(paperOrders.status, PAPER_LIVE_ORDER_STATUSES),
        eq(paperOrders.marketType, 'option'),
      ),
    )
    .orderBy(asc(paperOrders.createdAt));
  return rows.map((r) => ({ wallet: toWallet(r.w), order: toOrder(r.o) }));
}

export interface OptionSettlementInput {
  positionId: string;
  currency: PaperCoinCurrency;
  deliveryPrice: number;
  /** Payout before the fee (paper-exchange `optionSettlement`) */
  gross: number;
  fee: number;
  ts: number;
}

export interface StoredOptionSettlement {
  positionId: string;
  source: PaperSource;
  symbol: string;
  currency: PaperCoinCurrency;
  qty: number;
  deliveryPrice: number;
  gross: number;
  fee: number;
  ts: Date;
}

export type RecordOptionSettlementResult =
  | { applied: false }
  | {
      applied: true;
      settlement: StoredOptionSettlement;
      position: StoredPaperPosition;
    };

/**
 * Settles one expired option position, in the caller's locked transaction:
 * the settlement row (primary key = the position, so a second settlement
 * of it books nothing — `{ applied: false }`), the `settlement` credit and
 * the exercise fee in the coin, and the position closed `expired` with its
 * realized PnL (payout − cost, fee excluded like a fill's).
 *
 * Returns `{ applied: false }` too when the position is no longer open in
 * this wallet's current epoch (closed by the user or a reset meanwhile).
 */
export async function recordOptionSettlement(
  tx: Tx,
  wallet: PaperWallet,
  input: OptionSettlementInput,
): Promise<RecordOptionSettlementResult> {
  const [row] = await tx
    .select()
    .from(paperPositions)
    .where(
      and(
        eq(paperPositions.id, input.positionId),
        eq(paperPositions.walletId, wallet.id),
        eq(paperPositions.epoch, wallet.epoch),
        eq(paperPositions.marketType, 'option'),
        isNull(paperPositions.closedAt),
      ),
    );
  if (!row) return { applied: false };
  const position = toPosition(row);
  const ts = new Date(input.ts);
  const [settled] = await tx
    .insert(paperOptionSettlements)
    .values({
      positionId: position.id,
      walletId: wallet.id,
      epoch: wallet.epoch,
      source: position.source,
      symbol: position.symbol,
      currency: input.currency,
      qty: dec(position.position.qty),
      deliveryPrice: dec(input.deliveryPrice),
      gross: dec(input.gross),
      fee: dec(input.fee),
      ts,
    })
    .onConflictDoNothing({ target: paperOptionSettlements.positionId })
    .returning();
  if (!settled) return { applied: false };

  const cost = position.position.qty * position.position.entryPrice;
  const realized = roundMoney(position.realizedPnl + input.gross - cost);
  const [closed] = await tx
    .update(paperPositions)
    .set({
      qty: '0',
      realizedPnl: dec(realized),
      closedAt: ts,
      closeReason: 'expired',
      updatedAt: sql`now()`,
    })
    .where(eq(paperPositions.id, position.id))
    .returning();
  const instrument = paperInstrumentKey(position.source, position.symbol);
  await insertLedger(
    tx,
    wallet.id,
    ledgerEntry({
      epoch: wallet.epoch,
      type: 'settlement',
      amount: input.gross,
      ref: position.id,
      instrument,
      ts: input.ts,
      currency: input.currency,
    }),
    { positionId: position.id },
  );
  if (input.fee > 0) {
    await insertLedger(
      tx,
      wallet.id,
      ledgerEntry({
        epoch: wallet.epoch,
        type: 'fee',
        amount: -input.fee,
        ref: `settle:${position.id}`,
        instrument,
        ts: input.ts,
        currency: input.currency,
      }),
      { positionId: position.id },
    );
  }
  if (!closed) {
    throw new Error('paper store: position vanished inside the lock');
  }
  return {
    applied: true,
    settlement: toSettlement(settled),
    position: toPosition(closed),
  };
}

function toSettlement(
  r: typeof paperOptionSettlements.$inferSelect,
): StoredOptionSettlement {
  return {
    positionId: r.positionId,
    source: asSource(r.source),
    symbol: r.symbol,
    currency: asCurrency(r.currency) as PaperCoinCurrency,
    qty: num(r.qty),
    deliveryPrice: num(r.deliveryPrice),
    gross: num(r.gross),
    fee: num(r.fee),
    ts: r.ts,
  };
}

/** Settlements of the wallet's `epoch` at or after `since`, oldest first. */
export async function readOptionSettlements(
  conn: Conn,
  walletId: string,
  epoch: number,
  filter: { since: Date; source?: PaperSource },
): Promise<StoredOptionSettlement[]> {
  const rows = await conn
    .select()
    .from(paperOptionSettlements)
    .where(
      and(
        eq(paperOptionSettlements.walletId, walletId),
        eq(paperOptionSettlements.epoch, epoch),
        gte(paperOptionSettlements.ts, filter.since),
        ...(filter.source
          ? [eq(paperOptionSettlements.source, filter.source)]
          : []),
      ),
    )
    .orderBy(asc(paperOptionSettlements.ts));
  return rows.map(toSettlement);
}

function positionValues(p: PaperPosition, realizedPnl: number) {
  return {
    side: p.side satisfies PositionSide,
    qty: dec(p.qty),
    entryPrice: dec(p.entryPrice),
    marginMode: p.marginMode,
    leverage: dec(p.leverage),
    isolatedMargin: dec(p.isolatedMargin),
    realizedPnl: dec(roundMoney(realizedPnl)),
    updatedAt: sql`now()`,
  };
}

/** Fills of `epoch`, newest first. */
export async function readFills(
  conn: Conn,
  walletId: string,
  epoch: number,
  opts: { limit?: number } = {},
): Promise<StoredPaperFill[]> {
  const rows = await conn
    .select()
    .from(paperFills)
    .where(and(eq(paperFills.walletId, walletId), eq(paperFills.epoch, epoch)))
    .orderBy(desc(paperFills.ts), desc(paperFills.id))
    .limit(opts.limit ?? 100);
  return rows.map(toFill);
}

// —— reset —————————————————————————————————————————————————————

export interface ResetResult {
  wallet: PaperWallet;
  canceledOrders: number;
  closedPositions: number;
}

/**
 * Resets the account: cancels every live order, closes every open position
 * **without booking PnL** (a reset is a fresh start, not a liquidation —
 * ledger.ts), moves the wallet to the next epoch and credits that epoch's
 * initial balance. One transaction under the wallet lock, so no fill can
 * land between "positions closed" and "new epoch started".
 */
export async function resetWallet(
  db: Db,
  userId: string,
  now = Date.now(),
): Promise<ResetResult> {
  return withWalletLock(
    db,
    userId,
    async (tx, wallet) => {
      const at = new Date(now);
      const canceled = await tx
        .update(paperOrders)
        .set({
          status: 'canceled',
          statusReason: 'reset',
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(paperOrders.walletId, wallet.id),
            inArray(paperOrders.status, PAPER_LIVE_ORDER_STATUSES),
          ),
        )
        .returning({ id: paperOrders.id });
      const closed = await tx
        .update(paperPositions)
        .set({
          qty: '0',
          isolatedMargin: '0',
          closedAt: at,
          closeReason: 'reset',
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(paperPositions.walletId, wallet.id),
            isNull(paperPositions.closedAt),
          ),
        )
        .returning({ id: paperPositions.id });
      const { epoch, entry } = startEpoch(
        wallet.epoch,
        now,
        wallet.initialBalance,
      );
      const [row] = await tx
        .update(paperWallets)
        .set({ epoch, resetAt: at, updatedAt: sql`now()` })
        .where(eq(paperWallets.id, wallet.id))
        .returning();
      if (!row) throw new Error('paper store: wallet vanished inside the lock');
      await insertLedger(tx, wallet.id, entry, {});
      // Same per-wallet amounts the first epoch got (`initial_btc` /
      // `initial_eth`), not today's constants
      const next = toWallet(row);
      for (const coin of coinOpeningEntries(epoch, now, next.initialCoins)) {
        await insertLedger(tx, wallet.id, coin, {});
      }
      return {
        wallet: toWallet(row),
        canceledOrders: canceled.length,
        closedPositions: closed.length,
      };
    },
    { now },
  );
}

// —— instrument-wide state ————————————————————————————————————

/**
 * Locks and returns the instrument's recent liquidity consumption, pruned to
 * the window (matching.ts). Call inside the wallet-locked transaction,
 * **after** the wallet lock (see the header's lock order), and write the
 * matcher's new state back with `saveLiquidity` in the same transaction.
 */
export async function lockLiquidity(
  tx: Tx,
  source: PaperSource,
  symbol: string,
  now: number,
): Promise<ConsumedLevel[]> {
  await tx
    .insert(paperLiquidityConsumption)
    .values({ source, symbol, consumed: [] })
    .onConflictDoNothing();
  const [row] = await tx
    .select({ consumed: paperLiquidityConsumption.consumed })
    .from(paperLiquidityConsumption)
    .where(
      and(
        eq(paperLiquidityConsumption.source, source),
        eq(paperLiquidityConsumption.symbol, symbol),
      ),
    )
    .for('update');
  // Assigning the row type to ConsumedLevel[] here, and the reverse in
  // saveLiquidity, is what keeps the schema's copy of the shape honest
  const consumed: ConsumedLevel[] = row?.consumed ?? [];
  return pruneConsumed(consumed, now);
}

export async function saveLiquidity(
  tx: Tx,
  source: PaperSource,
  symbol: string,
  consumed: readonly ConsumedLevel[],
  now: number,
): Promise<void> {
  const pruned: ConsumedLevel[] = pruneConsumed(consumed, now);
  await tx
    .update(paperLiquidityConsumption)
    .set({ consumed: pruned, updatedAt: sql`now()` })
    .where(
      and(
        eq(paperLiquidityConsumption.source, source),
        eq(paperLiquidityConsumption.symbol, symbol),
      ),
    );
}

/**
 * Moves the instrument's replay cursor forward to `ts` (never back: a
 * late writer must not make the engine replay minutes it already did).
 */
export async function advanceMarketCursor(
  conn: Conn,
  source: PaperSource,
  symbol: string,
  ts: number,
): Promise<void> {
  const at = new Date(ts);
  await conn
    .insert(paperMarketCursors)
    .values({ source, symbol, cursorTs: at })
    .onConflictDoUpdate({
      target: [paperMarketCursors.source, paperMarketCursors.symbol],
      set: {
        cursorTs: sql`greatest(${paperMarketCursors.cursorTs}, excluded.cursor_ts)`,
        updatedAt: sql`now()`,
      },
    });
}

export async function readMarketCursor(
  conn: Conn,
  source: PaperSource,
  symbol: string,
): Promise<number | null> {
  const [row] = await conn
    .select({ cursorTs: paperMarketCursors.cursorTs })
    .from(paperMarketCursors)
    .where(
      and(
        eq(paperMarketCursors.source, source),
        eq(paperMarketCursors.symbol, symbol),
      ),
    );
  return row ? row.cursorTs.getTime() : null;
}

/** One equity-curve point; a retried tick at the same ts is a no-op. */
export async function recordEquitySnapshot(
  conn: Conn,
  wallet: Pick<PaperWallet, 'id' | 'epoch'>,
  point: { ts: number; balance: number; equity: number; unrealizedPnl: number },
): Promise<void> {
  await conn
    .insert(paperEquitySnapshots)
    .values({
      walletId: wallet.id,
      epoch: wallet.epoch,
      ts: new Date(point.ts),
      balance: dec(point.balance),
      equity: dec(point.equity),
      unrealizedPnl: dec(point.unrealizedPnl),
    })
    .onConflictDoNothing();
}

// —— reads and edits the paper client needs (#1898) ——————————————————
//
// Added with PaperTradingClient. Same rules as the rest of this file:
// writes take the caller's wallet-locked transaction, reads any connection.

export async function readOrderByClientOrderId(
  conn: Conn,
  walletId: string,
  clientOrderId: string,
): Promise<StoredPaperOrder | null> {
  const [row] = await conn
    .select()
    .from(paperOrders)
    .where(
      and(
        eq(paperOrders.walletId, walletId),
        eq(paperOrders.clientOrderId, clientOrderId),
      ),
    );
  return row ? toOrder(row) : null;
}

/** Orders hanging off `parentOrderId` (attached TP/SL legs), oldest first. */
export async function readChildOrders(
  conn: Conn,
  walletId: string,
  parentOrderId: string,
): Promise<StoredPaperOrder[]> {
  const rows = await conn
    .select()
    .from(paperOrders)
    .where(
      and(
        eq(paperOrders.walletId, walletId),
        eq(paperOrders.parentOrderId, parentOrderId),
      ),
    )
    .orderBy(asc(paperOrders.createdAt));
  return rows.map(toOrder);
}

/** Orders by id (any status), restricted to the wallet. */
export async function readOrdersByIds(
  conn: Conn,
  walletId: string,
  ids: readonly string[],
): Promise<StoredPaperOrder[]> {
  if (ids.length === 0) return [];
  const rows = await conn
    .select()
    .from(paperOrders)
    .where(
      and(
        eq(paperOrders.walletId, walletId),
        inArray(paperOrders.id, [...ids]),
      ),
    );
  return rows.map(toOrder);
}

/**
 * Orders of the current epoch touched at or after `since` (any status,
 * any kind), newest first — the order-history read.
 */
export async function readOrdersUpdatedSince(
  conn: Conn,
  wallet: Pick<PaperWallet, 'id' | 'epoch'>,
  since: Date,
  opts: {
    source?: PaperSource;
    marketType?: PaperMarketType;
    limit?: number;
  } = {},
): Promise<StoredPaperOrder[]> {
  const rows = await conn
    .select()
    .from(paperOrders)
    .where(
      and(
        eq(paperOrders.walletId, wallet.id),
        eq(paperOrders.epoch, wallet.epoch),
        gte(paperOrders.updatedAt, since),
        ...(opts.source ? [eq(paperOrders.source, opts.source)] : []),
        ...(opts.marketType
          ? [eq(paperOrders.marketType, opts.marketType)]
          : []),
      ),
    )
    .orderBy(desc(paperOrders.updatedAt))
    .limit(opts.limit ?? 500);
  return rows.map(toOrder);
}

/** Fills of `epoch` within [since, until], oldest first. */
export async function readFillsBetween(
  conn: Conn,
  walletId: string,
  epoch: number,
  range: {
    since: Date;
    until?: Date;
    source?: PaperSource;
    marketType?: PaperMarketType;
    limit?: number;
  },
): Promise<StoredPaperFill[]> {
  const rows = await conn
    .select()
    .from(paperFills)
    .where(
      and(
        eq(paperFills.walletId, walletId),
        eq(paperFills.epoch, epoch),
        gte(paperFills.ts, range.since),
        ...(range.until ? [lte(paperFills.ts, range.until)] : []),
        ...(range.source ? [eq(paperFills.source, range.source)] : []),
        ...(range.marketType
          ? [eq(paperFills.marketType, range.marketType)]
          : []),
      ),
    )
    .orderBy(asc(paperFills.ts), asc(paperFills.id))
    .limit(range.limit ?? 1000);
  return rows.map(toFill);
}

/** The open position of one instrument, if any. */
export async function readOpenPositionOf(
  conn: Conn,
  walletId: string,
  source: PaperSource,
  symbol: string,
): Promise<StoredPaperPosition | null> {
  const [row] = await conn
    .select()
    .from(paperPositions)
    .where(
      and(
        eq(paperPositions.walletId, walletId),
        eq(paperPositions.source, source),
        eq(paperPositions.symbol, symbol),
        isNull(paperPositions.closedAt),
      ),
    );
  return row ? toPosition(row) : null;
}

/**
 * Ledger rows of one type at or after `since`, oldest first; every
 * currency unless `currency` narrows it.
 */
export async function readLedgerRows(
  conn: Conn,
  walletId: string,
  epoch: number,
  filter: {
    type: PaperLedgerEntry['type'];
    since: Date;
    currency?: PaperCurrency;
  },
): Promise<(PaperLedgerEntry & { positionId: string | null })[]> {
  const rows = await conn
    .select()
    .from(paperLedger)
    .where(
      and(
        eq(paperLedger.walletId, walletId),
        eq(paperLedger.epoch, epoch),
        eq(paperLedger.type, filter.type),
        gte(paperLedger.ts, filter.since),
        filter.currency ? eq(paperLedger.currency, filter.currency) : undefined,
      ),
    )
    .orderBy(asc(paperLedger.ts));
  return rows.map((r) => ({ ...toLedgerEntry(r), positionId: r.positionId }));
}

/**
 * Fees and funding booked against each of `positionIds` in `epoch`, summed
 * per position (signed: both are debits, so usually ≤ 0). The perp position
 * read gives them as `realizedPnlParts` next to the position's own closing
 * PnL, the exchanges' basis (realized = closing + funding + fee): without
 * them the chart's entry-line card and the positions panel had no breakdown
 * to show on paper (2026-12-18). Fee rows are tagged with the position the
 * fill ended up in, funding rows with the position paid (store.ts applyFill
 * / venue.ts funding). Positions with no such rows are absent from the map
 */
export async function readPositionFeesAndFunding(
  conn: Conn,
  walletId: string,
  epoch: number,
  positionIds: readonly string[],
): Promise<Map<string, { fee: number; funding: number }>> {
  const out = new Map<string, { fee: number; funding: number }>();
  if (positionIds.length === 0) return out;
  const rows = await conn
    .select({
      positionId: paperLedger.positionId,
      type: paperLedger.type,
      sum: sql<string>`coalesce(sum(${paperLedger.amount}), 0)::text`,
    })
    .from(paperLedger)
    .where(
      and(
        eq(paperLedger.walletId, walletId),
        eq(paperLedger.epoch, epoch),
        inArray(paperLedger.type, ['fee', 'funding']),
        inArray(paperLedger.positionId, [...positionIds]),
      ),
    )
    .groupBy(paperLedger.positionId, paperLedger.type);
  for (const r of rows) {
    if (!r.positionId) continue;
    const cur = out.get(r.positionId) ?? { fee: 0, funding: 0 };
    if (r.type === 'fee') cur.fee += Number(r.sum);
    else if (r.type === 'funding') cur.funding += Number(r.sum);
    out.set(r.positionId, cur);
  }
  return out;
}

export interface PaperOrderPatch {
  price?: number | null;
  quantity?: number | null;
  orderType?: 'market' | 'limit';
  triggerPrice?: number;
  triggerSource?: PaperTriggerSource;
  triggerDirection?: TriggerDirection;
}

export async function readFillById(
  conn: Conn,
  walletId: string,
  fillId: string,
): Promise<StoredPaperFill | null> {
  const [row] = await conn
    .select()
    .from(paperFills)
    .where(and(eq(paperFills.id, fillId), eq(paperFills.walletId, walletId)));
  return row ? toFill(row) : null;
}

/**
 * Edits a **live** order in place (amend). Like `setOrderStatus`, a
 * terminal order or another wallet's order is not touched: returns null, so
 * an amend racing a fill cannot rewrite what already filled. Validation
 * (quantity ≥ filled, limit ⇔ price) and the margin re-check are the
 * caller's.
 */
export async function amendLiveOrder(
  tx: Tx,
  wallet: PaperWallet,
  orderId: string,
  patch: PaperOrderPatch,
): Promise<StoredPaperOrder | null> {
  const [row] = await tx
    .update(paperOrders)
    .set({
      ...(patch.price === undefined ? {} : { price: decOrNull(patch.price) }),
      ...(patch.quantity === undefined
        ? {}
        : { quantity: decOrNull(patch.quantity) }),
      ...(patch.orderType === undefined ? {} : { orderType: patch.orderType }),
      ...(patch.triggerPrice === undefined
        ? {}
        : { triggerPrice: dec(patch.triggerPrice) }),
      ...(patch.triggerSource === undefined
        ? {}
        : { triggerSource: patch.triggerSource }),
      ...(patch.triggerDirection === undefined
        ? {}
        : { triggerDirection: patch.triggerDirection }),
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(paperOrders.id, orderId),
        eq(paperOrders.walletId, wallet.id),
        inArray(paperOrders.status, PAPER_LIVE_ORDER_STATUSES),
      ),
    )
    .returning();
  return row ? toOrder(row) : null;
}

/**
 * Sets an open position's leverage and/or isolated margin (leverage change,
 * isolated margin add / reduce). Not a ledger event: moving money between
 * the cross wallet and an isolated position changes no balance (margin.ts'
 * money model). Returns null when the position is no longer open.
 */
export async function updateOpenPosition(
  tx: Tx,
  wallet: PaperWallet,
  positionId: string,
  patch: { leverage?: number; isolatedMargin?: number },
): Promise<StoredPaperPosition | null> {
  const [row] = await tx
    .update(paperPositions)
    .set({
      ...(patch.leverage === undefined
        ? {}
        : { leverage: dec(patch.leverage) }),
      ...(patch.isolatedMargin === undefined
        ? {}
        : { isolatedMargin: dec(roundMoney(patch.isolatedMargin)) }),
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(paperPositions.id, positionId),
        eq(paperPositions.walletId, wallet.id),
        isNull(paperPositions.closedAt),
      ),
    )
    .returning();
  return row ? toPosition(row) : null;
}

// —— engine matcher reads & liquidation (#1900) ——————————————————————
//
// Cross-wallet reads are the matcher's only: it has to know which wallets
// and instruments have something to watch. Reads only — every write still
// goes through a wallet-locked transaction.

/** Every wallet (equity snapshots). */
export async function readAllWallets(conn: Conn): Promise<PaperWallet[]> {
  const rows = await conn.select().from(paperWallets);
  return rows.map(toWallet);
}

/**
 * Wallets with something the matcher must watch: a live order of the
 * current epoch, or an open position. A reset closes / cancels both, so a
 * reset wallet drops out here by itself.
 */
export async function readActiveWallets(conn: Conn): Promise<PaperWallet[]> {
  const rows = await conn
    .select()
    .from(paperWallets)
    .where(
      sql`exists (select 1 from ${paperOrders} o where o.wallet_id = ${paperWallets.id} and o.epoch = ${paperWallets.epoch} and o.status in ('pending','open','partiallyFilled'))
       or exists (select 1 from ${paperPositions} p where p.wallet_id = ${paperWallets.id} and p.closed_at is null)`,
    );
  return rows.map(toWallet);
}

export interface PaperInstrument {
  source: PaperSource;
  symbol: string;
}

/**
 * Perp instruments with a live order or an open position, in any wallet
 * (the matcher's subscriptions; options are watched separately, epic
 * #1997).
 */
export async function readActiveInstruments(
  conn: Conn,
): Promise<PaperInstrument[]> {
  const rows = await conn.execute<{ source: string; symbol: string }>(sql`
    select distinct o.source::text as source, o.symbol
      from ${paperOrders} o
      join ${paperWallets} w on w.id = o.wallet_id and w.epoch = o.epoch
     where o.status in ('pending','open','partiallyFilled')
       and o.market_type = 'perp'
    union
    select distinct p.source::text as source, p.symbol
      from ${paperPositions} p
     where p.closed_at is null
       and p.market_type = 'perp'
  `);
  return [...rows].map((r) => ({
    source: asSource(r.source),
    symbol: r.symbol,
  }));
}

/** Open perp positions of one instrument, across wallets (funding). */
export async function readOpenPositionsOn(
  conn: Conn,
  source: PaperSource,
  symbol: string,
): Promise<StoredPaperPosition[]> {
  const rows = await conn
    .select()
    .from(paperPositions)
    .where(
      and(
        eq(paperPositions.source, source),
        eq(paperPositions.symbol, symbol),
        isNull(paperPositions.closedAt),
        eq(paperPositions.marketType, 'perp'),
      ),
    );
  return rows.map(toPosition);
}

export async function readWalletById(
  conn: Conn,
  walletId: string,
): Promise<PaperWallet | null> {
  const [row] = await conn
    .select()
    .from(paperWallets)
    .where(eq(paperWallets.id, walletId));
  return row ? toWallet(row) : null;
}

/** The deterministic ids of one position's liquidation. */
export function liquidationIds(positionId: string): {
  clientOrderId: string;
  fillId: string;
  ledgerRef: string;
} {
  return {
    clientOrderId: `liq-${positionId}`,
    fillId: `liq:${positionId}`,
    ledgerRef: positionId,
  };
}

export interface LiquidationBooking {
  position: StoredPaperPosition;
  /** Mark price the position is closed at */
  price: number;
  /** Realized PnL after the loss cap (margin.ts settle functions) */
  realizedPnl: number;
  /** Liquidation fee after the loss cap, ≥ 0 */
  fee: number;
  ts: number;
}

export type RecordLiquidationResult =
  | { applied: false }
  | { applied: true; order: StoredPaperOrder; fill: StoredPaperFill };

/**
 * Books one position's liquidation, in the caller's wallet-locked
 * transaction: closes the position row (`close_reason = 'liquidated'`),
 * writes the venue's liquidation order + its one fill (so fills, order
 * history and the api's sync see the close like they would on a venue),
 * and the ledger: `liquidation` = the capped realized PnL, `fee` = the
 * capped fee.
 *
 * Not `recordFill`: that books the full PnL of `applyFill` as `realized`,
 * while a liquidation's loss is capped (the shortfall is absorbed, never
 * owed). The position row is closed **first** and only if still open, so
 * a second evaluation of the same liquidation (another process, a replay)
 * finds nothing to close and books nothing.
 */
export async function recordLiquidation(
  tx: Tx,
  wallet: PaperWallet,
  input: LiquidationBooking,
): Promise<RecordLiquidationResult> {
  const p = input.position;
  const at = new Date(input.ts);
  const ids = liquidationIds(p.id);
  const [closed] = await tx
    .update(paperPositions)
    .set({
      qty: '0',
      isolatedMargin: '0',
      realizedPnl: dec(roundMoney(p.realizedPnl + input.realizedPnl)),
      closedAt: at,
      closeReason: 'liquidated',
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(paperPositions.id, p.id),
        eq(paperPositions.walletId, wallet.id),
        isNull(paperPositions.closedAt),
      ),
    )
    .returning({ id: paperPositions.id });
  if (!closed) return { applied: false };

  const side: OrderSide = p.position.side === 'long' ? 'sell' : 'buy';
  const [orderRow] = await tx
    .insert(paperOrders)
    .values({
      walletId: wallet.id,
      epoch: wallet.epoch,
      source: p.source,
      symbol: p.symbol,
      clientOrderId: ids.clientOrderId,
      kind: 'regular',
      side,
      orderType: 'market',
      timeInForce: null,
      price: null,
      quantity: dec(p.position.qty),
      reduceOnly: true,
      leverage: dec(p.position.leverage),
      marginMode: p.position.marginMode,
      status: 'filled',
      statusReason: 'liquidation',
      filledQuantity: dec(p.position.qty),
      avgFillPrice: dec(input.price),
      fee: dec(input.fee),
    })
    .returning();
  if (!orderRow) throw new Error('paper store: liquidation order not written');
  const [fillRow] = await tx
    .insert(paperFills)
    .values({
      id: ids.fillId,
      walletId: wallet.id,
      epoch: wallet.epoch,
      orderId: orderRow.id,
      positionId: p.id,
      source: p.source,
      symbol: p.symbol,
      side,
      price: dec(input.price),
      qty: dec(p.position.qty),
      fee: dec(input.fee),
      liquidity: 'taker',
      refMid: null,
      realizedPnl: dec(input.realizedPnl),
      ts: at,
    })
    .returning();
  if (!fillRow) throw new Error('paper store: liquidation fill not written');

  const instrument = paperInstrumentKey(p.source, p.symbol);
  await insertLedger(
    tx,
    wallet.id,
    ledgerEntry({
      epoch: wallet.epoch,
      type: 'liquidation',
      amount: input.realizedPnl,
      ref: ids.ledgerRef,
      instrument,
      ts: input.ts,
    }),
    { fillId: ids.fillId, positionId: p.id },
  );
  if (input.fee > 0) {
    await insertLedger(
      tx,
      wallet.id,
      ledgerEntry({
        epoch: wallet.epoch,
        type: 'fee',
        amount: -input.fee,
        ref: ids.fillId,
        instrument,
        ts: input.ts,
      }),
      { fillId: ids.fillId, positionId: p.id },
    );
  }
  return { applied: true, order: toOrder(orderRow), fill: toFill(fillRow) };
}

// —— per-epoch reads for the analysis page (#1902) ——————————————————
//
// Whole-epoch reads, unpaginated: an epoch is one user's practice run, and
// the analysis (paper-exchange analytics.ts) needs every row of it — a
// drawdown or a win rate over the first N fills would be a different number.

export type PaperCloseReason =
  | 'closed'
  | 'flipped'
  | 'liquidated'
  | 'reset'
  | 'expired';

/**
 * Every **perp** position row of `epoch` (open and closed), oldest first.
 * Perps only, like the rest of this section: the analysis is in USDT, and
 * an option's BTC PnL counted as dollars would skew the win rate and the
 * curve (epic #1997).
 */
export async function readEpochPositions(
  conn: Conn,
  walletId: string,
  epoch: number,
): Promise<
  (StoredPaperPosition & {
    closedAt: Date | null;
    closeReason: PaperCloseReason | null;
  })[]
> {
  const rows = await conn
    .select()
    .from(paperPositions)
    .where(
      and(
        eq(paperPositions.walletId, walletId),
        eq(paperPositions.epoch, epoch),
        eq(paperPositions.marketType, 'perp'),
      ),
    )
    .orderBy(asc(paperPositions.openedAt));
  return rows.map((r) => ({
    ...toPosition(r),
    closedAt: r.closedAt,
    closeReason: r.closeReason,
  }));
}

/** Every perp fill of `epoch`, oldest first (perps only: see above). */
export async function readEpochFills(
  conn: Conn,
  walletId: string,
  epoch: number,
): Promise<StoredPaperFill[]> {
  const rows = await conn
    .select()
    .from(paperFills)
    .where(
      and(
        eq(paperFills.walletId, walletId),
        eq(paperFills.epoch, epoch),
        eq(paperFills.marketType, 'perp'),
      ),
    )
    .orderBy(asc(paperFills.ts), asc(paperFills.id));
  return rows.map(toFill);
}

/**
 * Every ledger entry of `epoch` in `currency`, with the position it belongs
 * to. USDT unless asked: the per-epoch analysis (#1902) is a USDT equity
 * curve, and a BTC premium summed into it would read as dollars.
 */
export async function readEpochLedger(
  conn: Conn,
  walletId: string,
  epoch: number,
  currency: PaperCurrency = PAPER_QUOTE,
): Promise<(PaperLedgerEntry & { positionId: string | null })[]> {
  const rows = await conn
    .select()
    .from(paperLedger)
    .where(
      and(
        eq(paperLedger.walletId, walletId),
        eq(paperLedger.epoch, epoch),
        eq(paperLedger.currency, currency),
      ),
    )
    .orderBy(asc(paperLedger.ts), asc(paperLedger.createdAt));
  return rows.map((r) => ({ ...toLedgerEntry(r), positionId: r.positionId }));
}

/** The engine's hourly equity points of `epoch`, oldest first. */
export async function readEquitySnapshots(
  conn: Conn,
  walletId: string,
  epoch: number,
): Promise<{ ts: number; balance: number; equity: number }[]> {
  const rows = await conn
    .select()
    .from(paperEquitySnapshots)
    .where(
      and(
        eq(paperEquitySnapshots.walletId, walletId),
        eq(paperEquitySnapshots.epoch, epoch),
      ),
    )
    .orderBy(asc(paperEquitySnapshots.ts));
  return rows.map((r) => ({
    ts: r.ts.getTime(),
    balance: num(r.balance),
    equity: num(r.equity),
  }));
}

/** Stop-loss legs (`tpsl_role = 'sl'`) of `epoch`, any status. */
export async function readEpochStopLossOrders(
  conn: Conn,
  walletId: string,
  epoch: number,
): Promise<StoredPaperOrder[]> {
  const rows = await conn
    .select()
    .from(paperOrders)
    .where(
      and(
        eq(paperOrders.walletId, walletId),
        eq(paperOrders.epoch, epoch),
        eq(paperOrders.tpslRole, 'sl'),
      ),
    )
    .orderBy(asc(paperOrders.createdAt));
  return rows.map(toOrder);
}

export interface PaperEpochSummary {
  epoch: number;
  /** The epoch's `reset` credit: its starting balance */
  startBalance: number;
  /** When it started (its `reset` credit's ts) */
  startedAt: Date;
  /** Ledger balance: now (current epoch) / when the next one started */
  balance: number;
}

/**
 * One line per epoch the wallet has lived through, oldest first. An epoch
 * ends where the next one starts, so the caller pairs neighbours for the
 * end time. The balance is the plain ledger sum: what a reset left behind,
 * which excludes the voided positions' unrealized PnL (the reset books
 * none — ledger.ts).
 */
export async function readEpochSummaries(
  conn: Conn,
  walletId: string,
): Promise<PaperEpochSummary[]> {
  const rows = await conn
    .select({
      epoch: paperLedger.epoch,
      balance: sql<string>`coalesce(sum(${paperLedger.amount}), 0)::text`,
      startBalance: sql<string>`coalesce(sum(${paperLedger.amount}) filter (where ${paperLedger.type} = 'reset'), 0)::text`,
      // Epoch ms as text: a timestamptz cast to text isn't a format Date
      // parses reliably
      startedAt: sql<string>`(extract(epoch from min(${paperLedger.ts}) filter (where ${paperLedger.type} = 'reset')) * 1000)::bigint::text`,
    })
    .from(paperLedger)
    // USDT only: the epoch line is the USDT account's (#1902); a coin
    // credit summed in would read as dollars (epic #1997)
    .where(
      and(
        eq(paperLedger.walletId, walletId),
        eq(paperLedger.currency, PAPER_QUOTE),
      ),
    )
    .groupBy(paperLedger.epoch)
    .orderBy(asc(paperLedger.epoch));
  return rows.map((r) => ({
    epoch: r.epoch,
    startBalance: roundMoney(num(r.startBalance)),
    startedAt: new Date(Number(r.startedAt)),
    balance: roundMoney(num(r.balance)),
  }));
}
