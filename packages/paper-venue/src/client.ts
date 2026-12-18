/**
 * PaperTradingClient (#1898): `PrivateTradingClient` answered by Hoko's own
 * paper venue instead of an exchange (Discussion #1895).
 *
 * One instance = one paper wallet (the user) × one price source (the
 * exchange the adapter factory was registered as). The wallet is shared by
 * both sources (margin.ts' money model); positions, orders and fills are
 * per source, exactly as the api sees two separate exchange accounts.
 *
 * What happens where:
 * - Market orders and marketable limits fill **synchronously** in
 *   `placeOrder` against the live book (venue.ts `matchTaker` /
 *   `bookTakerFills`), under the wallet lock and the instrument's liquidity
 *   lock. Resting limits, triggers, funding and liquidation belong to the
 *   engine matcher (#1900), which calls the same venue.ts functions.
 * - Every network read (book, marks, settings) happens **before** the
 *   wallet lock (store.ts: the lock must never wait on a venue).
 * - Every write publishes id-only frames after commit (venue.ts
 *   `publishPaperEvents`); the `watch*` streams re-read and map them.
 *
 * One-way positions only (`getPerpPositionMode` → 'one_way'): one net
 * position per instrument, like the venues' net mode.
 *
 * Options (epic #1997, #2000): buyer-only, coin-margined, on the sources
 * whose options paper trades (`paperCoinBalancesOn`). They take their own
 * path below ("options") — a cash account in the settlement coin, no
 * margin, no leverage, no native TP/SL (the api's option TP/SL is platform
 * legs on the engine) — and never enter the perp paths: the store's perp
 * readers filter on `market_type`. A type-less `getOpenOrders` /
 * `getPositions` / `getFills` / `getOrderHistory` keeps meaning perps, as it
 * did before options existed, so no perp caller starts seeing option rows.
 *
 * Deliberately not implemented (the interface marks them optional and the
 * callers degrade honestly — listed in the PR):
 * `getPositionHistory` (review falls back to funding bills),
 * `getAccountTransfers` (today's PnL is live-only anyway),
 * `switchAccountMode` (no account modes), `amendConditionalAttachedTpsl`
 * (plan orders carry no native legs on paper; capability
 * `conditional.attachedTpSl: false`).
 */

import type { Db, Tx } from '@hoko/db';
import {
  type AccountMarginSummary,
  type AmendAttachedTpslRequest,
  type AmendConditionalOrderRequest,
  type AmendOrderRequest,
  type AmendPositionTpslRequest,
  type AttachedTpSl,
  type CancelPositionTpslRequest,
  type ConditionalOrder,
  type ConditionalOrderChildren,
  type ConditionalOrderState,
  type ConnectionStatus,
  ExchangeUnavailableError,
  type FundingPayment,
  InvalidOrderError,
  type MaxAvailableSize,
  type OptionSettlementRecord,
  OrderGoneError,
  type PerpLeverageSetting,
  type PerpMaxOpenQuery,
  type PerpMaxOpenSize,
  type PerpPositionMode,
  type PlaceConditionalOrderRequest,
  type PlaceOrderRequest,
  type PositionChange,
  type PrivateTradingClient,
  PushSubscription,
  type Subscription,
  type TradingEligibility,
  UnsupportedError,
} from '@hoko/exchange-adapters';
import {
  checkIsolatedMarginAdjust,
  checkOpen,
  checkOptionBuy,
  checkOptionSell,
  crossLiquidationPrice,
  floorToLot,
  isOnLot,
  isolatedLiquidationPrice,
  isPaperTriggerSource,
  maxNotionalForLeverage,
  maxOpenQty,
  type OptionRejectReason,
  optionOrderReserve,
  optionSettleCurrency,
  optionUnrealizedPnl,
  PAPER_COIN_CURRENCIES,
  PAPER_FEE_RATES,
  type PaperCoinCurrency,
  type PaperTriggerSource,
  positionInitialMargin,
  tickAt,
  unrealizedPnl,
} from '@hoko/paper-exchange';
import {
  type ApiKeyCheckResult,
  type Balance,
  type Fill,
  formatDecimal,
  type InstrumentMeta,
  type InstrumentRef,
  type MarketType,
  type Order,
  type Position,
  type PositionTpsl,
  snapDecimals,
} from '@hoko/schemas';
import {
  type PaperBus,
  type PaperKv,
  paperAccountChannel,
  paperLeverageKey,
} from './bus';
import {
  isOrderView,
  paperOptionCurrencyOf,
  toConditionalOrder,
  toPositionTpslLeg,
  toSchemaFill,
  toSchemaOrder,
} from './mapping';
import { type PaperMarket, paperRef, perpRef } from './market';
import {
  bookOptionTakerFills,
  loadOptionAccount,
  optionReserved,
  restingSellQty,
} from './options';
import {
  amendLiveOrder,
  ensureWallet,
  lockLiquidity,
  type NewPaperOrder,
  type PaperSource,
  type PaperWallet,
  paperInstrumentKey,
  readBalance,
  readBalances,
  readChildOrders,
  readFillById,
  readFillsBetween,
  readLedgerRows,
  readOpenOrders,
  readOpenPositionOf,
  readOpenPositions,
  readOptionSettlements,
  readOrder,
  readOrderByClientOrderId,
  readOrdersByIds,
  readOrdersUpdatedSince,
  readPositionFeesAndFunding,
  type StoredPaperOrder,
  type StoredPaperPosition,
  setOrderStatus,
  placeOrder as storePlaceOrder,
  updateOpenPosition,
  withWalletLock,
} from './store';
import {
  bookMid,
  bookTakerFills,
  loadAccount,
  matchRejection,
  matchTaker,
  openRejection,
  type PaperEvent,
  PaperRejection,
  publishPaperEvents,
  reduceOnlyQty,
  remainingQty,
  splitOpenClose,
} from './venue';

/**
 * Leverage of an instrument the user never set: the venues' common default
 * for USDT perps. Read by `getLeverage` callers only as a fallback; the
 * order path always sets leverage first (perp-order.ts).
 */
export const PAPER_DEFAULT_LEVERAGE = 10;

const LIVE = new Set(['pending', 'open', 'partiallyFilled']);

export interface PaperClientDeps {
  db: Db;
  bus: PaperBus;
  kv: PaperKv;
  market: PaperMarket;
  now?: () => number;
}

const dec = (n: number) => formatDecimal(n);

/**
 * The buyer-only rule's refusals in the venues' vocabulary: a buy the coin
 * cannot pay for reads as the venues' insufficient balance; a sell with
 * nothing (or not enough) to close is the reduce-only conflict a venue
 * reports for the same order.
 */
const OPTION_REJECT: Record<OptionRejectReason, InvalidOrderError['reason']> = {
  insufficient_balance: 'INSUFFICIENT_BALANCE',
  no_position: 'REDUCE_ONLY_CONFLICT',
  sell_exceeds_position: 'REDUCE_ONLY_CONFLICT',
};

function optionRejection(reason: OptionRejectReason): PaperRejection {
  return new PaperRejection(OPTION_REJECT[reason], reason);
}

/**
 * Whether the source's accounts show the coin balances (BTC / ETH): only
 * venues whose options paper trades. Bitget's paper account is perps only,
 * and listing the shared coin balance there too would show the same coins
 * on two accounts with nothing on one of them able to spend them.
 */
export function paperCoinBalancesOn(source: PaperSource): boolean {
  return source === 'okx' || source === 'deribit';
}

/**
 * Whether the source's paper account trades perps: Deribit's does not
 * (options only, `paperDeribitCapabilities`), so its account shows no USDT
 * row either — the USDT balance belongs to the perp accounts.
 */
export function paperPerpsOn(source: PaperSource): boolean {
  return source !== 'deribit';
}

export class PaperTradingClient implements PrivateTradingClient {
  readonly exchange: PaperSource;
  private readonly db: Db;
  private readonly bus: PaperBus;
  private readonly kv: PaperKv;
  private readonly market: PaperMarket;
  private readonly now: () => number;

  constructor(
    readonly userId: string,
    source: PaperSource,
    deps: PaperClientDeps,
  ) {
    this.exchange = source;
    this.db = deps.db;
    this.bus = deps.bus;
    this.kv = deps.kv;
    this.market = deps.market;
    this.now = deps.now ?? Date.now;
  }

  // —— plumbing ——————————————————————————————————————————————————

  private reject(reason: InvalidOrderError['reason'], msg: string): never {
    throw new InvalidOrderError(this.exchange, reason, `paper: ${msg}`, {
      code: msg,
    });
  }

  private rethrow(e: unknown): never {
    if (e instanceof PaperRejection) this.reject(e.reason, e.code);
    throw e;
  }

  /**
   * Validates the ref belongs to this client's source and is an option this
   * source trades on paper (`paperCoinBalancesOn`).
   */
  private optionSymbolOf(ref: InstrumentRef): string {
    if (ref.exchange !== this.exchange) {
      this.reject(
        'INSTRUMENT_NOT_FOUND',
        `ref is ${ref.exchange}, this paper account follows ${this.exchange}`,
      );
    }
    if (ref.marketType !== 'option' || !paperCoinBalancesOn(this.exchange)) {
      this.reject(
        'INSTRUMENT_NOT_FOUND',
        `paper trades no ${ref.marketType} on ${this.exchange}`,
      );
    }
    return ref.symbol;
  }

  /** `symbolOf` for the calls that serve both perps and options. */
  private anySymbolOf(ref: InstrumentRef): string {
    return ref.marketType === 'option'
      ? this.optionSymbolOf(ref)
      : this.symbolOf(ref);
  }

