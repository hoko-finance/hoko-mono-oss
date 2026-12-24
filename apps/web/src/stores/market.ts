import type { OptionQuote, OrderBook, Ticker } from '@hoko/schemas';
import { create } from 'zustand';
import type { MarketEnv } from '@/lib/market-live';

/**
 * WebSocket live state (Zustand): REST data goes through TanStack Query;
 * high-frequency pushes (market data / order reports) are gathered in this
 * store.
 *
 * Every entry carries the local receive time `at` (the freshness check doesn't
 * rely on exchange timestamps, avoiding clock-skew pitfalls); the pages'
 * merged read of "use WS when fresh, otherwise fall back to REST" is in
 * lib/market-live.ts.
 */

export interface LiveEntry<T> {
  data: T;
  /** Local receive time (Date.now()) */
  at: number;
}

/**
 * Store input: the data + which market environment it came from (parsed by
 * the WS client from the channel name)
 */
export interface Keyed<T> {
  env: MarketEnv;
  data: T;
}

export type WsQuota =
  | { full: false; count: number; max: number }
  /** This window was refused: the others use up the cap */
  | { full: true; max: number | undefined };

/**
 * Keys are always `${exchange}:${env}:${symbol}` (the unified symbol already
 * distinguishes option settlement families).
 * env comes from the push channel name: demo trading and live are two separate
 * sets of quotes and can't be mixed even for the same symbol. Without this
 * dimension, after rebinding to another environment, leftover entries from
 * the old environment would be read as the new environment's data.
 */
interface MarketState {
  tickers: Record<string, LiveEntry<Ticker>>;
  optionQuotes: Record<string, LiveEntry<OptionQuote>>;
  books: Record<string, LiveEntry<OrderBook>>;
  /**
   * Channel → local time of the last push received (the criterion for
   * slowing down REST polling)
   */
  channelAt: Record<string, number>;
  wsStatus: 'connecting' | 'connected' | 'disconnected';
  /**
   * When the feed last stopped being 'connected' (app start before the first
   * connect). The status bar's "已断开 N 秒" (Disconnected for N s) counts
   * from here: during backoff the status flaps connecting ↔ disconnected on
   * every attempt, and restarting the count on each flap would understate
   * how long prices have actually been off the push feed.
   */
  wsDownSince: number;
  /**
   * The account's live connections and their cap (#2497): one per open
   * window, all browsers and devices together. Undefined until the server
   * says (an older api never does)
   */
  wsQuota: WsQuota | undefined;
  /**
   * When the current connection opened, or its market channels were last
   * resubscribed after a hidden-tab trim (undefined until the first one)
   */
  wsConnectedAt?: number;
  /**
   * Local time of the last market push flushed into the store (any md:*
   * channel). Written in applyBatch, which already re-creates `channelAt`
   * on the same set — no extra render. Readers poll it with getState() on
   * their own clock instead of subscribing (it changes every flush).
   */
  lastPushAt?: number;
  /**
   * Batched store write (the WS client coalesces and flushes every 200ms):
   * option chain channels push per contract at high volume; a set per message
   * would hit subscribed pages with dozens of renders per second, while
   * coalesced it's at most one render per flush.
   */
  applyBatch: (batch: {
    tickers: Keyed<Ticker>[];
    optionQuotes: Keyed<OptionQuote>[];
    books: Keyed<OrderBook>[];
    channels: string[];
  }) => void;
  setWsStatus: (s: MarketState['wsStatus']) => void;
  setWsQuota: (q: WsQuota | undefined) => void;
  /**
   * The market channels were resubscribed on the same connection (a hidden
   * tab trimmed to its alert channel coming back, #2257): their silence was
   * ours, so the status bar's "connected but quiet" clock restarts here, the
   * same as on a fresh connect
   */
  noteFeedResumed: () => void;
}

export const useMarketStore = create<MarketState>((set) => ({
  tickers: {},
  optionQuotes: {},
  books: {},
  channelAt: {},
  wsStatus: 'disconnected',
  wsDownSince: Date.now(),
  wsQuota: undefined,
  setWsQuota: (wsQuota) => set({ wsQuota }),
  applyBatch: ({ tickers, optionQuotes, books, channels }) =>
    set((s) => {
      const at = Date.now();
      const next: Partial<MarketState> = {};
      if (tickers.length > 0) {
        next.tickers = { ...s.tickers };
        for (const { env, data } of tickers) {
          next.tickers[liveKey(data.ref.exchange, env, data.ref.symbol)] = {
            data,
            at,
          };
        }
      }
      if (optionQuotes.length > 0) {
        next.optionQuotes = { ...s.optionQuotes };
        for (const { env, data } of optionQuotes) {
          next.optionQuotes[liveKey(data.ref.exchange, env, data.ref.symbol)] =
            { data, at };
        }
      }
      if (books.length > 0) {
        next.books = { ...s.books };
        for (const { env, data } of books) {
          next.books[liveKey(data.ref.exchange, env, data.ref.symbol)] = {
            data,
            at,
          };
        }
      }
      if (channels.length > 0) {
        next.channelAt = { ...s.channelAt };
        for (const c of channels) next.channelAt[c] = at;
        next.lastPushAt = at;
      }
      return next;
    }),
  noteFeedResumed: () =>
    set((s) =>
      s.wsStatus === 'connected' ? { wsConnectedAt: Date.now() } : {},
    ),
  setWsStatus: (wsStatus) =>
    set((s) => {
      if (s.wsStatus === wsStatus) return {};
      if (wsStatus === 'connected') {
        return { wsStatus, wsConnectedAt: Date.now() };
      }
      // Only leaving 'connected' starts the outage clock (see wsDownSince)
      return s.wsStatus === 'connected'
        ? { wsStatus, wsDownSince: Date.now() }
        : { wsStatus };
    }),
}));

/**
 * Whether pushes arrived on the channel recently (non-reactive; evaluated on
 * demand by refetchInterval callbacks)
 */
export function channelFresh(
  channel: string | undefined,
  maxAgeMs: number,
): boolean {
  if (channel === undefined) return false;
  const at = useMarketStore.getState().channelAt[channel];
  return at !== undefined && Date.now() - at < maxAgeMs;
}

/**
 * With env unknown (account environment not loaded yet), returns a key that
 * never matches: better to read the REST fallback
 */
export function liveKey(
  exchange: string,
  env: MarketEnv | undefined,
  symbol: string,
): string {
  return `${exchange}:${env ?? '?'}:${symbol}`;
}

/**
 * Freshness thresholds: beyond them the feed counts as stalled and REST
 * polling resumes full speed as fallback
 */
export const FRESH_MS = {
  ticker: 10_000,
  option: 15_000,
  book: 6_000,
  // Candles (#601): both exchanges push every second when there are fills;
  // 10 seconds of silence counts as stalled and the chart resumes 5-second
  // polling
  candle: 10_000,
};

export function isFresh(
  entry: LiveEntry<unknown> | undefined,
  maxAgeMs: number,
): boolean {
  return entry !== undefined && Date.now() - entry.at < maxAgeMs;
}
