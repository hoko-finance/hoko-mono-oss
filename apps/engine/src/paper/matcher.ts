/**
 * The paper matcher (#1900, epic #1904, Discussion #1895): the engine module
 * that makes the paper venue move with the live market. Started only when
 * `HOKO_PAPER=1` (index.ts); in the live engine this file is never
 * instantiated.
 *
 * What the api cannot do inline (it fills market orders and marketable
 * limits at placement), this does on the live tape:
 * - resting limits fill when the book crosses them (`fillRestingOrder`);
 * - plan orders and TP/SL legs fire on their trigger source, last or mark
 *   (`fireTrigger`);
 * - isolated and cross liquidation at mark (`liquidate`);
 * - funding settles at each `nextFundingTs` (`settleFunding`);
 * - after downtime, the missed 1m candles are replayed adverse-first;
 * - hourly equity snapshots for the equity curve.
 *
 * Every write goes through the venue functions shared with the api
 * (paper-venue venue.ts), inside `withWalletLock` (lock order: wallet →
 * liquidity, taken by those functions), with every network read (book,
 * instrument, marks) done **before** the lock. Frames are published after
 * commit (`publishPaperEvents`), so PaperTradingClient's watch* streams —
 * and through them the engine's account-stream and the api's sync — see the
 * change exactly like a venue's private push.
 *
 * ## Price input
 * Its own subscriptions on the engine's PriceBus with env `live` (the paper
 * venue matches against the live book, never a demo one), only for
 * instruments with resting orders, pending triggers or open positions.
 * The set is refreshed from the database periodically and whenever a paper
 * account frame arrives (the api publishes one on every placement), so a
 * freshly placed order is watched within a frame's latency.
 *
 * ## Multi-instance safety (why no leader election)
 * Two matchers evaluating the same state both take the same wallet row lock
 * one after the other; the second re-reads inside the lock and finds the
 * order filled / the trigger fired / the position closed, so it books
 * nothing (`setOrderStatus` / `recordLiquidation` only move live rows).
 * Fill ids are deterministic (`paperFillId`, `liq:<positionId>`), funding is
 * keyed by (position, fundingTs) in a unique ledger index, cursors only move
 * forward, snapshots are unique per (wallet, epoch, hour). A second
 * instance therefore costs duplicate reads, never a duplicate booking — the
 * guarantee a leader lock would add is already in the data.
 */

import type { Db } from '@hoko/db';
import type { PublicMarketClient } from '@hoko/exchange-adapters';
import {
  replayCandles,
  roundMoney,
  triggerPrice,
  unrealizedPnl,
} from '@hoko/paper-exchange';
import {
  advanceMarketCursor,
  fillRestingOrder,
  fireTrigger,
  liquidate,
  PAPER_PREFIX,
  type PaperBus,
  type PaperEvent,
  type PaperMarket,
  type PaperSource,
  type PaperWallet,
  paperInstrumentKey,
  perpRef,
  publishPaperEvents,
  readActiveInstruments,
  readActiveWallets,
  readAllWallets,
  readBalance,
  readMarketCursor,
  readOpenOrders,
  readOpenPositionOf,
  readOpenPositions,
  readOpenPositionsOn,
  readWallet,
  readWalletById,
  recordEquitySnapshot,
  type SourcedPaperEvents,
  settleFunding,
  withWalletLock,
} from '@hoko/paper-venue';
import type { Candle, InstrumentMeta, OrderBook, Ticker } from '@hoko/schemas';
import type { PriceBus } from '../market-data/price-bus';
import {
  type InstrumentPlan,
  instrumentsOf,
  marksOf,
  mayLiquidate,
  planInstrument,
  type TickerLookup,
  type WalletView,
} from './decide';
import { replayPlan } from './replay-plan';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Ticker input, by (source, symbol); env is always `live` (see header). */
export interface PaperTickerFeed {
  subscribe(
    source: PaperSource,
    symbol: string,
    onTick: () => void,
  ): () => void;
  last(source: PaperSource, symbol: string): Ticker | undefined;
}