  /** Validates the ref belongs to this client's source and is a perp. */
  private symbolOf(ref: InstrumentRef): string {
    if (ref.exchange !== this.exchange) {
      this.reject(
        'INSTRUMENT_NOT_FOUND',
        `ref is ${ref.exchange}, this paper account follows ${this.exchange}`,
      );
    }
    if (ref.marketType !== 'perp') {
      this.reject('INSTRUMENT_NOT_FOUND', 'paper trading is perps only');
    }
    if (!paperPerpsOn(this.exchange)) {
      this.reject(
        'INSTRUMENT_NOT_FOUND',
        `paper trades no perps on ${this.exchange}`,
      );
    }
    return ref.symbol;
  }

  private wallet(): Promise<PaperWallet> {
    return ensureWallet(this.db, this.userId, this.now());
  }

  private async locked<T>(
    fn: (
      tx: Tx,
      wallet: PaperWallet,
    ) => Promise<{ value: T; events: PaperEvent[] }>,
  ): Promise<T> {
    let out: { value: T; events: PaperEvent[] };
    try {
      out = await withWalletLock(this.db, this.userId, fn, { now: this.now() });
    } catch (e) {
      this.rethrow(e);
    }
    await this.publish(out.events);
    return out.value;
  }

  private async publish(events: readonly PaperEvent[]): Promise<void> {
    if (events.length === 0) return;
    // A lost frame only delays a refresh (bus.ts); it must not turn a
    // committed write into a failed request
    await publishPaperEvents(
      this.bus,
      this.userId,
      this.exchange,
      events,
    ).catch(() => {});
  }

  /**
   * Marks of every open position of the wallet (both sources), fetched
   * before the lock. A failed read leaves that instrument out — loadAccount
   * then values it at entry (venue.ts `markOf`).
   */
  private async marks(): Promise<Map<string, number>> {
    const w = await this.wallet();
    const positions = await readOpenPositions(this.db, w.id);
    const out = new Map<string, number>();
    await Promise.all(
      positions.map(async (p) => {
        const mark = await this.markPrice(p.source, p.symbol).catch(
          () => undefined,
        );
        if (mark !== undefined) {
          out.set(paperInstrumentKey(p.source, p.symbol), mark);
        }
      }),
    );
    return out;
  }

  private async markPrice(
    source: PaperSource,
    symbol: string,
  ): Promise<number | undefined> {
    return (
      (await this.market.markPrice(source, symbol)) ??
      (await this.market.lastPrice(source, symbol))
    );
  }

  private async settingLeverage(
    symbol: string,
    marginMode: 'cross' | 'isolated',
  ): Promise<number | undefined> {
    const raw = await this.kv.get(
      paperLeverageKey(this.userId, this.exchange, symbol, marginMode),
    );
    const n = Number(raw);
    return raw !== null && n >= 1 ? n : undefined;
  }

  private snapPrice(
    meta: InstrumentMeta,
    price: number,
    rounding: 'nearest' | 'down' | 'up' = 'nearest',
  ): number {
    if (!(price > 0)) this.reject('PRICE_OUT_OF_RANGE', 'price must be > 0');
    const step = tickAt(meta, price);
    const tick = Number(step);
    if (!(tick > 0)) return price;
    const steps = price / tick;
    const n =
      rounding === 'down'
        ? Math.floor(steps + 1e-9)
        : rounding === 'up'
          ? Math.ceil(steps - 1e-9)
          : Math.round(steps);
    const snapped = snapDecimals(n * tick, step);
    if (!(snapped > 0)) this.reject('PRICE_OUT_OF_RANGE', 'price below tick');
    return snapped;
  }

  private checkQty(meta: InstrumentMeta, qty: number): void {
    if (!(qty > 0) || !isOnLot(qty, meta.lotSize)) {
      this.reject(
        'QTY_NOT_REPRESENTABLE',
        `qty ${qty} off lot ${meta.lotSize}`,
      );
    }
    if (qty < Number(meta.minTradeSize) - 1e-12) {
      this.reject('MIN_SIZE_NOT_MET', `qty ${qty} < ${meta.minTradeSize}`);
    }
  }

  private triggerSourceOf(source: string): PaperTriggerSource {
    if (!isPaperTriggerSource(source)) {
      // capabilities declare last / mark only (triggers.ts: an index
      // trigger would never be evaluated)
      this.reject('UNKNOWN', `trigger source ${source} not supported`);
    }
    return source;
  }

  private marginModeOf(
    mode: PlaceOrderRequest['marginMode'],
  ): 'cross' | 'isolated' {
    if (mode === 'cash') this.reject('UNKNOWN', 'cash mode is options only');
    return mode ?? 'cross';
  }

  /** Parent client order ids of attached legs, for the child-order view. */
  private async parentIds(
    conn: Db | Tx,
    walletId: string,
    rows: readonly StoredPaperOrder[],
  ): Promise<Map<string, string>> {
    const ids = [
      ...new Set(
        rows.map((r) => r.parentOrderId).filter((v): v is string => v !== null),
      ),
    ];
    const parents = await readOrdersByIds(conn, walletId, ids);
    return new Map(parents.map((p) => [p.id, p.clientOrderId]));
  }

  private async mapOrders(
    walletId: string,
    rows: readonly StoredPaperOrder[],
  ): Promise<Order[]> {
    const parents = await this.parentIds(this.db, walletId, rows);
    return rows.map((r) =>
      toSchemaOrder(
        r,
        r.parentOrderId ? parents.get(r.parentOrderId) : undefined,
      ),
    );
  }

  // —— credentials ———————————————————————————————————————————————

  async verifyCredentials(): Promise<ApiKeyCheckResult> {
    await this.wallet();
    return {
      valid: true,
      permissions: { read: true, trade: true, withdraw: false },
      ipWhitelisted: true,
    };
  }

  // —— account ———————————————————————————————————————————————————

  private async account() {
    const marks = await this.marks();
    const w = await this.wallet();
    const account = await loadAccount(this.db, w, marks);
    return { wallet: w, marks, ...account };
  }

  /**
   * The USDT row, like Bitget UTA's aggregated row: `total` is equity
   * (balance + unrealized PnL), `available` what a new order may use,
   * `walletBalance` the ledger balance.
   *
   * Sources that trade coin-margined options (`paperCoinBalancesOn`) add one
   * row per coin (epic #1997): the option pages size an order from the
   * settlement coin's row, and a missing row reads as "no balance". The coin
   * rows carry the ledger balance; `usdValue` is left out when the venue's
   * index is unavailable — 0 would read as a worthless balance.
   */
  async getBalances(): Promise<Balance[]> {
    const { state, wallet } = await this.account();
    const out: Balance[] = paperPerpsOn(this.exchange)
      ? [
          {
            currency: 'USDT',
            total: dec(state.totalEquity),
            available: dec(state.available),
            frozen: dec(Math.max(0, state.totalEquity - state.available)),
            usdValue: dec(state.totalEquity),
            walletBalance: dec(state.balance),
          },
        ]
      : [];
    if (!paperCoinBalancesOn(this.exchange)) return out;
    const balances = await readBalances(this.db, wallet.id, wallet.epoch);
    const rows = await Promise.all(
      PAPER_COIN_CURRENCIES.map(async (coin): Promise<Balance> => {
        const amount = balances[coin];
        const index = await this.market
          .indexPrice(this.exchange, coin)
          .catch(() => undefined);
        return {
          currency: coin,
          total: dec(amount),
          available: dec(amount),
          frozen: '0',
          ...(index !== undefined ? { usdValue: dec(amount * index) } : {}),
          walletBalance: dec(amount),
        };
      }),
    );
    out.push(...rows);
    return out;
  }

  async getAccountMargin(): Promise<AccountMarginSummary> {
    const { state } = await this.account();
    return {
      available: dec(state.available),
      equityUsd: dec(state.totalEquity),
      walletBalance: dec(state.balance),
    };
  }

  async getPositions(type?: MarketType): Promise<Position[]> {
    if (type === 'option') return this.optionPositions();
    if (type && type !== 'perp') return [];
    const { state, positions, marks, marked, wallet } = await this.account();
    const now = this.now();
    const mine = positions.filter((p) => p.source === this.exchange);
    const charges = await readPositionFeesAndFunding(
      this.db,
      wallet.id,
      wallet.epoch,
      mine.map((p) => p.id),
    );
    return mine.map((p) => {
      const mark =
        marks.get(paperInstrumentKey(p.source, p.symbol)) ??
        p.position.entryPrice;
      return this.toPosition(
        p,
        mark,
        state.crossWallet,
        marked,
        now,
        charges.get(p.id) ?? { fee: 0, funding: 0 },
      );
    });
  }

  private toPosition(
    p: StoredPaperPosition,
    mark: number,
    crossWallet: number,
    marked: { position: StoredPaperPosition['position']; markPrice: number }[],
    now: number,
    charges: { fee: number; funding: number },
  ): Position {
    const pos = p.position;
    const upnl = unrealizedPnl(pos, mark);
    /**
     * Realized on the exchanges' basis (2026-12-18): closing PnL + funding +
     * fees, with the three parts given (OKX `realizedPnl` / the Bitget
     * mapping), so the positions panel and the chart's entry-line card show
     * the same breakdown as on a live account. The stored column is closing
     * PnL only (fees excluded); the total used to be that alone, so the
     * opening fee never showed until a close and the card had no breakdown
     */
    const realized = p.realizedPnl + charges.funding + charges.fee;
    const margin =
      pos.marginMode === 'isolated'
        ? pos.isolatedMargin
        : positionInitialMargin(pos, mark);
    const liq =
      pos.marginMode === 'isolated'
        ? isolatedLiquidationPrice(pos)
        : crossLiquidationPrice({
            position: pos,
            crossWallet,
            others: marked.filter((m) => m.position !== pos),
          });
    // Breakeven: entry plus the taker fee of the open and the close, the
    // venues' bePx basis (paper fees are fixed, so this *is* the venue's
    // own number)
    const t = PAPER_FEE_RATES.taker;
    const breakEven =
      pos.side === 'long'
        ? (pos.entryPrice * (1 + t)) / (1 - t)
        : (pos.entryPrice * (1 - t)) / (1 + t);
    return {
      ref: perpRef(p.source, p.symbol),
      side: pos.side,
      quantity: dec(pos.qty),
      contracts: dec(pos.qty),
      notionalUsd: dec(pos.qty * mark),
      entryPrice: dec(pos.entryPrice),
      markPrice: dec(mark),
      unrealizedPnl: dec(upnl),
      ...(margin > 0 ? { unrealizedPnlRatio: dec(upnl / margin) } : {}),
      unrealizedPnlUsd: dec(upnl),
      realizedPnl: dec(realized),
      realizedPnlUsd: dec(realized),
      realizedPnlParts: {
        closingPnl: dec(p.realizedPnl),
        funding: dec(charges.funding),
        fee: dec(charges.fee),
      },
      leverage: pos.leverage,
      marginMode: pos.marginMode,
      ...(liq !== null && liq > 0 ? { liquidationPrice: dec(liq) } : {}),
      breakEvenPrice: dec(breakEven),
      marginUsed: dec(margin),
      openedTs: p.openedAt.getTime(),
      ts: now,
    };
  }

