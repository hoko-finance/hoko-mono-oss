import type { ExchangeId, Ticker } from '@hoko/schemas';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useMarketChannels } from '@/hooks/use-market-ws';
import {
  marketEnvOf,
  restInterval,
  tickerChannel,
  WS_TICKER_EXCHANGES,
} from '@/lib/market-live';
import { mergeTicker, perpMarketQuery } from '@/lib/perp-market';
import { FRESH_MS, isFresh, liveKey, useMarketStore } from '@/stores/market';

/**
 * The ticker of one 「行情」 window's contract on our own venues: the push
 * over the market snapshot behind it (the perps page's query and its rule,
 * slow while the push is fresh). No order book channel: nothing here reads
 * one, and six windows' books are a lot. `exchange` undefined = not one of
 * ours, nothing is asked
 */
export function useWindowTicker(
  exchange: ExchangeId | undefined,
  simulated: boolean,
  symbol: string,
  /** Keep asking (every 30s) in a hidden tab: its title shows the figures */
  background = false,
): Ticker | undefined {
  const env = marketEnvOf(simulated);
  const channel =
    exchange && WS_TICKER_EXCHANGES.has(exchange)
      ? tickerChannel(exchange, env, symbol)
      : undefined;
  const channels = useMemo(() => (channel ? [channel] : []), [channel]);
  useMarketChannels(channels);
  const { data } = useQuery({
    ...perpMarketQuery(exchange, simulated, symbol),
    refetchInterval: restInterval([channel], FRESH_MS.ticker, 5_000),
    refetchIntervalInBackground: background,
    retry: false,
  });
  const live = useMarketStore((s) =>
    exchange ? s.tickers[liveKey(exchange, env, symbol)] : undefined,
  );
  const pushed =
    live !== undefined && isFresh(live, FRESH_MS.ticker)
      ? live.data
      : undefined;
  const rest = data?.ticker;
  return useMemo(
    () => (rest && pushed ? mergeTicker(rest, pushed) : (pushed ?? rest)),
    [rest, pushed],
  );
}
