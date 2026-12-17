import type { ExchangeId, OptionUnderlying } from '@hoko/schemas';
import { useQuery } from '@tanstack/react-query';
import { api, queryInit } from '@/lib/api';
import { useExchangeSimulated } from '@/lib/exchange-accounts';

/**
 * Reference prices for cross-contract trigger sources (GET
 * /options/ref-prices, Discussion #260): underlying index price, perp last
 * price, perp mark price. Used by the amend-TP/SL dialog for **newly added
 * non-premium legs** to compute "trigger price ↔ percent" and to detect
 * "triggers immediately once placed"; it's the same `fetchRefPrices` the
 * server's order / attach path uses to anchor legs, so the numbers in the
 * dialog come from the same source as those actually used to anchor legs on
 * submit.
 *
 * Keys that can't be fetched are absent: the caller marks that tier
 * "参照价暂不可用" (reference price unavailable) and must not make up a number.
 * 10s polling: this is the reference for a trigger price the user is typing
 * in — looser than the market panel, tighter than a one-off fetch.
 */
export function useOptionRefPrices(
  exchange: ExchangeId,
  underlying: OptionUnderlying,
  enabled = true,
  /**
   * The environment of a **specific row** (an existing plan order, #1454):
   * its prices must come from the account it lives on, not whichever account
   * is selected for trading right now. Absent = the trade account's.
   */
  rowSimulated?: boolean,
) {
  const tradeSimulated = useExchangeSimulated(exchange);
  const simulated = rowSimulated ?? tradeSimulated;
  return useQuery({
    queryKey: ['opt-ref-prices', exchange, underlying, simulated],
    queryFn: async ({ signal }) => {
      const res = await api.options['ref-prices'].$get(
        {
          query: {
            exchange,
            underlying,
            simulated: simulated ? 'true' : 'false',
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error('ref_prices_unavailable');
      const body = await res.json();
      const num = (v: string | undefined) => {
        const n = Number(v);
        return n > 0 ? n : undefined;
      };
      return {
        underlying: num(body.underlying),
        perp: num(body.perp),
        perp_mark: num(body.perp_mark),
      };
    },
    enabled: enabled && simulated !== undefined,
    refetchInterval: 10_000,
    retry: false,
  });
}
