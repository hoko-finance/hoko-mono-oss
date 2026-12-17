/**
 * The paper option desk (epic #1997, #2001): the engine work for paper
 * options that the api cannot do at placement. Runs beside the perp
 * matcher (module.ts), only when `HOKO_PAPER=1`.
 *
 * - **Resting limits**: a buyer's limit below the ask (or a seller's above
 *   the bid) fills when the live book crosses it, at the limit, maker fee
 *   (paper-venue options.ts `fillRestingOptionOrder`).
 * - **Expiry**: once an option's expiry (08:00 UTC, `parseOptionExpiryTs`)
 *   has passed, its live orders are canceled and its positions are settled
 *   at the venue's **published** delivery price (`settleExpiredOption`).
 *   Until the venue publishes it (minutes after expiry) the position waits
 *   — it is never settled at the mark.
 *
 * ## Why polling, and not the perp matcher's PriceBus feed
 * Option books are thin and slow; a resting option limit filling a few
 * seconds later than the tick that crossed it costs nothing a user could
 * see. Polling the REST book per instrument with live orders keeps the
 * desk out of the perp matcher's subscription and replay machinery, which
 * is built around perps' trade candles (options have none worth replaying)
 * and funding. The matcher itself never sees an option: its store readers
 * filter on `market_type = 'perp'`.
 *
 * ## Multi-instance safety
 * Same as the matcher: every write is inside `withWalletLock` and re-reads
 * there; fill ids are deterministic and a settlement's primary key is the
 * position, so a second desk (or the api racing it) books nothing twice.
 */

import type { Db } from '@hoko/db';
import { bestPrices, restingLimitCrossed } from '@hoko/paper-exchange';
import {
  expireOptionOrders,
  fillRestingOptionOrder,
  type LiveOptionOrder,
  type PaperBus,
  type PaperEvent,
  type PaperMarket,
  type PaperSource,
  paperInstrumentKey,
  paperOptionCurrencyOf,
  parsePaperOptionSymbol,
  publishPaperEvents,
  readLiveOptionOrdersAll,
  readOpenOptionPositionsAll,
  settleExpiredOption,
  withWalletLock,
} from '@hoko/paper-venue';

const SECOND_MS = 1_000;

export interface PaperOptionDeskOptions {
  /** How often resting option limits are checked against the book */
  matchMs: number;
  /** How often expired orders / positions are looked for */
  expiryMs: number;
}

export const DEFAULT_PAPER_OPTION_DESK_OPTIONS: PaperOptionDeskOptions = {
  matchMs: 3 * SECOND_MS,
  expiryMs: 60 * SECOND_MS,
};

export interface PaperOptionDeskDeps {
  db: Db;
  bus: PaperBus;
  market: PaperMarket;
  now?: () => number;
  log?: (line: string) => void;
  options?: Partial<PaperOptionDeskOptions>;
  /**
   * Restricts the desk to these instruments (tests on a shared database).
   * Omitted = every paper option (production)
   */
  scope?: (source: PaperSource, symbol: string) => boolean;
}

export class PaperOptionDesk {
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly opts: PaperOptionDeskOptions;
  private timers: ReturnType<typeof setInterval>[] = [];
  private readonly running = new Set<string>();
  /** Symbols whose delivery price was missing, logged once per symbol */
  private readonly waitingLogged = new Set<string>();

  constructor(private readonly deps: PaperOptionDeskDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((l) => console.log(l));
    this.opts = { ...DEFAULT_PAPER_OPTION_DESK_OPTIONS, ...deps.options };
  }