  /**
   * Leverage of one instrument. With an open position its leverage changes
   * in place (the venues allow it): cross only moves the number (and the
   * tier bound), isolated re-sizes the position's margin to the new initial
   * margin, taking the difference from — or giving it back to — the cross
   * wallet. The setting is also remembered (Redis, `paperLeverageKey`) for
   * the next position in that margin mode. `posSide` is ignored: one-way
   * mode has one multiplier (the interface's rule for non-hedge modes).
   */
  async setLeverage(
    ref: InstrumentRef,
    leverage: number,
    marginMode: 'cross' | 'isolated',
    _posSide?: 'long' | 'short',
  ): Promise<void> {
    const symbol = this.symbolOf(ref);
    const meta = await this.market.instrument(this.exchange, symbol);
    const max = meta.perp?.maxLeverage ?? 1;
    if (!(leverage >= 1) || leverage > max || !Number.isInteger(leverage)) {
      this.reject(
        'LEVERAGE_EXCEEDED',
        `leverage ${leverage} outside 1..${max}`,
      );
    }
    const marks = await this.marks();
    const mark = await this.markPrice(this.exchange, symbol).catch(
      () => undefined,
    );
    await this.locked(async (tx, wallet) => {
      const p = await readOpenPositionOf(tx, wallet.id, this.exchange, symbol);
      if (
        !p ||
        p.position.marginMode !== marginMode ||
        p.position.leverage === leverage
      ) {
        return { value: undefined, events: [] };
      }
      const price = mark ?? p.position.entryPrice;
      if (p.position.qty * price > maxNotionalForLeverage(leverage)) {
        throw openRejection('leverage_exceeds_tier');
      }
      let isolatedMargin: number | undefined;
      if (marginMode === 'isolated') {
        const target = (p.position.qty * p.position.entryPrice) / leverage;
        const delta = target - p.position.isolatedMargin;
        if (delta > 0) {
          const { state } = await loadAccount(tx, wallet, marks);
          if (delta > state.available) {
            throw openRejection('insufficient_margin');
          }
        }
        isolatedMargin = target;
      }
      await updateOpenPosition(tx, wallet, p.id, {
        leverage,
        ...(isolatedMargin !== undefined ? { isolatedMargin } : {}),
      });
      return {
        value: undefined,
        events: [
          { type: 'position', symbol, qty: p.position.qty, ts: this.now() },
          { type: 'balance' },
        ],
      };
    });
    await this.kv.set(
      paperLeverageKey(this.userId, this.exchange, symbol, marginMode),
      String(leverage),
    );
  }

  async getLeverage(
    ref: InstrumentRef,
    marginMode: 'cross' | 'isolated',
  ): Promise<PerpLeverageSetting> {
    const symbol = this.symbolOf(ref);
    const w = await this.wallet();
    const p = await readOpenPositionOf(this.db, w.id, this.exchange, symbol);
    const lev =
      p && p.position.marginMode === marginMode
        ? p.position.leverage
        : await this.settingLeverage(symbol, marginMode);
    return {
      ...(lev !== undefined ? { long: lev, short: lev } : {}),
      perSide: false,
      reduceOnlySupported: true,
      planReduceOnlySupported: true,
    };
  }

  async adjustPositionMargin(
    ref: InstrumentRef,
    params: {
      positionSide: 'long' | 'short';
      type: 'add' | 'reduce';
      amount: string;
    },
  ): Promise<void> {
    const symbol = this.symbolOf(ref);
    const amount = Number(params.amount);
    const marks = await this.marks();
    const mark = await this.markPrice(this.exchange, symbol).catch(
      () => undefined,
    );
    await this.locked(async (tx, wallet) => {
      const p = await readOpenPositionOf(tx, wallet.id, this.exchange, symbol);
      if (!p || p.position.side !== params.positionSide) {
        throw new PaperRejection('POSITION_NOT_FOUND', 'position_not_found');
      }
      const { state } = await loadAccount(tx, wallet, marks);
      const r = checkIsolatedMarginAdjust({
        position: p.position,
        markPrice: mark ?? p.position.entryPrice,
        type: params.type,
        amount,
        available: state.available,
      });
      if (!r.ok) {
        throw new PaperRejection(
          r.reason === 'insufficient_available'
            ? 'INSUFFICIENT_BALANCE'
            : r.reason === 'exceeds_reducible'
              ? 'MARGIN_ADJUST_EXCEEDED'
              : 'UNKNOWN',
          r.reason,
        );
      }
      await updateOpenPosition(tx, wallet, p.id, {
        isolatedMargin: r.newMargin,
      });
      return {
        value: undefined,
        events: [
          { type: 'position', symbol, qty: p.position.qty, ts: this.now() },
          { type: 'balance' },
        ],
      };
    });
  }

  async getPerpPositionMode(): Promise<PerpPositionMode> {
    return 'one_way';
  }

  /** Reduce-only plan orders are accepted (they fire clipped, venue.ts). */
  async planReduceOnlySupported(): Promise<boolean> {
    return true;
  }

  async getMaxAvailable(
    ref: InstrumentRef,
    _opts?: { marginMode?: 'cross' | 'isolated' | 'cash' },
  ): Promise<MaxAvailableSize> {
    if (ref.marketType === 'option') return this.optionMaxAvailable(ref);
    const { state } = await this.account();
    const avail = dec(state.available);
    return { buy: avail, sell: avail };
  }

  async getPerpMaxOpen(
    ref: InstrumentRef,
    query: PerpMaxOpenQuery,
  ): Promise<PerpMaxOpenSize> {
    const symbol = this.symbolOf(ref);
    const meta = await this.market.instrument(this.exchange, symbol);
    const price =
      (query.price !== undefined ? Number(query.price) : undefined) ??
      (await this.markPrice(this.exchange, symbol));
    if (!(price !== undefined && price > 0)) return {};
    const { state, wallet } = await this.account();
    const p = await readOpenPositionOf(
      this.db,
      wallet.id,
      this.exchange,
      symbol,
    );
    const position = p ? { side: p.position.side, qty: p.position.qty } : null;
    const side = (s: 'buy' | 'sell', leverage: number) =>
      dec(
        maxOpenQty({
          side: s,
          available: state.available,
          price,
          leverage,
          lotSize: meta.lotSize,
          position,
        }),
      );
    return {
      buy: side('buy', query.leverage.long),
      sell: side('sell', query.leverage.short),
    };
  }

  async getTakerFeeRate(ref: InstrumentRef): Promise<number | undefined> {
    this.symbolOf(ref);
    return PAPER_FEE_RATES.taker;
  }

  async getTradingEligibility(type: MarketType): Promise<TradingEligibility> {
    if (type === 'option' && paperCoinBalancesOn(this.exchange)) {
      return { eligible: true, mode: 'paper' };
    }
    return type === 'perp'
      ? { eligible: true, mode: 'paper' }
      : {
          eligible: false,
          mode: 'paper',
          switchable: false,
          blockedReason: 'paper trading is perps only',
        };
  }

  // —— orders ————————————————————————————————————————————————————