/** The engine's PriceBus as the matcher's feed, on the live market. */
export function priceBusFeed(bus: PriceBus): PaperTickerFeed {
  return {
    subscribe: (source, symbol, onTick) =>
      bus.subscribeTicker('live', perpRef(source, symbol), () => onTick()),
    last: (source, symbol) => bus.lastTicker('live', perpRef(source, symbol)),
  };
}

/** The ioredis subset the account-frame watch needs. */
export interface PatternSubscriber {
  psubscribe(pattern: string): Promise<unknown>;
  on(
    event: 'pmessage',
    listener: (pattern: string, channel: string, message: string) => void,
  ): unknown;
  disconnect(): void;
}

/**
 * Every paper account frame (`paper:acct:<userId>:<source>`, bus.ts) →
 * `onUser(userId)`: the api publishes one after each placement / cancel /
 * fill, which is the matcher's cue to re-read that wallet.
 */
export async function watchPaperAccounts(
  sub: PatternSubscriber,
  onUser: (userId: string) => void,
): Promise<() => void> {
  const prefix = `${PAPER_PREFIX}acct:`;
  sub.on('pmessage', (_pattern, channel) => {
    if (!channel.startsWith(prefix)) return;
    const userId = channel.slice(prefix.length).split(':')[0];
    if (userId) onUser(userId);
  });
  await sub.psubscribe(`${prefix}*`);
  return () => sub.disconnect();
}

export interface PaperMatcherOptions {
  /** Polling fallback: re-evaluates every watched instrument */
  pollMs: number;
  /** Full re-read of every active wallet (frames are only hints) */
  refreshMs: number;
  /** Funding-rate poll per instrument with open positions */
  fundingPollMs: number;
  /** How often due funding is checked */
  fundingCheckMs: number;
  /** How often the hourly equity snapshot is checked */
  snapshotCheckMs: number;
  /** How often replay cursors are moved forward */
  cursorMs: number;
  /** Longest downtime replayed (older minutes are skipped, logged) */
  replayMaxMs: number;
  /** A REST ticker fallback is used this long */
  restTickerTtlMs: number;
}

export const DEFAULT_PAPER_MATCHER_OPTIONS: PaperMatcherOptions = {
  pollMs: 2_000,
  refreshMs: 15_000,
  fundingPollMs: 60_000,
  fundingCheckMs: 5_000,
  snapshotCheckMs: 5 * MINUTE_MS,
  cursorMs: MINUTE_MS,
  replayMaxMs: 24 * HOUR_MS,
  restTickerTtlMs: 10_000,
};

export interface PaperMatcherDeps {
  db: Db;
  bus: PaperBus;
  market: PaperMarket;
  /** Live public clients (funding rates, candles, REST tickers) */
  publicClient: (source: PaperSource) => PublicMarketClient;
  feed: PaperTickerFeed;
  /** Account frames → re-read that wallet (index.ts: Redis psubscribe) */
  watchAccounts?: (onUser: (userId: string) => void) => Promise<() => void>;
  now?: () => number;
  log?: (line: string) => void;
  options?: Partial<PaperMatcherOptions>;
  /**
   * Restricts the matcher to these instruments (tests and tooling on a
   * shared database: everything else is neither read into views, replayed
   * nor snapshotted). Omitted = every paper instrument (production)
   */
  scope?: (source: PaperSource, symbol: string) => boolean;
}

interface FundingInfo {
  rate: number;
  nextFundingTs: number;
  fetchedAt: number;
}

export class PaperMatcher {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly opts: PaperMatcherOptions;

  /** userId → view; only wallets with live orders or open positions */
  readonly views = new Map<string, WalletView>();
  private readonly subs = new Map<string, () => void>();
  private readonly restTickers = new Map<string, { t: Ticker; at: number }>();
  private readonly funding = new Map<string, FundingInfo>();
  private readonly busy = new Set<string>();
  private readonly tickPending = new Set<string>();
  private readonly refreshPending = new Set<string>();
  private readonly errorLoggedAt = new Map<string, number>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private stopWatch?: () => void;
  private lastSnapshotHour = 0;
  private polling = false;
  private stopped = false;

