import type { ExchangeId, OptionUnderlying } from '@hoko/schemas';
import { useQuery } from '@tanstack/react-query';
import { useMarketChannel } from '@/hooks/use-market-ws';
import { api, queryInit } from '@/lib/api';
import { useExchangeSimulated } from '@/lib/exchange-accounts';
import {
  bookChannel,
  marketEnvOf,
  optionChannel,
  restInterval,
} from '@/lib/market-live';
import { lotsAreWholeContracts } from '@/lib/option-close-qty';
import { FRESH_MS, isFresh, liveKey, useMarketStore } from '@/stores/market';

/**
 * Market data queries shared by the option amend and close dialogs: contract
 * rules (tick/lot), single-contract quote, order book.
 *
 * These hooks used to live in `components/option-order-form.tsx`, a file that
 * never had an order form (option orders are placed in
 * pages/options-pro.tsx, with no local alignment); the name misled a review
 * (#178). The pure functions from that file were split out per issue #179:
 * step alignment → lib/grid, fallback step → lib/option-tick, decimals →
 * lib/price-format, `FillablePrice` → components/fillable-price.
 */

/**
 * Contract trading rules (price/size steps). tickSize differs across contract
 * families on the same exchange, and guessing a step means the exchange
 * silently adjusts the price or rejects outright, so it's looked up per
 * symbol; rules are static data, so a 5-minute cache is enough. If
 * unavailable, only fall back to the default step; submission isn't blocked.
 */