  async placeOrder(req: PlaceOrderRequest): Promise<Order> {
    if (req.ref.marketType === 'option') return this.placeOptionOrder(req);
    const symbol = this.symbolOf(req.ref);
    const meta = await this.market.instrument(this.exchange, symbol);
    const marginMode = this.marginModeOf(req.marginMode);
    let qty = Number(req.quantity);
    this.checkQty(meta, qty);
    if (req.type === 'limit' && req.price === undefined) {
      this.reject('PRICE_OUT_OF_RANGE', 'limit order without price');
    }
    const price =
      req.type === 'limit'
        ? this.snapPrice(meta, Number(req.price), req.priceRounding)
        : null;
    const tif =
      req.type === 'market'
        ? null
        : req.timeInForce === 'postOnly'
          ? ('post_only' as const)
          : (req.timeInForce ?? 'gtc');
    const tp = req.attached?.takeProfit;
    const sl = req.attached?.stopLoss;
    for (const leg of [tp, sl]) {
      if (leg) this.triggerSourceOf(leg.source);
    }

    // —— network reads, before the lock ——
    const [book, marks, setting] = await Promise.all([
      this.market.orderBook(this.exchange, symbol),
      this.marks(),
      this.settingLeverage(symbol, marginMode),
    ]);
    const now = this.now();
    const mid = bookMid(book);
    const refPrice = price ?? mid;
    if (refPrice !== null)
      this.checkAttachedDirection(req.side, refPrice, tp, sl);

    const placed = await this.locked(async (tx, wallet) => {
      const position = await readOpenPositionOf(
        tx,
        wallet.id,
        this.exchange,
        symbol,
      );
      if (req.reduceOnly) {
        qty = reduceOnlyQty(req.side, qty, position, meta.lotSize);
      }
      const split = splitOpenClose(req.side, qty, position);
      if (
        position &&
        split.openQty > 0 &&
        position.position.marginMode !== marginMode
      ) {
        // One position per instrument: an opening order in the other margin
        // mode would silently land in the existing position's mode
        // (applyFill inherits it). The venues keep such positions apart;
        // paper refuses instead of mixing them
        throw new PaperRejection('UNKNOWN', 'margin_mode_conflict');
      }
      const leverage =
        position?.position.leverage ??
        setting ??
        Math.min(PAPER_DEFAULT_LEVERAGE, meta.perp?.maxLeverage ?? 1);

      const consumed = await lockLiquidity(tx, this.exchange, symbol, now);
      const match = matchTaker({
        side: req.side,
        orderType: req.type,
        price,
        timeInForce: tif,
        qty,
        book,
        instrument: meta,
        consumed,
        now,
      });
      // post-only that would take / FOK that cannot fill: the venues accept
      // and immediately cancel (OKX state=canceled); everything else is a
      // synchronous rejection, nothing stored
      const cancelAfterAccept =
        !match.ok &&
        (match.reason === 'post_only_would_take' ||
          match.reason === 'fok_unfilled');
      if (!match.ok && !cancelAfterAccept) throw matchRejection(match.reason);

      if (!req.reduceOnly && match.ok) {
        const { state } = await loadAccount(tx, wallet, marks);
        const maxLeverage = meta.perp?.maxLeverage ?? leverage;
        const fillSplit = splitOpenClose(req.side, match.filledQty, position);
        const c1 = checkOpen({
          available: state.available,
          openQty: fillSplit.openQty,
          price: match.avgPrice || (refPrice ?? 0),
          leverage,
          maxLeverage,
          existingQty: fillSplit.sameSideQty,
        });
        if (!c1.ok) throw openRejection(c1.reason);
        const restOpen =
          tif === 'ioc' || req.type === 'market'
            ? 0
            : Math.max(0, split.openQty - fillSplit.openQty);
        const c2 = checkOpen({
          available: state.available - c1.required,
          openQty: restOpen,
          price: price ?? 0,
          leverage,
          maxLeverage,
          existingQty: fillSplit.sameSideQty + fillSplit.openQty,
        });
        if (!c2.ok) throw openRejection(c2.reason);
      }

      const row: NewPaperOrder = {
        source: this.exchange,
        symbol,
        clientOrderId: req.clientOrderId,
        kind: 'regular',
        side: req.side,
        orderType: req.type,
        timeInForce: tif,
        price,
        quantity: qty,
        reduceOnly: req.reduceOnly ?? false,
        leverage,
        marginMode,
        status: 'open',
      };
      const ins = await storePlaceOrder(tx, wallet, row);
      if (!ins.ok) {
        throw new PaperRejection(
          'DUPLICATE_CLIENT_ORDER_ID',
          'duplicate_client_order_id',
        );
      }
      let order = ins.order;
      const events: PaperEvent[] = [{ type: 'order', orderId: order.id }];
      for (const [role, spec] of [
        ['tp', tp],
        ['sl', sl],
      ] as const) {
        if (!spec) continue;
        const leg = await this.insertLeg(tx, wallet, order, role, spec, meta);
        events.push({ type: 'order', orderId: leg.id });
      }
      if (!match.ok) {
        order =
          (await setOrderStatus(tx, wallet, order.id, 'canceled', {
            reason: match.reason,
          })) ?? order;
        return { value: order, events };
      }
      if (match.fills.length > 0) {
        const booked = await bookTakerFills(tx, wallet, order, match, {
          refMid: mid,
          now,
        });
        order = booked.order;
        events.push(...booked.events);
      }
      if ((req.type === 'market' || tif === 'ioc') && LIVE.has(order.status)) {
        order =
          (await setOrderStatus(tx, wallet, order.id, 'canceled', {
            reason: 'ioc_remainder',
          })) ?? order;
      }
      return { value: order, events };
    });
    return toSchemaOrder(placed);
  }

  /**
   * TP above / SL below the reference price for a buy (the reverse for a
   * sell) — otherwise it would fire on acceptance. OKX rejects the same
   * with 51277–51280 (TRIGGER_PRICE_INVALID).
   */
  private checkAttachedDirection(
    side: 'buy' | 'sell',
    ref: number,
    tp: AttachedTpSl | undefined,
    sl: AttachedTpSl | undefined,
  ): void {
    const up = side === 'buy';
    if (tp && Number(tp.triggerPrice) > ref !== up) {
      this.reject('TRIGGER_PRICE_INVALID', 'take-profit on the wrong side');
    }
    if (sl && Number(sl.triggerPrice) < ref !== up) {
      this.reject('TRIGGER_PRICE_INVALID', 'stop-loss on the wrong side');
    }
  }

  private async insertLeg(
    tx: Tx,
    wallet: PaperWallet,
    parent: StoredPaperOrder,
    role: 'tp' | 'sl',
    spec: AttachedTpSl,
    meta: InstrumentMeta,
  ): Promise<StoredPaperOrder> {
    if (spec.execution === 'limit' && !(Number(spec.price) > 0)) {
      throw new PaperRejection('UNKNOWN', 'attached_limit_without_price');
    }
    const existing = await readChildOrders(tx, wallet.id, parent.id);
    const n = existing.filter((l) => l.tpslRole === role).length;
    const r = await storePlaceOrder(tx, wallet, {
      source: parent.source,
      symbol: parent.symbol,
      // Suffix keeps legs unique per wallet; a re-added leg gets the next n
      clientOrderId: `${parent.clientOrderId}:${role}${n === 0 ? '' : `:${n}`}`,
      kind: 'attached_tpsl',
      side: parent.side === 'buy' ? 'sell' : 'buy',
      orderType: spec.execution,
      timeInForce: spec.execution === 'limit' ? 'gtc' : null,
      price:
        spec.execution === 'limit'
          ? this.snapPrice(meta, Number(spec.price))
          : null,
      quantity: parent.quantity,
      triggerPrice: this.snapPrice(meta, Number(spec.triggerPrice)),
      triggerSource: this.triggerSourceOf(spec.source),
      tpslRole: role,
      parentOrderId: parent.id,
      reduceOnly: true,
      leverage: parent.leverage,
      marginMode: parent.marginMode,
      status: 'pending',
    });
    if (!r.ok) {
      throw new PaperRejection(
        'DUPLICATE_CLIENT_ORDER_ID',
        'duplicate_leg_client_order_id',
      );
    }
    return r.order;
  }

  /**
   * Amends a resting regular limit order. A new price that crosses the book
   * takes liquidity right away, like on the venues; margin is re-checked
   * with this order's own reservation released first.
   */
  async amendOrder(req: AmendOrderRequest): Promise<void> {
    if (req.ref.marketType === 'option') return this.amendOptionOrder(req);
    const symbol = this.symbolOf(req.ref);
    const meta = await this.market.instrument(this.exchange, symbol);
    const newQty =
      req.newQuantity !== undefined ? Number(req.newQuantity) : undefined;
    if (newQty !== undefined) this.checkQty(meta, newQty);
    const newPrice =
      req.newPrice !== undefined
        ? this.snapPrice(meta, Number(req.newPrice), req.priceRounding)
        : undefined;
    const [book, marks] = await Promise.all([
      this.market.orderBook(this.exchange, symbol),
      this.marks(),
    ]);
    const now = this.now();
    await this.locked(async (tx, wallet) => {
      const order = await this.findOrder(tx, wallet, req);
      if (!order || !LIVE.has(order.status) || !isOrderView(order)) {
        throw new OrderGoneError(this.exchange, 'paper: order not live');
      }
      if (order.orderType !== 'limit') {
        throw new PaperRejection('UNKNOWN', 'only limit orders amend');
      }
      if (
        (newPrice === undefined || newPrice === order.price) &&
        (newQty === undefined || newQty === order.quantity)
      ) {
        throw new PaperRejection('AMEND_NO_CHANGE', 'amend_no_change');
      }
      if (newQty !== undefined && newQty <= order.filledQuantity) {
        throw new PaperRejection('UNKNOWN', 'qty_below_filled');
      }
      const amended = await amendLiveOrder(tx, wallet, order.id, {
        ...(newPrice !== undefined ? { price: newPrice } : {}),
        ...(newQty !== undefined ? { quantity: newQty } : {}),
      });
      if (!amended) throw new OrderGoneError(this.exchange, 'paper: gone');
      const events: PaperEvent[] = [{ type: 'order', orderId: order.id }];
      const position = await readOpenPositionOf(
        tx,
        wallet.id,
        this.exchange,
        symbol,
      );
      if (!amended.reduceOnly) {
        const { state } = await loadAccount(tx, wallet, marks, {
          excludeOrderId: order.id,
        });
        const split = splitOpenClose(
          amended.side,
          remainingQty(amended),
          position,
        );
        const c = checkOpen({
          available: state.available,
          openQty: split.openQty,
          price: amended.price ?? 0,
          leverage: amended.leverage,
          maxLeverage: meta.perp?.maxLeverage ?? amended.leverage,
          existingQty: split.sameSideQty,
        });
        if (!c.ok) throw openRejection(c.reason);
      }
      const consumed = await lockLiquidity(tx, this.exchange, symbol, now);
      const match = matchTaker({
        side: amended.side,
        orderType: 'limit',
        price: amended.price,
        timeInForce: amended.timeInForce === 'post_only' ? 'post_only' : 'gtc',
        qty: remainingQty(amended),
        book,
        instrument: meta,
        consumed,
        now,
      });
      if (!match.ok) {
        if (match.reason === 'post_only_would_take') {
          await setOrderStatus(tx, wallet, order.id, 'canceled', {
            reason: match.reason,
          });
          return { value: undefined, events };
        }
        throw matchRejection(match.reason);
      }
      if (match.fills.length > 0) {
        const booked = await bookTakerFills(tx, wallet, amended, match, {
          refMid: bookMid(book),
          now,
        });
        events.push(...booked.events);
      }
      return { value: undefined, events };
    });
  }

