/**
 * Market data for the paper venue (#1898): the **live** public clients of
 * the source venues, read through Hoko's paper rules.
 *
 * Prices, books, tick sizes and funding rates are market facts and come from
 * the source; lot / leverage / fees are paper policy (`toPaperInstrument`,
 * rules.ts). Everything here is a network read, so callers fetch what they
 * need **before** taking the wallet lock (store.ts: the lock must not wait
 * on a venue).
 */

import {
  InvalidOrderError,
  type PublicMarketClient,
} from '@hoko/exchange-adapters';
import type { PaperCoinCurrency } from '@hoko/paper-exchange';
import {
  triggerPrice as tickerTriggerPrice,
  toPaperInstrument,
  toPaperOptionInstrument,
} from '@hoko/paper-exchange';
import type { InstrumentMeta, InstrumentRef, OrderBook } from '@hoko/schemas';
import type { PaperMarketType, PaperSource } from './store';

/**
 * Book depth requested for market fills. OKX's `books` caps `sz` at 400
 * (its adapter clamps), Bitget v3's orderbook allows 1000: 400 is the
 * deepest both serve. Depth matters because a market order beyond the
 * visible book is rejected (matching.ts), and the venues' default 20 levels
 * would reject orders the real venue fills without a trace.
 */
export const PAPER_BOOK_DEPTH = 400;

/**
 * Deribit's `public/get_order_book` documents `depth` as an enum (1, 5,
 * 10, 20, 50, 100, 1000, 10000; `market-data.md#public-get-order-book`) and
 * its adapter passes the number through. 400 happens to be accepted today
 * (probed 2026-12-05), but the docs are the contract: the next enum value up.
 */
const BOOK_DEPTH: Record<PaperSource, number> = {
  okx: PAPER_BOOK_DEPTH,
  bitget: PAPER_BOOK_DEPTH,
  deribit: 1000,
};

/**
 * How long the paper instrument list is reused. Instruments change rarely
 * (listings, tick changes); a stale entry costs at most one rejected order
 * on a freshly listed contract.
 */
export const PAPER_INSTRUMENT_TTL_MS = 5 * 60_000;

/**
 * Market reads take the market type last and default it to `perp`: every
 * pre-#1997 caller means a perp, and the option paths (epic #1997) name
 * theirs. Symbols alone would tell the two apart too (`…-PERP` vs
 * `…-C` / `…-P`), but a ref built from a parsed symbol is exactly the kind
 * of second definition that drifts.
 */
export interface PaperMarket {
  /** Paper perp instrument (rules applied); throws INSTRUMENT_NOT_FOUND */
  instrument(source: PaperSource, symbol: string): Promise<InstrumentMeta>;
  /**
   * Paper option instrument (`toPaperOptionInstrument`: live, coin-margined
   * BTC / ETH); throws INSTRUMENT_NOT_FOUND
   */
  optionInstrument(
    source: PaperSource,
    symbol: string,
  ): Promise<InstrumentMeta>;
  orderBook(
    source: PaperSource,
    symbol: string,
    marketType?: PaperMarketType,
  ): Promise<OrderBook>;
  /** Mark price; undefined when the venue gives none right now */
  markPrice(
    source: PaperSource,
    symbol: string,
    marketType?: PaperMarketType,
  ): Promise<number | undefined>;
  /** Last trade price; undefined when the venue gives none right now */
  lastPrice(
    source: PaperSource,
    symbol: string,
    marketType?: PaperMarketType,
  ): Promise<number | undefined>;
  /**
   * USD index of a coin (BTC / ETH), the venue's own option index — what
   * the venue values the coin balance at. Undefined when the venue gives
   * none right now (callers leave the USD value out rather than show 0)
   */
  indexPrice(
    source: PaperSource,
    coin: PaperCoinCurrency,
  ): Promise<number | undefined>;
  /**
   * The venue's published delivery price of an expired option (underlying,
   * USD; `getOptionDeliveryPrice`). Undefined while not published yet, or
   * when the venue offers no such read — the expiry task then waits
   */
  deliveryPrice(
    source: PaperSource,
    symbol: string,
    expiryTs: number,
  ): Promise<number | undefined>;
}

export function perpRef(source: PaperSource, symbol: string): InstrumentRef {
  return { exchange: source, marketType: 'perp', symbol };
}

