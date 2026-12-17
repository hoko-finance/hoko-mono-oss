import type { Ticker } from '@hoko/schemas';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useMarketChannels } from '@/hooks/use-market-ws';
import { useStaleTick } from '@/hooks/use-stale-tick';
import { api, queryInit } from '@/lib/api';
import { restInterval } from '@/lib/market-live';
import {
  FRESH_MS,
  isFresh,
  type LiveEntry,
  liveKey,
  useMarketStore,
} from '@/stores/market';

/**
 * Whether this WS ticker still counts as fresh right now — **a single
 * definition**, shared by merging and "is WS still supplying". Writing it in
 * both places would diverge sooner or later, and divergence shows up as the
 * UI holding stale prices while claiming all is well.
 */
function tickerIsLive(
  entry: LiveEntry<Ticker> | undefined,
): entry is LiveEntry<Ticker> {
  return entry !== undefined && isFresh(entry, FRESH_MS.ticker);
}

/**
 * Mixed market snapshot: primarily WS fanout (md:ticker:*, engine keeps
 * core perps always open + demand keys for the rest), with REST (GET
 * /markets/tickers) as the first-screen snapshot and disconnect fallback —
 * polling slows down automatically while WS is fresh. The server tolerates
 * failures per symbol, so one upstream failing doesn't take down the whole
 * card.
 * Environment is fixed to live: the workspace overview isn't tied to an
 * account, and the REST endpoint only fetches live (perp quotes in both
 * environments are fed from the same source anyway, and the overview shows
 * only prices, not depth).
 */
export function useTickers(exchange: 'okx', symbols: readonly string[]) {
  const joined = symbols.join(',');
  const channels = useMemo(
    () => joined.split(',').map((s) => `md:ticker:${exchange}:live:${s}`),
    [exchange, joined],
  );
  useMarketChannels(channels);

  const query = useQuery({
    queryKey: ['tickers', exchange, joined],
    queryFn: async ({ signal }) => {
      const res = await api.markets.tickers.$get(
        { query: { exchange, symbols: joined } },
        queryInit(signal),
      );
      if (!res.ok) throw new Error((await res.json()).error);
      return res.json();
    },
    // Market data keeps refreshing (including when the window is in the
    // background / unfocused), and failures retry on schedule.
    // Timing counts from the previous request's "end"; while WS pushes are
    // fresh it slows down to fallback polling
    refetchInterval: restInterval(channels, FRESH_MS.ticker, 10_000),
    refetchIntervalInBackground: true,
    retry: false,
  });

  const live = useMarketStore((s) => s.tickers);
  const data = useMemo(():
    | { symbol: string; ticker?: Ticker; error?: string }[]
    | undefined => {
    const base:
      | { symbol: string; ticker?: Ticker; error?: string }[]
      | undefined =
      query.data ?? joined.split(',').map((symbol) => ({ symbol }));
    const merged = base.map((item) => {
      const entry = live[liveKey(exchange, 'live', item.symbol)];
      return tickerIsLive(entry)
        ? { symbol: item.symbol, ticker: entry.data }
        : item;
    });
    // While REST hasn't returned and WS has no data at all, stay undefined
    // (skeleton-state semantics unchanged)
    return query.data === undefined && merged.every((i) => !i.ticker)
      ? undefined
      : merged;
  }, [query.data, live, exchange, joined]);

  /**
   * No error while WS is still supplying data (REST is only the fallback
   * channel; its failure shouldn't flag good data as broken).
   *
   * The check must ask `live` directly and be **computed live during
   * render**. The previous version
   * (`data === undefined || data.every((i) => !i.ticker)`) had two flaws,
   * the second worse:
   *
   * 1. It reads time via `Date.now()`, while `data` is a `useMemo` result
   *    and time isn't a dependency. Once the WS feed stops, the `live`
   *    reference stops changing, and with REST also down `query.data`
   *    doesn't change, so the memo never recomputes and the check sticks on
   *    its last result (#336 hit the same pitfall in the option chain's
   *    quotesLive).
   * 2. It **doesn't test "is WS supplying" at all**: tickers in `data` may
   *    come from REST's own stale snapshot. So after REST succeeds once,
   *    `query.data` is always non-empty with tickers, and
   *    `every((i) => !i.ticker)` is always false — `isError` **can never be
   *    true again**, and with the network fully down the market overview
   *    shows a screen of frozen prices without a word of warning. Verified
   *    (#337): query status='error', WS 0 messages, four prices still
   *    printed, no warning.
   *
   * This branch was unreachable before #330 (in that mode queries were
   * paused and `isError` was always false), so flaw 2 only had a chance to
   * surface after networkMode switched to 'always'.
   */
  // The check reads Date.now(), and during failure nothing triggers a
  // re-render (WS feed stopped + react-query doesn't notify observers of
  // structurally identical repeated failures) — heartbeat rationale in
  // hooks/use-stale-tick
  useStaleTick(query.isError, FRESH_MS.ticker);
  const wsSupplying = symbols.some((symbol) =>
    tickerIsLive(live[liveKey(exchange, 'live', symbol)]),
  );
  const isError = query.isError && !wsSupplying;
  // refetch is exposed for the "加载失败" (Failed to load) retry (the case
  // where WS is down and REST has failed too)
  return {
    data,
    isPending: query.isPending,
    isError,
    refetch: query.refetch,
  };
}

/**
 * Today's opportunity picks (GET /markets/opportunities): a server-side rule
 * scan (currently just one rule, "期权稳健档候选" (steady option
 * candidates), with 24h momentum setting the direction); an empty array =
 * no opportunities today. The rule scan is a computed endpoint (not a
 * market stream), so it doesn't move to WS; the server caches the whole
 * table for 30s.
 */
/**
 * Kinds the workspace opportunity card understands (one-to-one with the
 * branches of the dashboard's OpportunitiesCard)
 */
const OPPORTUNITY_KINDS = ['option_steady', 'funding_turned_negative'] as const;

export function useOpportunities() {
  return useQuery({
    queryKey: ['opportunities'],
    queryFn: async ({ signal }) => {
      // kinds must be declared explicitly (by default the api returns only
      // those older frontends understand; see LEGACY_OPPORTUNITY_KINDS in
      // markets.ts). For a new kind, render it in the dashboard first, then
      // add it here
      const res = await api.markets.opportunities.$get(
        { query: { kinds: OPPORTUNITY_KINDS.join(',') } },
        queryInit(signal),
      );
      if (!res.ok) throw new Error('opportunities unavailable');
      return res.json();
    },
    refetchInterval: 60_000,
    retry: false,
  });
}