  private async findOrder(
    conn: Db | Tx,
    wallet: PaperWallet,
    id: { orderId?: string; clientOrderId?: string },
  ): Promise<StoredPaperOrder | null> {
    if (id.orderId) {
      // Not a uuid → cannot be a paper id (and would make Postgres throw)
      if (!UUID.test(id.orderId)) return null;
      return readOrder(conn, wallet.id, id.orderId);
    }
    if (id.clientOrderId) {
      return readOrderByClientOrderId(conn, wallet.id, id.clientOrderId);
    }
    return null;
  }

  async cancelOrder(
    ref: InstrumentRef,
    id: { orderId?: string; clientOrderId?: string },
  ): Promise<void> {
    this.anySymbolOf(ref);
    await this.locked(async (tx, wallet) => {
      const order = await this.findOrder(tx, wallet, id);
      if (!order || !isOrderView(order) || order.source !== this.exchange) {
        throw new OrderGoneError(this.exchange, 'paper: order not found');
      }
      const canceled = await setOrderStatus(tx, wallet, order.id, 'canceled', {
        reason: 'user',
      });
      if (!canceled) {
        throw new OrderGoneError(this.exchange, 'paper: order already final');
      }
      const events: PaperEvent[] = [{ type: 'order', orderId: order.id }];
      // Legs of an entry that never filled protect nothing: they go with it
      // (the venues drop attached TP/SL with an unfilled parent). A partly
      // filled entry keeps them for the filled part.
      if (canceled.filledQuantity <= 0) {
        for (const leg of await readChildOrders(tx, wallet.id, order.id)) {
          if (leg.status !== 'pending') continue;
          await setOrderStatus(tx, wallet, leg.id, 'canceled', {
            reason: 'parent_canceled',
          });
          events.push({ type: 'order', orderId: leg.id });
        }
      }
      return { value: undefined, events };
    });
  }

  async getOrder(
    ref: InstrumentRef,
    id: { orderId?: string; clientOrderId?: string },
  ): Promise<Order> {
    this.anySymbolOf(ref);
    const w = await this.wallet();
    const order = await this.findOrder(this.db, w, id);
    if (!order || !isOrderView(order) || order.source !== this.exchange) {
      throw new OrderGoneError(this.exchange, 'paper: order not found');
    }
    const [mapped] = await this.mapOrders(w.id, [order]);
    return mapped as Order;
  }

  async getOpenOrders(type?: MarketType): Promise<Order[]> {
    const marketType = type ?? 'perp';
    if (marketType !== 'perp' && marketType !== 'option') return [];
    if (marketType === 'option' && !paperCoinBalancesOn(this.exchange)) {
      return [];
    }
    const w = await this.wallet();
    const rows = (await readOpenOrders(this.db, w, { marketType })).filter(
      (o) => o.source === this.exchange && isOrderView(o),
    );
    return this.mapOrders(w.id, rows);
  }

  async getFills(params: {
    since: number;
    until?: number;
    type?: MarketType;
    deep?: boolean;
  }): Promise<Fill[]> {
    const marketType = params.type ?? 'perp';
    if (marketType !== 'perp' && marketType !== 'option') return [];
    const w = await this.wallet();
    const fills = await readFillsBetween(this.db, w.id, w.epoch, {
      since: new Date(params.since),
      ...(params.until !== undefined ? { until: new Date(params.until) } : {}),
      source: this.exchange,
      marketType,
    });
    const orders = await readOrdersByIds(this.db, w.id, [
      ...new Set(fills.map((f) => f.orderId)),
    ]);
    const byId = new Map(orders.map((o) => [o.id, o]));
    return fills.map((f) => toSchemaFill(f, byId.get(f.orderId)));
  }

  /** Terminal orders (and fired children) touched since `since`. */
  async getOrderHistory(params: {
    since: number;
    type?: MarketType;
    deep?: boolean;
  }): Promise<Order[]> {
    const marketType = params.type ?? 'perp';
    if (marketType !== 'perp' && marketType !== 'option') return [];
    const w = await this.wallet();
    const rows = (
      await readOrdersUpdatedSince(this.db, w, new Date(params.since), {
        source: this.exchange,
        marketType,
      })
    ).filter((o) => isOrderView(o) && !LIVE.has(o.status));
    return this.mapOrders(w.id, rows);
  }

  async getFundingHistory(params: {
    since: number;
    type?: MarketType;
    strict?: boolean;
  }): Promise<FundingPayment[]> {
    if (params.type && params.type !== 'perp') return [];
    const w = await this.wallet();
    const rows = await readLedgerRows(this.db, w.id, w.epoch, {
      type: 'funding',
      since: new Date(params.since),
    });
    const prefix = `${this.exchange}:`;
    return rows
      .filter((r) => r.instrument?.startsWith(prefix))
      .map((r) => ({
        ref: perpRef(this.exchange, (r.instrument ?? '').slice(prefix.length)),
        recordId: r.key,
        amount: dec(r.amount),
        currency: 'USDT',
        ts: r.ts,
      }));
  }

  // —— options (epic #1997) ———————————————————————————————————————

  /**
   * The option's paper instrument and settlement coin. The coin is the
   * instrument's (`optionSettleCurrency`); `toPaperOptionInstrument` only
   * lets through options whose coin the wallet holds, so a null here means
   * the instrument list changed under us.
   */
  private async optionMeta(
    symbol: string,
  ): Promise<{ meta: InstrumentMeta; currency: PaperCoinCurrency }> {
    const meta = await this.market.optionInstrument(this.exchange, symbol);
    const currency = optionSettleCurrency(meta);
    if (!currency) {
      this.reject(
        'INSTRUMENT_NOT_FOUND',
        `${symbol} settles in ${meta.settle}`,
      );
    }
    return { meta, currency };
  }

  /**
   * Buyer-only option order (options.ts rules):
   * - a **buy** opens or adds; premium + fee must fit the coin's available
   *   balance (cash minus resting buys' reservations), and a resting
   *   remainder must fit too;
   * - a **sell** only closes: at most the position minus sells already
   *   resting. `reduceOnly` clips to that room (the venues' reduce-only
   *   behavior); without it a sell beyond the room is refused — never a
   *   short;
   * - no attached TP/SL (capability `orders.attachedTpSl.option: false`;
   *   the api puts option protection on platform legs).
   *
   * Matching is the perp book walk unchanged (marketable part at placement,
   * beyond visible depth is refused); fees and cash go to the settlement coin.
   */
  private async placeOptionOrder(req: PlaceOrderRequest): Promise<Order> {
    const symbol = this.optionSymbolOf(req.ref);
    if (req.attached?.takeProfit || req.attached?.stopLoss) {
      this.reject('UNKNOWN', 'option orders take no attached TP/SL');
    }
    const { meta, currency } = await this.optionMeta(symbol);
    let qty = Number(req.quantity);
    this.checkQty(meta, qty);
    if (req.type === 'limit' && req.price === undefined) {
      this.reject('PRICE_OUT_OF_RANGE', 'limit order without price');
    }
    const price =
      req.type === 'limit'
        ? this.snapPrice(meta, Number(req.price), req.priceRounding)
        : null;
    const tif =
      req.type === 'market'
        ? null
        : req.timeInForce === 'postOnly'
          ? ('post_only' as const)
          : (req.timeInForce ?? 'gtc');
    if (req.side === 'buy' && req.reduceOnly) {
      // A long-only book has nothing a buy could reduce
      throw new InvalidOrderError(
        this.exchange,
        'REDUCE_ONLY_CONFLICT',
        'paper: a reduce-only buy on a long-only option',
        { code: 'reduce_only_no_position' },
      );
    }

    // —— network reads, before the lock ——
    const book = await this.market.orderBook(this.exchange, symbol, 'option');
    const now = this.now();
    const mid = bookMid(book);

    const placed = await this.locked(async (tx, wallet) => {
      const account = await loadOptionAccount(tx, wallet, currency);
      if (req.side === 'sell') {
        const position = await readOpenPositionOf(
          tx,
          wallet.id,
          this.exchange,
          symbol,
        );
        const held = position?.position.qty ?? 0;
        const resting = restingSellQty(account.openOrders, symbol);
        const room = floorToLot(Math.max(0, held - resting), meta.lotSize);
        if (req.reduceOnly && qty > room && room > 0) qty = room;
        const c = checkOptionSell({
          qty,
          positionQty: held,
          restingSellQty: resting,
        });
        if (!c.ok) throw optionRejection(c.reason);
      }

      const consumed = await lockLiquidity(tx, this.exchange, symbol, now);
      const match = matchTaker({
        side: req.side,
        orderType: req.type,
        price,
        timeInForce: tif,
        qty,
        book,
        instrument: meta,
        consumed,
        now,
      });
      const cancelAfterAccept =
        !match.ok &&
        (match.reason === 'post_only_would_take' ||
          match.reason === 'fok_unfilled');
      if (!match.ok && !cancelAfterAccept) throw matchRejection(match.reason);

      if (req.side === 'buy' && match.ok) {
        const c1 = checkOptionBuy({
          available: account.available,
          qty: match.filledQty,
          price: match.avgPrice,
        });
        if (!c1.ok) throw optionRejection(c1.reason);
        const restQty =
          tif === 'ioc' || req.type === 'market'
            ? 0
            : Math.max(0, qty - match.filledQty);
        if (
          price !== null &&
          optionOrderReserve(restQty, price) >
            account.available - c1.required + 1e-12
        ) {
          throw optionRejection('insufficient_balance');
        }
      }

      const row: NewPaperOrder = {
        source: this.exchange,
        symbol,
        marketType: 'option',
        clientOrderId: req.clientOrderId,
        kind: 'regular',
        side: req.side,
        orderType: req.type,
        timeInForce: tif,
        price,
        quantity: qty,
        reduceOnly: req.reduceOnly ?? false,
        // Paid in full: no leverage, no margin mode (options.ts)
        leverage: 1,
        marginMode: 'cross',
        status: 'open',
      };
      const ins = await storePlaceOrder(tx, wallet, row);
      if (!ins.ok) {
        throw new PaperRejection(
          'DUPLICATE_CLIENT_ORDER_ID',
          'duplicate_client_order_id',
        );
      }
      let order = ins.order;
      const events: PaperEvent[] = [{ type: 'order', orderId: order.id }];
      if (!match.ok) {
        order =
          (await setOrderStatus(tx, wallet, order.id, 'canceled', {
            reason: match.reason,
          })) ?? order;
        return { value: order, events };
      }
      if (match.fills.length > 0) {
        const booked = await bookOptionTakerFills(tx, wallet, order, match, {
          refMid: mid,
          now,
          currency,
        });
        order = booked.order;
        events.push(...booked.events);
      }
      if ((req.type === 'market' || tif === 'ioc') && LIVE.has(order.status)) {
        order =
          (await setOrderStatus(tx, wallet, order.id, 'canceled', {
            reason: 'ioc_remainder',
          })) ?? order;
      }
      return { value: order, events };
    });
    return toSchemaOrder(placed);
  }

