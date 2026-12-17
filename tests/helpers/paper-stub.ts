/**
 * A stub public market for paper-venue tests (#1898): one fixed instrument,
 * a book and a mark the test can move. Only the methods the paper venue
 * reads are implemented; anything else throws, so a test that wanders onto
 * the network fails loudly instead of calling a real venue.
 */
import type { PublicMarketClient } from '@hoko/exchange-adapters';
import type {
  Candle,
  FundingRate,
  InstrumentMeta,
  OrderBook,
  Ticker,
} from '@hoko/schemas';

export interface StubMarket {
  client: PublicMarketClient;
  setBook(bids: [string, string][], asks: [string, string][]): void;
  setMark(mark: string): void;
  /** Funding rate the stub serves (#1900's matcher) */
  setFunding(
    rate: string,
    nextFundingTs: number,
    lastSettledRate?: string,
  ): void;
  /** Trade-price 1m candles the stub serves, any order (#1900's replay) */
  setCandles(candles: Candle[]): void;
  /** USD index of a coin (epic #1997's coin balances); unset = the venue errors */
  setIndex(coin: string, price: string): void;
  /**
   * Lists an option (epic #1997) with its own book and mark; `getOrderBook`
   * / `getTicker` serve it for option refs. `meta` overrides the default
   * coin-margined BTC call (lot / min 0.01, tick 0.0001, multiplier 0.01)
   */
  setOption(
    symbol: string,
    book: { bids: [string, string][]; asks: [string, string][] },
    mark: string,
    meta?: Partial<InstrumentMeta>,
  ): void;
  /** Moves an option's book (and mark) set by `setOption` */
  setOptionBook(
    symbol: string,
    book: { bids: [string, string][]; asks: [string, string][] },
  ): void;
  /** Publishes a delivery price for an option symbol (unset = not yet) */
  setDeliveryPrice(symbol: string, price: string | undefined): void;
}

/** A coin-margined option as the OKX adapter maps one (lot in coins). */
export function stubOptionMeta(
  exchange: 'okx' | 'bitget' | 'deribit',
  symbol: string,
  over: Partial<InstrumentMeta> = {},
): InstrumentMeta {
  const [base = 'BTC', , strike = '50000', cp = 'C'] = symbol.split('-');
  return {
    ref: { exchange, marketType: 'option', symbol },
    rawSymbol: symbol,
    base,
    quote: 'USD',
    settle: base,
    status: 'live',
    tickSize: '0.0001',
    lotSize: '0.01',
    minTradeSize: '0.01',
    contractMultiplier: '0.01',
    option: {
      underlying: base as 'BTC',
      settle: 'coin',
      strike,
      expiryTs: Date.UTC(2027, 0, 29, 8),
      type: cp === 'P' ? 'put' : 'call',
    },
    ...over,
  };
}

export function stubPublicClient(
  exchange: 'okx' | 'bitget' | 'deribit',
  symbol: string,
): StubMarket {
  const ref = { exchange, marketType: 'perp' as const, symbol };
  const meta: InstrumentMeta = {
    ref,
    rawSymbol: symbol,
    base: symbol.split('-')[0] ?? 'TEST',
    quote: 'USDT',
    settle: 'USDT',
    status: 'live',
    tickSize: '0.1',
    lotSize: '0.001',
    minTradeSize: '0.001',
    // A venue-side multiplier: the paper rules must turn it into 1
    contractMultiplier: '0.01',
    perp: { inverse: false, maxLeverage: 125 },
  };
  let book: OrderBook = { ref, bids: [], asks: [], ts: 0 };
  let mark = '100';
  let funding: FundingRate | undefined;
  let candles: Candle[] = [];
  const index = new Map<string, string>();
  const delivery = new Map<string, string>();
  const options = new Map<
    string,
    { meta: InstrumentMeta; book: OrderBook; mark: string }
  >();
  const client = {
    exchange,
    async getInstruments(type: string) {
      if (type === 'option') return [...options.values()].map((o) => o.meta);
      return type === 'perp' ? [meta] : [];
    },
    async getOrderBook(r?: { marketType?: string; symbol?: string }) {
      if (r?.marketType === 'option') {
        const o = options.get(r.symbol ?? '');
        if (!o) throw new Error(`stub public client: no option ${r.symbol}`);
        return o.book;
      }
      return book;
    },
    async getTicker(r?: {
      marketType?: string;
      symbol?: string;
    }): Promise<Ticker> {
      const o =
        r?.marketType === 'option' ? options.get(r.symbol ?? '') : undefined;
      const b = o ? o.book : book;
      const m = o ? o.mark : mark;
      const bid = b.bids[0]?.[0] ?? m;
      const ask = b.asks[0]?.[0] ?? m;
      return {
        ref: o ? o.meta.ref : ref,
        last: m,
        lastTradePrice: m,
        bid,
        ask,
        markPrice: m,
        ts: 0,
      } as Ticker;
    },
    async getFundingRate(): Promise<FundingRate> {
      if (!funding) throw new Error('stub public client: no funding set');
      return funding;
    },
    async getCandles(
      _ref: unknown,
      _interval: string,
      limit = 100,
      opts?: { before?: number },
    ): Promise<Candle[]> {
      const before = opts?.before ?? Number.POSITIVE_INFINITY;
      return [...candles]
        .filter((c) => c.ts < before)
        .sort((a, b) => a.ts - b.ts)
        .slice(-limit);
    },
    async getOptionDeliveryPrice(r: {
      symbol: string;
    }): Promise<string | undefined> {
      return delivery.get(r.symbol);
    },
    async getIndexPrice(coin: string): Promise<string> {
      const p = index.get(coin);
      if (p === undefined)
        throw new Error(`stub public client: no ${coin} index`);
      return p;
    },
    // No mark-price candles: callers fall back to trade candles
    getReferenceCandles: undefined,
    async close() {},
  };
  return {
    client: new Proxy(client, {
      get(target, prop) {
        if (prop in target) return Reflect.get(target, prop);
        if (prop === 'then') return undefined;
        return () => {
          throw new Error(`stub public client: ${String(prop)} not stubbed`);
        };
      },
    }) as unknown as PublicMarketClient,
    setBook(bids, asks) {
      book = { ref, bids, asks, ts: Date.now() };
    },
    setFunding(rate, nextFundingTs, lastSettledRate) {
      funding = {
        ref,
        rate,
        nextFundingTs,
        intervalHours: 8,
        ...(lastSettledRate === undefined ? {} : { lastSettledRate }),
      };
    },
    setCandles(list) {
      candles = list;
    },
    setMark(m) {
      mark = m;
    },
    setIndex(coin, price) {
      index.set(coin, price);
    },
    setOptionBook(symbol, b) {
      const o = options.get(symbol);
      if (!o) throw new Error(`stub: setOptionBook before setOption ${symbol}`);
      o.book = { ...o.book, bids: b.bids, asks: b.asks };
    },
    setDeliveryPrice(symbol, price) {
      if (price === undefined) delivery.delete(symbol);
      else delivery.set(symbol, price);
    },
    setOption(symbol, b, m, over) {
      const optionMeta = stubOptionMeta(exchange, symbol, over);
      options.set(symbol, {
        meta: optionMeta,
        book: { ref: optionMeta.ref, bids: b.bids, asks: b.asks, ts: 0 },
        mark: m,
      });
    },
  };
}
