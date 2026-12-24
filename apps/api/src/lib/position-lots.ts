import { schema } from '@hoko/db';
import {
  grossClosePnl,
  isUsdCurrency,
  isUsdQuoted,
  POSITION_SNAPSHOT_SKEW_MS,
} from '@hoko/position-risk';
import {
  formatDecimal,
  type InstrumentRef,
  type MarketType,
  type Position,
  parseOptionExpiryTs,
  QTY_DP,
} from '@hoko/schemas';
import {
  and,
  asc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { closeGroupKeyRefreshSql, closeGroupKeySql } from './close-group-key';
import { db } from './db';
import { withLock } from './lock';

const {
  exchangeAccounts,
  fills,
  optionPositions,
  optionSettlements,
  orders,
  perpPositions,
  positionLotCloses,
  positionLots,
  tradeNotes,
} = schema;

/**
 * Projector for the lot (opening batch) ledger — the core of the position
 * management module.
 *
 * ## What it is
 * `position_lots` / `position_lot_closes` are a **pure projection** of
 * `fills`: no information exists only in the ledger; everything can be
 * replayed from the fill records. Projection idempotency relies on a
 * **watermark** rather than per-row upserts — one
 * `(lots_cursor_ts, lots_cursor_fill_id)` cursor per account, and in one
 * transaction "consume a batch of fills → update lots → advance the cursor".
 * A crash rolls back everything; a rerun continues from the cursor.
 *
 * ⚠️ **This dependency is hard: ledger writes must run over the 5432 direct
 * connection, never the 6543 transaction pooler**. The transaction pooler
 * silently rolls back transactions — the ledger would drop batches without
 * any error while the cursor still advanced (no — the cursor is in the same
 * transaction, so the whole thing rolls back: the ledger stays put forever,
 * every round re-running the same batch of fills for nothing). Before going
 * live, confirm the VM's DATABASE_URL points at 5432.
 *
 * ## FIFO: why it, and why it needs no extra information
 * Exchange-side positions are **net**, with no notion of batches. FIFO is
 * the only deterministic rule that "needs no extra information and matches
 * most exchanges' reconciliation basis" — LIFO / weighted average either need
 * markers the exchange doesn't have, or make "how much did this close earn"
 * change retroactively with later fills.
 *
 * Under the **net model**, direction doesn't need `reduceOnly`: a buy first
 * offsets short batches with remaining qty (FIFO), and only the remainder
 * opens a new long batch. This rule naturally handles reversals (a large buy
 * that closes the short and opens a long at once), and doesn't depend on
 * whether any exchange reads back the reduceOnly flag.
 *
 * ## Hedge mode: the net rule **doesn't hold** here
 * Audit R4-1. Under OKX's `long_short_mode` long and short positions coexist,
 * while `fills` has only buy/sell without posSide — fills for "open long" and
 * "close short" look identical. Processed by the net rule, an open-long would
 * be taken as a close-short: inventing a realized PnL and swallowing the
 * user's real long position, both sides wrong, and **no error at all**.
 *
 * The check has two layers; the driver computes `hedged` and passes it in:
 * - preferably the account row's `perp_position_mode` (since #565 every claim
 *   round reads it back from the exchange and writes it), which is the
 *   exchange's own position mode;
 * - legacy accounts where that column was never written fall back to **the
 *   position snapshot proving itself**: under the net model, long and short
 *   positions **within the same margin mode** can't both have qty (they'd
 *   offset), so "both long and short have qty in the same mode" is
 *   sufficient evidence of hedge mode. **It must be restricted to the same
 *   mode** (#586): under OKX net mode a cross long and an isolated short can
 *   coexist; that's not hedge mode but two independent positions — the
 *   previous mode-blind check misjudged it as hedged, happening to give the
 *   right answer in steady state, a guard that worked by coincidence.
 *
 * ## Margin mode is the fourth projection key segment (#586)
 * Under OKX net mode, cross and isolated on the same contract are **two
 * independent positions** (measured on demo trading 2026-09-27: with an
 * existing isolated short of 0.17, a cross buy of 0.17 opened a separate
 * cross long on the exchange, not offsetting). If the ledger ran FIFO only by
 * `(account, contract, side)`, in the round where the snapshot lags behind
 * the fill `hedged` can't be determined, and the cross buy would be recorded
 * as writing off the isolated short batch — that write-off row has both entry
 * and exit prices, `pnl_basis='attributed'`, and a **made-up** realized PnL
 * enters win rate and cumulative PnL; the next reconciliation seeds a genesis
 * on each side, losing both positions' opening costs. Same-side coexistence
 * (cross long + isolated long) is worse: independent of any timing window,
 * the two positions' batches are always mixed in one pool.
 *
 * So both projection and reconciliation bucket by
 * `(account, contract, side, margin mode)`. A fill's mode comes from
 * `fills.margin_mode` (Hoko orders freeze the order's declared value; options
 * are always cross; external perp fills are mostly NULL); NULL is resolved by
 * `resolveFillMarginMode` from the modes present on that contract at the
 * time: if there's only one, it's that; only with both is it truly ambiguous
 * — qty still offsets by FIFO (the ledger must keep up with the snapshot),
 * PnL is always unknown with a warning, the same discipline as external fills
 * under hedge mode.
 *
 * When `hedged` is true there are three cases (see the branches in
 * projectFills):
 * - `reduceOnly === false` → definitely **opening**; never offset opposite
 *   batches;
 * - `reduceOnly === true`  → definitely **closing**; offset as usual;
 * - `reduceOnly === null` (external fill, we don't have the flag) →
 *   **unknown**. Still offset by FIFO to keep the more basic property
 *   "ledger qty keeps up with the snapshot", but resulting close rows are
 *   always `pnl_basis='unknown'` with a warning — better one PnL fewer than
 *   one invented.
 *
 * Both directions are **authoritative** for orders we sent ourselves
 * (`source='hoko'`): in hedge mode posSide is derived by the adapter from
 * `(side, reduceOnly)` and sent to the exchange (see placeOrder in
 * okx/rest-private), so this local column has the same source as what the
 * exchange received.
 *
 * Another use of `fills.reduce_only` is a **consistency check**: marked
 * reduce-only but with no batch to offset means the ledger missed the open
 * before it (beyond the backfill window, or before the first projection); in
 * that case seed a `genesis` batch and write it off immediately, rather than
 * opening an opposite position out of nowhere.
 *
 * ## When it doesn't add up, say so
 * After projection, reconcile against the position snapshot; mismatches can
 * go either way, and **both directions must write an audit log** — this is a
 * path that silently rewrites the user's cost basis:
 * - ledger > snapshot: there's an uncaptured close (beyond the 3-day backfill
 *   window, or the exchange has no fill query capability) → force a FIFO
 *   write-off of the difference, `close_price=null`, `pnl_basis='unknown'`;
 * - ledger < snapshot: there's an uncaptured open → seed a
 *   `source='genesis'` batch with `entry_price=null`.
 *
 * Rows with `pnl_basis='unknown'` **never take part in any stats** (win rate,
 * average payoff ratio, cumulative PnL); the page explicitly shows "另有 N
 * 笔无法归因" (N more can't be attributed). Never fill the hole with an
 * estimate.
 */

// ---------- Pure projection core (no I/O; tests hit this layer) ----------

/** One fill to consume (fields are a subset of a fills row) */
export interface ProjectionFill {
  id: string;
  /** Millisecond timestamp */
  ts: number;
  side: 'buy' | 'sell';
  qty: number;
  price: number;
  fee: number;
  feeCurrency: string | null;
  /** Local order row (null for external fills) */
  orderId: string | null;
  /**
   * The order's strategy attribution (frozen onto the batch; the sole basis
   * for grouping the review by strategy)
   */
  templateId?: string | null;
  source: 'hoko' | 'external';
  /**
   * Frozen from the order row; null for external fills (unknown, not false)
   */
  reduceOnly: boolean | null;
  /**
   * Which margin mode's position this fill lands on (`fills.margin_mode`).
   * null = unknown, resolved by resolveFillMarginMode from the snapshot and
   * existing batches
   */
  marginMode: MarginMode | null;
  /**
   * Frozen environment (the order row's simulated; external fills take the
   * account's current value)
   */
  simulated: boolean;
  /**
   * USD index price at the moment of the fill (`fills.index_price`).
   * Coin-margined option closes convert to USD by it (#774); null/absent =
   * unknown, leaving that PnL unknown
   */
  indexPrice?: number | null;
}

export type MarginMode = 'cross' | 'isolated';

/** A batch taking part in consumption (existing, or created in this batch) */
export interface ProjectionLot {
  id: string;
  side: 'long' | 'short';
  /**
   * Fourth projection key segment (#586): only offsets fills of the same mode
   */
  marginMode: MarginMode;
  /** Millisecond timestamp (FIFO sort key) */
  openedAt: number;
  openQty: number;
  remainingQty: number;
  entryPrice: number | null;
  entryFee: number;
  feeCurrency: string | null;
  source: 'hoko' | 'external' | 'genesis';
  /**
   * false for existing batches, true for ones created in this batch (the
   * driver uses it to choose insert or update)
   */
  isNew?: boolean;
  orderId?: string | null;
  templateId?: string | null;
  openFillId?: string | null;
  simulated?: boolean;
  /**
   * Opened from a late fill (projectFills' `lateFills`) although the ledger
   * already held a lot opened after it on this contract. Reconcile may have
   * settled the ledger past this fill, so the lot may stand for nothing: if
   * the snapshot doesn't show it, reconcileAgainstSnapshot drops it instead
   * of force-closing it
   */
  overtaken?: boolean;
}

/** One close attribution row */
export interface ProjectionClose {
  lotId: string;
  closeFillId: string | null;
  /**
   * How this write-off happened (see position_lot_closes.close_kind).
   * Treated as `fill` when absent — the vast majority of write-offs come from
   * a real close fill.
   */
  closeKind?: 'fill' | 'settlement' | 'reconcile';
  /**
   * Evidence row for an expiry settlement write-off; set when
   * `closeKind='settlement'`
   */
  settlementId?: string | null;
  /**
   * The local order row that closed this batch (denormalized from the fill
   * row; the lower half of "position ↔ order")
   */
  closeOrderId?: string | null;
  qty: number;
  closePrice: number | null;
  /**
   * Fee allocated to this write-off (opening side prorated by qty + closing
   * side prorated by qty)
   */
  fee: number;
  feeCurrency: string | null;
  realizedPnlUsd: number | null;
  feeUsd: number | null;
  pnlBasis: 'attributed' | 'unknown';
  /**
   * Coin-denominated raw PnL and the index price used for conversion (#774);
   * absent for USD-quoted rows
   */
  coin?: CoinPnl;
  closedAt: number;
  side: 'long' | 'short';
  simulated: boolean;
}

export interface ProjectionResult {
  /**
   * All batches touched by the end of this batch (isNew decides insert /
   * update)
   */
  lots: ProjectionLot[];
  closes: ProjectionClose[];
  /**
   * Anomalies needing an audit log (reconciliation rewrites, reduceOnly not
   * adding up)
   */
  warnings: string[];
  /**
   * Reconciliation offset rows absorbed by a late fill (#769); `remainingQty`
   * is how much qty the row has left after absorption: ≈0 deletes the row,
   * otherwise qty is reduced. The absorbed part already appears in `closes`
   * as a fill write-off.
   */
  reclaimed?: { closeId: string; remainingQty: number }[];
  /**
   * Overtaken lots the snapshot doesn't show (ids): deleted without a close
   * row, their fill marked `lots_skipped_at` so it isn't projected again
   */
  droppedLotIds?: string[];
}

/**
 * A **reconciliation force-offset** write-off row (`close_kind='reconcile'`),
 * along with the cost info of the batch it wrote off — when a late close fill
 * absorbs it, PnL must be computed at the real entry price (#769).
 */
export interface ReconciledClose {
  id: string;
  lotId: string;
  side: 'long' | 'short';
  marginMode: MarginMode;
  /**
   * Qty of this row not yet absorbed (decremented during projection)
   */
  qty: number;
  /** When the reconciliation offset happened (ms) */
  closedAt: number;
  /** Batch info (for FIFO ordering and PnL) */
  lotOpenedAt: number;
  lotOpenQty: number;
  lotEntryPrice: number | null;
  lotEntryFee: number;
  lotFeeCurrency: string | null;
  simulated: boolean;
  /**
   * Source of the offset lot. Only read for late fills (see projectFills'
   * `lateFills`): a genesis stands for a position older than its opened_at,
   * a real lot doesn't. Absent = treated as a real lot
   */
  lotSource?: ProjectionLot['source'];
}

/**
 * Quantity tolerance: same definition as `positionLotsAmbiguous`
 * (`max(1e-8, total*1e-6)`). Exchanges return quantities as decimal strings,
 * and summing fill by fill inevitably leaves floating-point residue against
 * the snapshot; the tolerance is smaller than any real minimum order size, so
 * "really off by one lot" is never swallowed as residue.
 */
export function qtyTolerance(total: number): number {
  return Math.max(1e-8, Math.abs(total) * 1e-6);
}

/**
 * A real lot opened after the fill (projectFills' `lateFills`): that fill
 * can't have closed it. A genesis never counts as "after" — its opened_at is
 * when the ledger noticed a position, not when it was opened
 */
function openedAfter(
  source: ProjectionLot['source'],
  openedAt: number,
  fillTs: number,
): boolean {
  return source !== 'genesis' && openedAt > fillTs;
}

/**
 * FIFO order: open time ascending, ties within the same ms broken by id
 * (otherwise consumption order would vary between runs)
 */
function fifoOrder(a: ProjectionLot, b: ProjectionLot): number {
  return a.openedAt - b.openedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Prorate: `total` covers `whole` qty; take the share for `part`
 */
/**
 * Append a close row, merging it into the one this fill already has on the
 * same lot. The two steps of projectFills can both land on one lot (part of
 * it force-closed by reconcile, the rest still open), and the table takes one
 * row per (lot, fill): the second insert would be dropped without a word
 */
function addClose(closes: ProjectionClose[], c: ProjectionClose): void {
  const same = closes.find(
    (x) => x.lotId === c.lotId && x.closeFillId === c.closeFillId,
  );
  if (!same) {
    closes.push(c);
    return;
  }
  const sum = (a: number | null, b: number | null) =>
    a === null || b === null ? null : a + b;
  same.qty += c.qty;
  same.fee += c.fee;
  same.realizedPnlUsd = sum(same.realizedPnlUsd, c.realizedPnlUsd);
  same.feeUsd = sum(same.feeUsd, c.feeUsd);
  if (c.pnlBasis === 'unknown') same.pnlBasis = 'unknown';
  same.coin =
    same.coin && c.coin
      ? { ...same.coin, pnl: same.coin.pnl + c.coin.pnl }
      : undefined;
}

function prorate(total: number, part: number, whole: number): number {
  if (!(whole > 0)) return 0;
  return (total * part) / whole;
}

interface PnlInputs {
  usdQuoted: boolean;
  lotSide: 'long' | 'short';
  entryPrice: number | null;
  closePrice: number | null;
  qty: number;
  entryFeeShare: number;
  entryFeeCurrency: string | null;
  closeFeeShare: number;
  closeFeeCurrency: string | null;
  /**
   * Coin-margined options (#774): premium in `currency` (BTC/ETH), converted
   * to USD at `usdRate` (the USD index price **at close**). Only applies when
   * `usdQuoted=false`; absent = historical behavior (non-USD quotes always
   * unknown). Callers pass it only for **options** — coin-margined perps are
   * inverse contracts where the price difference is computed on 1/price, and
   * applying this formula would give a plausible-looking wrong number.
   */
  coin?: { currency: string; usdRate: number | null };
}

/**
 * Coin-denominated raw PnL (#774): the realized_pnl_ccy / pnl_ccy /
 * pnl_usd_rate columns
 */
export interface CoinPnl {
  pnl: number;
  currency: string;
  usdRate: number;
}

/**
 * Realized PnL (USD, net) and its confidence.
 *
 * Four necessary conditions for `attributed`; **missing any one means
 * unknown** (see the column comment of position_lots.pnl_basis): the contract
 * is quoted in the USD family, the entry price is known, the exit price is
 * known, and both sides' fee currencies are USD family (or the fee is 0).
 *
 * The first has one exception (#774, product definition
 * "统计时按平仓时的指数价折成 USD" (convert to USD at the index price at close
 * time for stats)): for coin-margined options carrying `coin` with a positive
 * index price, compute net PnL in coin and multiply by the index price; fees
 * may be in that coin (converted along) or the USD family. The raw value and
 * index price used are returned in `coin` and persisted for audit.
 *
 * Long `(exit − entry) × qty`, short `(entry − exit) × qty` — written
 * backwards it looks in a bull market like "just losing more", with no error
 * at all. Each direction is pinned by its own unit test.
 */
export function realizedPnl(args: PnlInputs): {
  realizedPnlUsd: number | null;
  feeUsd: number | null;
  pnlBasis: 'attributed' | 'unknown';
  coin?: CoinPnl;
} {
  const unknown = {
    realizedPnlUsd: null,
    feeUsd: null,
    pnlBasis: 'unknown' as const,
  };
  const coin =
    !args.usdQuoted &&
    args.coin &&
    args.coin.usdRate !== null &&
    Number.isFinite(args.coin.usdRate) &&
    args.coin.usdRate > 0
      ? { currency: args.coin.currency, usdRate: args.coin.usdRate }
      : undefined;
  if (!args.usdQuoted && !coin) return unknown;
  if (args.entryPrice === null || args.closePrice === null) return unknown;
  if (!Number.isFinite(args.entryPrice) || !Number.isFinite(args.closePrice)) {
    return unknown;
  }
  const isZero = (amount: number) => Math.abs(amount) < 1e-12;
  // A fee currency outside the USD family (e.g. paid with a platform token)
  // makes the net incomputable. When the fee is 0 the currency doesn't
  // matter; coin-margined options may pay fees in that very coin (converted
  // at the same index price)
  const isCoinFee = (ccy: string | null) =>
    coin !== undefined && ccy !== null && ccy === coin.currency;
  const feeUsable = (amount: number, ccy: string | null) =>
    isZero(amount) || isUsdCurrency(ccy) || isCoinFee(ccy);
  if (!feeUsable(args.entryFeeShare, args.entryFeeCurrency)) return unknown;
  if (!feeUsable(args.closeFeeShare, args.closeFeeCurrency)) return unknown;

  // The direction rule has a single source (`@hoko/position-risk`'s
  // grossClosePnl): the notification path also reports PnL at trigger time,
  // and engine can't import this file — copying it would be a second
  // implementation, and getting it backwards wouldn't error anywhere (in a
  // bull market it looks like "just losing more")
  const gross = grossClosePnl({
    positionSide: args.lotSide,
    entryPrice: args.entryPrice,
    closePrice: args.closePrice,
    qty: args.qty,
  });
  // The unified convention is **costs positive, fee kickbacks negative** (the
  // OKX adapter negates when mapping, Bitget passes through as is; see the
  // comments in each rest-private and the kickback cases in trade-map.test).
  // Sum directly: a kickback (negative) makes net PnL higher than gross —
  // taking the absolute value would deduct kickbacks as costs, the direction
  // completely reversed
  if (!coin) {
    const feeUsd = args.entryFeeShare + args.closeFeeShare;
    return {
      realizedPnlUsd: gross - feeUsd,
      feeUsd,
      pnlBasis: 'attributed',
    };
  }
  // Coin-margined: the price difference itself is in coin; each side's fee is
  // converted to USD in its own currency, then summed
  const feeToUsd = (amount: number, ccy: string | null) =>
    isZero(amount) ? 0 : isCoinFee(ccy) ? amount * coin.usdRate : amount;
  const feeUsd =
    feeToUsd(args.entryFeeShare, args.entryFeeCurrency) +
    feeToUsd(args.closeFeeShare, args.closeFeeCurrency);
  const realizedPnlUsd = gross * coin.usdRate - feeUsd;
  return {
    realizedPnlUsd,
    feeUsd,
    pnlBasis: 'attributed',
    coin: {
      pnl: realizedPnlUsd / coin.usdRate,
      currency: coin.currency,
      usdRate: coin.usdRate,
    },
  };
}

/**
 * Premium currency of a coin-margined option (#774):
 * `BTC-26DEC25-100000-C` → `BTC`. USD-margined (`BTC_USDC-…`) and non-options
 * are always undefined — callers use it to decide whether to pass `coin`.
 */
export function coinPremiumCurrency(
  marketType: MarketType,
  symbol: string,
  usdQuoted: boolean,
): string | undefined {
  if (marketType !== 'option' || usdQuoted) return undefined;
  const head = symbol.split('-')[0] ?? '';
  return /^[A-Z0-9]+$/.test(head) ? head : undefined;
}

/**
 * realizedPnl's `coin` argument: given only for coin-margined options, with
 * the rate taken from the **close fill's** index price
 */
function coinArg(
  currency: string | undefined,
  fill: { indexPrice?: number | null },
): Pick<PnlInputs, 'coin'> {
  return currency
    ? { coin: { currency, usdRate: fill.indexPrice ?? null } }
    : {};
}

/**
 * Whether a fill write-off row frozen as unknown can have its PnL recomputed
 * once the fill's **ownership is filled in** (#768). Returns the recomputed
 * result if so, null otherwise (pure function, exported for unit tests).
 *
 * ## Why it's needed
 * Claiming and fill fetching are two independent incremental streams (see
 * repairFillAttribution in claim-orders): fills of child orders the exchange
 * places on our behalf (TP/SL, plan orders) often land **first** as
 * `source='external'` with `reduce_only/margin_mode=null`, and projection at
 * that moment stamps the write-off row's PnL unknown for "direction unknown /
 * mode ambiguous"; the next claim round inserts the order row and changes the
 * fill back to hoko, but the ledger is a watermark projection and **consumed
 * fills are never projected again** — the write-off row stays
 * "unattributable" forever. 2026-09-30 production, Bitget COMP: an isolated
 * long taken out by its own TP; 38 write-off rows with entry price, exit
 * price and USDT fees all present, all judged unknown because at projection
 * `reduce_only=null` and the account was in hedge mode.
 *
 * ## Why only recompute PnL, not rerun FIFO
 * Quantities were offset long ago and batch remainders already persisted;
 * changing "which batch was offset" now would rewrite a chain of existing
 * rows. Only one case is accepted here: **the batch offset back then
 * happened to be the right one** — the batch's margin mode matches the
 * fill's now-known mode, and its side is opposite to this fill. Where an
 * ambiguous mode back then offset the wrong bucket across modes, the modes
 * don't match and it stays unknown (better one PnL fewer than one invented).
 *
 * ## Checks (missing any means null)
 * - the fill's margin mode is known and equals the batch's;
 * - direction is knowable: `reduceOnly === true`, or the account is known to
 *   be in net mode (under the net rule direction follows buy/sell, no flag
 *   needed); legacy accounts with no position mode written aren't allowed —
 *   they were judged hedged by snapshot self-evidence back then, which can no
 *   longer be re-verified;
 * - the batch is on the opposite side (buy closes short, sell closes long)
 *   and isn't genesis;
 * - the other four (USD quote, both prices, fee currency) are left to
 *   realizedPnl.
 */
export function reattributeFillClose(args: {
  usdQuoted: boolean;
  positionMode: 'one_way' | 'hedge' | null | undefined;
  /**
   * Premium currency of a coin-margined option (#774); when given, converts
   * to USD by `fill.indexPrice`
   */
  coinCurrency?: string;
  qty: number;
  fill: {
    side: 'buy' | 'sell';
    price: number;
    qty: number;
    fee: number;
    feeCurrency: string | null;
    reduceOnly: boolean | null;
    marginMode: MarginMode | null;
    indexPrice?: number | null;
  };
  lot: {
    side: 'long' | 'short';
    marginMode: MarginMode;
    source: 'hoko' | 'external' | 'genesis';
    entryPrice: number | null;
    openQty: number;
    entryFee: number;
    feeCurrency: string | null;
  };
}): { realizedPnlUsd: number; feeUsd: number; coin?: CoinPnl } | null {
  const { fill, lot } = args;
  if (!fill.marginMode || fill.marginMode !== lot.marginMode) return null;
  const directionKnown =
    fill.reduceOnly === true || args.positionMode === 'one_way';
  if (!directionKnown) return null;
  if (lot.side !== (fill.side === 'buy' ? 'short' : 'long')) return null;
  if (lot.source === 'genesis') return null;
  const pnl = realizedPnl({
    usdQuoted: args.usdQuoted,
    lotSide: lot.side,
    entryPrice: lot.entryPrice,
    closePrice: fill.price,
    qty: args.qty,
    entryFeeShare: prorate(lot.entryFee, args.qty, lot.openQty),
    entryFeeCurrency: lot.feeCurrency,
    closeFeeShare: prorate(fill.fee, args.qty, fill.qty),
    closeFeeCurrency: fill.feeCurrency,
    ...coinArg(args.coinCurrency, fill),
  });
  if (
    pnl.pnlBasis !== 'attributed' ||
    pnl.realizedPnlUsd === null ||
    pnl.feeUsd === null
  ) {
    return null;
  }
  return {
    realizedPnlUsd: pnl.realizedPnlUsd,
    feeUsd: pnl.feeUsd,
    ...(pnl.coin ? { coin: pnl.coin } : {}),
  };
}

/**
 * Ordering of which bucket a new batch lands in when the mode is ambiguous
 * (only affects the fallback after the warning, see below)
 */
const MARGIN_MODE_ORDER: readonly MarginMode[] = ['cross', 'isolated'];

/**
 * Resolve which margin mode a fill belongs to (**pure function**, exported
 * for unit tests).
 *
 * If `fills.margin_mode` has a value, that's it (the Hoko order's declared
 * value / always cross for options). Without one (external perp fills), look
 * at which modes appear on this contract **right now** (see the call site in
 * projectFills for how candidates are chosen).
 * - Only one → that one. This is the shape of the vast majority of accounts
 *   (one mode per contract);
 * - None → `cross` (same as the default of perp_positions.margin_mode; the
 *   position this order opens enters the snapshot next round, and if it's
 *   actually isolated, mode-bucketed reconciliation corrects it);
 * - Both → **ambiguous**: the exchange didn't tell us which position this
 *   fill closed, and any pick is a guess. Callers handle it as "qty still
 *   offsets, PnL unknown"; newly opened remainder lands on the first
 *   candidate in `MARGIN_MODE_ORDER`, with a warning.
 */
export function resolveFillMarginMode(args: {
  fill: { marginMode: MarginMode | null };
  candidates: Iterable<MarginMode>;
}): { mode: MarginMode; ambiguous: boolean } {
  if (args.fill.marginMode)
    return { mode: args.fill.marginMode, ambiguous: false };
  const seen = new Set<MarginMode>(args.candidates);
  if (seen.size === 1) {
    const [only] = seen;
    return { mode: only ?? 'cross', ambiguous: false };
  }
  if (seen.size === 0) return { mode: 'cross', ambiguous: false };
  const first = MARGIN_MODE_ORDER.find((m) => seen.has(m)) ?? 'cross';
  return { mode: first, ambiguous: true };
}

/**
 * A late close fill absorbs "the rows reconciliation force-offset **after**
 * it happened" (#769; pure function, exported for unit tests).
 *
 * ## This is the close direction of audit T1
 * T1 fixed "snapshot before the **open** fill": reconciliation seeds genesis
 * first, and the real open, arriving late, absorbs it (2a in projectFills).
 * This is the reverse: **snapshot before the close fill** — the position
 * snapshot is already 0, the fills endpoint hasn't returned this close yet,
 * and reconciliation force-offsets the real batch by FIFO as unknown; when
 * the close fill arrives next round there's no batch left to offset, so a
 * reduce-only fill seeds genesis, and worse, an ordinary fill under net mode
 * opens an opposite position the user never had (offset again next round).
 * One trade thereby becomes two "unattributable" groups.
 *
 * 2026-09-30 production Bitget SOL (PostHog audit log): the close fill
 * happened at 03:23:23, at 03:23:29 reconciliation logged
 * `ledger 39.9 > snapshot 0; force-closed 39.9`, and only at 03:23:57 did the
 * close fill arrive: `reduce-only fill … exceeded ledger; seeded genesis
 * lot`. Neither existing guard caught it: staleSnapshotKeys only looks at
 * fills **already consumed** this round, unsettledFillQty looks at local
 * order rows' filled qty — and for child orders the exchange placed on our
 * behalf, the order row hadn't had its filled qty written back yet.
 *
 * ## Check: `reconcile.closedAt >= fill.ts`
 * The reconciliation offset happening after this fill = the "position is
 * empty" reconciliation saw **was caused by this fill**, which just hadn't
 * appeared on the fills endpoint yet. Conversely, offsets earlier than the
 * fill were caused by some other imbalance unrelated to this fill and aren't
 * touched. Same contract, same side (opposite to the fill), same margin mode;
 * when the mode is ambiguous (`mode=undefined`) absorb across modes by FIFO,
 * with the caller having stamped the PnL unknown.
 *
 * Absorbing = **re-recording** those offset quantities as write-offs of this
 * fill: a new fill write-off row (with exit price, PnL at the batch's real
 * entry price), the reconcile row shrunk by the absorbed qty and deleted at
 * 0. Batch remainders don't change: reconciliation has already taken this
 * quantity off them; only "how it was closed" gets the real answer. A partial
 * close leaves the lot open with the rest, which is why projectFills comes
 * here before it touches open lots.
 */
export function reclaimReconciledCloses(args: {
  fill: ProjectionFill;
  closing: 'long' | 'short';
  /** undefined = mode ambiguous, absorb across modes */
  mode: MarginMode | undefined;
  remaining: number;
  /**
   * Candidates (qty **decremented in place**: later fills in the same batch
   * see the post-absorption remainder)
   */
  candidates: ReconciledClose[];
  usdQuoted: boolean;
  /**
   * Premium currency of a coin-margined option (#774, see
   * coinPremiumCurrency); absent = no conversion
   */
  coinCurrency?: string;
  /**
   * Direction/mode unknown: absorb as usual (qty must add up), but PnL is
   * stamped unknown
   */
  ambiguous: boolean;
}): {
  closes: ProjectionClose[];
  remaining: number;
  touched: ReconciledClose[];
} {
  const { fill } = args;
  const tol = qtyTolerance(fill.qty);
  let remaining = args.remaining;
  const closes: ProjectionClose[] = [];
  const touched: ReconciledClose[] = [];
  const eligible = args.candidates
    .filter((c) => reclaimable(c, fill, args.closing, args.mode))
    .sort((a, b) =>
      a.lotOpenedAt !== b.lotOpenedAt
        ? a.lotOpenedAt - b.lotOpenedAt
        : a.lotId < b.lotId
          ? -1
          : a.lotId > b.lotId
            ? 1
            : 0,
    );
  for (const c of eligible) {
    if (remaining <= tol) break;
    const take = Math.min(c.qty, remaining);
    if (!(take > 0)) continue;
    c.qty -= take;
    remaining -= take;
    touched.push(c);
    const entryFeeShare = prorate(c.lotEntryFee, take, c.lotOpenQty);
    const closeFeeShare = prorate(fill.fee, take, fill.qty);
    const pnl = realizedPnl({
      usdQuoted: args.usdQuoted,
      lotSide: c.side,
      entryPrice: c.lotEntryPrice,
      closePrice: fill.price,
      qty: take,
      entryFeeShare,
      entryFeeCurrency: c.lotFeeCurrency,
      closeFeeShare,
      closeFeeCurrency: fill.feeCurrency,
      ...coinArg(args.coinCurrency, fill),
    });
    closes.push({
      lotId: c.lotId,
      closeFillId: fill.id,
      closeOrderId: fill.orderId,
      qty: take,
      closePrice: fill.price,
      fee: entryFeeShare + closeFeeShare,
      feeCurrency: fill.feeCurrency ?? c.lotFeeCurrency,
      closedAt: fill.ts,
      side: c.side,
      simulated: c.simulated,
      ...pnl,
      ...(args.ambiguous
        ? {
            realizedPnlUsd: null,
            feeUsd: null,
            pnlBasis: 'unknown' as const,
            coin: undefined,
          }
        : {}),
    });
  }
  return { closes, remaining, touched };
}

/** Whether reconcile wrote this row off because of `fill` (see above) */
function reclaimable(
  c: ReconciledClose,
  fill: ProjectionFill,
  closing: 'long' | 'short',
  mode: MarginMode | undefined,
): boolean {
  return (
    c.side === closing &&
    (mode === undefined || c.marginMode === mode) &&
    c.closedAt >= fill.ts &&
    c.qty > qtyTolerance(c.lotOpenQty)
  );
}

/**
 * Project a batch of fills into batch changes (**pure function**).
 *
 * @param openLots batches with remaining qty under this (account, symbol)
 *                 (both sides and all margin modes must be given: fills
 *                 with an unknown mode need them to resolve ownership)
 * @param batch    fills to consume, **must be ascending by (ts, id)** —
 *                 FIFO correctness rests entirely on this order; out-of-order
 *                 input would close later batches first
 * @param opts.newId id generator for new batches (the driver injects
 *                 randomUUID, tests inject a deterministic sequence)
 */
export function projectFills(args: {
  openLots: ProjectionLot[];
  batch: ProjectionFill[];
  usdQuoted: boolean;
  /**
   * Premium currency of a coin-margined option (#774, computed by the driver
   * with coinPremiumCurrency): when given, convert to USD by the close fill's
   * `indexPrice`; absent = historical behavior (non-USD quotes always
   * unknown)
   */
  coinCurrency?: string;
  newId: () => string;
  /**
   * Whether this (account, contract) is in **hedge mode** (audit R4-1): the
   * account's position mode is hedge, or the snapshot has qty on both long
   * and short within the same margin mode. When true the net "buy offsets
   * short first" rule no longer holds; see the three cases in the file
   * header comment.
   * Default false — net mode is the vast majority of accounts, and the
   * original assumption of this FIFO.
   */
  hedged?: boolean;
  /**
   * Margin modes appearing on this contract in this round's position snapshot
   * (#586). Only used to resolve which bucket fills with a null `marginMode`
   * land in; absent = resolve only from modes in existing batches.
   */
  snapshotMarginModes?: Iterable<MarginMode>;
  /**
   * Reconciliation offset write-off rows on this contract (#769): late close
   * fills absorb them first, before seeding genesis / opening new batches.
   * See reclaimReconciledCloses. Absent = no absorption (historical
   * behavior).
   */
  reconciledCloses?: ReconciledClose[];
  /**
   * The batch is fills that landed **behind the projection cursor** (see
   * consumeLateFills): fills on this account with a later timestamp were
   * already projected, so lots opened after this fill may exist. A fill can't
   * close a position opened after it, so those lots — and reconcile rows on
   * them — are out of reach; a genesis stays in reach, as it stands for a
   * position older than its own opened_at. Without this, a late close lands
   * on the next real lot (the "inverted" write-off
   * undoInvertedLateFillReclaims had to undo). In cursor order such lots
   * can't exist, hence opt-in. Absent = false
   */
  lateFills?: boolean;
  /**
   * With `lateFills`: when the newest lot already on this contract was
   * opened, per margin mode. A lot opened here from an older fill is marked
   * `overtaken`
   */
  newestLotAt?: ReadonlyMap<MarginMode, number>;
}): ProjectionResult {
  // Copy before modifying: the caller's array was read from the DB, and
  // mutating it in place would make "batches untouched this round" look like
  // they need an update on the driver side too
  const lots: ProjectionLot[] = args.openLots.map((l) => ({ ...l }));
  const reconciled: ReconciledClose[] = (args.reconciledCloses ?? []).map(
    (c) => ({ ...c }),
  );
  const reclaimedIds = new Set<string>();
  const touched = new Set<string>();
  const closes: ProjectionClose[] = [];
  const warnings: string[] = [];
  const snapshotModes = new Set<MarginMode>(args.snapshotMarginModes ?? []);

  /**
   * Opposite batches are only searched **within the same margin mode**
   * (#586). `mode` undefined is the ambiguous-mode fallback: offset across
   * modes by open-time FIFO, with the call site having stamped these close
   * rows' PnL unknown.
   */
  const openLotsOf = (
    side: 'long' | 'short',
    mode: MarginMode | undefined,
    fillTs: number,
  ) =>
    lots
      .filter(
        (l) =>
          l.side === side &&
          l.remainingQty > 0 &&
          (mode === undefined || l.marginMode === mode) &&
          !(args.lateFills && openedAfter(l.source, l.openedAt, fillTs)),
      )
      .sort(fifoOrder);

  for (const fill of args.batch) {
    if (!(fill.qty > 0)) continue;
    const tol = qtyTolerance(fill.qty);
    const opening = fill.side === 'buy' ? 'long' : 'short';
    const closing = fill.side === 'buy' ? 'short' : 'long';
    let remaining = fill.qty;

    /**
     * Margin mode ownership (#586): candidates = modes in the snapshot ∪
     * modes of **opposite-side** batches with remaining qty; only when both
     * are empty look at same-side batches (this fill can only be adding to
     * the position). Uses "right now" rather than the snapshot at the start
     * of the batch: a batch just opened by the previous fill in the same
     * batch counts too.
     *
     * Counting only opposite batches rather than all was learned during a
     * demo-trading wrap-up: two positions (cross long + isolated short) had
     * just been closed and the snapshot was empty; if the sell closing the
     * long, arriving first, also counted "isolated short" as a candidate, it
     * would be judged ambiguous with unknown PnL — while all it could close
     * was a long batch, and the long existed only in cross.
     */
    const liveLots = lots.filter((l) => l.remainingQty > 0);
    const closingModes = liveLots
      .filter((l) => l.side === closing)
      .map((l) => l.marginMode);
    const resolved = resolveFillMarginMode({
      fill,
      candidates:
        snapshotModes.size || closingModes.length
          ? [...snapshotModes, ...closingModes]
          : liveLots.filter((l) => l.side === opening).map((l) => l.marginMode),
    });
    const mode = resolved.mode;
    const modeAmbiguous = resolved.ambiguous;
    if (modeAmbiguous) {
      warnings.push(
        `fill ${fill.id} has no margin mode and both cross/isolated are present; closes marked pnl_basis=unknown, remainder opened as ${mode}`,
      );
    }

    /**
     * Direction determination under hedge mode (audit R4-1; three cases in
     * the file header comment).
     * `openingOnly` = definitely an open, skip offsetting entirely;
     * `ambiguous`   = direction unknown, offset as usual but resulting close
     *                 rows must not carry PnL.
     */
    const openingOnly = args.hedged === true && fill.reduceOnly === false;
    const ambiguous =
      (args.hedged === true && fill.reduceOnly === null) || modeAmbiguous;
    if (args.hedged === true && fill.reduceOnly === null) {
      warnings.push(
        `hedge-mode fill ${fill.id} has no reduceOnly flag; direction unattributable, closes marked pnl_basis=unknown`,
      );
    }

    // —— 1) Offset opposite batches (FIFO within the mode; across modes when
    // ambiguous) ——
    const offsetOpenLots = (only?: (l: ProjectionLot) => boolean) => {
      for (const lot of openingOnly
        ? []
        : openLotsOf(closing, modeAmbiguous ? undefined : mode, fill.ts)) {
        if (only && !only(lot)) continue;
        if (remaining <= tol) break;
        const take = Math.min(lot.remainingQty, remaining);
        if (!(take > 0)) continue;
        lot.remainingQty -= take;
        if (lot.remainingQty <= qtyTolerance(lot.openQty)) lot.remainingQty = 0;
        touched.add(lot.id);
        remaining -= take;

        const entryFeeShare = prorate(lot.entryFee, take, lot.openQty);
        const closeFeeShare = prorate(fill.fee, take, fill.qty);
        const pnl = realizedPnl({
          usdQuoted: args.usdQuoted,
          lotSide: lot.side,
          entryPrice: lot.entryPrice,
          closePrice: fill.price,
          qty: take,
          entryFeeShare,
          entryFeeCurrency: lot.feeCurrency,
          closeFeeShare,
          closeFeeCurrency: fill.feeCurrency,
          ...coinArg(args.coinCurrency, fill),
        });
        addClose(closes, {
          lotId: lot.id,
          closeFillId: fill.id,
          // "Which order closed this batch" — paired with lots.orderId (which
          // order opened it), so review rows can link through. null for external
          // fills (that order was never in our hands)
          closeOrderId: fill.orderId,
          qty: take,
          closePrice: fill.price,
          // Keep the original sign (costs positive, kickbacks negative): once
          // abs is persisted the sign can't be recovered
          fee: entryFeeShare + closeFeeShare,
          feeCurrency: fill.feeCurrency ?? lot.feeCurrency,
          closedAt: fill.ts,
          side: lot.side,
          simulated: lot.simulated ?? fill.simulated,
          ...pnl,
          // When direction is unknown, **override** the computed PnL: qty still
          // offsets (the ledger must keep up with the snapshot), but "how much
          // this earned" has no basis, and `unknown` rows enter no stats
          ...(ambiguous
            ? {
                realizedPnlUsd: null,
                feeUsd: null,
                pnlBasis: 'unknown' as const,
                coin: undefined,
              }
            : {}),
        });
      }
    };

    /**
     * —— 1b) Absorb rows "reconciliation offset after this fill" (#769) ——
     * If reconciliation got ahead and offset the batches this fill was
     * closing, re-record that as this fill's write-offs instead of offsetting
     * again, seeding genesis or opening a new opposite batch. Definite opens
     * (hedge mode + reduceOnly=false) don't absorb: they don't close anything.
     */
    const inReach = (c: ReconciledClose) =>
      !args.lateFills ||
      !openedAfter(c.lotSource ?? 'hoko', c.lotOpenedAt, fill.ts);
    const reclaimForceClosed = (genesis: boolean) => {
      if (openingOnly || !reconciled.length) return;
      const r = reclaimReconciledCloses({
        fill,
        closing,
        mode: modeAmbiguous ? undefined : mode,
        remaining,
        // Filtered copy of the same objects: the absorption decrements them
        // in place, and later fills in the batch must see that
        candidates: reconciled.filter(
          (c) => (c.lotSource === 'genesis') === genesis && inReach(c),
        ),
        usdQuoted: args.usdQuoted,
        coinCurrency: args.coinCurrency,
        ambiguous,
      });
      if (r.closes.length) {
        for (const c of r.closes) addClose(closes, c);
        for (const c of r.touched) reclaimedIds.add(c.id);
        warnings.push(
          `late fill ${fill.id} reclaimed ${remaining - r.remaining} from reconcile close(s) ${r.touched.map((c) => c.id).join(',')} (reconcile ran before the fill was visible upstream)`,
        );
      }
      remaining = r.remaining;
    };

    /**
     * Force-closed rows go before open lots: reconcile ran after this fill and
     * has already moved the ledger by its quantity. Taking the lot's
     * still-open part first counts the fill twice — a partial take-profit of
     * 1 on a position of 2 closed the other 1 too, and the next reconcile
     * seeded that back as a lot of unknown cost, with the original
     * force-closed row still "unattributable".
     *
     * Rows on a genesis wait for the lots this batch opened: the genesis may
     * have stood in for such a lot whose open and close both arrived late.
     * Those two settle each other, at a known cost; taking the genesis row
     * would leave the lot open with nothing behind it.
     *
     * With no such rows (nearly every fill) this is plain FIFO
     */
    const rowMode = modeAmbiguous ? undefined : mode;
    reclaimForceClosed(false);
    if (
      remaining > tol &&
      reconciled.some(
        (c) =>
          c.lotSource === 'genesis' &&
          inReach(c) &&
          reclaimable(c, fill, closing, rowMode),
      )
    ) {
      offsetOpenLots((l) => l.isNew === true);
      if (remaining > tol) reclaimForceClosed(true);
    }
    if (remaining > tol) offsetOpenLots();
    if (remaining <= tol) continue;

    // —— 2) Remainder: open a new batch, or (reduce-only fill) seed a genesis
    // and write it off immediately ——
    if (fill.reduceOnly === true) {
      // Marked reduce-only but no batch to offset = the ledger missed the open
      // before it (beyond the backfill window, or the position existed before
      // the first projection). Opening a new opposite batch is **wrong** — it
      // would invent a position the user never had. Seed genesis and write it
      // off immediately, leaving the cost price empty truthfully.
      const genesisId = args.newId();
      lots.push({
        id: genesisId,
        side: closing,
        marginMode: mode,
        openedAt: fill.ts,
        openQty: remaining,
        remainingQty: 0,
        entryPrice: null,
        entryFee: 0,
        feeCurrency: null,
        source: 'genesis',
        isNew: true,
        orderId: null,
        templateId: null,
        openFillId: null,
        simulated: fill.simulated,
      });
      closes.push({
        lotId: genesisId,
        closeFillId: fill.id,
        closeOrderId: fill.orderId,
        qty: remaining,
        closePrice: fill.price,
        fee: prorate(fill.fee, remaining, fill.qty),
        feeCurrency: fill.feeCurrency,
        realizedPnlUsd: null,
        feeUsd: null,
        pnlBasis: 'unknown',
        closedAt: fill.ts,
        side: closing,
        simulated: fill.simulated,
      });
      warnings.push(
        `reduce-only fill ${fill.id} exceeded ledger by ${remaining}; seeded genesis lot ${genesisId} (cost basis unknown)`,
      );
      continue;
    }

    /**
     * —— 2a) A late open fill first absorbs same-side genesis ——
     *
     * Audit T1 (2026-09-02). The upstream "positions" and "fills" endpoints
     * become visible out of sync: OKX's `/trade/fills` lags
     * `/account/positions` by 0.4–1 s, so the sync round right after a fill
     * always sees "snapshot includes it, fills don't yet", and
     * reconciliation seeds a genesis from that. When the real fill arrives a
     * round late, **if a new batch were created as is**, the ledger becomes
     * "real + genesis = 2× snapshot", and reconciliation then force-closes
     * the difference by FIFO — but genesis's openedAt is the reconciliation
     * time, always later than the fill it stands for, so FIFO kills the real
     * batch every time and keeps the genesis. Result: for orders placed on
     * this very platform, the cost price is permanently rewritten as
     * "unknown origin".
     *
     * The absorption check must tell this **timing artifact** apart from
     * "the user really opened another one in the app", and it relies on
     * `genesis.openedAt >= fill.ts`:
     * - artifact: genesis seeded by reconciliation run **after this fill** →
     *   openedAt later than fill.ts;
     * - genuinely external position: external open first, then genesis
     *   seeded, and only later the user orders from this platform →
     *   genesis.openedAt earlier than fill.ts, **not absorbed**, the external
     *   position stays recorded as foreign.
     *
     * Only genesis **never written off** is absorbed
     * (`remainingQty ≈ openQty`): once it has been allocated to close rows,
     * shrinking openQty would break `openQty = remaining + Σcloses`.
     * Absorption **erases** rather than closes — that qty never existed and
     * must not produce any close row (doing so would invent a fake close
     * with pnl_basis=unknown).
     */
    if (remaining > tol) {
      let toAbsorb = remaining;
      const absorbable = lots
        .filter(
          (l) =>
            l.side === opening &&
            // Only same-mode genesis is absorbed: a genesis in another mode
            // stands for another position
            l.marginMode === mode &&
            l.source === 'genesis' &&
            l.remainingQty > 0 &&
            l.openedAt >= fill.ts &&
            l.remainingQty >= l.openQty - qtyTolerance(l.openQty),
        )
        .sort(fifoOrder);
      for (const g of absorbable) {
        if (toAbsorb <= tol) break;
        const take = Math.min(g.remainingQty, toAbsorb);
        if (!(take > 0)) continue;
        g.openQty = Math.max(0, g.openQty - take);
        g.remainingQty = Math.max(0, g.remainingQty - take);
        if (g.remainingQty <= qtyTolerance(fill.qty)) g.remainingQty = 0;
        touched.add(g.id);
        toAbsorb -= take;
        warnings.push(
          `opening fill ${fill.id} absorbed ${take} from genesis lot ${g.id} seeded at ${g.openedAt} (reconcile ran before the fill was visible upstream)`,
        );
      }
    }

    const id = args.newId();
    lots.push({
      id,
      side: opening,
      marginMode: mode,
      openedAt: fill.ts,
      openQty: remaining,
      remainingQty: remaining,
      entryPrice: fill.price,
      // Fee prorated to the opening part: in a reversal fill, the fee share
      // used for closing is already counted in the close rows above and must
      // not be counted again here. Sign kept as is
      entryFee: prorate(fill.fee, remaining, fill.qty),
      feeCurrency: fill.feeCurrency,
      source: fill.source,
      isNew: true,
      orderId: fill.orderId,
      templateId: fill.templateId ?? null,
      openFillId: fill.id,
      simulated: fill.simulated,
      ...(args.lateFills && (args.newestLotAt?.get(mode) ?? 0) > fill.ts
        ? { overtaken: true }
        : {}),
    });
  }

  return {
    lots: lots.filter((l) => l.isNew || touched.has(l.id)),
    closes,
    warnings,
    reclaimed: reconciled
      .filter((c) => reclaimedIds.has(c.id))
      .map((c) => ({ closeId: c.id, remainingQty: c.qty })),
  };
}

/**
 * Two-way reconciliation of the ledger against the position snapshot
 * (**pure function**, called once per `(symbol, side, marginMode)`).
 *
 * Runs only after fill consumption has caught up with the cursor: while the
 * backlog isn't fully consumed the ledger **should** lag the snapshot, and
 * reconciling then would create a pile of fake genesis batches soon to be
 * written off again.
 *
 * @param openLots    batches with remaining qty under this
 *   (symbol, side, marginMode) — the caller **has already filtered by mode**;
 *   no further filtering here, so passing the wrong bucket reconciles the
 *   wrong bucket
 * @param snapshotQty this (symbol, side, marginMode)'s qty in the position
 *   snapshot. Before #586 it was summed across modes (the ledger couldn't
 *   tell cross from isolated then); now mode is a projection key and each is
 *   matched on its own
 */
export function reconcileAgainstSnapshot(args: {
  openLots: ProjectionLot[];
  snapshotQty: number;
  /**
   * Timestamp of write-off/seeded rows (this reconciliation round's time)
   */
  at: number;
  newId: () => string;
  /** Locator string for troubleshooting (written into warnings) */
  label: string;
  side: 'long' | 'short';
  /** Which bucket the seeded genesis batch lands in */
  marginMode: MarginMode;
  simulated: boolean;
}): ProjectionResult {
  const lots: ProjectionLot[] = args.openLots.map((l) => ({ ...l }));
  const touched = new Set<string>();
  const closes: ProjectionClose[] = [];
  const warnings: string[] = [];
  const dropped: string[] = [];

  const ledgerQty = lots.reduce((n, l) => n + l.remainingQty, 0);
  const tol = qtyTolerance(Math.max(args.snapshotQty, ledgerQty));
  const diff = ledgerQty - args.snapshotQty;

  if (Math.abs(diff) <= tol) return { lots: [], closes: [], warnings: [] };

  if (diff > 0) {
    // Ledger > snapshot: an uncaptured close (beyond the 3-day backfill
    // window, or the exchange has no fill query capability). Force a FIFO
    // write-off of the difference with the close price left empty truthfully
    // — we know "it was closed", not "where"
    let remaining = diff;
    /**
     * Overtaken lots go first, and go without a trace in the review (see
     * ProjectionLot.overtaken). Their fill is a real trade, but what it did
     * to the position is already in the ledger: a close whose lot was written
     * off long since, or an open a genesis stood in for that has been partly
     * closed. Force-closing them would show the user a position that never
     * existed as "对账冲平 / 无法归因". Same choice as
     * reclaimWithRecoveredFills, which doesn't open a lot either.
     *
     * Whole, untouched lots only: with part of it closed by a fill, or part
     * of it in the snapshot, the lot is real
     */
    for (const lot of lots
      .filter(
        (l) =>
          l.overtaken &&
          l.remainingQty > 0 &&
          l.remainingQty >= l.openQty - qtyTolerance(l.openQty),
      )
      .sort(fifoOrder)) {
      if (lot.remainingQty > remaining + tol) continue;
      remaining -= lot.remainingQty;
      dropped.push(lot.id);
      warnings.push(
        `[reconcile] ${args.label} dropped lot ${lot.id} qty=${lot.remainingQty}: opened from a fill stored behind the cursor after later activity on the contract, and the snapshot doesn't show it`,
      );
      lot.remainingQty = 0;
    }
    const forced = remaining;
    /**
     * Write-off order: **genesis first, the rest FIFO** (audit T1).
     *
     * Force-close rows always have `close_price` null and `pnl_basis`
     * unknown — whichever batch is picked, this difference's PnL can't be
     * computed. That being so, write off the genesis that "never knew its
     * cost" first, and leave real batches with known cost for their own
     * late close fills to attribute. Picking by pure FIFO (genesis's
     * openedAt = reconciliation time, always latest) does exactly the
     * opposite: it kills the real batch every time and keeps the genesis,
     * and when the real fill arrives it can only seed another
     * open-and-immediately-closed genesis — one open and one close end up as
     * 3 unknown, 0 attributed.
     */
    const writeOffOrder = (a: ProjectionLot, b: ProjectionLot): number => {
      const ga = a.source === 'genesis' ? 0 : 1;
      const gb = b.source === 'genesis' ? 0 : 1;
      return ga - gb || fifoOrder(a, b);
    };
    for (const lot of lots
      .filter((l) => l.remainingQty > 0)
      .sort(writeOffOrder)) {
      if (remaining <= tol) break;
      const take = Math.min(lot.remainingQty, remaining);
      lot.remainingQty -= take;
      if (lot.remainingQty <= qtyTolerance(lot.openQty)) lot.remainingQty = 0;
      touched.add(lot.id);
      remaining -= take;
      closes.push({
        lotId: lot.id,
        closeFillId: null,
        // Force offset: neither a fill nor a settlement record (both ids
        // empty). It must be distinguishable from settlement write-offs —
        // those **know their PnL**, while this kind is "we know it closed, not
        // where"
        closeKind: 'reconcile',
        qty: take,
        closePrice: null,
        fee: 0,
        feeCurrency: null,
        realizedPnlUsd: null,
        feeUsd: null,
        pnlBasis: 'unknown',
        closedAt: args.at,
        side: lot.side,
        simulated: lot.simulated ?? args.simulated,
      });
    }
    if (forced > tol) {
      warnings.push(
        `[reconcile] ${args.label} ledger ${ledgerQty} > snapshot ${args.snapshotQty}; force-closed ${forced - remaining} as pnl_basis=unknown`,
      );
    }
  } else {
    // Ledger < snapshot: an uncaptured open (external fill beyond the window,
    // or the ledger just started). Seed a genesis batch with the cost price
    // empty — it never takes part in stats
    const shortfall = -diff;
    const id = args.newId();
    lots.push({
      id,
      side: args.side,
      marginMode: args.marginMode,
      openedAt: args.at,
      openQty: shortfall,
      remainingQty: shortfall,
      entryPrice: null,
      entryFee: 0,
      feeCurrency: null,
      source: 'genesis',
      isNew: true,
      orderId: null,
      templateId: null,
      openFillId: null,
      simulated: args.simulated,
    });
    warnings.push(
      `[reconcile] ${args.label} ledger ${ledgerQty} < snapshot ${args.snapshotQty}; seeded genesis lot ${id} qty=${shortfall} (cost basis unknown)`,
    );
  }

  return {
    lots: lots.filter((l) => l.isNew || touched.has(l.id)),
    closes,
    warnings,
    ...(dropped.length ? { droppedLotIds: dropped } : {}),
  };
}

// ---------- DB driver ----------

/**
 * Max fills consumed per projection batch (at most N batches per sync round,
 * see MAX_BATCHES)
 */
const FILL_BATCH_SIZE = 500;

/**
 * Max batches consumed per projectAccountLots: the first backfill may have
 * thousands of fills; don't swallow them all at once
 */
const MAX_BATCHES = 20;

/**
 * Cross-process mutual exclusion for concurrent projection of the same
 * account (TTL covers the worst-case round of consumption)
 */
export const LOT_LOCK_TTL_MS = 60_000;

/**
 * Mutex key for ledger writes: projection and backfill scripts must take the
 * same one, or they'd interleave rewrites of the same rows
 */
export function lotLockKey(accountId: string): string {
  return `lock:position-lots:${accountId}`;
}

export interface LotProjectionOutcome {
  /** Fills consumed this run */
  consumed: number;
  /** Batches created */
  lotsOpened: number;
  /** Close attribution rows added */
  closesRecorded: number;
  /** Entries rewritten by reconciliation (both directions combined) */
  reconciled: number;
  /**
   * Fills caught up (ready to reconcile); false = backlog remains,
   * reconciliation skipped this round
   */
  caughtUp: boolean;
  /**
   * Mutex not acquired (another instance is projecting the same account)
   */
  skipped?: boolean;
}

type AccountRow = typeof exchangeAccounts.$inferSelect;
type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function refOf(
  exchange: AccountRow['exchange'],
  marketType: MarketType,
  symbol: string,
): InstrumentRef {
  return { exchange, marketType, symbol };
}

function num(v: string | null): number {
  const n = Number(v ?? '');
  return Number.isFinite(n) ? n : 0;
}

/** DB row → batch for projection */
function toProjectionLot(row: typeof positionLots.$inferSelect): ProjectionLot {
  return {
    id: row.id,
    side: row.side,
    marginMode: row.marginMode,
    openedAt: row.openedAt.getTime(),
    openQty: num(row.openQty),
    remainingQty: num(row.remainingQty),
    entryPrice: row.entryPrice === null ? null : num(row.entryPrice),
    entryFee: num(row.entryFee),
    feeCurrency: row.feeCurrency,
    source: row.source,
    simulated: row.simulated,
  };
}

/**
 * The three coin-denominated raw PnL columns (#774): all present or all
 * absent; USD-quoted rows write null for all
 */
function coinColumns(coin: CoinPnl | undefined): {
  realizedPnlCcy: string | null;
  pnlCcy: string | null;
  pnlUsdRate: string | null;
} {
  return coin
    ? {
        realizedPnlCcy: dec(coin.pnl, 12),
        pnlCcy: coin.currency,
        pnlUsdRate: dec(coin.usdRate),
      }
    : { realizedPnlCcy: null, pnlCcy: null, pnlUsdRate: null };
}

/**
 * Decimal stringification: DB numeric columns take strings. Besides `toFixed`
 * it must also block scientific notation — `1e-9` put straight into numeric
 * is rejected by PG (decimal convention in schemas/common.ts).
 * Implemented via the shared formatDecimal (#399): previously `toFixed(12)`
 * printed a read-back fill price of 84471.13 as 84471.130000000005 into the
 * DB, which re-attach then passed down as the anchor.
 */
function dec(n: number, dp = 12): string {
  if (!Number.isFinite(n)) return '0';
  return formatDecimal(n, dp);
}

/**
 * Persist a set of projection results (**always inside the caller's
 * transaction**).
 *
 * `onConflictDoNothing` is the second idempotency line: on the normal path
 * the watermark already guarantees each fill is consumed once, but in edge
 * cases like crash-rerun + clock skew the unique constraint is the last line.
 */
async function applyProjection(
  tx: DbTx,
  ctx: {
    userId: string;
    accountId: string;
    exchange: AccountRow['exchange'];
    marketType: MarketType;
    symbol: string;
    simulated: boolean;
  },
  result: ProjectionResult,
): Promise<{ opened: number; closed: number }> {
  const newLots = result.lots.filter((l) => l.isNew);
  const newLotClosedAt = new Map<string, number>();
  for (const c of result.closes) {
    newLotClosedAt.set(
      c.lotId,
      Math.max(newLotClosedAt.get(c.lotId) ?? 0, c.closedAt),
    );
  }
  if (newLots.length) {
    await tx
      .insert(positionLots)
      .values(
        newLots.map((l) => ({
          id: l.id,
          userId: ctx.userId,
          exchangeAccountId: ctx.accountId,
          exchange: ctx.exchange,
          marketType: ctx.marketType,
          symbol: ctx.symbol,
          side: l.side,
          // The batch carries its own mode (#586): it's a projection key, no
          // longer copied from "the first row" of the snapshot
          marginMode: l.marginMode,
          simulated: l.simulated ?? ctx.simulated,
          source: l.source,
          openQty: dec(l.openQty, QTY_DP),
          remainingQty: dec(l.remainingQty, QTY_DP),
          entryPrice: l.entryPrice === null ? null : dec(l.entryPrice),
          entryFee: dec(l.entryFee),
          feeCurrency: l.feeCurrency,
          openFillId: l.openFillId ?? null,
          orderId: l.orderId ?? null,
          templateId: l.templateId ?? null,
          openedAt: new Date(l.openedAt),
          closedAt:
            l.remainingQty > 0
              ? null
              : new Date(newLotClosedAt.get(l.id) ?? l.openedAt),
        })),
      )
      .onConflictDoNothing();
  }

  // A fully closed batch gets closed_at = **the time of the last fill that
  // wrote it off**, not now(): when replaying a historical backlog, now()
  // would mark batches closed a month ago as closed today
  for (const lot of result.lots.filter((l) => !l.isNew)) {
    const at = newLotClosedAt.get(lot.id);
    // A genesis fully absorbed (open_qty shrunk to 0) isn't "a closed batch"
    // but a row that should never have existed: kept, it would become a ghost
    // batch with zero qty, zero close rows and closed_at=now, adding an empty
    // shell row when the review groups by batch. Delete it outright
    if (lot.source === 'genesis' && !(lot.openQty > 0)) {
      await tx.delete(positionLots).where(eq(positionLots.id, lot.id));
      continue;
    }
    await tx
      .update(positionLots)
      .set({
        // open_qty is also written back: on the normal write-off path it
        // doesn't change (writing back equals the original), only genesis
        // absorption (see 2a in projectFills) shrinks it along with the
        // remainder
        openQty: dec(lot.openQty, QTY_DP),
        remainingQty: dec(lot.remainingQty, QTY_DP),
        closedAt: lot.remainingQty > 0 ? null : new Date(at ?? Date.now()),
      })
      .where(eq(positionLots.id, lot.id));
  }

  if (result.closes.length) {
    await tx
      .insert(positionLotCloses)
      .values(
        result.closes.map((c) => ({
          lotId: c.lotId,
          userId: ctx.userId,
          exchangeAccountId: ctx.accountId,
          exchange: ctx.exchange,
          marketType: ctx.marketType,
          symbol: ctx.symbol,
          side: c.side,
          simulated: c.simulated,
          closeFillId: c.closeFillId,
          closeKind: c.closeKind ?? 'fill',
          settlementId: c.settlementId ?? null,
          closeOrderId: c.closeOrderId ?? null,
          qty: dec(c.qty, QTY_DP),
          closePrice: c.closePrice === null ? null : dec(c.closePrice),
          fee: dec(c.fee),
          feeCurrency: c.feeCurrency,
          realizedPnlUsd:
            c.realizedPnlUsd === null ? null : dec(c.realizedPnlUsd, 8),
          feeUsd: c.feeUsd === null ? null : dec(c.feeUsd, 8),
          ...coinColumns(c.coin),
          pnlBasis: c.pnlBasis,
          closedAt: new Date(c.closedAt),
          // Group key computed in place (#785): definition and reasoning in
          // close-group-key.ts
          closeGroupKey: closeGroupKeySql({
            closeOrderId: c.closeOrderId ?? null,
            exchangeAccountId: ctx.accountId,
            settlementId: c.settlementId ?? null,
            closeFillId: c.closeFillId,
            symbol: ctx.symbol,
            side: c.side,
            closedAtMs: c.closedAt,
          }),
        })),
      )
      .onConflictDoNothing();
  }

  // Reconcile rows absorbed by late fills (#769): the absorbed qty was
  // inserted above as fill write-offs; here the original row is shrunk, and
  // deleted outright at 0 — leaving a zero-qty reconcile row would add an
  // empty shell row to the review
  for (const r of result.reclaimed ?? []) {
    if (r.remainingQty <= qtyTolerance(0)) {
      await tx
        .delete(positionLotCloses)
        .where(
          and(
            eq(positionLotCloses.id, r.closeId),
            eq(positionLotCloses.closeKind, 'reconcile'),
          ),
        );
    } else {
      await tx
        .update(positionLotCloses)
        .set({ qty: dec(r.remainingQty, QTY_DP) })
        .where(
          and(
            eq(positionLotCloses.id, r.closeId),
            eq(positionLotCloses.closeKind, 'reconcile'),
          ),
        );
    }
  }

  if (result.droppedLotIds?.length) {
    const ids = result.droppedLotIds;
    // The mark replaces the lot's reference to the fill: without either,
    // consumeLateFills would open the same lot again next round
    await tx
      .update(fills)
      .set({ lotsSkippedAt: new Date() })
      .where(
        inArray(
          fills.id,
          tx
            .select({ id: positionLots.openFillId })
            .from(positionLots)
            .where(inArray(positionLots.id, ids)),
        ),
      );
    await tx.delete(positionLots).where(inArray(positionLots.id, ids));
  }

  for (const w of result.warnings) {
    // Audit log: both reconciliation directions silently rewrite the user's
    // cost basis and must leave a trace
    console.warn(
      `[audit] position-lots account=${ctx.accountId} symbol=${ctx.symbol} ${w}`,
    );
  }

  return { opened: newLots.length, closed: result.closes.length };
}

/** Batches with remaining qty under this (account, symbol) */
async function loadOpenLots(
  tx: DbTx,
  accountId: string,
  symbol: string,
): Promise<ProjectionLot[]> {
  const rows = await tx
    .select()
    .from(positionLots)
    .where(
      and(
        eq(positionLots.exchangeAccountId, accountId),
        eq(positionLots.symbol, symbol),
        gt(sql`${positionLots.remainingQty}::numeric`, 0),
      ),
    )
    .orderBy(asc(positionLots.openedAt), asc(positionLots.id));
  return rows.map(toProjectionLot);
}

/**
 * Reconciliation offset rows on this contract after `since` (candidates for
 * #769 absorption).
 *
 * `since` is the time of this batch's earliest fill on the contract: the
 * check is "offset later than fill", which can't hold for earlier offsets
 * against any fill in this batch, so they needn't be read.
 */
async function loadReconciledCloses(
  tx: DbTx,
  accountId: string,
  symbol: string,
  since: Date,
): Promise<ReconciledClose[]> {
  const rows = await tx
    .select({
      id: positionLotCloses.id,
      lotId: positionLotCloses.lotId,
      side: positionLotCloses.side,
      qty: positionLotCloses.qty,
      closedAt: positionLotCloses.closedAt,
      simulated: positionLotCloses.simulated,
      marginMode: positionLots.marginMode,
      lotOpenedAt: positionLots.openedAt,
      lotOpenQty: positionLots.openQty,
      lotEntryPrice: positionLots.entryPrice,
      lotEntryFee: positionLots.entryFee,
      lotFeeCurrency: positionLots.feeCurrency,
      lotSource: positionLots.source,
    })
    .from(positionLotCloses)
    .innerJoin(positionLots, eq(positionLots.id, positionLotCloses.lotId))
    .where(
      and(
        eq(positionLotCloses.exchangeAccountId, accountId),
        eq(positionLotCloses.symbol, symbol),
        eq(positionLotCloses.closeKind, 'reconcile'),
        gte(positionLotCloses.closedAt, since),
      ),
    );
  return rows.map(toReconciledClose);
}

function toReconciledClose(r: {
  id: string;
  lotId: string;
  side: 'long' | 'short';
  qty: string;
  closedAt: Date;
  simulated: boolean;
  marginMode: MarginMode;
  lotOpenedAt: Date;
  lotOpenQty: string;
  lotEntryPrice: string | null;
  lotEntryFee: string;
  lotFeeCurrency: string | null;
  lotSource?: ProjectionLot['source'];
}): ReconciledClose {
  return {
    id: r.id,
    lotId: r.lotId,
    side: r.side,
    marginMode: r.marginMode,
    qty: num(r.qty),
    closedAt: r.closedAt.getTime(),
    lotOpenedAt: r.lotOpenedAt.getTime(),
    lotOpenQty: num(r.lotOpenQty),
    lotEntryPrice: r.lotEntryPrice === null ? null : num(r.lotEntryPrice),
    lotEntryFee: num(r.lotEntryFee),
    lotFeeCurrency: r.lotFeeCurrency,
    simulated: r.simulated,
    ...(r.lotSource ? { lotSource: r.lotSource } : {}),
  };
}

/**
 * Set of margin modes appearing in the snapshot (for resolving fills with an
 * unknown mode, see resolveFillMarginMode)
 */
function snapshotMarginModes(
  snapshots: readonly { qty: number; marginMode: MarginMode }[],
): Set<MarginMode> {
  return new Set(snapshots.filter((s) => s.qty > 0).map((s) => s.marginMode));
}

/**
 * Whether this (account, contract) is treated as hedge mode this round
 * (audit R4-1 + #586).
 *
 * If the account row's position-mode column has a value it's authoritative
 * (the exchange's own value, written back by the claim path every round);
 * legacy accounts without it fall back to snapshot self-evidence. Only when
 * neither layer holds does the net rule apply.
 */
export function hedgedFor(
  accountPositionMode: 'one_way' | 'hedge' | null | undefined,
  snapshots: readonly {
    side: 'long' | 'short';
    qty: number;
    marginMode: MarginMode;
  }[],
): boolean {
  if (accountPositionMode === 'hedge') return true;
  if (accountPositionMode === 'one_way') return false;
  return isHedged(snapshots);
}

/** Fill columns the projection reads (one shape for both fill sources) */
const batchFillColumns = {
  id: fills.id,
  ts: fills.ts,
  side: fills.side,
  symbol: fills.symbol,
  marketType: fills.marketType,
  quantity: fills.quantity,
  price: fills.price,
  fee: fills.fee,
  feeCurrency: fills.feeCurrency,
  orderId: fills.orderId,
  source: fills.source,
  reduceOnly: fills.reduceOnly,
  marginMode: fills.marginMode,
  simulated: fills.simulated,
  indexPrice: fills.indexPrice,
};

type ProjectionFillRow = Pick<
  typeof fills.$inferSelect,
  keyof typeof batchFillColumns
>;

interface BatchOutcome {
  consumed: number;
  opened: number;
  closed: number;
  /**
   * Latest fill time consumed in this batch per `marketType:symbol` (exchange
   * timestamp)
   */
  latestFillTs: Map<string, number>;
  /** New lots marked `overtaken` (late fills only) */
  overtakenLotIds: string[];
}

const EMPTY_BATCH: BatchOutcome = {
  consumed: 0,
  opened: 0,
  closed: 0,
  latestFillTs: new Map(),
  overtakenLotIds: [],
};

/**
 * Consume a batch of fills and advance the watermark (**one transaction**).
 * `consumed` of 0 means caught up.
 */
async function consumeBatch(account: AccountRow): Promise<BatchOutcome> {
  return db.transaction(async (tx) => {
    const [fresh] = await tx
      .select({
        ts: exchangeAccounts.lotsCursorTs,
        fillId: exchangeAccounts.lotsCursorFillId,
        // Position mode also takes the in-transaction value: the caller's
        // account row was read at sync start, and the claim path may have just
        // written it in the same round
        positionMode: exchangeAccounts.perpPositionMode,
      })
      .from(exchangeAccounts)
      .where(eq(exchangeAccounts.id, account.id));
    const cursorTs = fresh?.ts ?? null;
    const cursorId = fresh?.fillId ?? null;
    const positionMode = fresh?.positionMode ?? account.perpPositionMode;

    /**
     * keyset: `(ts, id) > cursor`, expanded to
     * `ts > c OR (ts = c AND id > cid)`. The **ascending** version of the same
     * pattern as the panel pagination's keysetAfter; likewise no row
     * comparison (PG's row comparison evaluates to NULL as a whole on a NULL).
     *
     * **Uses drizzle operators rather than a raw sql template** (same rule,
     * see the keysetAfter comment): bound parameters in a raw template don't
     * get the column type mapping; a Date is passed raw to the driver and a
     * uuid column meets a text parameter, both blowing up at runtime without
     * showing PG's real cause.
     */
    const after =
      cursorTs && cursorId
        ? or(
            gt(fills.ts, cursorTs),
            and(eq(fills.ts, cursorTs), gt(fills.id, cursorId)),
          )
        : undefined;

    const batch = await tx
      .select(batchFillColumns)
      .from(fills)
      .where(
        and(eq(fills.exchangeAccountId, account.id), ...(after ? [after] : [])),
      )
      .orderBy(asc(fills.ts), asc(fills.id))
      .limit(FILL_BATCH_SIZE);

    if (batch.length === 0) return EMPTY_BATCH;
    const out = await projectBatch(tx, account, positionMode, batch, {
      lateFills: false,
    });

    const last = batch[batch.length - 1];
    if (last) {
      await tx
        .update(exchangeAccounts)
        .set({ lotsCursorTs: last.ts, lotsCursorFillId: last.id })
        .where(eq(exchangeAccounts.id, account.id));
    }
    return out;
  });
}

/**
 * How far back consumeLateFills looks. A fill lands behind the cursor when
 * it is stored after a later fill on the same account was already projected:
 * an exchange-side trigger (attached TP/SL, plan order) is only claimed from
 * order history on the next sync round, while an order placed through Hoko
 * meanwhile stores its fill at once and moves the account-wide cursor past it
 * (local paper OKX ETH-USDT-PERP 2026-12-18: SL filled 22:45:15, an option
 * fill at 22:45:17 moved the cursor, the SL was claimed at 22:45:54 and
 * reconcile force-closed the short 23 ms later — "对账冲平 / 无法归因").
 *
 * Seven days covers a sync round's lag and an api that was down for days.
 * Older unreferenced fills are left alone: dev ledgers carry some from before
 * the repairs, and re-projecting months of history belongs to the backfill
 * scripts (backfill-late-fill-reclaim.ts), not to every sync round
 */
const LATE_FILL_WINDOW_MS = 7 * 24 * 60 * 60_000;

/**
 * Project fills that landed **behind** the cursor (**one transaction**, the
 * cursor doesn't move): recent fills at or before it that no lot opened from
 * and no close row points at.
 *
 * Every projected fill leaves one of those two references (a lot's
 * `open_fill_id`, or a close row's `close_fill_id` — reduce-only genesis and
 * #769 reclaims included) or, when reconcile dropped its lot, the
 * `lots_skipped_at` mark; so "none of these and before the cursor" means
 * "never projected". Such a fill goes through the same projection as any
 * other, with `lateFills` set: a close first finds its lot if reconcile hasn't
 * run yet, or else reclaims the reconcile row that wrote that lot off (#769).
 *
 * Runs before the forward batches: these fills are older than anything after
 * the cursor, so projecting them first keeps per-contract FIFO order.
 */
async function consumeLateFills(account: AccountRow): Promise<BatchOutcome> {
  return db.transaction(async (tx) => {
    const [fresh] = await tx
      .select({
        ts: exchangeAccounts.lotsCursorTs,
        fillId: exchangeAccounts.lotsCursorFillId,
        positionMode: exchangeAccounts.perpPositionMode,
      })
      .from(exchangeAccounts)
      .where(eq(exchangeAccounts.id, account.id));
    // Projection never ran: the forward pass takes every fill
    if (!fresh?.ts || !fresh.fillId) return EMPTY_BATCH;

    const batch = await tx
      .select(batchFillColumns)
      .from(fills)
      .where(
        and(
          eq(fills.exchangeAccountId, account.id),
          gte(fills.ts, new Date(Date.now() - LATE_FILL_WINDOW_MS)),
          or(
            lt(fills.ts, fresh.ts),
            and(eq(fills.ts, fresh.ts), lte(fills.id, fresh.fillId)),
          ),
          // Already looked at, and left out of the ledger on purpose
          isNull(fills.lotsSkippedAt),
          // projectFills skips anything within its tolerance (qtyTolerance)
          // and would leave it unreferenced: such rows must not take a batch
          // slot round after round
          gt(fills.quantity, '0.00000001'),
          notExists(
            tx
              .select({ one: sql`1` })
              .from(positionLots)
              .where(eq(positionLots.openFillId, fills.id)),
          ),
          notExists(
            tx
              .select({ one: sql`1` })
              .from(positionLotCloses)
              .where(eq(positionLotCloses.closeFillId, fills.id)),
          ),
        ),
      )
      .orderBy(asc(fills.ts), asc(fills.id))
      .limit(FILL_BATCH_SIZE);

    if (batch.length === 0) return EMPTY_BATCH;
    console.warn(
      `[audit] position-lots account=${account.id} projecting ${batch.length} fill(s) stored behind the cursor (${fresh.ts.toISOString()}): ${batch.map((f) => `${f.symbol}@${f.ts.toISOString()}#${f.id}`).join(', ')}`,
    );
    return projectBatch(
      tx,
      account,
      fresh.positionMode ?? account.perpPositionMode,
      batch,
      { lateFills: true },
    );
  });
}

/**
 * Project one batch of fills (ascending by `(ts, id)`) into lots and close
 * rows, grouped by contract. Runs in the caller's transaction; the cursor is
 * the caller's business
 */
async function projectBatch(
  tx: DbTx,
  account: AccountRow,
  positionMode: AccountRow['perpPositionMode'],
  batch: ProjectionFillRow[],
  opts: { lateFills: boolean },
): Promise<BatchOutcome> {
  const latestFillTs = new Map<string, number>();
  for (const f of batch) {
    const key = `${f.marketType}:${f.symbol}`;
    latestFillTs.set(key, Math.max(latestFillTs.get(key) ?? 0, f.ts.getTime()));
  }

  // Strategy attribution: batches must freeze the opening order's
  // template_id (the sole basis for grouping the review by strategy)
  const orderIds = [
    ...new Set(batch.map((f) => f.orderId).filter((v): v is string => !!v)),
  ];
  const templateByOrder = new Map<string, string | null>(
    orderIds.length
      ? (
          await tx
            .select({
              id: schema.orders.id,
              templateId: schema.orders.templateId,
            })
            .from(schema.orders)
            .where(inArray(schema.orders.id, orderIds))
        ).map((o) => [o.id, o.templateId])
      : [],
  );

  let opened = 0;
  let closed = 0;
  const overtakenLotIds: string[] = [];
  // Project grouped by symbol: FIFO only holds within the same contract
  const bySymbol = new Map<string, typeof batch>();
  for (const f of batch) {
    const list = bySymbol.get(f.symbol) ?? [];
    list.push(f);
    bySymbol.set(f.symbol, list);
  }

  for (const [symbol, group] of bySymbol) {
    const first = group[0];
    if (!first) continue;
    const marketType = first.marketType;
    const openLots = await loadOpenLots(tx, account.id, symbol);
    const snapshots = await loadSnapshots(tx, account.id, marketType, symbol);
    const usdQuoted = isUsdQuoted(refOf(account.exchange, marketType, symbol));
    const reconciledCloses = await loadReconciledCloses(
      tx,
      account.id,
      symbol,
      first.ts,
    );
    const result = projectFills({
      openLots,
      batch: group.map((f) => ({
        id: f.id,
        ts: f.ts.getTime(),
        side: f.side,
        qty: num(f.quantity),
        price: num(f.price),
        fee: num(f.fee),
        feeCurrency: f.feeCurrency,
        orderId: f.orderId,
        templateId: f.orderId ? (templateByOrder.get(f.orderId) ?? null) : null,
        source: f.source,
        reduceOnly: f.reduceOnly,
        marginMode: f.marginMode,
        simulated: f.simulated,
        indexPrice: f.indexPrice === null ? null : num(f.indexPrice),
      })),
      usdQuoted,
      coinCurrency: coinPremiumCurrency(marketType, symbol, usdQuoted),
      newId: () => crypto.randomUUID(),
      // Audit R4-1 + #586: the account position-mode column takes priority;
      // legacy accounts fall back to "both long and short have qty in the
      // same mode"
      hedged: hedgedFor(marketType === 'perp' ? positionMode : null, snapshots),
      snapshotMarginModes: snapshotMarginModes(snapshots),
      reconciledCloses,
      ...(opts.lateFills
        ? {
            lateFills: true,
            newestLotAt: await newestLotAtByMode(tx, account.id, symbol),
          }
        : {}),
    });
    for (const l of result.lots) if (l.overtaken) overtakenLotIds.push(l.id);
    const applied = await applyProjection(
      tx,
      {
        userId: account.userId,
        accountId: account.id,
        exchange: account.exchange,
        marketType,
        symbol,
        simulated: account.simulated,
      },
      result,
    );
    opened += applied.opened;
    closed += applied.closed;
  }

  return {
    consumed: batch.length,
    opened,
    closed,
    latestFillTs,
    overtakenLotIds,
  };
}

/**
 * When the newest lot on this contract was opened, per margin mode. A genesis
 * nothing has been written off from doesn't count: it was seeded in place of
 * an open that hadn't arrived, which is most likely the very fill being
 * projected (step 2a absorbs it), not later activity
 */
async function newestLotAtByMode(
  tx: DbTx,
  accountId: string,
  symbol: string,
): Promise<Map<MarginMode, number>> {
  const rows = await tx
    .select({
      mode: positionLots.marginMode,
      at: max(positionLots.openedAt),
    })
    .from(positionLots)
    .where(
      and(
        eq(positionLots.exchangeAccountId, accountId),
        eq(positionLots.symbol, symbol),
        or(
          ne(positionLots.source, 'genesis'),
          sql`${positionLots.remainingQty}::numeric < ${positionLots.openQty}::numeric`,
        ),
      ),
    )
    .groupBy(positionLots.marginMode);
  return new Map(rows.map((r) => [r.mode, r.at?.getTime() ?? 0]));
}

/**
 * Snapshot self-evidence of hedge mode (audit R4-1): long and short
 * **both** have qty on the same contract **in the same margin mode**.
 *
 * Under the net model this is impossible — the two sides of one mode would
 * offset into one net position, so if it holds the account is running in
 * hedge mode (OKX `long_short_mode`). **It must be restricted to the same
 * mode** (#586): under OKX net mode a cross long and an isolated short can
 * coexist (measured on demo trading); those are two independent positions,
 * not a hedge, and a cross-mode check would misreport it as hedged — giving
 * the right answer in steady state by chance (Hoko orders with
 * reduceOnly=false take the open case), but that's coincidence, not a
 * criterion, and external fills would all be marked unknown because of it.
 *
 * This is the **second layer**: when the account row's `perp_position_mode`
 * has a value it's authoritative (see hedgedFor); this function only serves
 * legacy accounts where that column was never written.
 *
 * Missing it is safe: when only one side has qty, no opposite batch exists,
 * FIFO's "offset the opposite first" can't happen, and the net and hedge
 * rules give the same answer.
 *
 * Input is snapshot rows **already filtered by symbol** (consumeBatch calls
 * it per contract).
 */
export function isHedged(
  snapshots: readonly {
    side: 'long' | 'short';
    qty: number;
    marginMode: MarginMode;
  }[],
): boolean {
  const tol = 1e-12;
  return MARGIN_MODE_ORDER.some(
    (mode) =>
      snapshots.some(
        (s) => s.marginMode === mode && s.side === 'long' && s.qty > tol,
      ) &&
      snapshots.some(
        (s) => s.marginMode === mode && s.side === 'short' && s.qty > tol,
      ),
  );
}

/**
 * This account's position snapshot rows for one contract (perp/option tables
 * have the same shape; routed by product type)
 */
/**
 * Whether each market's mirror snapshot has been written since it was last
 * dropped (see reconcileAccount). Read inside the reconcile transaction, not
 * from the caller's account row: that row was loaded before this round's sync
 * and can predate both the drop and the rebuild.
 */
async function snapshotsRebuilt(
  tx: DbTx,
  accountId: string,
): Promise<Record<'perp' | 'option', boolean>> {
  const [row] = await tx
    .select({
      perpsSyncedAt: exchangeAccounts.perpsSyncedAt,
      perpsPositionsSyncedAt: exchangeAccounts.perpsPositionsSyncedAt,
      optionsSyncedAt: exchangeAccounts.optionsSyncedAt,
    })
    .from(exchangeAccounts)
    .where(eq(exchangeAccounts.id, accountId));
  return {
    perp: Boolean(row?.perpsPositionsSyncedAt ?? row?.perpsSyncedAt),
    option: Boolean(row?.optionsSyncedAt),
  };
}

async function loadSnapshots(
  tx: DbTx,
  accountId: string,
  marketType: MarketType,
  symbol?: string,
): Promise<
  {
    symbol: string;
    side: 'long' | 'short';
    qty: number;
    /**
     * Perps take the snapshot row's column (NOT NULL, default cross); options
     * are always cross
     */
    marginMode: MarginMode;
  }[]
> {
  if (marketType === 'perp') {
    const rows = await tx
      .select()
      .from(perpPositions)
      .where(
        and(
          eq(perpPositions.exchangeAccountId, accountId),
          ...(symbol ? [eq(perpPositions.symbol, symbol)] : []),
        ),
      );
    return rows.map((r) => ({
      symbol: r.symbol,
      side: r.side,
      qty: Number((r.data as Position).quantity) || 0,
      marginMode: r.marginMode,
    }));
  }
  if (marketType === 'option') {
    const rows = await tx
      .select()
      .from(optionPositions)
      .where(
        and(
          eq(optionPositions.exchangeAccountId, accountId),
          ...(symbol ? [eq(optionPositions.symbol, symbol)] : []),
        ),
      );
    return rows.map((r) => ({
      symbol: r.symbol,
      side: r.side,
      qty: Number((r.data as Position).quantity) || 0,
      marginMode: 'cross' as const,
    }));
  }
  // Spot has no position snapshot table and no lot semantics
  return [];
}

/**
 * Grace window for "in-flight fills": the local order row already knows how
 * much filled, while `fills` doesn't yet.
 *
 * Audit T1 (2026-09-02). Reconciliation treats "the position snapshot read
 * at T0" and "fills fetched at T1" as two accounts of the same instant, but
 * the two endpoints' visibility isn't in sync — both directions go wrong:
 * - fills lag the snapshot (OKX measured 0.4–1 s) → ledger < snapshot →
 *   fake genesis seeded;
 * - the snapshot lags fills (Bitget has had cases) → ledger > snapshot →
 *   real batches force-closed.
 *
 * Neither is "the books really don't match", but rather **this round
 * shouldn't reconcile**. The check isn't a wall-clock grace ("skip if
 * anything happened in the last N seconds" would let real drift through
 * too), but asks the local order rows directly: `filled_quantity` minus
 * fill qty already stored; if some qty hasn't landed, this round's two
 * accounts aren't at the same moment, so skip that contract with just a
 * warn and reconcile next round once fills are complete.
 *
 * Only orders updated within the last `INFLIGHT_GRACE_MS` are considered: if
 * upstream **never** returns some fill (certain plan-order child orders),
 * the residual would hang forever, and it shouldn't block reconciliation
 * permanently — once the order row is final its updated_at stops advancing,
 * and reconciliation resumes automatically after the window.
 */
const INFLIGHT_GRACE_MS = 30_000;

/**
 * Fill qty on a single contract right now that "the local order row knows
 * but fills doesn't have yet" (for the re-attach gate). Same check as
 * `unsettledFillQtyBySymbol`, just outside the reconciliation transaction.
 */
export async function unsettledFillQty(
  accountId: string,
  marketType: MarketType,
  symbol: string,
): Promise<number> {
  const map = await unsettledFillQtyBySymbol(db, accountId);
  return map.get(`${marketType}:${symbol}`) ?? 0;
}

async function unsettledFillQtyBySymbol(
  tx: DbTx | typeof db,
  accountId: string,
): Promise<Map<string, number>> {
  const cutoff = new Date(Date.now() - INFLIGHT_GRACE_MS);
  const recent = await tx
    .select({
      id: orders.id,
      symbol: orders.symbol,
      marketType: orders.marketType,
      filledQuantity: orders.filledQuantity,
    })
    .from(orders)
    .where(
      and(
        eq(orders.exchangeAccountId, accountId),
        gt(orders.updatedAt, cutoff),
        gt(sql`${orders.filledQuantity}::numeric`, 0),
      ),
    );
  const residuals = new Map<string, number>();
  if (!recent.length) return residuals;

  const captured = new Map<string, number>();
  const fillRows = await tx
    .select({ orderId: fills.orderId, quantity: fills.quantity })
    .from(fills)
    .where(
      and(
        eq(fills.exchangeAccountId, accountId),
        inArray(
          fills.orderId,
          recent.map((o) => o.id),
        ),
      ),
    );
  for (const f of fillRows) {
    if (!f.orderId) continue;
    captured.set(
      f.orderId,
      (captured.get(f.orderId) ?? 0) + (Number(f.quantity) || 0),
    );
  }

  for (const o of recent) {
    const filled = Number(o.filledQuantity) || 0;
    // Clamp per order to ≥0: when the order row is staler than fills the
    // residual is negative, and summing would cancel out other orders'
    // in-flight qty
    const residual = Math.max(0, filled - (captured.get(o.id) ?? 0));
    if (residual <= qtyTolerance(filled)) continue;
    const key = `${o.marketType}:${o.symbol}`;
    residuals.set(key, (residuals.get(key) ?? 0) + residual);
  }
  return residuals;
}

/**
 * Reconcile against the position snapshot (**one transaction**). Called only
 * once fills have caught up.
 *
 * The comparison dimension is `(symbol, side, marginMode)` (#586): margin
 * mode is a projection key, and the cross and isolated positions are each
 * reconciled on their own. It used to sum across modes because the ledger
 * couldn't tell them apart then.
 */
async function reconcileAccount(
  account: AccountRow,
  /**
   * `marketType:symbol` keys with fills this round's snapshot read **didn't
   * have time to include**; skipped
   */
  staleSnapshotKeys: ReadonlySet<string> = new Set(),
  /** Lots this round opened from overtaken late fills */
  overtakenLotIds: ReadonlySet<string> = new Set(),
): Promise<number> {
  return db.transaction(async (tx) => {
    let changed = 0;
    const unsettled = await unsettledFillQtyBySymbol(tx, account.id);
    const rebuilt = await snapshotsRebuilt(tx, account.id);
    for (const marketType of ['perp', 'option'] as const) {
      const lotRows = await tx
        .select()
        .from(positionLots)
        .where(
          and(
            eq(positionLots.exchangeAccountId, account.id),
            eq(positionLots.marketType, marketType),
            gt(sql`${positionLots.remainingQty}::numeric`, 0),
          ),
        );
      /**
       * **No snapshot written since the mirrors were dropped = no snapshot**,
       * not "flat" (production 2026-10-18, OKX BTC-27NOV26-84000-C): unbind
       * and account switch delete the mirror snapshots but keep the ledger;
       * after the rebind, perp sync ran this reconcile (it covers both
       * markets) 1s before option sync rebuilt `option_positions`, read the
       * empty table as 0, force-closed the held 0.01 as unknown, and option
       * sync then seeded it back as a genesis lot — one live position turned
       * into "对账冲平 / 无法归因" now and a cost-unknown lot later.
       * `dropAccountMirrors` nulls the synced-at columns, so null here means
       * "this market's snapshot hasn't been rebuilt yet"; its own sync
       * reconciles once it has. Warn only when there are open lots it held
       * back from: accounts that never sync a market (Bitget has no option
       * sync) are null forever, and a warn per round lands in PostHog.
       */
      if (!rebuilt[marketType]) {
        if (lotRows.length > 0) {
          console.warn(
            `[audit] position-lots account=${account.id} [reconcile] skipped ${marketType}: snapshot not rebuilt since mirrors were dropped`,
          );
        }
        continue;
      }
      const snapshots = await loadSnapshots(tx, account.id, marketType);

      // The union of (symbol, side) from both sides: scanning only one side
      // would miss "in the snapshot but not the ledger" or "in the ledger but
      // not the snapshot" — exactly the two things reconciliation fixes
      const keys = new Map<
        string,
        { symbol: string; side: 'long' | 'short'; marginMode: MarginMode }
      >();
      for (const s of snapshots) {
        keys.set(`${s.symbol}:${s.side}:${s.marginMode}`, {
          symbol: s.symbol,
          side: s.side,
          marginMode: s.marginMode,
        });
      }
      for (const l of lotRows) {
        keys.set(`${l.symbol}:${l.side}:${l.marginMode}`, {
          symbol: l.symbol,
          side: l.side,
          marginMode: l.marginMode,
        });
      }

      for (const { symbol, side, marginMode } of keys.values()) {
        if (staleSnapshotKeys.has(`${marketType}:${symbol}`)) {
          // The reverse timing artifact (audit T1 re-review): a fill consumed
          // this round happened after the position snapshot was read (or right
          // at read time, not yet reflected by the snapshot endpoint); here
          // ledger > snapshot isn't an imbalance, and forcing it would
          // force-close **real batches** as unknown, then seed a genesis once
          // the next snapshot catches up — while that fill is already consumed
          // and can't be absorbed
          console.warn(
            `[audit] position-lots account=${account.id} symbol=${symbol} [reconcile] skipped ${marketType}/${symbol}/${side}: fill consumed this round postdates the position snapshot`,
          );
          continue;
        }
        /**
         * **Expiry settlement grace** (this change): option expiry produces
         * no fills and the position snapshot is empty the next round, while
         * settlement records are backfilled only once an hour per account.
         * "Ledger > snapshot" at this moment isn't an imbalance; the
         * settlement records just haven't arrived — forcing it would offset an
         * expiry settlement with **clear PnL** as `pnl_basis=unknown`, and the
         * review page would say "unattributable" from then on.
         *
         * Skip within the grace; only after the grace with still no settlement
         * record (exchange not wired up, or the record really missing) force
         * the offset per the original logic. The check uses the expiry date in
         * the symbol (08:00 UTC on both exchanges; the same parser as the
         * frontend's near-expiry hint).
         */
        if (marketType === 'option') {
          if (withinSettlementGrace(symbol, Date.now())) {
            const settledRow = await tx
              .select({ id: optionSettlements.id })
              .from(optionSettlements)
              .where(
                and(
                  eq(optionSettlements.exchangeAccountId, account.id),
                  eq(optionSettlements.symbol, symbol),
                ),
              )
              .limit(1);
            if (settledRow.length === 0) {
              console.warn(
                `[audit] position-lots account=${account.id} symbol=${symbol} [reconcile] holding ${marketType}/${symbol}/${side}: expired, awaiting settlement record`,
              );
              continue;
            }
          }
        }
        const inFlight = unsettled.get(`${marketType}:${symbol}`) ?? 0;
        if (inFlight > 0) {
          // Fills the local order rows know about haven't all landed in fills:
          // this round's snapshot and fills aren't at the same moment and no
          // difference can be explained, so skip (not an imbalance — just
          // shouldn't reconcile)
          console.warn(
            `[audit] position-lots account=${account.id} symbol=${symbol} [reconcile] skipped ${marketType}/${symbol}/${side}: ${inFlight} filled qty not yet captured in fills`,
          );
          continue;
        }
        const snapshotQty = snapshots
          .filter(
            (s) =>
              s.symbol === symbol &&
              s.side === side &&
              s.marginMode === marginMode,
          )
          .reduce((n, s) => n + s.qty, 0);
        const openLots = lotRows
          .filter(
            (l) =>
              l.symbol === symbol &&
              l.side === side &&
              l.marginMode === marginMode,
          )
          .map((l) => ({
            ...toProjectionLot(l),
            overtaken: overtakenLotIds.has(l.id),
          }));
        const result = reconcileAgainstSnapshot({
          openLots,
          snapshotQty,
          at: Date.now(),
          newId: () => crypto.randomUUID(),
          label: `${marketType}/${symbol}/${side}/${marginMode}`,
          side,
          marginMode,
          simulated: account.simulated,
        });
        const dropped = result.droppedLotIds?.length ?? 0;
        if (!result.lots.length && !result.closes.length && !dropped) continue;
        changed += result.lots.length + result.closes.length + dropped;
        await applyProjection(
          tx,
          {
            userId: account.userId,
            accountId: account.id,
            exchange: account.exchange,
            marketType,
            symbol,
            simulated: account.simulated,
          },
          result,
        );
      }
    }
    return changed;
  });
}

/**
 * Write-off grace for expiry delivery/exercise: within this long after a
 * contract expires, its batches are **not** force-offset as
 * `pnl_basis=unknown` for "ledger > snapshot".
 *
 * Why it's needed: at expiry the exchange cancels all resting orders and
 * delivers at the settlement price, **producing no fills at all** — the
 * position snapshot is empty the next round, while `option_settlements` is
 * backfilled **once an hour per account**. Without a grace, reconciliation
 * always gets there first and offsets these positions as "unattributable",
 * and by the time settlement records arrive there's no batch left to write
 * off (the upgrade below is a safety net, but it rewrites existing rows;
 * avoid it when possible).
 *
 * 26 hours: covers the worst-case stack of "settlement 08:00 UTC + exchange
 * bill delay + one-hour throttle + the account not scanned that round",
 * while short enough that a batch that **really has no settlement record**
 * (e.g. the exchange doesn't implement getOptionSettlements) doesn't hang
 * indefinitely.
 */
const SETTLEMENT_GRACE_MS = 26 * 60 * 60_000;

/**
 * Max settlement records projected per round (a compensating action; it
 * shouldn't turn a sync round into a batch job)
 */
const SETTLEMENT_BATCH = 100;

/**
 * Whether this option contract is **within the settlement grace** right now
 * (pure function, exported for unit tests).
 *
 * The window is bounded **on both sides**: `[expiry, expiry + grace)`.
 * Bounding only the right side sweeps in not-yet-expired contracts too —
 * effectively disabling reconciliation for every live option, showing up as
 * one warn log plus a `continue`, **with no error at all**. The 2026-09-12
 * OKX demo smoke test printed exactly that: `BTC-25SEP26-…` had 13 days left
 * to expiry, yet was skipped as "expired, awaiting settlement records".
 *
 * Expiry not parseable (non-standard symbol) → false: if unknown, no grace;
 * reconcile as before.
 */
export function withinSettlementGrace(symbol: string, now: number): boolean {
  const expiry = parseOptionExpiryTs(symbol);
  if (expiry === undefined) return false;
  return now >= expiry && now < expiry + SETTLEMENT_GRACE_MS;
}

/**
 * Expiry settlement → batch write-off (**one transaction**).
 *
 * ## The hole it fills
 * At option expiry the three local flows only "close out": resting orders
 * become canceled, conditional orders become expired, and after the position
 * snapshot is rebuilt that row simply disappears. So the ledger finds
 * "ledger > snapshot" and force-offsets these positions via `reconcile` with
 * `pnl_basis` always `unknown` — the review page counts an expiry settlement
 * with **clear PnL** as "unattributable", and it's missing from the
 * denominators of cumulative PnL and win rate.
 *
 * Yet that PnL exists: `option_settlements` holds the exchange's raw booked
 * value. This lands it on the batches.
 *
 * ## Two paths
 * 1. **Batch still open** (within the grace, reconciliation hasn't acted) →
 *    normal FIFO write-off, `close_kind='settlement'`;
 * 2. **Batch already force-offset as unknown** (grace passed, or historical
 *    data from before this column shipped) → **upgrade** those `reconcile`
 *    write-off rows in place: fill in settlement_id, settlement price and
 *    PnL, raising `pnl_basis` to attributed. Rewriting existing rows isn't
 *    pretty, but the alternative is the user staring at an "unattributable"
 *    forever — when we know exactly how much it made.
 *
 * Idempotent via `UNIQUE(lot_id, settlement_id)`: each record writes off a
 * given batch only once.
 *
 * ## Records that can't land
 * "Pending" is judged by `option_settlements.lot_status is null`, **not** by
 * "no write-off row points to it": the latter would re-fetch records that
 * can't land (historical data predating the ledger, direction missing with
 * qty on both sides, batches offset before settlement) every round, each
 * opening a transaction, and once a batch fills up (100 taken by settled_at
 * ascending) newer records would be squeezed out forever — their batches
 * would pass the grace for nothing and be offset as unknown by
 * reconciliation, exactly what this function exists to prevent.
 *
 * Unlandable records are marked skipped only **after the settlement grace**
 * and **once the fill backlog is consumed**: within the grace the batches
 * may not exist yet (fills still on the way), and on the first backfill
 * records from dozens of days ago are seen before their fills; marking
 * skipped then would permanently drop a definite PnL.
 */
export async function applySettlementCloses(
  account: AccountRow,
  opts: {
    /**
     * Whether the fill backlog is consumed (projectAccountLots' caughtUp).
     * While not, unlandable records are **not marked skipped**: their batches
     * may be in the fills not yet consumed.
     */
    caughtUp?: boolean;
    now?: number;
  } = {},
): Promise<number> {
  const now = opts.now ?? Date.now();
  const pending = await db
    .select({ s: optionSettlements })
    .from(optionSettlements)
    .leftJoin(
      positionLotCloses,
      eq(positionLotCloses.settlementId, optionSettlements.id),
    )
    .where(
      and(
        eq(optionSettlements.exchangeAccountId, account.id),
        isNull(optionSettlements.lotStatus),
        isNull(positionLotCloses.id),
      ),
    )
    .orderBy(asc(optionSettlements.settledAt))
    .limit(SETTLEMENT_BATCH);
  if (pending.length === 0) return 0;

  let applied = 0;
  for (const { s } of pending) {
    const outcome = await db.transaction(async (tx) => {
      const mark = async (lotStatus: 'applied' | 'skipped') => {
        await tx
          .update(optionSettlements)
          .set({ lotStatus })
          .where(eq(optionSettlements.id, s.id));
      };
      const openLots = (await loadOpenLots(tx, account.id, s.symbol)).filter(
        (l) => !s.side || l.side === s.side,
      );
      const pnl = Number(s.pnl);
      /**
       * PnL to USD (#774): USD-margined used directly; coin-margined (pnl
       * booked in BTC/ETH) converted at the index price at settlement, with
       * the raw value and rate persisted together. Without either, leave it
       * unknown — never estimate.
       */
      const usdRate = Number(s.indexPrice);
      const coinSettle: CoinPnl | undefined =
        !isUsdCurrency(s.pnlCurrency) &&
        Number.isFinite(pnl) &&
        s.pnlCurrency &&
        usdRate > 0
          ? { pnl, currency: s.pnlCurrency, usdRate }
          : undefined;
      const pnlUsdValue = isUsdCurrency(s.pnlCurrency)
        ? pnl
        : coinSettle
          ? pnl * usdRate
          : Number.NaN;
      const usable = Number.isFinite(pnlUsdValue);
      /**
       * When direction is missing (the exchange record didn't give it),
       * **only act when exactly one side has batches**: with qty on both
       * sides (hedge mode) there's no telling which side this settlement
       * belongs to; better leave it for reconciliation to handle as unknown
       * than book a profit on the wrong side.
       */
      const sides = new Set(openLots.map((l) => l.side));
      const ambiguous = !s.side && sides.size > 1;
      const side = ambiguous ? undefined : (s.side ?? openLots[0]?.side);
      const ledgerQty = openLots.reduce((n, l) => n + l.remainingQty, 0);
      /**
       * Settlement qty: use the record's if given, otherwise **the full
       * remainder** of this side in the ledger — expiry settles in full;
       * there's no partial settlement.
       */
      const settledQty =
        Number(s.quantity) > 0 ? Number(s.quantity) : ledgerQty;

      if (side && ledgerQty > 0) {
        const result = closeLotsForSettlement({
          openLots,
          qty: Math.min(settledQty, ledgerQty),
          settlementId: s.id,
          settlementPrice:
            s.settlementPrice === null ? null : Number(s.settlementPrice),
          pnlUsd: usable ? pnlUsdValue : null,
          ...(coinSettle ? { coin: coinSettle } : {}),
          at: s.settledAt.getTime(),
          side,
          simulated: s.simulated,
        });
        if (result.closes.length) {
          await applyProjection(
            tx,
            {
              userId: account.userId,
              accountId: account.id,
              exchange: account.exchange,
              marketType: 'option',
              symbol: s.symbol,
              simulated: s.simulated,
            },
            result,
          );
          await mark('applied');
          return 'applied' as const;
        }
      }

      /**
       * Batches already force-offset by reconciliation (grace expired, or
       * historical data) → upgrade those unknown rows. Only `reconcile`
       * write-offs that happened **after this settlement** count: earlier
       * write-offs are unrelated to this settlement (imbalance from other
       * causes).
       *
       * Read then update, with PnL **prorated by qty** across rows (same as
       * closeLotsForSettlement): one expiring contract often spans several
       * batches, each offset by reconciliation into its own reconcile row;
       * writing the whole PnL to every row would multiply the review's
       * cumulative PnL and win/loss counts by the number of batches.
       */
      const candidates = await tx
        .select({
          id: positionLotCloses.id,
          qty: positionLotCloses.qty,
          side: positionLotCloses.side,
        })
        .from(positionLotCloses)
        .where(
          and(
            eq(positionLotCloses.exchangeAccountId, account.id),
            eq(positionLotCloses.symbol, s.symbol),
            ...(s.side ? [eq(positionLotCloses.side, s.side)] : []),
            eq(positionLotCloses.closeKind, 'reconcile'),
            isNull(positionLotCloses.settlementId),
            gte(positionLotCloses.closedAt, s.settledAt),
          ),
        );
      // When direction is missing, likewise only upgrade when exactly one side
      // has write-off rows (same check as above)
      const candidateSides = new Set(candidates.map((c) => c.side));
      const upgradable =
        candidates.length > 0 && (Boolean(s.side) || candidateSides.size === 1);
      if (upgradable) {
        const total = candidates.reduce((n, c) => n + Number(c.qty), 0);
        for (const c of candidates) {
          await tx
            .update(positionLotCloses)
            .set({
              closeKind: 'settlement',
              settlementId: s.id,
              // The key moves from the reconcile tier ('r:') to the settlement
              // tier ('s:') with the new evidence; see closeGroupKeyRefreshSql
              closeGroupKey: closeGroupKeyRefreshSql({ settlementId: s.id }),
              ...(s.settlementPrice !== null
                ? { closePrice: s.settlementPrice }
                : {}),
              ...(usable
                ? {
                    realizedPnlUsd: dec(
                      prorate(pnlUsdValue, Number(c.qty), total),
                      8,
                    ),
                    feeUsd: '0',
                    pnlBasis: 'attributed' as const,
                    ...coinColumns(
                      coinSettle && {
                        ...coinSettle,
                        pnl: prorate(coinSettle.pnl, Number(c.qty), total),
                      },
                    ),
                  }
                : {}),
            })
            .where(eq(positionLotCloses.id, c.id));
        }
        console.warn(
          `[audit] position-lots account=${account.id} symbol=${s.symbol} [settlement] upgraded ${candidates.length} reconcile close(s) to attributed (record=${s.exchangeRecordId})`,
        );
        await mark('applied');
        return 'applied' as const;
      }

      const pastGrace = s.settledAt.getTime() + SETTLEMENT_GRACE_MS <= now;
      if (opts.caughtUp && pastGrace) {
        console.warn(
          `[audit] position-lots account=${account.id} symbol=${s.symbol} [settlement] no lots to settle after grace, marked skipped (record=${s.exchangeRecordId}${ambiguous || candidateSides.size > 1 ? ', ambiguous side' : ''})`,
        );
        await mark('skipped');
        return 'skipped' as const;
      }
      if (ambiguous) {
        console.warn(
          `[audit] position-lots account=${account.id} symbol=${s.symbol} [settlement] ambiguous side, deferred record=${s.exchangeRecordId}`,
        );
      }
      return 'deferred' as const;
    });
    if (outcome === 'applied') applied += 1;
  }
  return applied;
}

/**
 * The **pure function** for settlement write-offs (exported for unit tests):
 * offset `qty` by FIFO, with PnL **prorated by qty** across batches.
 *
 * Why prorate instead of hanging the whole PnL on the first batch: one
 * expiring contract may consist of several batches opened at different
 * times, and the review lists per batch — hanging it all on one makes two
 * batches expiring the same day one huge win and one zero, when they're
 * really the same settlement.
 *
 * Fees are always 0: expiry settlement charges no matching fee, and `pnl` in
 * the exchange bill is already the booked net (if some exchange differs, the
 * difference shows up in "realized PnL", which beats inventing a fee).
 */
export function closeLotsForSettlement(args: {
  openLots: ProjectionLot[];
  qty: number;
  settlementId: string;
  settlementPrice: number | null;
  /**
   * Settlement PnL (USD); null when not convertible to USD (recorded as
   * unknown, never estimated)
   */
  pnlUsd: number | null;
  /**
   * Raw value and rate of a coin-margined settlement (#774); prorated across
   * batches by qty in the same proportion as pnlUsd
   */
  coin?: CoinPnl;
  at: number;
  side: 'long' | 'short';
  simulated: boolean;
}): ProjectionResult {
  const lots = args.openLots.map((l) => ({ ...l })).sort(fifoOrder);
  const closes: ProjectionClose[] = [];
  const touched = new Set<string>();
  const total = args.qty;
  let remaining = total;
  for (const lot of lots) {
    if (remaining <= qtyTolerance(total)) break;
    if (!(lot.remainingQty > 0)) continue;
    const take = Math.min(lot.remainingQty, remaining);
    lot.remainingQty -= take;
    if (lot.remainingQty <= qtyTolerance(lot.openQty)) lot.remainingQty = 0;
    touched.add(lot.id);
    remaining -= take;
    closes.push({
      lotId: lot.id,
      closeFillId: null,
      settlementId: args.settlementId,
      closeKind: 'settlement',
      qty: take,
      closePrice: args.settlementPrice,
      fee: 0,
      feeCurrency: null,
      realizedPnlUsd:
        args.pnlUsd === null ? null : prorate(args.pnlUsd, take, total),
      feeUsd: args.pnlUsd === null ? null : 0,
      pnlBasis: args.pnlUsd === null ? 'unknown' : 'attributed',
      ...(args.pnlUsd !== null && args.coin
        ? {
            coin: {
              ...args.coin,
              pnl: prorate(args.coin.pnl, take, total),
            },
          }
        : {}),
      closedAt: args.at,
      side: args.side,
      simulated: args.simulated,
    });
  }
  return { lots: lots.filter((l) => touched.has(l.id)), closes, warnings: [] };
}

/**
 * Bring an account's lot ledger up to date: consume fills → once caught up,
 * reconcile against the snapshot.
 *
 * Called after each sync round (see doSync in perp-activity /
 * option-activity). Failures only warn, never throw: the ledger is a book of
 * record, and lagging one round affects no order/close decision, while
 * letting it sink the sync would leave orders and position snapshots stale
 * too.
 */
export async function projectAccountLots(
  account: AccountRow,
  opts: {
    /**
     * When this round's position snapshot **read was initiated** (not when
     * persisted). If a consumed fill is later than it (including the
     * `POSITION_SNAPSHOT_SKEW_MS` endpoint visibility lag), that contract skips
     * reconciliation this round: that snapshot can't explain the difference
     * this fill caused. Not passed = skip this check (historical behavior).
     */
    snapshotReadAt?: number;
    /**
     * `false` = only consume fills, don't reconcile. Used by the re-attach
     * gate's "catch up in place": the snapshot on that path is left over from
     * the previous sync, fills were just fetched and the snapshot may already
     * lag, so reconciling would only force-close real batches.
     */
    reconcile?: boolean;
  } = {},
): Promise<LotProjectionOutcome> {
  const empty: LotProjectionOutcome = {
    consumed: 0,
    lotsOpened: 0,
    closesRecorded: 0,
    reconciled: 0,
    caughtUp: false,
  };
  const outcome = await withLock(
    lotLockKey(account.id),
    LOT_LOCK_TTL_MS,
    async () => {
      let consumed = 0;
      let lotsOpened = 0;
      let closesRecorded = 0;
      let caughtUp = false;
      const latestFillTs = new Map<string, number>();
      /**
       * Lots whose opening fill was claimed since they were booked take the
       * claimed order's mode **before** anything else reads them (#2167):
       * this round's close fills must find them in the right bucket, and so
       * must this round's reconcile — the claim that repaired the fill ran
       * moments ago in the same sync (production SKHY: claim 04:07:11,
       * reconcile 04:07:12). Failures only warn, like the other compensating
       * steps
       */
      await relabelClaimedOpenLots(account).catch((e) => {
        console.warn(
          `[position-lots] relabel failed account=${account.id}: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
      /**
       * Fills stored behind the cursor go first (see consumeLateFills): they
       * are older than anything after it, and this round's reconcile must
       * see them — left out, it force-closes the lot they closed. A failure
       * only warns: the forward pass still has to run, and the same fills
       * are picked up again next round
       */
      const overtakenLotIds = new Set<string>();
      let lateBacklog = false;
      for (let i = 0; i < MAX_BATCHES; i += 1) {
        const late = await consumeLateFills(account).catch((e) => {
          console.warn(
            `[position-lots] late fill projection failed account=${account.id}: ${e instanceof Error ? e.message : String(e)}`,
          );
          return EMPTY_BATCH;
        });
        consumed += late.consumed;
        lotsOpened += late.opened;
        closesRecorded += late.closed;
        for (const [k, ts] of late.latestFillTs) {
          latestFillTs.set(k, Math.max(latestFillTs.get(k) ?? 0, ts));
        }
        for (const id of late.overtakenLotIds) overtakenLotIds.add(id);
        lateBacklog = late.consumed >= FILL_BATCH_SIZE;
        if (!lateBacklog) break;
      }
      for (let i = 0; i < MAX_BATCHES; i += 1) {
        const r = await consumeBatch(account);
        consumed += r.consumed;
        lotsOpened += r.opened;
        closesRecorded += r.closed;
        for (const [k, ts] of r.latestFillTs) {
          latestFillTs.set(k, Math.max(latestFillTs.get(k) ?? 0, ts));
        }
        if (r.consumed < FILL_BATCH_SIZE) {
          // Late fills still waiting are a backlog like any other: reconcile
          // would force-close the lots they close
          caughtUp = !lateBacklog;
          break;
        }
      }
      if (opts.reconcile === false) {
        return {
          consumed,
          lotsOpened,
          closesRecorded,
          caughtUp,
          reconciled: 0,
        };
      }
      // Lots the reconcile already force-closed in their guessed bucket, with
      // a genesis standing in for them (#2167): same window as #768's
      // recompute; the repair is all-or-nothing per group, so it gets its own
      // transaction
      await db
        .transaction((tx) =>
          reclaimMislabeledOpenLots(account, tx, {
            since: new Date(Date.now() - REATTRIBUTE_WINDOW_MS),
          }),
        )
        .catch((e) => {
          console.warn(
            `[position-lots] mislabeled lot repair failed account=${account.id}: ${e instanceof Error ? e.message : String(e)}`,
          );
        });
      // Recompute after ownership repair (#768). Only in a full round (the
      // catch-up-in-place path must be fast); likewise a compensating action,
      // failures only warn
      await reattributeRepairedCloses(account, {
        since: new Date(Date.now() - REATTRIBUTE_WINDOW_MS),
      }).catch((e) => {
        console.warn(
          `[position-lots] reattribute failed account=${account.id}: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
      /**
       * Settlement write-offs run **before** reconciliation: expired batches
       * must first be written off as attributed per settlement records, and
       * only the remaining difference goes to reconciliation's force offset.
       * The other way round, reconciliation would offset them as `unknown`
       * first, and settlement could then only take the "upgrade existing rows"
       * safety net.
       *
       * Failures only warn: it's a compensating action that comes again next
       * round; sinking projection would stop reconciliation along with it.
       */
      const settled = await applySettlementCloses(account, {
        caughtUp,
      }).catch((e) => {
        console.warn(
          `[position-lots] settlement projection failed account=${account.id}: ${e instanceof Error ? e.message : String(e)}`,
        );
        return 0;
      });
      const staleSnapshotKeys = new Set<string>();
      if (opts.snapshotReadAt !== undefined) {
        for (const [k, ts] of latestFillTs) {
          if (ts >= opts.snapshotReadAt - POSITION_SNAPSHOT_SKEW_MS) {
            staleSnapshotKeys.add(k);
          }
        }
      }
      // No reconciliation until the backlog is consumed: the ledger **should**
      // lag the snapshot now, and forcing it would create a pile of fake
      // genesis batches to be written off again next round
      const reconciled = caughtUp
        ? await reconcileAccount(account, staleSnapshotKeys, overtakenLotIds)
        : 0;
      return {
        consumed,
        lotsOpened,
        closesRecorded: closesRecorded + settled,
        caughtUp,
        reconciled,
      };
    },
  );
  if (!outcome.acquired) return { ...empty, skipped: true };
  return { ...empty, ...outcome.value };
}

/**
 * Lookback window for the recompute done alongside each projection (#768).
 * Ownership repair happens on the next claim round and normally catches up
 * within minutes; the window just leaves room for "hasn't opened the app in a
 * few days", while keeping rows that can never pass the check (coin-margined,
 * non-USD fees) from being full-scanned every round. Older backlog goes
 * through the backfill script `scripts/backfill-768-reattribute-closes.ts`.
 */
const REATTRIBUTE_WINDOW_MS = 7 * 24 * 60 * 60_000;

/**
 * Max rows recomputed per round (a compensating action; same consideration
 * as SETTLEMENT_BATCH)
 */
const REATTRIBUTE_BATCH = 500;

/**
 * Recompute as attributed the write-off rows "whose direction/mode was
 * unknown at projection, with fill ownership now repaired" (#768). All checks
 * live in reattributeFillClose; this only picks candidates and persists.
 *
 * **Must be called under the ledger lock** (inside projectAccountLots, or by
 * a backfill script taking the lock itself): it reads batches and fills, then
 * changes write-off rows; interleaving with a concurrent projection would see
 * half-done state.
 *
 * @param opts.since only rows closed after this; omitted = everything (for
 *                   backfill scripts)
 * @param opts.limit max rows examined per call (default REATTRIBUTE_BATCH)
 * @param opts.conn  backfill scripts pass their own transaction (dry-run
 *                   rolls back as a whole)
 * @returns number of rows changed to attributed
 */
export async function reattributeRepairedCloses(
  account: Pick<AccountRow, 'id' | 'exchange' | 'perpPositionMode'>,
  opts: { since?: Date; limit?: number; conn?: DbTx } = {},
): Promise<number> {
  const conn = opts.conn ?? db;
  const rows = await conn
    .select({
      closeId: positionLotCloses.id,
      closeOrderId: positionLotCloses.closeOrderId,
      qty: positionLotCloses.qty,
      marketType: positionLotCloses.marketType,
      symbol: positionLotCloses.symbol,
      fill: {
        side: fills.side,
        price: fills.price,
        qty: fills.quantity,
        fee: fills.fee,
        feeCurrency: fills.feeCurrency,
        reduceOnly: fills.reduceOnly,
        marginMode: fills.marginMode,
        orderId: fills.orderId,
        indexPrice: fills.indexPrice,
      },
      lot: {
        side: positionLots.side,
        marginMode: positionLots.marginMode,
        source: positionLots.source,
        entryPrice: positionLots.entryPrice,
        openQty: positionLots.openQty,
        entryFee: positionLots.entryFee,
        feeCurrency: positionLots.feeCurrency,
      },
    })
    .from(positionLotCloses)
    .innerJoin(fills, eq(fills.id, positionLotCloses.closeFillId))
    .innerJoin(positionLots, eq(positionLots.id, positionLotCloses.lotId))
    .where(
      and(
        eq(positionLotCloses.exchangeAccountId, account.id),
        eq(positionLotCloses.closeKind, 'fill'),
        eq(positionLotCloses.pnlBasis, 'unknown'),
        // Filter out in SQL what certainly can't pass; the remaining checks are
        // left to the pure function (which is what the unit tests cover)
        isNotNull(fills.marginMode),
        eq(fills.marginMode, positionLots.marginMode),
        ne(positionLots.source, 'genesis'),
        isNotNull(positionLots.entryPrice),
        ...(opts.since ? [gte(positionLotCloses.closedAt, opts.since)] : []),
      ),
    )
    .orderBy(asc(positionLotCloses.closedAt))
    .limit(opts.limit ?? REATTRIBUTE_BATCH);

  let changed = 0;
  for (const r of rows) {
    const qty = num(r.qty);
    const usdQuoted = isUsdQuoted(
      refOf(account.exchange, r.marketType, r.symbol),
    );
    const pnl = reattributeFillClose({
      usdQuoted,
      coinCurrency: coinPremiumCurrency(r.marketType, r.symbol, usdQuoted),
      // Options have no hedge mode (long and short can't coexist on the same
      // contract), so direction always follows buy/sell; the account row's
      // position mode only describes perps
      positionMode:
        r.marketType === 'option' ? 'one_way' : account.perpPositionMode,
      qty,
      fill: {
        side: r.fill.side,
        price: num(r.fill.price),
        qty: num(r.fill.qty),
        fee: num(r.fill.fee),
        feeCurrency: r.fill.feeCurrency,
        reduceOnly: r.fill.reduceOnly,
        marginMode: r.fill.marginMode,
        indexPrice: r.fill.indexPrice === null ? null : num(r.fill.indexPrice),
      },
      lot: {
        side: r.lot.side,
        marginMode: r.lot.marginMode,
        source: r.lot.source,
        entryPrice: r.lot.entryPrice === null ? null : num(r.lot.entryPrice),
        openQty: num(r.lot.openQty),
        entryFee: num(r.lot.entryFee),
        feeCurrency: r.lot.feeCurrency,
      },
    });
    if (!pnl) continue;
    changed += 1;
    await conn
      .update(positionLotCloses)
      .set({
        realizedPnlUsd: dec(pnl.realizedPnlUsd, 8),
        feeUsd: dec(pnl.feeUsd, 8),
        ...coinColumns(pnl.coin),
        pnlBasis: 'attributed',
        // At projection the fill was still attributed to an external source and
        // this column was null; fill it in along with the ownership repair —
        // and move the grouping key with it ('x:<exchange order>' → 'o:<order>'),
        // or the review keeps grouping this row under the external tier
        closeOrderId: r.closeOrderId ?? r.fill.orderId,
        closeGroupKey: closeGroupKeyRefreshSql({
          closeOrderId: r.closeOrderId ?? r.fill.orderId,
        }),
      })
      .where(
        and(
          eq(positionLotCloses.id, r.closeId),
          // Conditional update: don't overwrite rows changed by another path in
          // the meantime
          eq(positionLotCloses.pnlBasis, 'unknown'),
        ),
      );
  }
  if (changed > 0) {
    console.warn(
      `[audit] position-lots account=${account.id} [reattribute] upgraded ${changed} fill close(s) to attributed after fill attribution was repaired`,
    );
  }
  return changed;
}

/**
 * Legacy repair (for the #769 backfill script): absorb "genesis seeded by
 * reduce-only fills" back into reconcile offset rows, using the same check as
 * production.
 *
 * Before the production fix, a round where the snapshot preceded the close
 * fill left a pair of wrong rows: the real batch's reconcile write-off
 * (unknown, no exit price) + the genesis batch written off by the close fill
 * (unknown, no entry price). This recognizes the latter — the genesis batch's
 * `opened_at` exactly equals the time of the fill writing it off (the
 * reduce-only branch seeds at `fill.ts`; reconciliation-seeded genesis uses
 * the reconciliation time, which won't match) — then uses
 * reclaimReconciledCloses to find reconcile rows on the same contract, side
 * and mode, offset later than this fill: the absorbed qty is re-recorded as
 * fill write-offs (PnL at the real entry price), and the genesis write-off
 * row and batch shrink by the absorbed qty, deleted at 0.
 *
 * **Must hold the ledger lock and run in the caller's transaction** (the
 * script takes the lock and opens a transaction together; dry-run rolls
 * back).
 * @returns total absorbed qty and number of genesis batches involved
 */
export async function reclaimSeededGenesis(
  account: Pick<AccountRow, 'id' | 'userId' | 'exchange'>,
  conn: DbTx,
): Promise<{ genesisLots: number; reclaimedQty: number }> {
  const rows = await conn
    .select({
      closeId: positionLotCloses.id,
      closeQty: positionLotCloses.qty,
      closeFee: positionLotCloses.fee,
      lotId: positionLots.id,
      lotOpenQty: positionLots.openQty,
      side: positionLots.side,
      marginMode: positionLots.marginMode,
      marketType: positionLots.marketType,
      symbol: positionLots.symbol,
      simulated: positionLots.simulated,
      fill: {
        id: fills.id,
        ts: fills.ts,
        side: fills.side,
        quantity: fills.quantity,
        price: fills.price,
        fee: fills.fee,
        feeCurrency: fills.feeCurrency,
        orderId: fills.orderId,
        source: fills.source,
        reduceOnly: fills.reduceOnly,
        marginMode: fills.marginMode,
        simulated: fills.simulated,
      },
    })
    .from(positionLotCloses)
    .innerJoin(positionLots, eq(positionLots.id, positionLotCloses.lotId))
    .innerJoin(fills, eq(fills.id, positionLotCloses.closeFillId))
    .where(
      and(
        eq(positionLotCloses.exchangeAccountId, account.id),
        eq(positionLots.source, 'genesis'),
        eq(positionLotCloses.closeKind, 'fill'),
        eq(positionLots.openedAt, positionLotCloses.closedAt),
      ),
    )
    .orderBy(asc(positionLotCloses.closedAt), asc(positionLotCloses.id));

  let genesisLots = 0;
  let reclaimedQty = 0;
  for (const g of rows) {
    const qty = num(g.closeQty);
    const fill: ProjectionFill = {
      id: g.fill.id,
      ts: g.fill.ts.getTime(),
      side: g.fill.side,
      qty: num(g.fill.quantity),
      price: num(g.fill.price),
      fee: num(g.fill.fee),
      feeCurrency: g.fill.feeCurrency,
      orderId: g.fill.orderId,
      source: g.fill.source,
      reduceOnly: g.fill.reduceOnly,
      marginMode: g.fill.marginMode,
      simulated: g.fill.simulated,
    };
    const candidates = await loadReconciledCloses(
      conn,
      account.id,
      g.symbol,
      g.fill.ts,
    );
    const r = reclaimReconciledCloses({
      fill,
      closing: g.side,
      mode: g.marginMode,
      remaining: qty,
      candidates,
      usdQuoted: isUsdQuoted(refOf(account.exchange, g.marketType, g.symbol)),
      // Fills that carried no mode at the time: the genesis bucket was
      // resolved and may be ambiguous, so no PnL
      ambiguous: g.fill.marginMode === null,
    });
    const taken = qty - r.remaining;
    if (!(taken > qtyTolerance(qty))) continue;
    await applyProjection(
      conn,
      {
        userId: account.userId,
        accountId: account.id,
        exchange: account.exchange,
        marketType: g.marketType,
        symbol: g.symbol,
        simulated: g.simulated,
      },
      {
        lots: [],
        closes: r.closes,
        warnings: [
          `[backfill-769] genesis lot ${g.lotId} reclaimed ${taken} from reconcile close(s) ${r.touched.map((c) => c.id).join(',')}`,
        ],
        reclaimed: r.touched.map((c) => ({
          closeId: c.id,
          remainingQty: c.qty,
        })),
      },
    );
    if (r.remaining <= qtyTolerance(qty)) {
      await conn
        .delete(positionLotCloses)
        .where(eq(positionLotCloses.id, g.closeId));
      await conn.delete(positionLots).where(eq(positionLots.id, g.lotId));
    } else {
      // Fee shrinks by qty: the absorbed part was already re-prorated onto the
      // new write-off rows
      await conn
        .update(positionLotCloses)
        .set({
          qty: dec(r.remaining, QTY_DP),
          fee: dec(prorate(num(g.closeFee), r.remaining, qty)),
        })
        .where(eq(positionLotCloses.id, g.closeId));
      await conn
        .update(positionLots)
        .set({ openQty: dec(num(g.lotOpenQty) - taken, QTY_DP) })
        .where(eq(positionLots.id, g.lotId));
    }
    genesisLots += 1;
    reclaimedQty += taken;
  }
  return { genesisLots, reclaimedQty };
}

/**
 * How far after a fill a reconcile force-close may land and still be read as
 * "the snapshot that fill emptied" by the legacy repairs below. Production
 * took 2s (OKX BEAT 2026-09-01: stop-loss filled 00:16:42, reconcile
 * 00:16:44); 15 minutes covers a few failed sync rounds, same reasoning as
 * REBIND_PAIR_WINDOW_MS. The live projection has no such bound — it only
 * ever sees candidates from the batch at hand — but a backfill over all
 * history must not pair a fill with an unrelated force-close days later.
 */
const LATE_FILL_RECLAIM_WINDOW_MS = 15 * 60_000;

/** A fills row in the shape the projection consumes */
function toProjectionFill(f: {
  id: string;
  ts: Date;
  side: 'buy' | 'sell';
  quantity: string;
  price: string;
  fee: string;
  feeCurrency: string | null;
  orderId: string | null;
  source: 'hoko' | 'external';
  reduceOnly: boolean | null;
  marginMode: MarginMode | null;
  simulated: boolean;
}): ProjectionFill {
  return {
    id: f.id,
    ts: f.ts.getTime(),
    side: f.side,
    qty: num(f.quantity),
    price: num(f.price),
    fee: num(f.fee),
    feeCurrency: f.feeCurrency,
    orderId: f.orderId,
    source: f.source,
    reduceOnly: f.reduceOnly,
    marginMode: f.marginMode,
    simulated: f.simulated,
  };
}

const projectionFillColumns = {
  id: fills.id,
  ts: fills.ts,
  side: fills.side,
  quantity: fills.quantity,
  price: fills.price,
  fee: fills.fee,
  feeCurrency: fills.feeCurrency,
  orderId: fills.orderId,
  source: fills.source,
  reduceOnly: fills.reduceOnly,
  marginMode: fills.marginMode,
  simulated: fills.simulated,
};

/**
 * Whether a fill without a margin mode could have landed on either mode of
 * this contract: the account has ever held both. Same discipline as the live
 * `modeAmbiguous` — quantities still move, PnL stays unknown.
 */
async function bothModesSeen(
  conn: DbTx,
  accountId: string,
  symbol: string,
): Promise<boolean> {
  const rows = await conn
    .selectDistinct({ mode: positionLots.marginMode })
    .from(positionLots)
    .where(
      and(
        eq(positionLots.exchangeAccountId, accountId),
        eq(positionLots.symbol, symbol),
      ),
    );
  return rows.length > 1;
}

/**
 * Reconcile force-closes this fill could have caused: force-closed no
 * earlier than the fill and no later than `until` (default
 * LATE_FILL_RECLAIM_WINDOW_MS after it), on a lot **opened no later than the
 * fill** — a fill can't close a position that didn't exist yet.
 *
 * That last condition is what the first production run lacked (2026-10-28,
 * OKX BEAT): the real short opened by the 00:03 sells was itself "a lot
 * opened by a fill, wholly force-closed", and the phantom longs' force-closes
 * at 00:16:57 fell inside its window; without the opened-at check the repair
 * wrote the opening sells off against longs opened 13 minutes later and
 * deleted the real short. undoInvertedLateFillReclaims reverses that.
 */
async function lateFillCandidates(
  conn: DbTx,
  accountId: string,
  symbol: string,
  fillTs: number,
  until: number = fillTs + LATE_FILL_RECLAIM_WINDOW_MS,
): Promise<ReconciledClose[]> {
  const all = await loadReconciledCloses(
    conn,
    accountId,
    symbol,
    new Date(fillTs),
  );
  return all.filter((c) => c.closedAt <= until && c.lotOpenedAt <= fillTs);
}

/**
 * Time of the next stored fill on this contract after `fillTs`, ignoring
 * `exclude` (the fills being repaired together). A recovered fill was never
 * seen by the projection, so the force-close it explains can come any time
 * before the position next changed — production BEAT's long was sold at
 * 00:50 and only force-closed at 08:37 — but not after the next fill, which
 * would have changed the position first.
 */
async function nextStoredFillTs(
  conn: DbTx,
  accountId: string,
  symbol: string,
  fillTs: number,
  exclude: string[],
): Promise<number | undefined> {
  const [row] = await conn
    .select({ ts: fills.ts })
    .from(fills)
    .where(
      and(
        eq(fills.exchangeAccountId, accountId),
        eq(fills.symbol, symbol),
        gt(fills.ts, new Date(fillTs)),
        ...(exclude.length
          ? [sql`${fills.id} <> all(${sql.param(exclude)}::uuid[])`]
          : []),
      ),
    )
    .orderBy(asc(fills.ts))
    .limit(1);
  return row?.ts.getTime();
}

/** Upper bound for a recovered fill when no later fill exists */
const RECOVERED_FILL_MAX_WINDOW_MS = 7 * 24 * 60 * 60_000;

/**
 * Legacy repair (for the late-fill backfill script): a close fill that
 * arrived after reconciliation had already force-closed the position it
 * closed, **and opened an opposite lot** instead of seeding genesis.
 *
 * Before #769's production fix the late fill found nothing to offset. A
 * reduce-only fill seeded genesis (reclaimSeededGenesis repairs those); a fill
 * without the flag — an exchange-placed stop-loss child, a close in the
 * exchange app — took the net-model rule and opened a lot on the other side,
 * which the next reconcile round force-closed too. One stop-loss became two
 * "unattributable" groups and a position that never existed (production OKX
 * BEAT-USDT-PERP 2026-09-01: short 847 opened 00:03, stop-loss bought 847 at
 * 00:16:42 in 71 fills, short force-closed 00:16:44, the 71 "long" lots
 * force-closed 00:16:57).
 *
 * Recognised shape: a non-genesis perp lot opened by a fill and closed
 * **only** by reconcile rows, with reconcile rows on the opposite side, same
 * mode, force-closed within [fill, fill + window]. Those rows are re-recorded
 * as this fill's write-offs (the same reclaimReconciledCloses as production);
 * the phantom lot and its reconcile rows shrink by the reclaimed quantity and
 * are deleted at 0.
 *
 * **Only for one-way (net) accounts.** In hedge mode an opposite-side open
 * is a legitimate position, and the fill carries no posSide to tell; such
 * accounts are skipped, as are accounts whose mode was never read back.
 *
 * **Must hold the ledger lock and run in the caller's transaction.**
 */
export async function reclaimPhantomOppositeLots(
  account: Pick<AccountRow, 'id' | 'userId' | 'exchange' | 'perpPositionMode'>,
  conn: DbTx,
): Promise<{ lots: number; reclaimedQty: number; skipped?: string }> {
  if (account.perpPositionMode !== 'one_way') {
    return {
      lots: 0,
      reclaimedQty: 0,
      skipped: `position mode ${account.perpPositionMode ?? 'unknown'}, not one_way`,
    };
  }
  const rows = await conn
    .select({
      lotId: positionLots.id,
      side: positionLots.side,
      marginMode: positionLots.marginMode,
      symbol: positionLots.symbol,
      simulated: positionLots.simulated,
      openQty: positionLots.openQty,
      fill: projectionFillColumns,
    })
    .from(positionLots)
    .innerJoin(fills, eq(fills.id, positionLots.openFillId))
    .where(
      and(
        eq(positionLots.exchangeAccountId, account.id),
        eq(positionLots.marketType, 'perp'),
        ne(positionLots.source, 'genesis'),
        sql`${positionLots.remainingQty}::numeric = 0`,
      ),
    )
    .orderBy(asc(positionLots.openedAt), asc(positionLots.id));

  let lots = 0;
  let reclaimedQty = 0;
  for (const lot of rows) {
    const own = await conn
      .select({
        id: positionLotCloses.id,
        kind: positionLotCloses.closeKind,
        qty: positionLotCloses.qty,
        fee: positionLotCloses.fee,
      })
      .from(positionLotCloses)
      .where(eq(positionLotCloses.lotId, lot.lotId))
      .orderBy(asc(positionLotCloses.closedAt), asc(positionLotCloses.id));
    const openQty = num(lot.openQty);
    const ownQty = own.reduce((s, c) => s + num(c.qty), 0);
    // Anything but "wholly force-closed" is a lot the ledger understood at
    // least in part; leave it to a human
    if (
      !own.length ||
      own.some((c) => c.kind !== 'reconcile') ||
      Math.abs(ownQty - openQty) > qtyTolerance(openQty)
    ) {
      continue;
    }
    const fill = toProjectionFill(lot.fill);
    const closing = lot.side === 'long' ? 'short' : 'long';
    const r = reclaimReconciledCloses({
      fill,
      closing,
      mode: lot.marginMode,
      remaining: openQty,
      candidates: await lateFillCandidates(
        conn,
        account.id,
        lot.symbol,
        fill.ts,
      ),
      usdQuoted: isUsdQuoted(refOf(account.exchange, 'perp', lot.symbol)),
      ambiguous:
        fill.marginMode === null &&
        (await bothModesSeen(conn, account.id, lot.symbol)),
    });
    const taken = openQty - r.remaining;
    if (!(taken > qtyTolerance(openQty))) continue;
    await applyProjection(
      conn,
      {
        userId: account.userId,
        accountId: account.id,
        exchange: account.exchange,
        marketType: 'perp',
        symbol: lot.symbol,
        simulated: lot.simulated,
      },
      {
        lots: [],
        closes: r.closes,
        warnings: [
          `[backfill-late-fill] phantom ${lot.side} lot ${lot.lotId} (fill ${fill.id}) reclaimed ${taken} from reconcile close(s) ${r.touched.map((c) => c.id).join(',')}`,
        ],
        reclaimed: r.touched.map((c) => ({
          closeId: c.id,
          remainingQty: c.qty,
        })),
      },
    );
    if (r.remaining <= qtyTolerance(openQty)) {
      await conn
        .delete(positionLotCloses)
        .where(eq(positionLotCloses.lotId, lot.lotId));
      await conn.delete(positionLots).where(eq(positionLots.id, lot.lotId));
    } else {
      // Shrink the phantom's own force-closes, earliest first, by what was
      // reclaimed; fee shrinks by qty as in reclaimSeededGenesis
      let left = taken;
      for (const c of own) {
        if (left <= qtyTolerance(openQty)) break;
        const q = num(c.qty);
        const cut = Math.min(q, left);
        left -= cut;
        if (q - cut <= qtyTolerance(openQty)) {
          await conn
            .delete(positionLotCloses)
            .where(eq(positionLotCloses.id, c.id));
        } else {
          await conn
            .update(positionLotCloses)
            .set({
              qty: dec(q - cut, QTY_DP),
              fee: dec(prorate(num(c.fee), q - cut, q)),
            })
            .where(eq(positionLotCloses.id, c.id));
        }
      }
      await conn
        .update(positionLots)
        .set({ openQty: dec(r.remaining, QTY_DP) })
        .where(eq(positionLots.id, lot.lotId));
    }
    lots += 1;
    reclaimedQty += taken;
  }
  return { lots, reclaimedQty };
}

/**
 * Undo for the first production run of reclaimPhantomOppositeLots
 * (2026-10-28, OKX BEAT-USDT-PERP), which lacked the "lot opened no later
 * than the fill" check: it treated the **real** lot (short 847, opened by the
 * 00:03:01 sells and force-closed at 00:16:44) as a phantom and wrote those
 * opening sells off against the 71 phantom longs opened by the 00:16:42
 * stop-loss buys, then deleted the real short.
 *
 * Recognised by an impossible row: a `fill` write-off closed **before its lot
 * was opened**. For each such closing fill S (the opening sell):
 * - the lots it wrote off must have no other close rows (else left to a
 *   human); those lots and rows are deleted;
 * - S's lot is re-created as it was: opened by S at S's price and fee,
 *   wholly force-closed by a reconcile row at the time of the last fill that
 *   opened the deleted lots (the original force-close time was deleted with
 *   it; any time between those fills and the next change explains the same
 *   thing, and the reclaim that follows absorbs the row anyway).
 * Returns the ids of the fills that opened the deleted lots (the stop-loss
 * buys); passing them to reclaimWithRecoveredFills records them as the
 * re-created lot's real close.
 *
 * **Must hold the ledger lock and run in the caller's transaction.**
 */
export async function undoInvertedLateFillReclaims(
  account: Pick<AccountRow, 'id' | 'userId' | 'exchange'>,
  conn: DbTx,
): Promise<{
  lotsRestored: number;
  phantomLotsDeleted: number;
  releasedFillIds: string[];
  skipped: string[];
}> {
  const bad = await conn
    .select({
      closeId: positionLotCloses.id,
      qty: positionLotCloses.qty,
      closeFillId: positionLotCloses.closeFillId,
      lotId: positionLots.id,
      lotSide: positionLots.side,
      lotMode: positionLots.marginMode,
      lotOpenFillId: positionLots.openFillId,
      symbol: positionLots.symbol,
    })
    .from(positionLotCloses)
    .innerJoin(positionLots, eq(positionLots.id, positionLotCloses.lotId))
    .where(
      and(
        eq(positionLotCloses.exchangeAccountId, account.id),
        eq(positionLots.marketType, 'perp'),
        eq(positionLotCloses.closeKind, 'fill'),
        isNotNull(positionLotCloses.closeFillId),
        sql`${positionLotCloses.closedAt} < ${positionLots.openedAt}`,
      ),
    );
  const out = {
    lotsRestored: 0,
    phantomLotsDeleted: 0,
    releasedFillIds: [] as string[],
    skipped: [] as string[],
  };
  const byFill = new Map<string, typeof bad>();
  for (const b of bad) {
    const k = b.closeFillId as string;
    byFill.set(k, [...(byFill.get(k) ?? []), b]);
  }
  const deletedLots = new Set<string>();
  // One lot can carry rows from several of these fills (production: lots
  // split across the 300 and 547 sells), so check every lot's rows against
  // the whole bad set first, then undo fill by fill
  const badIds = new Set(bad.map((b) => b.closeId));
  const lotIds = [...new Set(bad.map((b) => b.lotId))];
  const allRows = lotIds.length
    ? await conn
        .select({ id: positionLotCloses.id, lotId: positionLotCloses.lotId })
        .from(positionLotCloses)
        .where(inArray(positionLotCloses.lotId, lotIds))
    : [];
  const dirtyLots = new Set(
    allRows.filter((r) => !badIds.has(r.id)).map((r) => r.lotId),
  );

  for (const [fillId, group] of byFill) {
    const dirty = group.find((g) => dirtyLots.has(g.lotId));
    if (dirty) {
      out.skipped.push(
        `fill ${fillId}: lot ${dirty.lotId} has other close rows`,
      );
      continue;
    }
    const sides = new Set(group.map((g) => g.lotSide));
    const modes = new Set(group.map((g) => g.lotMode));
    const first = group[0];
    if (!first || sides.size !== 1 || modes.size !== 1) {
      out.skipped.push(`fill ${fillId}: mixed sides or modes`);
      continue;
    }
    const [s] = await conn
      .select({
        ts: fills.ts,
        side: fills.side,
        price: fills.price,
        quantity: fills.quantity,
        fee: fills.fee,
        feeCurrency: fills.feeCurrency,
        orderId: fills.orderId,
        source: fills.source,
        simulated: fills.simulated,
        templateId: orders.templateId,
      })
      .from(fills)
      .leftJoin(orders, eq(orders.id, fills.orderId))
      .where(eq(fills.id, fillId));
    const restoredSide = s?.side === 'sell' ? 'short' : 'long';
    if (!s || restoredSide === first.lotSide) {
      out.skipped.push(`fill ${fillId}: not an opposite-side opening fill`);
      continue;
    }
    // Lots this fill wrote off may have been written off by another bad fill
    // too; only count what this fill wrote off
    const qty = group.reduce((n, g) => n + num(g.qty), 0);
    const openFills = [
      ...new Set(
        group.flatMap((g) => (g.lotOpenFillId ? [g.lotOpenFillId] : [])),
      ),
    ];
    const openTs = openFills.length
      ? await conn
          .select({ ts: fills.ts })
          .from(fills)
          .where(inArray(fills.id, openFills))
      : [];
    const forceClosedAt = Math.max(...openTs.map((r) => r.ts.getTime()));
    if (!Number.isFinite(forceClosedAt)) {
      out.skipped.push(`fill ${fillId}: lots have no opening fill`);
      continue;
    }

    await conn.delete(positionLotCloses).where(
      inArray(
        positionLotCloses.id,
        group.map((g) => g.closeId),
      ),
    );
    for (const lotId of new Set(group.map((g) => g.lotId))) {
      const [left] = await conn
        .select({ id: positionLotCloses.id })
        .from(positionLotCloses)
        .where(eq(positionLotCloses.lotId, lotId))
        .limit(1);
      if (left) continue;
      await conn.delete(positionLots).where(eq(positionLots.id, lotId));
      deletedLots.add(lotId);
    }
    for (const f of openFills) {
      if (!out.releasedFillIds.includes(f)) out.releasedFillIds.push(f);
    }

    const [lot] = await conn
      .insert(positionLots)
      .values({
        userId: account.userId,
        exchangeAccountId: account.id,
        exchange: account.exchange,
        marketType: 'perp',
        symbol: first.symbol,
        side: restoredSide,
        marginMode: first.lotMode,
        simulated: s.simulated,
        source: s.source,
        openQty: dec(qty, QTY_DP),
        remainingQty: '0',
        entryPrice: s.price,
        entryFee: dec(prorate(num(s.fee), qty, num(s.quantity))),
        feeCurrency: s.feeCurrency,
        openFillId: fillId,
        orderId: s.orderId,
        templateId: s.templateId ?? null,
        openedAt: s.ts,
        closedAt: new Date(forceClosedAt),
      })
      .returning({ id: positionLots.id });
    if (!lot) throw new Error(`restore lot for fill ${fillId} failed`);
    await conn.insert(positionLotCloses).values({
      lotId: lot.id,
      userId: account.userId,
      exchangeAccountId: account.id,
      exchange: account.exchange,
      marketType: 'perp',
      symbol: first.symbol,
      side: restoredSide,
      simulated: s.simulated,
      closeFillId: null,
      closeKind: 'reconcile',
      qty: dec(qty, QTY_DP),
      closePrice: null,
      fee: '0',
      feeCurrency: null,
      realizedPnlUsd: null,
      feeUsd: null,
      pnlBasis: 'unknown',
      closedAt: new Date(forceClosedAt),
      closeGroupKey: closeGroupKeySql({
        closeOrderId: null,
        exchangeAccountId: account.id,
        settlementId: null,
        closeFillId: null,
        symbol: first.symbol,
        side: restoredSide,
        closedAtMs: forceClosedAt,
      }),
    });
    console.warn(
      `[audit] position-lots account=${account.id} symbol=${first.symbol} [backfill-late-fill] undo: restored ${restoredSide} ${qty} opened by fill ${fillId}, deleted ${group.length} inverted write-off(s)`,
    );
    out.lotsRestored += 1;
  }
  out.phantomLotsDeleted = deletedLots.size;
  return out;
}

/**
 * Legacy repair (for the late-fill backfill script): close fills that were
 * **never stored** and have just been recovered from the exchange's deep
 * history, while reconciliation long ago force-closed the lots they closed
 * (production OKX BEAT-USDT-PERP 2026-08-30: long 767 force-closed at 08:37,
 * no sell fill on record).
 *
 * The live projection will never consume them — they sit before the
 * account's projection cursor — so each is projected here, and only as a
 * close: it reclaims reconcile rows on the side it closes, of lots opened no
 * later than the fill, force-closed between the fill and the next stored
 * fill on that contract (see nextStoredFillTs; the phantom repair's
 * 15-minute window is too short here — production BEAT's force-close came 8
 * hours after its lost close). Whatever it can't reclaim is
 * reported and **not** opened as a lot: the snapshot already agreed with the
 * ledger after that force-close, and a new lot now would be a position the
 * exchange never showed.
 *
 * Fills already referenced by the ledger are skipped (idempotent re-runs).
 * One-way accounts only, for the same reason as above.
 *
 * **Must hold the ledger lock and run in the caller's transaction.**
 */
export async function reclaimWithRecoveredFills(
  account: Pick<AccountRow, 'id' | 'userId' | 'exchange' | 'perpPositionMode'>,
  conn: DbTx,
  fillIds: string[],
): Promise<{
  fills: number;
  reclaimedQty: number;
  unreclaimed: { fillId: string; qty: number }[];
  skipped?: string;
}> {
  const out = {
    fills: 0,
    reclaimedQty: 0,
    unreclaimed: [] as { fillId: string; qty: number }[],
  };
  if (account.perpPositionMode !== 'one_way') {
    return {
      ...out,
      skipped: `position mode ${account.perpPositionMode ?? 'unknown'}, not one_way`,
    };
  }
  if (!fillIds.length) return out;
  const rows = await conn
    .select({ symbol: fills.symbol, fill: projectionFillColumns })
    .from(fills)
    .where(
      and(
        eq(fills.exchangeAccountId, account.id),
        eq(fills.marketType, 'perp'),
        inArray(fills.id, fillIds),
        sql`not exists (select 1 from ${positionLots} where ${positionLots.openFillId} = ${fills.id})`,
        sql`not exists (select 1 from ${positionLotCloses} where ${positionLotCloses.closeFillId} = ${fills.id})`,
      ),
    )
    .orderBy(asc(fills.ts), asc(fills.id));

  for (const row of rows) {
    const fill = toProjectionFill(row.fill);
    const closing = fill.side === 'sell' ? 'long' : 'short';
    const next = await nextStoredFillTs(
      conn,
      account.id,
      row.symbol,
      fill.ts,
      fillIds,
    );
    const candidates = (
      await lateFillCandidates(
        conn,
        account.id,
        row.symbol,
        fill.ts,
        next ?? fill.ts + RECOVERED_FILL_MAX_WINDOW_MS,
      )
    ).filter((c) => c.side === closing);
    const modes = new Set(candidates.map((c) => c.marginMode));
    // A recovered fill carries no mode; with one mode among the rows it would
    // close it is that mode, with two it is ambiguous (absorb across modes,
    // no PnL)
    const mode =
      fill.marginMode ?? (modes.size === 1 ? [...modes][0] : undefined);
    const r = reclaimReconciledCloses({
      fill,
      closing,
      mode,
      remaining: fill.qty,
      candidates,
      usdQuoted: isUsdQuoted(refOf(account.exchange, 'perp', row.symbol)),
      ambiguous: mode === undefined,
    });
    const taken = fill.qty - r.remaining;
    if (r.remaining > qtyTolerance(fill.qty)) {
      out.unreclaimed.push({ fillId: fill.id, qty: r.remaining });
    }
    if (!(taken > qtyTolerance(fill.qty))) continue;
    await applyProjection(
      conn,
      {
        userId: account.userId,
        accountId: account.id,
        exchange: account.exchange,
        marketType: 'perp',
        symbol: row.symbol,
        simulated: fill.simulated,
      },
      {
        lots: [],
        closes: r.closes,
        warnings: [
          `[backfill-late-fill] recovered fill ${fill.id} reclaimed ${taken} from reconcile close(s) ${r.touched.map((c) => c.id).join(',')}`,
        ],
        reclaimed: r.touched.map((c) => ({
          closeId: c.id,
          remainingQty: c.qty,
        })),
      },
    );
    out.fills += 1;
    out.reclaimedQty += taken;
  }
  return out;
}

/**
 * How long after a force-close the genesis that undoes it may be seeded and
 * still count as the same snapshot gap. Production took 1s (perp sync's
 * reconcile → option sync's rebuild); 15 minutes covers a rebuild delayed by
 * a few failed sync rounds, while a real "closed, then reopened" with both
 * fills missing inside that window is not a pattern we've seen.
 */
const REBIND_PAIR_WINDOW_MS = 15 * 60_000;

/** One reconcile force-close round matched to the genesis that undid it */
export interface RebindGenesisPair {
  marketType: MarketType;
  symbol: string;
  side: 'long' | 'short';
  qty: number;
  reconciledAt: Date;
  genesisLotId: string;
  /** Set when left untouched; the pair is only reported */
  skipped?: 'genesis_already_closed';
}

/**
 * Legacy repair (for the rebind backfill script): undo "force-closed against
 * a dropped snapshot, then re-seeded as genesis" pairs.
 *
 * Before #1270, unbind / account switch deleted the mirror snapshots but left
 * the synced-at columns set; the first reconcile after the rebind read the
 * empty snapshot as flat and force-closed the real lots as unknown, and the
 * rebuilt snapshot seeded the same qty back as a genesis lot (production
 * 2026-10-18, OKX BTC-27NOV26-84000-C: 07:57:18 force-closed 0.01 → 07:57:19
 * seeded genesis 0.01). The position was never closed.
 *
 * Signature: one reconcile round's closes on non-genesis lots (same contract,
 * side, mode and `closed_at`) whose total equals a genesis lot's `open_qty`,
 * seeded within REBIND_PAIR_WINDOW_MS after them. When that genesis is still
 * fully open, the force-close never happened: the reconcile rows are deleted,
 * their qty goes back onto the original lots (cost known again) and the
 * genesis is deleted. A genesis that has since been closed (part or all) is
 * **reported, not touched**: its closes would have to move onto the original
 * lots and be repriced, and the only case seen in production is still open.
 *
 * Reconcile rows carry no fee and genesis no entry fee (reconcileAgainstSnapshot),
 * so nothing needs re-prorating.
 *
 * **Must hold the ledger lock and run in the caller's transaction** (the
 * script takes the lock and opens a transaction together; dry-run rolls back).
 */
export async function reclaimRebindGenesis(
  account: Pick<AccountRow, 'id'>,
  conn: DbTx,
): Promise<RebindGenesisPair[]> {
  const forced = await conn
    .select({
      closeId: positionLotCloses.id,
      qty: positionLotCloses.qty,
      closedAt: positionLotCloses.closedAt,
      lotId: positionLots.id,
      marketType: positionLots.marketType,
      symbol: positionLots.symbol,
      side: positionLots.side,
      marginMode: positionLots.marginMode,
    })
    .from(positionLotCloses)
    .innerJoin(positionLots, eq(positionLots.id, positionLotCloses.lotId))
    .where(
      and(
        eq(positionLotCloses.exchangeAccountId, account.id),
        eq(positionLotCloses.closeKind, 'reconcile'),
        ne(positionLots.source, 'genesis'),
      ),
    )
    .orderBy(asc(positionLotCloses.closedAt), asc(positionLotCloses.id));
  if (forced.length === 0) return [];

  const rounds = new Map<string, typeof forced>();
  for (const r of forced) {
    const k = `${r.marketType}|${r.symbol}|${r.side}|${r.marginMode}|${r.closedAt.getTime()}`;
    rounds.set(k, [...(rounds.get(k) ?? []), r]);
  }

  const genesis = await conn
    .select({
      id: positionLots.id,
      openQty: positionLots.openQty,
      remainingQty: positionLots.remainingQty,
      openedAt: positionLots.openedAt,
      marketType: positionLots.marketType,
      symbol: positionLots.symbol,
      side: positionLots.side,
      marginMode: positionLots.marginMode,
    })
    .from(positionLots)
    .where(
      and(
        eq(positionLots.exchangeAccountId, account.id),
        eq(positionLots.source, 'genesis'),
      ),
    )
    .orderBy(asc(positionLots.openedAt), asc(positionLots.id));
  if (genesis.length === 0) return [];
  const genesisWithCloses = new Set(
    (
      await conn
        .select({ lotId: positionLotCloses.lotId })
        .from(positionLotCloses)
        .where(
          inArray(
            positionLotCloses.lotId,
            genesis.map((g) => g.id),
          ),
        )
    ).map((r) => r.lotId),
  );

  const used = new Set<string>();
  const pairs: RebindGenesisPair[] = [];
  for (const rows of rounds.values()) {
    const first = rows[0];
    if (!first) continue;
    const qty = rows.reduce((n, r) => n + num(r.qty), 0);
    const at = first.closedAt.getTime();
    const g = genesis.find(
      (l) =>
        !used.has(l.id) &&
        l.marketType === first.marketType &&
        l.symbol === first.symbol &&
        l.side === first.side &&
        l.marginMode === first.marginMode &&
        l.openedAt.getTime() >= at &&
        l.openedAt.getTime() - at <= REBIND_PAIR_WINDOW_MS &&
        Math.abs(num(l.openQty) - qty) <= qtyTolerance(qty),
    );
    if (!g) continue;
    used.add(g.id);
    const pair: RebindGenesisPair = {
      marketType: first.marketType,
      symbol: first.symbol,
      side: first.side,
      qty,
      reconciledAt: first.closedAt,
      genesisLotId: g.id,
    };
    const stillOpen =
      !genesisWithCloses.has(g.id) &&
      Math.abs(num(g.remainingQty) - num(g.openQty)) <=
        qtyTolerance(num(g.openQty));
    if (!stillOpen) {
      pairs.push({ ...pair, skipped: 'genesis_already_closed' });
      continue;
    }
    for (const r of rows) {
      await conn
        .delete(positionLotCloses)
        .where(eq(positionLotCloses.id, r.closeId));
      await conn
        .update(positionLots)
        .set({
          // Increment in SQL: one lot can sit in two repaired rounds
          remainingQty: sql`${positionLots.remainingQty} + ${dec(num(r.qty), QTY_DP)}::numeric`,
          closedAt: null,
        })
        .where(eq(positionLots.id, r.lotId));
    }
    await conn.delete(positionLots).where(eq(positionLots.id, g.id));
    pairs.push(pair);
  }
  return pairs;
}

// ---------- Lots opened by a fill claimed after it was projected (#2167) ----------

/**
 * Fills of a child order the exchange placed for us (a plan order firing, a
 * TP/SL leg) often land **before** the order shows in order history: they
 * are stored as `source='external'` with `margin_mode=null`, and if the
 * snapshot doesn't show the position yet the projection resolves the mode to
 * the `cross` default (resolveFillMarginMode). The next claim round inserts
 * the order row and `repairFillAttribution` rewrites the fills to hoko with
 * the order's mode — but the lots they opened keep the guessed mode and
 * `source='external'`.
 *
 * With the wrong mode the lots sit in the wrong reconcile bucket: the bucket
 * they claim to be in is "ledger > snapshot" (force-closed, unknown), the
 * real one is "ledger < snapshot" (seeded genesis, no entry price), and every
 * later close lands on the genesis — one trade becomes two "无法归因" rows.
 * Production 2026-12-10, Bitget SKHY-USDT-PERP isolated short 25.64: fills at
 * 04:06:59.458 (order row inserted 04:07:11.344, `exec_kind=trigger`, plan
 * order), genesis seeded 04:07:12.78 and the 25 cross lots force-closed
 * 04:07:12.795 in the same round, three closes on the genesis.
 *
 * Two repairs, both under the ledger lock:
 * - relabelClaimedOpenLots: lots not yet touched (nothing closed) take the
 *   fill's mode, `source='hoko'` and the order link. Runs at the start of
 *   every projection, so a claim and the reconcile right after it in the same
 *   round see the right bucket — that alone would have kept SKHY whole;
 * - reclaimMislabeledOpenLots: lots the reconcile already force-closed are
 *   relabelled too, and the matching genesis's closes are moved back onto
 *   them and repriced at the real entry.
 */

/**
 * Relabel untouched lots whose opening fill has since been claimed (see the
 * section comment). "Untouched" = nothing written off yet: a lot already
 * partly closed has close rows priced for its old bucket, which only
 * reclaimMislabeledOpenLots may rewrite.
 *
 * The fill's mode is trusted: claim copies it from the order row, whose mode
 * was declared at placement (or inherited from the plan / parent order).
 *
 * **Must hold the ledger lock.**
 * @returns lots relabelled
 */
export async function relabelClaimedOpenLots(
  account: Pick<AccountRow, 'id'>,
  conn: DbTx | typeof db = db,
): Promise<number> {
  const rows = await conn
    .update(positionLots)
    .set({
      marginMode: sql`${fills.marginMode}`,
      source: 'hoko',
      orderId: sql`${fills.orderId}`,
      templateId: sql`coalesce(${positionLots.templateId}, (select o.template_id from ${orders} o where o.id = ${fills.orderId}))`,
    })
    .from(fills)
    .where(
      and(
        eq(positionLots.exchangeAccountId, account.id),
        eq(positionLots.source, 'external'),
        eq(fills.id, positionLots.openFillId),
        eq(fills.source, 'hoko'),
        isNotNull(fills.marginMode),
        sql`${positionLots.remainingQty} = ${positionLots.openQty}`,
        sql`not exists (select 1 from ${positionLotCloses} c where c.lot_id = ${positionLots.id})`,
      ),
    )
    .returning({
      id: positionLots.id,
      symbol: positionLots.symbol,
      side: positionLots.side,
      marginMode: positionLots.marginMode,
    });
  if (rows.length) {
    const what = [
      ...new Set(rows.map((r) => `${r.symbol}/${r.side}/${r.marginMode}`)),
    ];
    console.warn(
      `[audit] position-lots account=${account.id} [relabel] ${rows.length} lot(s) took the mode / origin of their claimed opening fill: ${what.join(',')}`,
    );
  }
  return rows.length;
}

/** One genesis close row to move onto the real lots */
export interface GenesisCloseToReplay {
  /** The close fill as it is now (claim may have repaired it since) */
  fill: ProjectionFill;
  /** This row's qty (one fill may have closed other lots too) */
  qty: number;
  /**
   * This row's fee. A genesis has no entry fee, so it is all close side —
   * prorated again by the qty each real lot takes
   */
  fee: number;
  feeCurrency: string | null;
  closedAt: number;
  closeOrderId: string | null;
}

/**
 * Move a genesis lot's close rows onto the real lots it stood in for, FIFO
 * (**pure function**, exported for unit tests).
 *
 * Same arithmetic as the live projection's step 1 (projectFills): entry fee
 * prorated by the qty taken from each lot, the close side by the share of the
 * genesis row, PnL from realizedPnl. A close whose fill still doesn't know
 * its mode, or whose direction is unknowable (hedge mode, no reduce-only
 * flag), moves qty but keeps `pnl_basis='unknown'` — the same discipline the
 * projection applied when it first booked it.
 *
 * `unplaced` > 0 means the real lots can't hold the genesis's closes: the
 * caller must not apply the result.
 */
export function replayGenesisClosesOntoLots(args: {
  /** The real lots, already in their true mode, remainingQty restored */
  lots: ProjectionLot[];
  closes: GenesisCloseToReplay[];
  usdQuoted: boolean;
  coinCurrency?: string | undefined;
  hedged: boolean;
}): { lots: ProjectionLot[]; closes: ProjectionClose[]; unplaced: number } {
  const lots = args.lots.map((l) => ({ ...l })).sort(fifoOrder);
  const out: ProjectionClose[] = [];
  let unplaced = 0;
  const ordered = [...args.closes].sort(
    (a, b) =>
      a.closedAt - b.closedAt ||
      (a.fill.id < b.fill.id ? -1 : a.fill.id > b.fill.id ? 1 : 0),
  );
  for (const c of ordered) {
    let remaining = c.qty;
    const tol = qtyTolerance(c.qty);
    for (const lot of lots) {
      if (remaining <= tol) break;
      if (!(lot.remainingQty > 0)) continue;
      const take = Math.min(lot.remainingQty, remaining);
      lot.remainingQty -= take;
      if (lot.remainingQty <= qtyTolerance(lot.openQty)) lot.remainingQty = 0;
      remaining -= take;
      const entryFeeShare = prorate(lot.entryFee, take, lot.openQty);
      const closeFeeShare = prorate(c.fee, take, c.qty);
      const ambiguous =
        c.fill.marginMode !== lot.marginMode ||
        (args.hedged && c.fill.reduceOnly === null);
      const pnl = realizedPnl({
        usdQuoted: args.usdQuoted,
        lotSide: lot.side,
        entryPrice: lot.entryPrice,
        closePrice: c.fill.price,
        qty: take,
        entryFeeShare,
        entryFeeCurrency: lot.feeCurrency,
        closeFeeShare,
        closeFeeCurrency: c.feeCurrency,
        ...coinArg(args.coinCurrency, c.fill),
      });
      out.push({
        lotId: lot.id,
        closeFillId: c.fill.id,
        closeOrderId: c.closeOrderId ?? c.fill.orderId,
        qty: take,
        closePrice: c.fill.price,
        fee: entryFeeShare + closeFeeShare,
        feeCurrency: c.feeCurrency ?? lot.feeCurrency,
        closedAt: c.closedAt,
        side: lot.side,
        simulated: lot.simulated ?? c.fill.simulated,
        ...pnl,
        ...(ambiguous
          ? {
              realizedPnlUsd: null,
              feeUsd: null,
              pnlBasis: 'unknown' as const,
              coin: undefined,
            }
          : {}),
      });
    }
    if (remaining > tol) unplaced += remaining;
  }
  return { lots, closes: out, unplaced };
}

/** One group of mislabelled lots, as found (and repaired unless `skipped`) */
export interface MislabeledLotRepair {
  marketType: MarketType;
  symbol: string;
  side: 'long' | 'short';
  /** The guessed mode the lots carried */
  fromMode: MarginMode;
  /** Their opening fill's (the claimed order's) mode */
  toMode: MarginMode;
  lotIds: string[];
  qty: number;
  reconciledAt: Date;
  genesisLotId: string | null;
  /** Close rows moved from the genesis onto the real lots */
  movedCloses: number;
  /**
   * Close rows they became (a close spanning two lots splits in two)
   */
  newCloses: number;
  /** Of the new close rows, how many are attributed */
  attributedCloses: number;
  /** Set when left untouched; the group is only reported */
  skipped?:
    | 'no_genesis'
    | 'genesis_force_closed'
    | 'closes_dont_fit'
    | 'lots_partly_filled';
}

/**
 * Repair lots of a claimed opening fill that the reconcile already
 * force-closed in their guessed bucket (see the section comment).
 *
 * Signature (same pairing as reclaimRebindGenesis): non-genesis lots with
 * `source='external'` whose opening fill is now hoko in another mode, all of
 * their qty written off by **one** reconcile round (same `closed_at`), and a
 * genesis in the fill's mode on the same contract and side whose `open_qty`
 * equals that total, seeded within REBIND_PAIR_WINDOW_MS of the round
 * (either side: the reconcile walks buckets one by one, and the genesis can
 * land a few ms before the force-close — SKHY's did).
 *
 * Repair, per group:
 * 1. the force-close rows are deleted, the lots take the fill's mode,
 *    `source='hoko'`, the order link and its template, remaining restored;
 * 2. the genesis's close rows are replayed onto them FIFO at the real entry
 *    price (replayGenesisClosesOntoLots), the genesis and its rows deleted;
 *    whatever the genesis still held stays open on the real lots;
 * 3. a trade note on the genesis position moves to the real position's
 *    first lot (the note's FK cascades; deleting the genesis would drop it).
 *
 * Left alone and reported: no matching genesis; a genesis itself
 * force-closed (its closes have no price to move); closes that don't fit the
 * lots' qty; lots that also have fill closes (their old bucket's prices
 * would need undoing too — not seen yet).
 *
 * **Must hold the ledger lock and run in the caller's transaction.**
 * @param opts.since only lots opened after this; omitted = all history
 */
export async function reclaimMislabeledOpenLots(
  account: Pick<AccountRow, 'id' | 'userId' | 'exchange' | 'perpPositionMode'>,
  conn: DbTx,
  opts: { since?: Date } = {},
): Promise<MislabeledLotRepair[]> {
  const lots = await conn
    .select({
      lot: positionLots,
      fillMode: fills.marginMode,
      fillOrderId: fills.orderId,
      templateId: orders.templateId,
    })
    .from(positionLots)
    .innerJoin(fills, eq(fills.id, positionLots.openFillId))
    .leftJoin(orders, eq(orders.id, fills.orderId))
    .where(
      and(
        eq(positionLots.exchangeAccountId, account.id),
        eq(positionLots.source, 'external'),
        eq(fills.source, 'hoko'),
        isNotNull(fills.marginMode),
        ne(fills.marginMode, positionLots.marginMode),
        ...(opts.since ? [gte(positionLots.openedAt, opts.since)] : []),
      ),
    )
    .orderBy(asc(positionLots.openedAt), asc(positionLots.id));
  if (!lots.length) return [];

  const closes = await conn
    .select({
      id: positionLotCloses.id,
      lotId: positionLotCloses.lotId,
      closeKind: positionLotCloses.closeKind,
      qty: positionLotCloses.qty,
      closedAt: positionLotCloses.closedAt,
    })
    .from(positionLotCloses)
    .where(
      inArray(
        positionLotCloses.lotId,
        lots.map((l) => l.lot.id),
      ),
    );
  const closesOf = new Map<string, typeof closes>();
  for (const c of closes) {
    closesOf.set(c.lotId, [...(closesOf.get(c.lotId) ?? []), c]);
  }

  // Group by the reconcile round that wrote the lots off: untouched lots are
  // relabelClaimedOpenLots' job, lots with fill closes are reported
  type Row = (typeof lots)[number];
  const groups = new Map<
    string,
    { rows: Row[]; partly: boolean; at: Date; closeIds: string[] }
  >();
  for (const r of lots) {
    const cs = closesOf.get(r.lot.id) ?? [];
    if (!cs.length) continue;
    const partly =
      cs.some((c) => c.closeKind !== 'reconcile') ||
      num(r.lot.remainingQty) > qtyTolerance(num(r.lot.openQty));
    const at = cs.reduce(
      (m, c) => (c.closedAt > m ? c.closedAt : m),
      cs[0]?.closedAt ?? r.lot.openedAt,
    );
    const k = `${r.lot.marketType}|${r.lot.symbol}|${r.lot.side}|${r.lot.marginMode}|${r.fillMode}|${partly ? 'p' : at.getTime()}`;
    const g = groups.get(k) ?? { rows: [], partly, at, closeIds: [] };
    g.rows.push(r);
    g.closeIds.push(...cs.map((c) => c.id));
    groups.set(k, g);
  }

  const out: MislabeledLotRepair[] = [];
  const used = new Set<string>();
  for (const g of groups.values()) {
    const first = g.rows[0];
    if (!first) continue;
    const toMode = first.fillMode as MarginMode;
    const qty = g.rows.reduce((n, r) => n + num(r.lot.openQty), 0);
    const report: MislabeledLotRepair = {
      marketType: first.lot.marketType,
      symbol: first.lot.symbol,
      side: first.lot.side,
      fromMode: first.lot.marginMode,
      toMode,
      lotIds: g.rows.map((r) => r.lot.id),
      qty,
      reconciledAt: g.at,
      genesisLotId: null,
      movedCloses: 0,
      newCloses: 0,
      attributedCloses: 0,
    };
    if (g.partly) {
      out.push({ ...report, skipped: 'lots_partly_filled' });
      continue;
    }
    const at = g.at.getTime();
    const [genesis] = await conn
      .select()
      .from(positionLots)
      .where(
        and(
          eq(positionLots.exchangeAccountId, account.id),
          eq(positionLots.source, 'genesis'),
          eq(positionLots.marketType, first.lot.marketType),
          eq(positionLots.symbol, first.lot.symbol),
          eq(positionLots.side, first.lot.side),
          eq(positionLots.marginMode, toMode),
          gte(positionLots.openedAt, new Date(at - REBIND_PAIR_WINDOW_MS)),
          sql`${positionLots.openedAt} <= ${new Date(at + REBIND_PAIR_WINDOW_MS).toISOString()}::timestamptz`,
          sql`abs(${positionLots.openQty}::numeric - ${dec(qty, QTY_DP)}::numeric) <= ${dec(qtyTolerance(qty), QTY_DP)}::numeric`,
          ...(used.size ? [notInArray(positionLots.id, [...used])] : []),
        ),
      )
      .orderBy(
        sql`abs(extract(epoch from ${positionLots.openedAt}) * 1000 - ${at})`,
      )
      .limit(1);
    if (!genesis) {
      out.push({ ...report, skipped: 'no_genesis' });
      continue;
    }
    used.add(genesis.id);
    report.genesisLotId = genesis.id;

    const gCloses = await conn
      .select({
        id: positionLotCloses.id,
        closeKind: positionLotCloses.closeKind,
        qty: positionLotCloses.qty,
        fee: positionLotCloses.fee,
        feeCurrency: positionLotCloses.feeCurrency,
        closedAt: positionLotCloses.closedAt,
        closeOrderId: positionLotCloses.closeOrderId,
        fill: { ...projectionFillColumns, indexPrice: fills.indexPrice },
      })
      .from(positionLotCloses)
      .leftJoin(fills, eq(fills.id, positionLotCloses.closeFillId))
      .where(eq(positionLotCloses.lotId, genesis.id));
    if (gCloses.some((c) => c.closeKind !== 'fill' || !c.fill)) {
      out.push({ ...report, skipped: 'genesis_force_closed' });
      continue;
    }

    const usdQuoted = isUsdQuoted(
      refOf(account.exchange, first.lot.marketType, first.lot.symbol),
    );
    const realLots: ProjectionLot[] = g.rows.map((r) => ({
      ...toProjectionLot(r.lot),
      marginMode: toMode,
      remainingQty: num(r.lot.openQty),
      source: 'hoko',
    }));
    const replay = replayGenesisClosesOntoLots({
      lots: realLots,
      closes: gCloses.map((c) => {
        const f = c.fill as NonNullable<typeof c.fill>;
        return {
          fill: {
            ...toProjectionFill(f),
            indexPrice: f.indexPrice === null ? null : num(f.indexPrice),
          },
          qty: num(c.qty),
          fee: num(c.fee),
          feeCurrency: c.feeCurrency,
          closedAt: c.closedAt.getTime(),
          closeOrderId: c.closeOrderId,
        };
      }),
      usdQuoted,
      coinCurrency: coinPremiumCurrency(
        first.lot.marketType,
        first.lot.symbol,
        usdQuoted,
      ),
      hedged: account.perpPositionMode === 'hedge',
    });
    if (replay.unplaced > qtyTolerance(qty)) {
      out.push({ ...report, skipped: 'closes_dont_fit' });
      continue;
    }

    // 1. Undo the force-close and put the lots in their true bucket
    await conn
      .delete(positionLotCloses)
      .where(inArray(positionLotCloses.id, g.closeIds));
    for (const r of g.rows) {
      await conn
        .update(positionLots)
        .set({
          marginMode: toMode,
          source: 'hoko',
          orderId: r.fillOrderId,
          templateId: r.lot.templateId ?? r.templateId,
          remainingQty: r.lot.openQty,
          closedAt: null,
        })
        .where(eq(positionLots.id, r.lot.id));
    }
    // 3 (before the delete, or the cascade takes it). The real position's
    // first lot is its review row id; one that already has a note keeps it
    const firstLot = [...realLots].sort(fifoOrder)[0];
    if (firstLot) {
      await conn
        .update(tradeNotes)
        .set({ anchorLotId: firstLot.id })
        .where(
          and(
            eq(tradeNotes.anchorLotId, genesis.id),
            sql`not exists (select 1 from ${tradeNotes} n where n.anchor_lot_id = ${firstLot.id})`,
          ),
        );
    }
    // 2. The genesis goes; its closes are re-inserted on the real lots
    await conn
      .delete(positionLotCloses)
      .where(eq(positionLotCloses.lotId, genesis.id));
    await conn.delete(positionLots).where(eq(positionLots.id, genesis.id));
    await applyProjection(
      conn,
      {
        userId: account.userId,
        accountId: account.id,
        exchange: account.exchange,
        marketType: first.lot.marketType,
        symbol: first.lot.symbol,
        simulated: first.lot.simulated,
      },
      {
        lots: replay.lots,
        closes: replay.closes,
        warnings: [
          `[relabel] ${g.rows.length} lot(s) ${first.lot.side}/${first.lot.marginMode}→${toMode} qty=${qty} un-force-closed (round ${g.at.toISOString()}); genesis ${genesis.id} replaced, ${gCloses.length} close row(s) moved`,
        ],
      },
    );
    out.push({
      ...report,
      movedCloses: gCloses.length,
      newCloses: replay.closes.length,
      attributedCloses: replay.closes.filter((c) => c.pnlBasis === 'attributed')
        .length,
    });
  }
  return out;
}

/**
 * Legacy repair (for the #775 backfill script): recompute coin-margined
 * settlement write-off rows as attributed at the index price at settlement.
 *
 * Before #774, settlement write-offs booked in BTC/ETH always landed as
 * unknown; the index price column also only arrived with #774. The backfill
 * script first fills in `option_settlements.index_price`, then calls this:
 * for each settlement record that still has unknown write-off rows, is
 * booked in a non-USD-family currency and has a positive index price,
 * prorate `pnl × index_price` by the qty of **all write-off rows of that
 * record** (same as closeLotsForSettlement — prorating over only the unknown
 * rows would pile the whole PnL onto some batches).
 *
 * Runs in the caller's transaction (the script holds the ledger lock and
 * opens a transaction; dry-run rolls back).
 * @returns number of rows changed to attributed
 */
export async function reattributeSettlementCloses(
  account: Pick<AccountRow, 'id'>,
  conn: DbTx,
): Promise<number> {
  const rows = await conn
    .select({
      closeId: positionLotCloses.id,
      settlementId: optionSettlements.id,
      qty: positionLotCloses.qty,
      pnl: optionSettlements.pnl,
      pnlCurrency: optionSettlements.pnlCurrency,
      indexPrice: optionSettlements.indexPrice,
    })
    .from(positionLotCloses)
    .innerJoin(
      optionSettlements,
      eq(optionSettlements.id, positionLotCloses.settlementId),
    )
    .where(
      and(
        eq(positionLotCloses.exchangeAccountId, account.id),
        eq(positionLotCloses.closeKind, 'settlement'),
        eq(positionLotCloses.pnlBasis, 'unknown'),
        isNotNull(optionSettlements.indexPrice),
      ),
    );
  if (rows.length === 0) return 0;

  // The denominator is **all** write-off qty of the record (including those
  // already attributed); see the function comment
  const ids = [...new Set(rows.map((r) => r.settlementId))];
  const totals = new Map(
    (
      await conn
        .select({
          settlementId: positionLotCloses.settlementId,
          qty: sql<string>`sum(${positionLotCloses.qty}::numeric)`,
        })
        .from(positionLotCloses)
        .where(inArray(positionLotCloses.settlementId, ids))
        .groupBy(positionLotCloses.settlementId)
    ).map((r) => [r.settlementId, num(r.qty)]),
  );

  let changed = 0;
  for (const r of rows) {
    const pnl = Number(r.pnl);
    const usdRate = num(r.indexPrice);
    const total = totals.get(r.settlementId) ?? 0;
    if (
      isUsdCurrency(r.pnlCurrency) ||
      !r.pnlCurrency ||
      !Number.isFinite(pnl) ||
      !(usdRate > 0) ||
      !(total > 0)
    ) {
      continue;
    }
    const qty = num(r.qty);
    const coin: CoinPnl = {
      pnl: prorate(pnl, qty, total),
      currency: r.pnlCurrency,
      usdRate,
    };
    await conn
      .update(positionLotCloses)
      .set({
        realizedPnlUsd: dec(coin.pnl * usdRate, 8),
        feeUsd: '0',
        pnlBasis: 'attributed',
        ...coinColumns(coin),
      })
      .where(
        and(
          eq(positionLotCloses.id, r.closeId),
          eq(positionLotCloses.pnlBasis, 'unknown'),
        ),
      );
    changed += 1;
  }
  return changed;
}

// ---------- Ledger reads (shared by the coverage gate and pages) ----------

export interface LedgerPosition {
  symbol: string;
  side: 'long' | 'short';
  /**
   * One entry = one (side, margin mode) bucket (#586): cross long and
   * isolated long each get one
   */
  marginMode: MarginMode;
  /** Remaining qty attributable to fills (source ≠ genesis) */
  knownQty: number;
  /**
   * Remaining qty of unknown origin (genesis): we really don't know this
   * part's cost price
   */
  genesisQty: number;
  lots: {
    id: string;
    source: 'hoko' | 'external' | 'genesis';
    remainingQty: number;
    entryPrice: number | null;
    openedAt: number;
    orderId: string | null;
    templateId: string | null;
  }[];
}

/**
 * Current batch composition of an (account, symbol), bucketed by (side,
 * margin mode).
 *
 * This is the shared read source for `computeCoverage`'s `localKnown` and
 * perp TP/SL re-attach: "which batches make up this position, how much each,
 * at what cost" is **determinate** once the ledger lands — that's exactly
 * what lets `position_lots_ambiguous` unlock.
 *
 * The caller's positions carry a mode (perp_positions' unique key includes
 * it); pass the mode of the position whose batches you want; omitted returns
 * all buckets — **don't merge two buckets' lots and use them as one
 * position** (before #586 that was the only option, and re-attach rejected
 * whole orders over it).
 */
export async function loadLedgerPosition(
  exchangeAccountId: string,
  symbol: string,
  side?: 'long' | 'short',
  marginMode?: MarginMode,
): Promise<LedgerPosition[]> {
  const rows = await db
    .select()
    .from(positionLots)
    .where(
      and(
        eq(positionLots.exchangeAccountId, exchangeAccountId),
        eq(positionLots.symbol, symbol),
        gt(sql`${positionLots.remainingQty}::numeric`, 0),
        ...(side ? [eq(positionLots.side, side)] : []),
        ...(marginMode ? [eq(positionLots.marginMode, marginMode)] : []),
      ),
    )
    .orderBy(asc(positionLots.openedAt), asc(positionLots.id));

  const bySide = new Map<string, LedgerPosition>();
  for (const r of rows) {
    const key = `${r.side}:${r.marginMode}`;
    const slot = bySide.get(key) ?? {
      symbol,
      side: r.side,
      marginMode: r.marginMode,
      knownQty: 0,
      genesisQty: 0,
      lots: [],
    };
    const qty = num(r.remainingQty);
    if (r.source === 'genesis') slot.genesisQty += qty;
    else slot.knownQty += qty;
    slot.lots.push({
      id: r.id,
      source: r.source,
      remainingQty: qty,
      entryPrice: r.entryPrice === null ? null : num(r.entryPrice),
      openedAt: r.openedAt.getTime(),
      orderId: r.orderId,
      templateId: r.templateId,
    });
    bySide.set(key, slot);
  }
  return [...bySide.values()];
}

/**
 * Whether the ledger has started for this account.
 *
 * Coverage and the re-attach gate **must fail closed** on this: before the
 * ledger starts, "no batches" must not be read as "no local opening orders at
 * all" — that would show a normal position as "entirely opened externally"
 * and shut the re-attach entry entirely.
 */
export async function hasLedger(exchangeAccountId: string): Promise<boolean> {
  const [row] = await db
    .select({ ts: exchangeAccounts.lotsCursorTs })
    .from(exchangeAccounts)
    .where(eq(exchangeAccounts.id, exchangeAccountId));
  if (row?.ts) return true;
  // An empty cursor but existing batch rows (the first reconciliation seeded
  // genesis) also counts as started
  const [lot] = await db
    .select({ id: positionLots.id })
    .from(positionLots)
    .where(eq(positionLots.exchangeAccountId, exchangeAccountId))
    .limit(1);
  return lot !== undefined;
}