/** The ref of a stored paper row (its source, symbol and market type). */
export function paperRef(
  source: PaperSource,
  symbol: string,
  marketType: PaperMarketType = 'perp',
): InstrumentRef {
  return { exchange: source, marketType, symbol };
}

/** Option instruments of a source that paper trades (coin-margined BTC / ETH). */
export async function paperOptionInstruments(
  client: PublicMarketClient,
): Promise<InstrumentMeta[]> {
  const list = await client.getInstruments('option');
  return list.filter((m) => toPaperOptionInstrument(m) !== null);
}

/** Perp instruments of a source, mapped through the paper rules. */
export async function paperPerpInstruments(
  client: PublicMarketClient,
): Promise<InstrumentMeta[]> {
  const list = await client.getInstruments('perp');
  const out: InstrumentMeta[] = [];
  for (const meta of list) {
    const paper = toPaperInstrument(meta);
    if (paper) out.push(paper);
  }
  return out;
}

export function createPaperMarket(
  clients: Record<PaperSource, PublicMarketClient>,
  opts: { now?: () => number; ttlMs?: number } = {},
): PaperMarket {
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? PAPER_INSTRUMENT_TTL_MS;
  type Key = `${PaperMarketType}:${PaperSource}`;
  const cache = new Map<
    Key,
    { at: number; bySymbol: Map<string, InstrumentMeta> }
  >();
  const inflight = new Map<Key, Promise<Map<string, InstrumentMeta>>>();
  const loaders: Record<
    PaperMarketType,
    (c: PublicMarketClient) => Promise<InstrumentMeta[]>
  > = { perp: paperPerpInstruments, option: paperOptionInstruments };

  const load = (marketType: PaperMarketType, source: PaperSource) => {
    const key: Key = `${marketType}:${source}`;
    const running = inflight.get(key);
    if (running) return running;
    const task = loaders[marketType](clients[source])
      .then((list) => {
        const bySymbol = new Map(list.map((m) => [m.ref.symbol, m]));
        cache.set(key, { at: now(), bySymbol });
        return bySymbol;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, task);
    return task;
  };

  const lookup = async (
    marketType: PaperMarketType,
    source: PaperSource,
    symbol: string,
  ) => {
    const hit = cache.get(`${marketType}:${source}`);
    let bySymbol = hit && now() - hit.at < ttl ? hit.bySymbol : undefined;
    // A miss on a fresh cache refetches once: a contract listed since the
    // last load should not be "not found" for five minutes
    if (!bySymbol?.has(symbol)) bySymbol = await load(marketType, source);
    const meta = bySymbol.get(symbol);
    if (!meta) {
      throw new InvalidOrderError(
        source,
        'INSTRUMENT_NOT_FOUND',
        `paper: ${source} ${symbol} is not a paper-tradable ${marketType}`,
      );
    }
    return meta;
  };

  const ticker = (
    source: PaperSource,
    symbol: string,
    marketType: PaperMarketType,
  ) => clients[source].getTicker(paperRef(source, symbol, marketType));

  return {
    instrument: (source, symbol) => lookup('perp', source, symbol),
    optionInstrument: (source, symbol) => lookup('option', source, symbol),
    orderBook: (source, symbol, marketType = 'perp') =>
      clients[source].getOrderBook(
        paperRef(source, symbol, marketType),
        BOOK_DEPTH[source],
      ),
    async markPrice(source, symbol, marketType = 'perp') {
      return tickerTriggerPrice(
        await ticker(source, symbol, marketType),
        'mark',
      );
    },
    async lastPrice(source, symbol, marketType = 'perp') {
      return tickerTriggerPrice(
        await ticker(source, symbol, marketType),
        'last',
      );
    },
    async indexPrice(source, coin) {
      const n = Number(await clients[source].getIndexPrice(coin));
      return n > 0 ? n : undefined;
    },
    async deliveryPrice(source, symbol, expiryTs) {
      const read = clients[source].getOptionDeliveryPrice;
      if (!read) return undefined;
      const n = Number(
        await read.call(
          clients[source],
          paperRef(source, symbol, 'option'),
          expiryTs,
        ),
      );
      return n > 0 ? n : undefined;
    },
  };
}