  async start(): Promise<void> {
    const every = (ms: number, label: string, fn: () => Promise<void>) => {
      const t = setInterval(() => void this.once(label, fn), ms);
      t.unref?.();
      this.timers.push(t);
    };
    every(this.opts.matchMs, 'match', () => this.matchRound());
    every(this.opts.expiryMs, 'expiry', () => this.expiryRound());
    // A restart right after 08:00 UTC should not wait a full minute
    void this.once('expiry', () => this.expiryRound());
    this.log('[paper-option-desk] started');
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  /** One round at a time per kind: a slow venue read must not stack them. */
  private async once(label: string, fn: () => Promise<void>): Promise<void> {
    if (this.running.has(label)) return;
    this.running.add(label);
    try {
      await fn();
    } catch (e) {
      this.log(
        `[paper-option-desk] ${label} round failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      this.running.delete(label);
    }
  }

  private inScope(source: PaperSource, symbol: string): boolean {
    return this.deps.scope ? this.deps.scope(source, symbol) : true;
  }

  private async publish(
    userId: string,
    source: PaperSource,
    events: readonly PaperEvent[],
  ): Promise<void> {
    if (events.length === 0) return;
    // A lost frame only delays a refresh (bus.ts)
    await publishPaperEvents(this.deps.bus, userId, source, events).catch(
      () => {},
    );
  }

  /**
   * Resting option limits against the live book. The book is read once per
   * instrument, before any lock; only orders the book crosses take their
   * wallet's lock (the venue function re-checks there).
   */
  async matchRound(): Promise<void> {
    const now = this.now();
    const live = (await readLiveOptionOrdersAll(this.deps.db)).filter(
      ({ order }) =>
        order.orderType === 'limit' &&
        order.price !== null &&
        this.inScope(order.source, order.symbol) &&
        // Expired instruments are the expiry round's (canceled there)
        (parsePaperOptionSymbol(order.symbol)?.expiryTs ?? 0) > now,
    );
    const byInstrument = new Map<string, LiveOptionOrder[]>();
    for (const entry of live) {
      const key = paperInstrumentKey(entry.order.source, entry.order.symbol);
      const list = byInstrument.get(key) ?? [];
      list.push(entry);
      byInstrument.set(key, list);
    }
    for (const entries of byInstrument.values()) {
      const first = entries[0];
      if (!first) continue;
      const { source, symbol } = first.order;
      const currency = paperOptionCurrencyOf(symbol);
      if (!currency) continue;
      const [book, meta] = await Promise.all([
        this.deps.market.orderBook(source, symbol, 'option').catch(() => null),
        this.deps.market.optionInstrument(source, symbol).catch(() => null),
      ]);
      if (!book || !meta) continue;
      const { bestBid, bestAsk } = bestPrices(book);
      for (const { wallet, order } of entries) {
        if (
          order.price === null ||
          !restingLimitCrossed({
            side: order.side,
            price: order.price,
            bestBid,
            bestAsk,
          })
        ) {
          continue;
        }
        const r = await withWalletLock(
          this.deps.db,
          wallet.userId,
          (tx, w) =>
            w.epoch === wallet.epoch
              ? fillRestingOptionOrder(tx, w, order.id, {
                  book,
                  instrument: meta,
                  currency,
                  now,
                })
              : Promise.resolve(null),
          { now },
        );
        if (r) await this.publish(wallet.userId, source, r.events);
      }
    }
  }

  /**
   * Expired options: live orders canceled at once; positions settled as soon
   * as the venue has published the delivery price (one read per expired
   * instrument per round, before any lock).
   */
  async expiryRound(): Promise<void> {
    const now = this.now();
    const expired = (symbol: string) => {
      const spec = parsePaperOptionSymbol(symbol);
      return spec !== null && spec.expiryTs <= now ? spec : null;
    };

    for (const { wallet, order } of await readLiveOptionOrdersAll(
      this.deps.db,
    )) {
      if (!this.inScope(order.source, order.symbol)) continue;
      if (!expired(order.symbol)) continue;
      const events = await withWalletLock(
        this.deps.db,
        wallet.userId,
        (tx, w) =>
          w.epoch === wallet.epoch
            ? expireOptionOrders(tx, w, order.source, order.symbol)
            : Promise.resolve([]),
        { now },
      );
      await this.publish(wallet.userId, order.source, events);
    }

    const prices = new Map<string, number | undefined>();
    for (const { wallet, position } of await readOpenOptionPositionsAll(
      this.deps.db,
    )) {
      const { source, symbol } = position;
      if (!this.inScope(source, symbol)) continue;
      const spec = expired(symbol);
      if (!spec) continue;
      const key = paperInstrumentKey(source, symbol);
      if (!prices.has(key)) {
        prices.set(
          key,
          await this.deps.market
            .deliveryPrice(source, symbol, spec.expiryTs)
            .catch(() => undefined),
        );
      }
      const deliveryPrice = prices.get(key);
      if (deliveryPrice === undefined) {
        if (!this.waitingLogged.has(key)) {
          this.waitingLogged.add(key);
          this.log(
            `[paper-option-desk] ${key} expired, waiting for the venue's delivery price`,
          );
        }
        continue;
      }
      this.waitingLogged.delete(key);
      const r = await withWalletLock(
        this.deps.db,
        wallet.userId,
        (tx, w) =>
          w.epoch === wallet.epoch
            ? settleExpiredOption(tx, w, position.id, {
                source,
                symbol,
                deliveryPrice,
                // Booked at the expiry, where the venues book it
                now: spec.expiryTs,
              })
            : Promise.resolve({ settlement: null, events: [] }),
        { now },
      );
      if (r.settlement) {
        this.log(
          `[audit] paper option settled user=${wallet.userId} ${key} qty=${r.settlement.qty} delivery=${deliveryPrice} gross=${r.settlement.gross} fee=${r.settlement.fee}`,
        );
      }
      await this.publish(wallet.userId, source, r.events);
    }
  }
}