  constructor(private readonly deps: PaperMatcherDeps) {
    this.db = deps.db;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((l) => console.log(l));
    this.opts = { ...DEFAULT_PAPER_MATCHER_OPTIONS, ...deps.options };
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.refresh({ subscribe: false });
    // Replay before the live feed is subscribed: a live tick evaluated
    // first would fill or fire at today's price what the missed tape
    // should have handled minutes ago, in another order
    try {
      await this.replayDowntime();
    } catch (e) {
      this.error('replay', 'downtime replay failed', e);
    }
    await this.refresh();
    if (this.deps.watchAccounts) {
      this.stopWatch = await this.deps.watchAccounts((userId) =>
        this.scheduleWalletRefresh(userId),
      );
    }
    const every = (ms: number, fn: () => Promise<void>, label: string) => {
      const t = setInterval(() => {
        fn().catch((e) => this.error(label, `${label} failed`, e));
      }, ms);
      t.unref?.();
      this.timers.push(t);
    };
    every(this.opts.pollMs, () => this.poll(), 'poll');
    every(this.opts.refreshMs, () => this.refresh(), 'refresh');
    every(this.opts.fundingCheckMs, () => this.fundingRound(), 'funding');
    every(
      this.opts.snapshotCheckMs,
      () => this.writeEquitySnapshots(),
      'snapshot',
    );
    every(this.opts.cursorMs, () => this.advanceCursors(), 'cursor');
    void this.writeEquitySnapshots().catch((e) =>
      this.error('snapshot', 'equity snapshot failed', e),
    );
    this.log(
      `[paper-matcher] started (${this.views.size} active wallets, ${this.subs.size} instruments)`,
    );
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.stopWatch?.();
    this.stopWatch = undefined;
    for (const unsub of this.subs.values()) unsub();
    this.subs.clear();
  }

  // —— state ————————————————————————————————————————————————————

  /** Re-reads every active wallet and syncs the subscriptions. */
  async refresh(opts: { subscribe?: boolean } = {}): Promise<void> {
    const wallets = await readActiveWallets(this.db);
    const seen = new Set<string>();
    for (const w of wallets) {
      const view = await this.loadView(w);
      if (view.orders.length === 0 && view.positions.length === 0) continue;
      seen.add(w.userId);
      this.views.set(w.userId, view);
    }
    for (const userId of [...this.views.keys()]) {
      if (!seen.has(userId)) this.views.delete(userId);
    }
    if (opts.subscribe !== false) this.syncSubscriptions();
  }

  /** Re-reads one wallet (after a write, or on an account frame). */
  async refreshWallet(userId: string): Promise<void> {
    const w = await readWallet(this.db, userId);
    const view = w ? await this.loadView(w) : null;
    if (view && (view.orders.length > 0 || view.positions.length > 0)) {
      this.views.set(userId, view);
    } else {
      this.views.delete(userId);
    }
    if (!this.stopped) this.syncSubscriptions();
  }

  private scheduleWalletRefresh(userId: string): void {
    if (this.refreshPending.has(userId)) return;
    this.refreshPending.add(userId);
    setTimeout(() => {
      this.refreshPending.delete(userId);
      this.refreshWallet(userId)
        .then(() => {
          // A freshly placed order may already be crossed / triggered
          const view = this.views.get(userId);
          if (!view) return;
          for (const i of instrumentsOf(view)) {
            void this.evaluateInstrument(i.source, i.symbol);
          }
        })
        .catch((e) => this.error(`refresh:${userId}`, 'wallet refresh', e));
    }, 50);
  }

  private async loadView(w: PaperWallet): Promise<WalletView> {
    const [orders, positions, balance] = await Promise.all([
      readOpenOrders(this.db, w),
      readOpenPositions(this.db, w.id),
      readBalance(this.db, w.id, w.epoch),
    ]);
    const scope = this.deps.scope;
    return {
      userId: w.userId,
      balance,
      orders: scope ? orders.filter((o) => scope(o.source, o.symbol)) : orders,
      positions: scope
        ? positions.filter((p) => scope(p.source, p.symbol))
        : positions,
    };
  }

  private watchedInstruments(): Map<
    string,
    { source: PaperSource; symbol: string }
  > {
    const out = new Map<string, { source: PaperSource; symbol: string }>();
    for (const view of this.views.values()) {
      for (const i of instrumentsOf(view)) {
        out.set(paperInstrumentKey(i.source, i.symbol), i);
      }
    }
    return out;
  }