  /**
   * Amends a resting option limit. The buyer-only rule and the coin balance
   * are re-checked with this order's own claim released first; a new price
   * that crosses the book takes liquidity right away (as on perps).
   */
  private async amendOptionOrder(req: AmendOrderRequest): Promise<void> {
    const symbol = this.optionSymbolOf(req.ref);
    const { meta, currency } = await this.optionMeta(symbol);
    const newQty =
      req.newQuantity !== undefined ? Number(req.newQuantity) : undefined;
    if (newQty !== undefined) this.checkQty(meta, newQty);
    const newPrice =
      req.newPrice !== undefined
        ? this.snapPrice(meta, Number(req.newPrice), req.priceRounding)
        : undefined;
    const book = await this.market.orderBook(this.exchange, symbol, 'option');
    const now = this.now();
    await this.locked(async (tx, wallet) => {
      const order = await this.findOrder(tx, wallet, req);
      if (
        order?.marketType !== 'option' ||
        !LIVE.has(order.status) ||
        !isOrderView(order)
      ) {
        throw new OrderGoneError(this.exchange, 'paper: order not live');
      }
      if (order.orderType !== 'limit') {
        throw new PaperRejection('UNKNOWN', 'only limit orders amend');
      }
      if (
        (newPrice === undefined || newPrice === order.price) &&
        (newQty === undefined || newQty === order.quantity)
      ) {
        throw new PaperRejection('AMEND_NO_CHANGE', 'amend_no_change');
      }
      if (newQty !== undefined && newQty <= order.filledQuantity) {
        throw new PaperRejection('UNKNOWN', 'qty_below_filled');
      }
      const account = await loadOptionAccount(tx, wallet, currency, {
        excludeOrderId: order.id,
      });
      const amended = await amendLiveOrder(tx, wallet, order.id, {
        ...(newPrice !== undefined ? { price: newPrice } : {}),
        ...(newQty !== undefined ? { quantity: newQty } : {}),
      });
      if (!amended) throw new OrderGoneError(this.exchange, 'paper: gone');
      const rest = remainingQty(amended);
      if (amended.side === 'sell') {
        const position = await readOpenPositionOf(
          tx,
          wallet.id,
          this.exchange,
          symbol,
        );
        const c = checkOptionSell({
          qty: rest,
          positionQty: position?.position.qty ?? 0,
          restingSellQty: restingSellQty(account.openOrders, symbol, {
            excludeOrderId: order.id,
          }),
        });
        if (!c.ok) throw optionRejection(c.reason);
      } else if (
        optionOrderReserve(rest, amended.price ?? 0) >
        account.available + 1e-12
      ) {
        throw optionRejection('insufficient_balance');
      }
      const events: PaperEvent[] = [{ type: 'order', orderId: order.id }];
      const consumed = await lockLiquidity(tx, this.exchange, symbol, now);
      const match = matchTaker({
        side: amended.side,
        orderType: 'limit',
        price: amended.price,
        timeInForce: amended.timeInForce === 'post_only' ? 'post_only' : 'gtc',
        qty: rest,
        book,
        instrument: meta,
        consumed,
        now,
      });
      if (!match.ok) {
        if (match.reason === 'post_only_would_take') {
          await setOrderStatus(tx, wallet, order.id, 'canceled', {
            reason: match.reason,
          });
          return { value: undefined, events };
        }
        throw matchRejection(match.reason);
      }
      if (match.fills.length > 0) {
        const booked = await bookOptionTakerFills(tx, wallet, amended, match, {
          refMid: bookMid(book),
          now,
          currency,
        });
        events.push(...booked.events);
      }
      return { value: undefined, events };
    });
  }

  /**
   * `buy` = what the settlement coin can still spend (the option pages read
   * it as a coin amount and size from it, epic #1997); `sell` = the
   * position's coins not yet claimed by a resting sell.
   */
  private async optionMaxAvailable(
    ref: InstrumentRef,
  ): Promise<MaxAvailableSize> {
    const symbol = this.optionSymbolOf(ref);
    const { currency } = await this.optionMeta(symbol);
    const w = await this.wallet();
    const [cash, open, position] = await Promise.all([
      readBalance(this.db, w.id, w.epoch, currency),
      readOpenOrders(this.db, w, { marketType: 'option' }),
      readOpenPositionOf(this.db, w.id, this.exchange, symbol),
    ]);
    const available = Math.max(0, cash - optionReserved(open, currency));
    const free = Math.max(
      0,
      (position?.position.qty ?? 0) - restingSellQty(open, symbol),
    );
    return { buy: dec(available), sell: dec(free) };
  }

  /**
   * Open option positions of this source, valued at the option's mark (the
   * venue's, falling back to last; entry when neither is available — zero
   * PnL rather than a made-up one). PnL is in the settlement coin, with a
   * USD figure at the coin's index when the venue gives one (the OKX
   * mapping's rule: better missing than wrong).
   */
  private async optionPositions(): Promise<Position[]> {
    if (!paperCoinBalancesOn(this.exchange)) return [];
    const w = await this.wallet();
    const rows = (
      await readOpenPositions(this.db, w.id, { marketType: 'option' })
    ).filter((p) => p.source === this.exchange);
    const now = this.now();
    const index = new Map<PaperCoinCurrency, number | undefined>();
    for (const coin of PAPER_COIN_CURRENCIES) {
      if (rows.some((p) => paperOptionCurrencyOf(p.symbol) === coin)) {
        index.set(
          coin,
          await this.market
            .indexPrice(this.exchange, coin)
            .catch(() => undefined),
        );
      }
    }
    return Promise.all(
      rows.map(async (p): Promise<Position> => {
        const pos = p.position;
        const mark =
          (await this.market
            .markPrice(this.exchange, p.symbol, 'option')
            .catch(() => undefined)) ??
          (await this.market
            .lastPrice(this.exchange, p.symbol, 'option')
            .catch(() => undefined)) ??
          pos.entryPrice;
        const meta = await this.market
          .optionInstrument(this.exchange, p.symbol)
          .catch(() => undefined);
        const multiplier = Number(meta?.contractMultiplier);
        const coin = paperOptionCurrencyOf(p.symbol);
        const idx = coin ? index.get(coin) : undefined;
        const upnl = optionUnrealizedPnl(pos, mark);
        const cost = pos.qty * pos.entryPrice;
        return {
          ref: paperRef(this.exchange, p.symbol, 'option'),
          side: 'long',
          quantity: dec(pos.qty),
          ...(multiplier > 0
            ? { contracts: dec(snapDecimals(pos.qty / multiplier, '1')) }
            : {}),
          entryPrice: dec(pos.entryPrice),
          markPrice: dec(mark),
          unrealizedPnl: dec(upnl),
          ...(cost > 0 ? { unrealizedPnlRatio: dec(upnl / cost) } : {}),
          ...(idx !== undefined
            ? {
                unrealizedPnlUsd: dec(upnl * idx),
                notionalUsd: dec(pos.qty * idx),
                realizedPnlUsd: dec(p.realizedPnl * idx),
              }
            : {}),
          realizedPnl: dec(p.realizedPnl),
          openedTs: p.openedAt.getTime(),
          ts: now,
        };
      }),
    );
  }

  /**
   * Expired options the paper venue settled (#2001), in the venue record
   * shape the api's option sync stores (`option_settlements`): `pnl` is
   * what the coin balance received (payout − exercise fee; 0 for an
   * out-of-the-money expiry — the premium was paid at the buy, as on OKX's
   * bills), `settlementPrice` / `indexPrice` the delivery price (USD, the
   * rate the stats convert the coin PnL with).
   */
  async getOptionSettlements(params: {
    since: number;
  }): Promise<OptionSettlementRecord[]> {
    if (!paperCoinBalancesOn(this.exchange)) return [];
    const w = await this.wallet();
    const rows = await readOptionSettlements(this.db, w.id, w.epoch, {
      since: new Date(params.since),
      source: this.exchange,
    });
    return rows.map((r) => ({
      symbol: r.symbol,
      side: 'long',
      quantity: dec(r.qty),
      settlementPrice: dec(r.deliveryPrice),
      indexPrice: dec(r.deliveryPrice),
      pnl: dec(r.gross - r.fee),
      pnlCurrency: r.currency,
      exchangeRecordId: `paper-settle:${r.positionId}`,
      ts: r.ts.getTime(),
    }));
  }

