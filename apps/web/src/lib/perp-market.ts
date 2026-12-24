import type { PerpTriggerPriceType } from '@hoko/schemas';
import { useQuery } from '@tanstack/react-query';
import { api, queryInit } from '@/lib/api';
import { marketEnvOf } from '@/lib/market-live';

/**
 * The perp market snapshot query (`GET /perps/market`: ticker + book +
 * funding). One definition for the perps page and anything else that needs
 * the same contract's prices, so they share one cache entry and one poll
 * instead of each fetching its own copy.
 */
export function perpMarketQuery(
  exchange: string | undefined,
  simulated: boolean | undefined,
  symbol: string,
) {
  return {
    queryKey: ['perps-market', exchange, marketEnvOf(simulated), symbol],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const res = await api.perps.market.$get(
        {
          query: {
            exchange: exchange as 'okx',
            symbol,
            simulated: simulated ? 'true' : 'false',
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error((await res.json()).error);
      return res.json();
    },
    enabled: exchange !== undefined && simulated !== undefined,
  };
}

/** The three perp trigger tracks' current prices; NaN = not known */
export type PerpTrackPrices = Record<PerpTriggerPriceType, number>;

/**
 * Current price on each perp trigger track, for judging a leg's direction
 * against **its own** source (#1628): a new TP now triggers on last while the
 * SL stays on mark, and judging the TP on mark would pass a long's TP that's
 * already below the last price (it fires the moment it's placed).
 *
 * `fallbackMark`: the position row's mark price, used until the snapshot
 * arrives. Last uses the real last trade when upstream has one.
 */
export function usePerpTrackPrices(args: {
  exchange: string | undefined;
  simulated: boolean | undefined;
  symbol: string;
  fallbackMark?: number | undefined;
  /** false: read what others fetch, don't poll for it (nothing to judge) */
  poll?: boolean;
}): PerpTrackPrices {
  const q = useQuery({
    ...perpMarketQuery(args.exchange, args.simulated, args.symbol),
    // A dialog reads it; the page's own query polls faster when it's open
    refetchInterval: args.poll === false ? false : 3_000,
  });
  const tk = q.data?.ticker;
  const n = (v: string | undefined) => (v === undefined ? Number.NaN : +v);
  const mark = n(tk?.markPrice);
  return {
    last: n(tk?.lastTradePrice ?? tk?.last),
    mark: mark > 0 ? mark : (args.fallbackMark ?? Number.NaN),
    index: n(tk?.indexPrice),
  };
}

/**
 * A leg's reference price on its own track; undefined (= don't judge) when
 * that track's price isn't known
 */
export function trackRefPrice(
  prices: PerpTrackPrices,
  src: PerpTriggerPriceType,
): number | undefined {
  const v = prices[src];
  return v > 0 ? v : undefined;
}