  private syncSubscriptions(): void {
    const want = this.watchedInstruments();
    for (const [key, i] of want) {
      if (this.subs.has(key)) continue;
      this.subs.set(
        key,
        this.deps.feed.subscribe(i.source, i.symbol, () =>
          this.onTick(i.source, i.symbol),
        ),
      );
    }
    for (const [key, unsub] of this.subs) {
      if (want.has(key)) continue;
      unsub();
      this.subs.delete(key);
      this.funding.delete(key);
    }
  }

  // —— prices ————————————————————————————————————————————————————

  readonly tickerOf: TickerLookup = (source, symbol) => {
    const live = this.deps.feed.last(source, symbol);
    if (live) return live;
    const rest = this.restTickers.get(paperInstrumentKey(source, symbol));
    return rest && this.now() - rest.at <= this.opts.restTickerTtlMs
      ? rest.t
      : undefined;
  };

  /**
   * Marks of every position of the view: the feed first, then the venue's
   * REST mark for the ones the feed has none for (a position on an
   * instrument whose WS just dropped must still be judged).
   */
  private async marksFor(view: WalletView): Promise<Map<string, number>> {
    const marks = marksOf(view, this.tickerOf);
    await Promise.all(
      view.positions.map(async (p) => {
        const key = paperInstrumentKey(p.source, p.symbol);
        if (marks.has(key)) return;
        const m = await this.deps.market
          .markPrice(p.source, p.symbol)
          .catch(() => undefined);
        if (m !== undefined) marks.set(key, m);
      }),
    );
    return marks;
  }

  // —— evaluation ————————————————————————————————————————————————

  private onTick(source: PaperSource, symbol: string): void {
    const key = paperInstrumentKey(source, symbol);
    // Coalesce bursts: a tick arriving while one is queued adds nothing
    if (this.tickPending.has(key)) return;
    this.tickPending.add(key);
    setTimeout(() => {
      this.tickPending.delete(key);
      void this.evaluateInstrument(source, symbol);
    }, 0);
  }

  /**
   * Polling fallback: an instrument without a fresh WS ticker gets a REST
   * one, and every watched instrument is evaluated — a tick the WS missed
   * (or a liquidation driven by another instrument's mark) is caught here.
   */
  async poll(): Promise<void> {
    if (this.polling || this.stopped) return;
    this.polling = true;
    try {
      const instruments = [...this.watchedInstruments().values()];
      await Promise.all(
        instruments.map(async (i) => {
          if (this.deps.feed.last(i.source, i.symbol)) return;
          try {
            const t = await this.deps
              .publicClient(i.source)
              .getTicker(perpRef(i.source, i.symbol));
            this.restTickers.set(paperInstrumentKey(i.source, i.symbol), {
              t,
              at: this.now(),
            });
          } catch {
            // No price this round: the instrument is simply not judged
          }
        }),
      );
      for (const i of instruments)
        await this.evaluateInstrument(i.source, i.symbol);
    } finally {
      this.polling = false;
    }
  }

  /** Evaluates every wallet with state on one instrument. */
  async evaluateInstrument(source: PaperSource, symbol: string): Promise<void> {
    if (this.stopped) return;
    const ticker = this.tickerOf(source, symbol);
    const tasks: Promise<void>[] = [];
    for (const view of this.views.values()) {
      const touches = instrumentsOf(view).some(
        (i) => i.source === source && i.symbol === symbol,
      );
      if (!touches) continue;
      const plan = planInstrument(view, source, symbol, ticker);
      const liquidation = mayLiquidate(view, marksOf(view, this.tickerOf));
      if (
        plan.fills.length === 0 &&
        plan.triggers.length === 0 &&
        !liquidation
      ) {
        continue;
      }
      tasks.push(this.processWallet(view.userId, { source, symbol, plan }));
    }
    await Promise.all(tasks);
  }