  // —— conditional orders ————————————————————————————————————————

  async placeConditionalOrder(
    req: PlaceConditionalOrderRequest,
  ): Promise<ConditionalOrder> {
    const symbol = this.symbolOf(req.ref);
    if (req.trailingOffset !== undefined) {
      throw new UnsupportedError(
        this.exchange,
        'conditional.trailingStop',
        'paper: native trailing stops are not supported',
      );
    }
    if (req.attached?.takeProfit || req.attached?.stopLoss) {
      throw new UnsupportedError(
        this.exchange,
        'conditional.attachedTpSl',
        'paper: plan orders carry no native TP/SL (platform legs instead)',
      );
    }
    const meta = await this.market.instrument(this.exchange, symbol);
    const qty = Number(req.quantity);
    this.checkQty(meta, qty);
    const marginMode = this.marginModeOf(req.marginMode);
    const triggerSource = this.triggerSourceOf(req.trigger.source);
    if (req.execution.type === 'limit' && !(Number(req.execution.price) > 0)) {
      this.reject('PRICE_OUT_OF_RANGE', 'limit plan order without price');
    }
    const setting = await this.settingLeverage(symbol, marginMode);
    const row = await this.locked(async (tx, wallet) => {
      const position = await readOpenPositionOf(
        tx,
        wallet.id,
        this.exchange,
        symbol,
      );
      const leverage =
        position?.position.leverage ??
        setting ??
        Math.min(PAPER_DEFAULT_LEVERAGE, meta.perp?.maxLeverage ?? 1);
      const r = await storePlaceOrder(tx, wallet, {
        source: this.exchange,
        symbol,
        clientOrderId: req.clientOrderId,
        kind: 'plan',
        side: req.side,
        orderType: req.execution.type,
        timeInForce: req.execution.type === 'limit' ? 'gtc' : null,
        price:
          req.execution.type === 'limit'
            ? this.snapPrice(meta, Number(req.execution.price))
            : null,
        quantity: qty,
        triggerPrice: this.snapPrice(
          meta,
          Number(req.trigger.price),
          req.trigger.direction === 'risesTo' ? 'up' : 'down',
        ),
        triggerSource,
        triggerDirection: req.trigger.direction === 'risesTo' ? 'rise' : 'fall',
        reduceOnly: req.reduceOnly ?? false,
        leverage,
        marginMode,
        status: 'pending',
      });
      if (!r.ok) {
        throw new PaperRejection(
          'DUPLICATE_CLIENT_ORDER_ID',
          'duplicate_client_order_id',
        );
      }
      return {
        value: r.order,
        events: [{ type: 'order' as const, orderId: r.order.id }],
      };
    });
    return toConditionalOrder(row);
  }

  /**
   * Cancels a plan order, or — given an entry order's id, the protection
   * order id `getPositionTpsl` reports — both of its live legs (the
   * Bitget-style "cancel the protection order").
   */
  async cancelConditionalOrder(
    ref: InstrumentRef,
    conditionalOrderId: string,
  ): Promise<void> {
    this.symbolOf(ref);
    await this.locked(async (tx, wallet) => {
      const row = UUID.test(conditionalOrderId)
        ? await readOrder(tx, wallet.id, conditionalOrderId)
        : null;
      if (!row) throw new OrderGoneError(this.exchange, 'paper: not found');
      const targets =
        row.kind === 'regular'
          ? (await readChildOrders(tx, wallet.id, row.id)).filter(
              (l) => l.status === 'pending' && l.triggeredAt === null,
            )
          : row.status === 'pending' && row.triggeredAt === null
            ? [row]
            : [];
      if (targets.length === 0) {
        throw new OrderGoneError(this.exchange, 'paper: not live');
      }
      const events: PaperEvent[] = [];
      for (const t of targets) {
        await setOrderStatus(tx, wallet, t.id, 'canceled', { reason: 'user' });
        events.push({ type: 'order', orderId: t.id });
      }
      return { value: undefined, events };
    });
  }

  async amendConditionalOrder(
    req: AmendConditionalOrderRequest,
  ): Promise<void> {
    const symbol = this.symbolOf(req.ref);
    const meta = await this.market.instrument(this.exchange, symbol);
    const newQty =
      req.newQuantity !== undefined ? Number(req.newQuantity) : undefined;
    if (newQty !== undefined) this.checkQty(meta, newQty);
    const source = req.newTriggerSource
      ? this.triggerSourceOf(req.newTriggerSource)
      : undefined;
    await this.locked(async (tx, wallet) => {
      const row = UUID.test(req.conditionalOrderId)
        ? await readOrder(tx, wallet.id, req.conditionalOrderId)
        : null;
      if (
        row?.kind !== 'plan' ||
        row.status !== 'pending' ||
        row.triggeredAt !== null
      ) {
        throw new OrderGoneError(this.exchange, 'paper: plan order not live');
      }
      const execution = req.newExecution ?? row.orderType;
      const priceIn =
        req.newPrice !== undefined
          ? this.snapPrice(meta, Number(req.newPrice))
          : row.price;
      if (execution === 'limit' && !(priceIn !== null && priceIn > 0)) {
        throw new PaperRejection('PRICE_OUT_OF_RANGE', 'limit_without_price');
      }
      const direction =
        req.triggerDirection === 'risesTo'
          ? ('rise' as const)
          : req.triggerDirection === 'fallsTo'
            ? ('fall' as const)
            : undefined;
      const amended = await amendLiveOrder(tx, wallet, row.id, {
        orderType: execution,
        price: execution === 'limit' ? priceIn : null,
        ...(newQty !== undefined ? { quantity: newQty } : {}),
        ...(req.newTriggerPrice !== undefined
          ? {
              triggerPrice: this.snapPrice(
                meta,
                Number(req.newTriggerPrice),
                (direction ?? row.triggerDirection) === 'rise' ? 'up' : 'down',
              ),
            }
          : {}),
        ...(source ? { triggerSource: source } : {}),
        ...(direction ? { triggerDirection: direction } : {}),
      });
      if (!amended) throw new OrderGoneError(this.exchange, 'paper: gone');
      return { value: undefined, events: [{ type: 'order', orderId: row.id }] };
    });
  }

  async getOpenConditionalOrders(
    type?: MarketType,
  ): Promise<ConditionalOrder[]> {
    if (type && type !== 'perp') return [];
    const w = await this.wallet();
    return (await readOpenOrders(this.db, w))
      .filter(
        (o) =>
          o.source === this.exchange &&
          o.kind === 'plan' &&
          o.status === 'pending' &&
          o.triggeredAt === null,
      )
      .map(toConditionalOrder);
  }

  /**
   * How a conditional order ended: a plan order by its own row; an entry
   * order's id (the protection order id of its attached legs) by its legs —
   * any fired → triggered, any still waiting → live, else canceled.
   */
  async getConditionalOrderState(
    ref: InstrumentRef,
    conditionalOrderId: string,
  ): Promise<ConditionalOrderState> {
    return (await this.getConditionalOrderChildren(ref, conditionalOrderId))
      .state;
  }

  async getConditionalOrderChildren(
    ref: InstrumentRef,
    conditionalOrderId: string,
  ): Promise<ConditionalOrderChildren> {
    this.symbolOf(ref);
    const w = await this.wallet();
    const row = UUID.test(conditionalOrderId)
      ? await readOrder(this.db, w.id, conditionalOrderId)
      : null;
    if (!row) return { state: 'unknown', childOrderIds: [] };
    const rows =
      row.kind === 'regular'
        ? await readChildOrders(this.db, w.id, row.id)
        : [row];
    if (rows.length === 0) return { state: 'unknown', childOrderIds: [] };
    const fired = rows.filter((r) => r.triggeredAt !== null);
    const state: ConditionalOrderState =
      fired.length > 0
        ? 'triggered'
        : rows.some((r) => r.status === 'pending')
          ? 'live'
          : 'canceled';
    return { state, childOrderIds: fired.map((r) => r.id) };
  }

  /**
   * Attached legs of entries that have filled something: the position's
   * protection (see mapping.ts `toPositionTpslLeg`). One group per symbol,
   * no positionSide (one-way: "the only position on this contract").
   */
  async getPositionTpsl(type?: MarketType): Promise<PositionTpsl[]> {
    if (type && type !== 'perp') return [];
    const w = await this.wallet();
    const legs = (await readOpenOrders(this.db, w)).filter(
      (o) =>
        o.source === this.exchange &&
        o.kind === 'attached_tpsl' &&
        o.status === 'pending' &&
        o.triggeredAt === null &&
        o.parentOrderId !== null,
    );
    const parents = new Map(
      (
        await readOrdersByIds(
          this.db,
          w.id,
          legs.map((l) => l.parentOrderId as string),
        )
      ).map((p) => [p.id, p]),
    );
    const bySymbol = new Map<string, PositionTpsl>();
    for (const leg of legs) {
      const parent = parents.get(leg.parentOrderId as string);
      if (!parent || parent.filledQuantity <= 0) continue;
      const group = bySymbol.get(leg.symbol) ?? {
        symbol: leg.symbol,
        legs: [],
      };
      group.legs.push(toPositionTpslLeg(leg, parent));
      bySymbol.set(leg.symbol, group);
    }
    // Take profit before stop loss, each side in creation order (the sort is
    // stable). `readOpenOrders` orders by `created_at` alone, and an order's
    // TP and SL legs are written in one transaction, where Postgres `now()`
    // is the transaction's start: the two tie, and their order was up to the
    // planner — the release CI of 2026-12-18 read SL first, a local run TP
    // first, and the panels would swap them between polls
    for (const group of bySymbol.values()) {
      group.legs.sort(
        (a, b) => Number(a.leg === 'stopLoss') - Number(b.leg === 'stopLoss'),
      );
    }
    return [...bySymbol.values()];
  }

