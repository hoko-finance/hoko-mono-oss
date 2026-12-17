import type { Ticker } from '@hoko/schemas';
import { useMarketChannel } from '@/hooks/use-market-ws';
import { useStaleTick } from '@/hooks/use-stale-tick';
import {
  marketEnvOf,
  tickerChannel,
  WS_TICKER_EXCHANGES,
} from '@/lib/market-live';
import { LIVE_MARK_MAX_AGE_MS } from '@/lib/perp-live-pnl';
import { type LiveEntry, liveKey, useMarketStore } from '@/stores/market';

/**
 * Subscribes to the `md:ticker` channel of this one position's contract and
 * hands the latest frame to the caller (the live PnL basis and the stale
 * fallback rule are in lib/perp-live-pnl).
 *
 * Extracted into a shared hook rather than left in the positions panel: the
 * live mark price the close dialog needs must be the same number as the
 * position row's. The dialog sits on top of the row; if each subscribes and
 * judges freshness separately, sooner or later you get "the row says +12.3,
 * the dialog estimates +9.8 from another price", and the user can't tell
 * which to trust.
 *
 * Only subscribes for exchanges wired into the public WS fanout
 * (WS_TICKER_EXCHANGES); the channel's env is built from **this row's**
 * simulated: in the cross-exchange view OKX demo trading and Bitget live can
 * share the screen, and one env for the whole table would subscribe a row to
 * another matching book's prices. With `simulated` absent (the caller can't
 * get the environment) it doesn't subscribe, and the caller naturally falls
 * back to the snapshot.
 *
 * useStaleTick: the freshness check reads `Date.now()`; once the WS stops
 * feeding there are no new frames, and snapshot polling doesn't notify
 * observers for structurally identical results. Without forcing re-renders,
 * the caller would keep holding the last WS price and keep claiming it's live
 * (#337). Only on when a ticker actually exists; one tick per 30s suffices
 * (the threshold itself).
 */
export function usePositionTicker(
  exchange: string,
  symbol: string,
  simulated: boolean | undefined,
): LiveEntry<Ticker> | undefined {
  const env = marketEnvOf(simulated);
  const channel = WS_TICKER_EXCHANGES.has(exchange)
    ? tickerChannel(exchange, env, symbol)
    : undefined;
  useMarketChannel(channel);
  const ticker = useMarketStore((s) =>
    channel ? s.tickers[liveKey(exchange, env, symbol)] : undefined,
  );
  useStaleTick(ticker !== undefined, LIVE_MARK_MAX_AGE_MS);
  return ticker;
}