  /**
   * One locked pass over one wallet: crossed limits, met triggers, then
   * liquidation. A wallet already being processed is skipped (the next
   * tick or poll re-evaluates it from the refreshed view).
   */
  async processWallet(
    userId: string,
    work: { source: PaperSource; symbol: string; plan: InstrumentPlan },
  ): Promise<void> {
    if (this.busy.has(userId)) return;
    const view = this.views.get(userId);
    if (!view) return;
    this.busy.add(userId);
    try {
      const { source, symbol, plan } = work;
      const now = this.now();
      let instrument: InstrumentMeta | undefined;
      let book: OrderBook | undefined;
      if (plan.fills.length > 0 || plan.triggers.length > 0) {
        [instrument, book] = await Promise.all([
          this.deps.market.instrument(source, symbol),
          this.deps.market.orderBook(source, symbol),
        ]);
      }
      const marks = await this.marksFor(view);
      const lines: string[] = [];
      const sourced = await withWalletLock(
        this.db,
        userId,
        async (tx, wallet) => {
          const events: PaperEvent[] = [];
          if (instrument && book) {
            for (const id of plan.fills) {
              const r = await fillRestingOrder(tx, wallet, id, {
                book,
                instrument,
                now,
              });
              if (!r) continue;
              events.push(...r.events);
              lines.push(
                `fill ${source}:${symbol} order=${id} ${r.order.side} ${r.order.filledQuantity}@${r.order.price} → ${r.order.status}`,
              );
            }
            for (const id of plan.triggers) {
              const r = await fireTrigger(tx, wallet, id, {
                book,
                instrument,
                marks,
                now,
              });
              if (!r) continue;
              events.push(...r.events);
              lines.push(
                `trigger ${source}:${symbol} order=${id} ${r.order.kind}${r.order.tpslRole ? `/${r.order.tpslRole}` : ''} @${r.order.triggerPrice} → ${r.order.status}`,
              );
            }
          }
          const liq = await liquidate(tx, wallet, { marks, now });
          for (const l of liq.liquidated) {
            lines.push(
              `liquidated ${l.mode} ${l.source}:${l.symbol} position=${l.positionId} @${l.price} pnl=${l.realizedPnl} fee=${l.fee} absorbed=${l.absorbed}`,
            );
          }
          const out: SourcedPaperEvents[] = [...liq.events];
          if (events.length > 0) out.unshift({ source, events });
          return out;
        },
        { now },
      );
      await this.publish(userId, sourced);
      for (const line of lines)
        this.log(`[paper-matcher] ${line} user=${userId}`);
      if (sourced.length > 0) await this.refreshWallet(userId);
    } catch (e) {
      this.error(`wallet:${userId}`, `processing user=${userId}`, e);
    } finally {
      this.busy.delete(userId);
    }
  }

  private async publish(
    userId: string,
    sourced: readonly SourcedPaperEvents[],
  ): Promise<void> {
    for (const s of sourced) {
      if (s.events.length === 0) continue;
      try {
        await publishPaperEvents(this.deps.bus, userId, s.source, s.events);
      } catch (e) {
        // Frames are hints (bus.ts): the snapshot reads stay the authority,
        // a lost frame only delays a refresh
        this.error('publish', `publish user=${userId}`, e);
      }
    }
  }

  // —— funding ————————————————————————————————————————————————————

  /** Polls rates that are stale, then settles what is due. */
  async fundingRound(): Promise<void> {
    const now = this.now();
    const withPositions = new Map<
      string,
      { source: PaperSource; symbol: string }
    >();
    for (const view of this.views.values()) {
      for (const p of view.positions) {
        withPositions.set(paperInstrumentKey(p.source, p.symbol), p);
      }
    }
    for (const [key, i] of withPositions) {
      const info = this.funding.get(key);
      if (info && now - info.fetchedAt < this.opts.fundingPollMs) continue;
      if (info && now >= info.nextFundingTs) continue; // due: settle first
      try {
        const fr = await this.deps
          .publicClient(i.source)
          .getFundingRate(perpRef(i.source, i.symbol));
        this.funding.set(key, {
          rate: Number(fr.rate),
          nextFundingTs: fr.nextFundingTs,
          fetchedAt: now,
        });
      } catch (e) {
        this.error(`funding-rate:${key}`, `funding rate ${key}`, e);
      }
    }
    for (const [key, info] of this.funding) {
      if (now < info.nextFundingTs) continue;
      const i = withPositions.get(key);
      if (!i) {
        this.funding.delete(key);
        continue;
      }
      await this.settleDueFunding(i.source, i.symbol, info);
    }
  }