export function useOptionInstrument(exchange: ExchangeId, symbol: string) {
  const simulated = useExchangeSimulated(exchange);
  return useQuery({
    queryKey: ['opt-instrument', exchange, symbol, simulated],
    queryFn: async ({ signal }) => {
      const res = await api.options.instrument.$get(
        {
          query: { exchange, symbol, simulated: simulated ? 'true' : 'false' },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error((await res.json()).error);
      return res.json();
    },
    enabled: simulated !== undefined,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/**
 * Is one lot of this option a whole number of contracts — i.e. may its sizes
 * be written in 张 (`lotsAreWholeContracts`; OKX yes, Deribit no). Undefined
 * until the instrument rules arrive (shared 5-minute cache with the order
 * panels); callers then keep the old rule (`optionPositionQtyText`).
 */
export function useOptionWholeContracts(
  exchange: ExchangeId,
  symbol: string,
): boolean | undefined {
  const inst = useOptionInstrument(exchange, symbol).data;
  return inst === undefined
    ? undefined
    : lotsAreWholeContracts(
        Number(inst.lotSize),
        Number(inst.contractMultiplier),
      );
}

/**
 * Single-contract market data (mark price / mark IV / index price / best bid
 * and ask): picks this contract out of that expiry's option chain. The chain
 * is the same endpoint as the pro page, cached per expiry on the server,
 * followed every 5s; if unavailable it only affects the reference info shown,
 * not submission. expiryTs/settle/underlying come from the instrument metadata
 * (the symbol text has only the date, not the time; building the timestamp
 * ourselves gets it wrong).
 */
export function useOptionQuote(
  exchange: ExchangeId,
  symbol: string,
  opt:
    | { underlying: OptionUnderlying; settle: 'coin' | 'usd'; expiryTs: number }
    | undefined,
) {
  const simulated = useExchangeSimulated(exchange);
  // WS fanout first (the per-expiry channel pushes per contract), the REST
  // chain as a slowed-down fallback; the channel follows the account
  // environment
  const env = marketEnvOf(simulated);
  const wsChannel = opt
    ? optionChannel(exchange, env, opt.underlying, opt.expiryTs)
    : undefined;
  useMarketChannel(wsChannel);
  const query = useQuery({
    queryKey: [
      'opt-chain',
      exchange,
      opt?.underlying,
      opt?.expiryTs,
      opt?.settle,
      simulated,
    ],
    queryFn: async ({ signal }) => {
      if (!opt) throw new Error('unreachable'); // guarded by enabled
      const res = await api.options.chain.$get(
        {
          query: {
            exchange,
            underlying: opt.underlying,
            expiryTs: String(opt.expiryTs),
            settle: opt.settle,
            simulated: simulated ? 'true' : 'false',
          },
        },
        queryInit(signal, 15_000),
      );
      if (!res.ok) throw new Error((await res.json()).error);
      return res.json();
    },
    enabled: opt !== undefined && simulated !== undefined,
    refetchInterval: restInterval([wsChannel], FRESH_MS.option, 5_000),
    retry: false,
    select: (chain) => chain.quotes.find((q) => q.ref.symbol === symbol),
  });
  // Merged at render time: a fresh WS quote overrides the one picked from
  // the REST chain
  const live = useMarketStore(
    (s) => s.optionQuotes[liveKey(exchange, env, symbol)],
  );
  const data =
    live !== undefined && isFresh(live, FRESH_MS.option)
      ? live.data
      : query.data;
  return { ...query, data };
}

/**
 * Order book (WS first, REST every 3s as fallback): only for the opposing
 * price and estimate references; if unavailable submission isn't blocked
 * (the price can be entered manually)
 */
export function useOptionBook(exchange: ExchangeId, symbol: string) {
  const simulated = useExchangeSimulated(exchange);
  const env = marketEnvOf(simulated);
  const wsChannel = bookChannel(exchange, env, symbol);
  useMarketChannel(wsChannel);
  const query = useQuery({
    queryKey: ['opt-book', exchange, symbol, simulated],
    queryFn: async ({ signal }) => {
      const res = await api.options.book.$get(
        {
          query: { exchange, symbol, simulated: simulated ? 'true' : 'false' },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error((await res.json()).error);
      return res.json();
    },
    enabled: simulated !== undefined,
    refetchInterval: restInterval([wsChannel], FRESH_MS.book, 3_000),
    retry: false,
  });
  const live = useMarketStore((s) => s.books[liveKey(exchange, env, symbol)]);
  const data =
    live !== undefined && isFresh(live, FRESH_MS.book) ? live.data : query.data;
  return { ...query, data };
}

/** 24h trade-price stats for one contract (the small-screen market summary) */
export interface Option24hStats {
  high: number;
  low: number;
  last: number;
  /** Change since the first hourly bar inside the window, as a fraction */
  change: number | undefined;
}

/**
 * 24h high / low / last / change of one option contract, derived from its
 * hourly **trade-price** candles: there is no option ticker endpoint, and
 * the chain quote carries only mark / IV / greeks / volume. Hour-aligned, so
 * the window is the last 24 hourly bars (up to an hour more than a rolling
 * 24h) — the summary says so in its tip. `undefined` when the contract
 * hasn't traded in that window (common on far strikes and on demo trading):
 * shown as "—", never as 0.
 */
export function useOption24hStats(
  exchange: ExchangeId,
  symbol: string,
  enabled = true,
) {
  const simulated = useExchangeSimulated(exchange);
  return useQuery({
    queryKey: ['opt-24h', exchange, symbol, simulated],
    queryFn: async ({ signal }): Promise<Option24hStats | undefined> => {
      const res = await api.options.candles.$get(
        {
          query: {
            exchange,
            symbol,
            interval: '1H',
            limit: '24',
            simulated: simulated ? 'true' : 'false',
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error((await res.json()).error);
      const bars = await res.json();
      const first = bars[0];
      const lastBar = bars.at(-1);
      if (!first || !lastBar) return undefined;
      let high = Number.NEGATIVE_INFINITY;
      let low = Number.POSITIVE_INFINITY;
      for (const b of bars) {
        high = Math.max(high, Number(b.high));
        low = Math.min(low, Number(b.low));
      }
      const open = Number(first.open);
      const last = Number(lastBar.close);
      return {
        high,
        low,
        last,
        change: open > 0 ? (last - open) / open : undefined,
      };
    },
    enabled: enabled && symbol !== '' && simulated !== undefined,
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
}

/**
 * The contract's live **mark** premium, for TP/SL side checks on a filled
 * position: a stop that locks in profit sits above the entry but below this,
 * and the server checks such legs against the live price too
 * (planTpslLegs → `currentPremium`). `undefined` while loading / disabled /
 * unavailable — callers fall back to the entry (stricter), never skip.
 */
export function useLiveOptionMark(
  exchange: ExchangeId,
  symbol: string,
  enabled: boolean,
): number | undefined {
  const meta = useOptionInstrument(exchange, symbol).data;
  const quote = useOptionQuote(
    exchange,
    symbol,
    enabled ? meta?.option : undefined,
  ).data;
  const mark = Number(quote?.markPrice);
  return enabled && mark > 0 ? mark : undefined;
}