  async amendPositionTpsl(req: AmendPositionTpslRequest): Promise<void> {
    const symbol = this.symbolOf(req.ref);
    const meta = await this.market.instrument(this.exchange, symbol);
    await this.locked(async (tx, wallet) => {
      const legs = UUID.test(req.orderId)
        ? (await readChildOrders(tx, wallet.id, req.orderId)).filter(
            (l) => l.status === 'pending' && l.triggeredAt === null,
          )
        : [];
      const events: PaperEvent[] = [];
      for (const [role, spec] of [
        ['tp', req.takeProfit],
        ['sl', req.stopLoss],
      ] as const) {
        if (!spec) continue;
        const leg = legs.find((l) => l.tpslRole === role);
        if (!leg) {
          throw new OrderGoneError(this.exchange, `paper: no live ${role} leg`);
        }
        const execution = spec.execution ?? leg.orderType;
        const price =
          spec.price !== undefined
            ? this.snapPrice(meta, Number(spec.price))
            : leg.price;
        if (execution === 'limit' && !(price !== null && price > 0)) {
          throw new PaperRejection('UNKNOWN', 'limit_leg_without_price');
        }
        await amendLiveOrder(tx, wallet, leg.id, {
          orderType: execution,
          price: execution === 'limit' ? price : null,
          ...(spec.triggerPrice !== undefined
            ? { triggerPrice: this.snapPrice(meta, Number(spec.triggerPrice)) }
            : {}),
          ...(spec.triggerSource
            ? { triggerSource: this.triggerSourceOf(spec.triggerSource) }
            : {}),
        });
        events.push({ type: 'order', orderId: leg.id });
      }
      return { value: undefined, events };
    });
  }

  async cancelPositionTpsl(req: CancelPositionTpslRequest): Promise<void> {
    this.symbolOf(req.ref);
    await this.locked(async (tx, wallet) => {
      const roles = new Set(
        (req.legs ?? ['takeProfit', 'stopLoss']).map((l) =>
          l === 'takeProfit' ? 'tp' : 'sl',
        ),
      );
      const legs = UUID.test(req.orderId)
        ? (await readChildOrders(tx, wallet.id, req.orderId)).filter(
            (l) =>
              l.status === 'pending' &&
              l.triggeredAt === null &&
              l.tpslRole !== null &&
              roles.has(l.tpslRole),
          )
        : [];
      if (legs.length === 0) {
        throw new OrderGoneError(this.exchange, 'paper: no live legs');
      }
      const events: PaperEvent[] = [];
      for (const leg of legs) {
        await setOrderStatus(tx, wallet, leg.id, 'canceled', {
          reason: 'user',
        });
        events.push({ type: 'order', orderId: leg.id });
      }
      return { value: undefined, events };
    });
  }

  /** Three-state per leg: a leg row that is alive or fired → registered. */
  async getAttachedTpslState(
    ref: InstrumentRef,
    orderId: string,
  ): Promise<{ takeProfit?: boolean; stopLoss?: boolean }> {
    this.symbolOf(ref);
    const w = await this.wallet();
    if (!UUID.test(orderId)) return {};
    const parent = await readOrder(this.db, w.id, orderId);
    if (!parent) return {};
    const legs = (await readChildOrders(this.db, w.id, orderId)).filter(
      (l) =>
        l.status !== 'canceled' &&
        l.status !== 'rejected' &&
        l.status !== 'expired',
    );
    return {
      takeProfit: legs.some((l) => l.tpslRole === 'tp'),
      stopLoss: legs.some((l) => l.tpslRole === 'sl'),
    };
  }

  /**
   * Adds / changes / removes the attached legs of a **resting** entry
   * order. Removal of a leg that is not there is a success (the request's
   * terminal state holds; see `isRemovalOnlyAttachedTpsl`).
   */
  async amendAttachedTpsl(req: AmendAttachedTpslRequest): Promise<void> {
    const symbol = this.symbolOf(req.ref);
    const meta = await this.market.instrument(this.exchange, symbol);
    await this.locked(async (tx, wallet) => {
      const parent = UUID.test(req.orderId)
        ? await readOrder(tx, wallet.id, req.orderId)
        : null;
      if (parent?.kind !== 'regular' || !LIVE.has(parent.status)) {
        throw new OrderGoneError(this.exchange, 'paper: entry order not live');
      }
      const legs = (await readChildOrders(tx, wallet.id, parent.id)).filter(
        (l) => l.status === 'pending' && l.triggeredAt === null,
      );
      const events: PaperEvent[] = [];
      for (const [role, spec] of [
        ['tp', req.takeProfit],
        ['sl', req.stopLoss],
      ] as const) {
        if (spec === undefined) continue;
        const leg = legs.find((l) => l.tpslRole === role);
        if (spec === 'remove') {
          if (leg) {
            await setOrderStatus(tx, wallet, leg.id, 'canceled', {
              reason: 'user',
            });
            events.push({ type: 'order', orderId: leg.id });
          }
          continue;
        }
        this.triggerSourceOf(spec.source);
        if (parent.price !== null) {
          this.checkAttachedDirection(
            parent.side,
            parent.price,
            role === 'tp' ? spec : undefined,
            role === 'sl' ? spec : undefined,
          );
        }
        if (leg) {
          if (spec.execution === 'limit' && !(Number(spec.price) > 0)) {
            throw new PaperRejection('UNKNOWN', 'attached_limit_without_price');
          }
          await amendLiveOrder(tx, wallet, leg.id, {
            orderType: spec.execution,
            price:
              spec.execution === 'limit'
                ? this.snapPrice(meta, Number(spec.price))
                : null,
            triggerPrice: this.snapPrice(meta, Number(spec.triggerPrice)),
            triggerSource: this.triggerSourceOf(spec.source),
          });
          events.push({ type: 'order', orderId: leg.id });
        } else {
          const created = await this.insertLeg(
            tx,
            wallet,
            parent,
            role,
            spec,
            meta,
          );
          events.push({ type: 'order', orderId: created.id });
        }
      }
      return { value: undefined, events };
    });
  }

  // —— private streams ———————————————————————————————————————————

  /**
   * Subscribes this account's channel and turns each frame into `T`s via
   * `map` (which re-reads the row). Subscribe failures end the stream with
   * ExchangeUnavailableError so consumers back off and retry (#420's
   * contract); a failed re-read drops that one frame — the snapshot reads
   * stay the authority.
   */
  private stream<T>(
    map: (event: PaperEvent) => Promise<readonly T[]>,
    first?: () => T,
  ): Subscription<T> {
    const sub = new PushSubscription<T>();
    let unsubscribe: (() => void) | undefined;
    let closed = false;
    sub.onUnsubscribe = () => {
      closed = true;
      unsubscribe?.();
    };
    // Serialize mapping so frames keep their publish order
    let chain = Promise.resolve();
    this.bus
      .subscribe(paperAccountChannel(this.userId, this.exchange), (msg) => {
        chain = chain.then(async () => {
          let event: PaperEvent;
          try {
            event = JSON.parse(msg) as PaperEvent;
          } catch {
            return;
          }
          const out = await map(event).catch(() => [] as readonly T[]);
          for (const v of out) sub.push(v);
        });
      })
      .then(
        (unsub) => {
          if (closed) unsub();
          else {
            unsubscribe = unsub;
            if (first) sub.push(first());
          }
        },
        (e: unknown) =>
          sub.fail(
            new ExchangeUnavailableError(
              this.exchange,
              `paper: subscribe failed: ${e instanceof Error ? e.message : String(e)}`,
            ),
          ),
      );
    return sub;
  }

  watchOrders(): Subscription<Order> {
    return this.stream(async (e) => {
      if (e.type !== 'order') return [];
      const w = await this.wallet();
      const row = await readOrder(this.db, w.id, e.orderId);
      if (!row || !isOrderView(row)) return [];
      return this.mapOrders(w.id, [row]);
    });
  }

  watchFills(): Subscription<Fill> {
    return this.stream(async (e) => {
      if (e.type !== 'fill') return [];
      const w = await this.wallet();
      const fill = await readFillById(this.db, w.id, e.fillId);
      if (!fill) return [];
      const order = await readOrder(this.db, w.id, fill.orderId);
      return [toSchemaFill(fill, order ?? undefined)];
    });
  }

  watchPositions(): Subscription<Position> {
    return this.stream(async (e) => {
      if (e.type !== 'position') return [];
      return (await this.getPositions(e.marketType ?? 'perp')).filter(
        (p) => p.ref.symbol === e.symbol,
      );
    });
  }

  watchBalances(): Subscription<Balance> {
    return this.stream(async (e) =>
      e.type === 'balance' ? this.getBalances() : [],
    );
  }

  /** The paper venue has no connection to lose: one `connected` frame. */
  watchStatus(): Subscription<ConnectionStatus> {
    const sub = new PushSubscription<ConnectionStatus>();
    sub.push({ state: 'connected', since: this.now() });
    return sub;
  }

  watchPositionChanges(): Subscription<PositionChange> {
    return this.stream<PositionChange>(
      async (e) =>
        e.type === 'position'
          ? [
              {
                kind: 'update',
                ref: paperRef(this.exchange, e.symbol, e.marketType),
                ts: e.ts,
                quantity: dec(e.qty),
              },
            ]
          : [],
      () => ({ kind: 'resync', ts: this.now() }),
    );
  }

  /** Nothing to release: db / Redis / public clients belong to the installer. */
  async close(): Promise<void> {}
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