  /**
   * Settles the funding of `info.nextFundingTs`. The rate is the venue's
   * **settled** one when it already reports it (OKX `settFundingRate` after
   * the settlement), else the last predicted rate seen before it — OKX's
   * prediction can move until the last moment, and settling with a stale
   * prediction is the smaller error than not settling.
   */
  private async settleDueFunding(
    source: PaperSource,
    symbol: string,
    info: FundingInfo,
  ): Promise<void> {
    const key = paperInstrumentKey(source, symbol);
    const fundingTs = info.nextFundingTs;
    let rate = info.rate;
    let next: FundingInfo | undefined;
    try {
      const fr = await this.deps
        .publicClient(source)
        .getFundingRate(perpRef(source, symbol));
      if (fr.nextFundingTs > fundingTs) {
        if (fr.lastSettledRate !== undefined) rate = Number(fr.lastSettledRate);
        next = {
          rate: Number(fr.rate),
          nextFundingTs: fr.nextFundingTs,
          fetchedAt: this.now(),
        };
      }
    } catch {
      // Settle with the prediction; the next poll refreshes the schedule
    }
    const t = this.tickerOf(source, symbol);
    const mark =
      (t ? triggerPrice(t, 'mark') : undefined) ??
      (await this.deps.market.markPrice(source, symbol).catch(() => undefined));
    if (mark === undefined || !Number.isFinite(rate)) return; // retry next round
    const n = await this.settleFundingAt(source, symbol, {
      fundingTs,
      rate,
      markPrice: mark,
    });
    if (n > 0) {
      this.log(
        `[paper-matcher] funding ${key} ts=${new Date(fundingTs).toISOString()} rate=${rate} mark=${mark} positions=${n}`,
      );
    }
    if (next) this.funding.set(key, next);
    else this.funding.delete(key);
  }

  /**
   * Books one funding settlement on every open position of the instrument,
   * wallet by wallet under its lock. Idempotent (ledger key per position ×
   * fundingTs): calling it twice for the same `fundingTs` books once.
   * Returns how many positions were booked now.
   */
  async settleFundingAt(
    source: PaperSource,
    symbol: string,
    ctx: { fundingTs: number; rate: number; markPrice: number },
  ): Promise<number> {
    const positions = await readOpenPositionsOn(this.db, source, symbol);
    const walletIds = [...new Set(positions.map((p) => p.walletId))];
    let booked = 0;
    for (const walletId of walletIds) {
      const w = await readWalletById(this.db, walletId);
      if (!w) continue;
      const events = await withWalletLock(
        this.db,
        w.userId,
        async (tx, wallet) => {
          // Re-read inside the lock: isolated margin may have moved since
          const p = await readOpenPositionOf(tx, wallet.id, source, symbol);
          if (!p || p.epoch !== wallet.epoch) return [];
          const r = await settleFunding(tx, wallet, p, ctx);
          if (r.applied) booked += 1;
          return r.events;
        },
      );
      await this.publish(w.userId, [{ source, events }]);
    }
    return booked;
  }

  // —— downtime replay ————————————————————————————————————————————

  /**
   * Replays the minutes between each instrument's cursor and now over 1m
   * candles (paper-exchange replay.ts: adverse extreme first), executing
   * each hit in its own locked transaction at the hit's price and time, in
   * hit order. An instrument without a cursor has never been watched:
   * nothing to replay, its cursor starts now.
   */
  async replayDowntime(): Promise<void> {
    const now = this.now();
    const end = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    for (const inst of await readActiveInstruments(this.db)) {
      const { source, symbol } = inst;
      if (this.deps.scope && !this.deps.scope(source, symbol)) continue;
      const key = paperInstrumentKey(source, symbol);
      const cursor = await readMarketCursor(this.db, source, symbol);
      if (cursor === null || end - cursor < MINUTE_MS) {
        await advanceMarketCursor(this.db, source, symbol, now);
        continue;
      }
      let from = Math.floor(cursor / MINUTE_MS) * MINUTE_MS;
      if (end - from > this.opts.replayMaxMs) {
        this.log(
          `[paper-matcher] replay ${key}: downtime ${Math.round((end - from) / MINUTE_MS)} min exceeds the cap, replaying the last ${this.opts.replayMaxMs / MINUTE_MS} min`,
        );
        from = end - this.opts.replayMaxMs;
      }
      const views = [...this.views.values()].filter((v) =>
        instrumentsOf(v).some(
          (i) => i.source === source && i.symbol === symbol,
        ),
      );
      let hitsTotal = 0;
      if (views.length > 0) {
        const client = this.deps.publicClient(source);
        const trade = await fetchCandles(
          client,
          source,
          symbol,
          from,
          end,
          'last',
        );
        const mark =
          (await fetchCandles(client, source, symbol, from, end, 'mark')) ??
          trade;
        for (const view of views) {
          hitsTotal += await this.replayWallet(view, source, symbol, {
            trade: trade ?? [],
            mark: mark ?? [],
          });
        }
      }
      await advanceMarketCursor(this.db, source, symbol, end);
      this.log(
        `[paper-matcher] replay ${key}: ${Math.round((end - from) / MINUTE_MS)} min, ${hitsTotal} hits`,
      );
    }
  }

  private async replayWallet(
    view: WalletView,
    source: PaperSource,
    symbol: string,
    candles: { trade: Candle[]; mark: Candle[] },
  ): Promise<number> {
    const key = paperInstrumentKey(source, symbol);
    const currentMarks = await this.marksFor(view);
    const plan = replayPlan(view, source, symbol, currentMarks);
    const hits = [
      // Mark-basis hits (stops on mark, liquidation) first on equal
      // timestamps: adverse-first across the two series as well
      ...replayCandles({
        candles: candles.mark,
        levels: plan.mark,
        adverse: plan.adverse,
      }).map((h) => ({ ...h, basis: 0 })),
      ...replayCandles({
        candles: candles.trade,
        levels: plan.trade,
        adverse: plan.adverse,
      }).map((h) => ({ ...h, basis: 1 })),
    ].sort((a, b) => a.ts - b.ts || a.basis - b.basis || a.seq - b.seq);
    if (hits.length === 0) return 0;
    const instrument = await this.deps.market.instrument(source, symbol);
    let applied = 0;
    for (const hit of hits) {
      const action = plan.actions.get(hit.id);
      if (!action) continue;
      const book = syntheticBook(
        source,
        symbol,
        hit.price,
        action,
        view,
        hit.id,
      );
      const marks = new Map(currentMarks);
      marks.set(key, hit.price);
      const sourced = await withWalletLock(
        this.db,
        view.userId,
        async (tx, wallet): Promise<SourcedPaperEvents[]> => {
          if (action === 'fill') {
            const r = await fillRestingOrder(tx, wallet, hit.id, {
              book,
              instrument,
              now: hit.ts,
            });
            return r ? [{ source, events: r.events }] : [];
          }
          if (action === 'trigger') {
            const r = await fireTrigger(tx, wallet, hit.id, {
              book,
              instrument,
              marks,
              now: hit.ts,
            });
            return r ? [{ source, events: r.events }] : [];
          }
          return (await liquidate(tx, wallet, { marks, now: hit.ts })).events;
        },
        { now: hit.ts },
      );
      if (sourced.length === 0) continue;
      applied += 1;
      this.log(
        `[paper-matcher] replay ${action} ${key} ${hit.id} @${hit.price} at ${new Date(hit.ts).toISOString()} user=${view.userId}`,
      );
      await this.publish(view.userId, sourced);
    }
    await this.refreshWallet(view.userId);
    return applied;
  }

  /** Moves every live-watched instrument's cursor to now. */
  async advanceCursors(): Promise<void> {
    const now = this.now();
    for (const i of this.watchedInstruments().values()) {
      // Only while the feed is actually delivering: a cursor moved over
      // minutes nobody evaluated would skip them in the next replay
      if (!this.deps.feed.last(i.source, i.symbol)) continue;
      await advanceMarketCursor(this.db, i.source, i.symbol, now);
    }
  }

  // —— equity snapshots ——————————————————————————————————————————

  /**
   * One point per wallet per hour, stamped at the hour (unique per wallet,
   * epoch, ts: a second instance or a retry writes nothing new).
   */
  async writeEquitySnapshots(): Promise<void> {
    const hour = Math.floor(this.now() / HOUR_MS) * HOUR_MS;
    if (hour === this.lastSnapshotHour) return;
    const inScope = new Set(this.views.keys());
    for (const w of await readAllWallets(this.db)) {
      if (this.deps.scope && !inScope.has(w.userId)) continue;
      const [balance, positions] = await Promise.all([
        readBalance(this.db, w.id, w.epoch),
        readOpenPositions(this.db, w.id),
      ]);
      const marks = await this.marksFor({
        userId: w.userId,
        balance,
        orders: [],
        positions,
      });
      const upnl = roundMoney(
        positions.reduce(
          (s, p) =>
            s +
            unrealizedPnl(
              p.position,
              marks.get(paperInstrumentKey(p.source, p.symbol)) ??
                p.position.entryPrice,
            ),
          0,
        ),
      );
      await recordEquitySnapshot(this.db, w, {
        ts: hour,
        balance,
        equity: balance + upnl,
        unrealizedPnl: upnl,
      });
    }
    this.lastSnapshotHour = hour;
  }

  // —— errors ————————————————————————————————————————————————————

  /**
   * console.error (→ PostHog), at most once a minute per key: a wallet
   * whose processing keeps failing is re-evaluated on every tick, and
   * reporting each would flood the error budget with one incident.
   */
  private error(key: string, what: string, e: unknown): void {
    const now = Date.now();
    const last = this.errorLoggedAt.get(key) ?? 0;
    if (now - last < MINUTE_MS) return;
    this.errorLoggedAt.set(key, now);
    console.error(
      `[paper-matcher] ${what}:`,
      e instanceof Error ? e.message : e,
    );
  }
}

/**
 * A one-level book that makes a replay hit execute at the hit's price: for
 * a resting limit, the opposite side just through the limit (the crossing
 * rule is strict) — it fills at its own price anyway; for a trigger, both
 * sides at the price, deep enough for any paper order.
 */
export function syntheticBook(
  source: PaperSource,
  symbol: string,
  price: number,
  action: 'fill' | 'trigger' | 'liquidate',
  view: WalletView,
  orderId: string,
): OrderBook {
  const ref = perpRef(source, symbol);
  const depth = '1000000000';
  if (action === 'fill') {
    const side = view.orders.find((o) => o.id === orderId)?.side;
    const through = side === 'buy' ? price * (1 - 1e-9) : price * (1 + 1e-9);
    return {
      ref,
      bids: [[String(side === 'buy' ? through * (1 - 1e-6) : through), depth]],
      asks: [[String(side === 'buy' ? through : through * (1 + 1e-6)), depth]],
      ts: 0,
    };
  }
  return {
    ref,
    bids: [[String(price), depth]],
    asks: [[String(price), depth]],
    ts: 0,
  };
}

/**
 * Closed 1m candles with open time in [from, end), oldest first; `mark`
 * uses the venue's mark-price candles and returns null when the client has
 * none (the caller falls back to trade candles for mark levels).
 */
export async function fetchCandles(
  client: PublicMarketClient,
  source: PaperSource,
  symbol: string,
  from: number,
  end: number,
  basis: 'last' | 'mark',
): Promise<Candle[] | null> {
  const ref = perpRef(source, symbol);
  const reference = client.getReferenceCandles?.bind(client);
  if (basis === 'mark' && !reference) return null;
  const page = (cursor: number): Promise<Candle[]> =>
    basis === 'mark' && reference
      ? reference('mark', ref, '1m', 100, { before: cursor })
      : client.getCandles(ref, '1m', 100, { before: cursor });
  const byTs = new Map<number, Candle>();
  let before: number | undefined = end;
  const maxPages = Math.ceil((end - from) / MINUTE_MS / 50) + 5;
  for (let i = 0; i < maxPages && before !== undefined; i++) {
    const candles = await page(before);
    if (candles.length === 0) break;
    let min = Number.POSITIVE_INFINITY;
    for (const c of candles) {
      min = Math.min(min, c.ts);
      if (c.ts >= from && c.ts < end) byTs.set(c.ts, c);
    }
    before = min > from ? min : undefined;
  }
  return [...byTs.values()].sort((a, b) => a.ts - b.ts);
}
