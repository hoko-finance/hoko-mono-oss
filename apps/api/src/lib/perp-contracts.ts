/**
 * Contract list (pure logic of GET /perps/contracts): joins the "all-market
 * tickers" and "all-market contract rules" tables into a list of tradable
 * perps sorted by turnover descending, and searches over it.
 *
 * Why join two tables: tickers carry no delisted/suspended status, no
 * margin type (linear/inverse) and no tickSize. Listing from tickers alone,
 * users would see delisted contracts in the dropdown, as well as
 * coin-margined (inverse) perps that the whole trading chain explicitly
 * rejects (see the inverse fail-closed in okx/rest-private) — rejected only
 * at order time after being selected, the worst possible order of exposure.
 *
 * **Search lives on the server instead of shipping the full list to the
 * frontend**: Bitget has 700+ USDT perps, the full list is ~100KB, and
 * pushing that much every few dozen seconds for one dropdown isn't worth it;
 * truncating to "top N" and searching locally on the frontend would cover only
 * the head — excluding exactly "searching for an obscure coin", the one case
 * that needs search. Hence: the full list is cached on the server and the
 * frontend fetches only the rows it displays.
 */

import type { InstrumentMeta, PerpContract, Ticker } from '@hoko/schemas';
import { displaySymbol, perpSymbol } from '@hoko/schemas';

/**
 * Rows returned with no search term: the exchange's top N by turnover (one
 * dropdown screen)
 */
export const PERP_CONTRACT_TOP_N = 20;

/**
 * Max rows for a search hit: beyond a few dozen, the list loses its point of
 * "pick one"
 */
export const PERP_CONTRACT_MAX_MATCHES = 30;

/**
 * Turnover (approx. USD): 24h volume in base × last price. 0 when it can't
 * be computed (sorts last)
 */
function turnoverOf(t: Ticker): number {
  const v = Number(t.volume24h) * Number(t.last);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * All-market tickers × contract rules → tradable perp list (turnover
 * descending).
 *
 * Dropped rows: those with no contract rules (in tickers but not in the
 * contract table = delivery contracts or delisted), non-live ones,
 * coin-margined (inverse) ones, those whose last price isn't positive (newly
 * listed, not yet open; price sorting and turnover are meaningless), and
 * those whose symbol doesn't fit the unified format (downstream endpoints all
 * validate with perpSymbol; listing one only lets users click a contract that
 * is bound to 400).
 */
export function rankPerpContracts(
  tickers: Ticker[],
  instruments: InstrumentMeta[],
): PerpContract[] {
  const metaBySymbol = new Map(
    instruments
      .filter((i) => i.ref.marketType === 'perp')
      .map((i) => [i.ref.symbol, i]),
  );

  return tickers
    .flatMap((t) => {
      const meta = metaBySymbol.get(t.ref.symbol);
      if (meta?.status !== 'live' || meta.perp?.inverse !== false) return [];
      if (!(Number(t.last) > 0)) return [];
      if (!perpSymbol.safeParse(t.ref.symbol).success) return [];
      return [
        {
          symbol: t.ref.symbol,
          base: meta.base,
          quote: meta.quote,
          tickSize: meta.tickSize,
          last: t.last,
          change24hPct: t.change24hPct,
          // Round to whole dollars: the list is for sorting and a rough look;
          // decimals only waste bandwidth
          turnover24h: String(Math.round(turnoverOf(t))),
        },
      ];
    })
    .sort(
      (a, b) =>
        Number(b.turnover24h) - Number(a.turnover24h) ||
        // Equal turnover (including ties at 0) is ordered by symbol: otherwise
        // two requests for the same data could come back in different orders
        // and the frontend list would reorder for no reason
        a.symbol.localeCompare(b.symbol),
    );
}

/**
 * Match tier of a search term against a contract (lower ranks first),
 * -1 = no match.
 *
 * Tiered rather than plain includes: someone searching "OP" wants OP, not
 * OPUL, nor a pile of coins whose names happen to contain "op". Within a tier
 * the list's original turnover order is kept (Array.sort is stable).
 */
function matchRank(c: PerpContract, q: string): number {
  const flat = displaySymbol(c.symbol); // BTC-USDT-PERP → BTCUSDT
  if (c.base === q) return 0;
  if (c.base.startsWith(q)) return 1;
  if (flat.startsWith(q)) return 2;
  if (flat.includes(q)) return 3;
  return -1;
}

/**
 * Searches the already sorted list. An empty term means "top `limit` by
 * turnover" — the default view when the dropdown first opens shares an
 * endpoint with search, so the frontend doesn't need two requests.
 */
export function searchPerpContracts(
  contracts: PerpContract[],
  query: string,
  limit: number,
): PerpContract[] {
  const q = query.trim().toUpperCase();
  if (q === '') return contracts.slice(0, limit);
  return contracts
    .flatMap((c) => {
      const rank = matchRank(c, q);
      return rank < 0 ? [] : [{ c, rank }];
    })
    .sort((a, b) => a.rank - b.rank)
    .slice(0, limit)
    .map((m) => m.c);
}

/**
 * Picks the list rows for the given symbols (data source of the watchlist
 * tab).
 *
 * **Returned in request order**, not re-sorted: watchlist order belongs to
 * the user (star order or a manual arrangement, set by
 * /preferences/watchlist), not turnover order.
 *
 * Symbols not found are **simply absent** instead of padded with an empty
 * row: it means "this exchange doesn't list the contract", and the caller
 * (the frontend watchlist tab) handles such rows by not showing them —
 * padding a placeholder here would conflate "listed but suspended" with "not
 * listed at all". Returning fewer rows than requested is normal; the caller
 * uses it to detect the empty state "none of the starred contracts is listed
 * on this exchange".
 */
export function pickPerpContracts(
  contracts: PerpContract[],
  symbols: string[],
): PerpContract[] {
  const bySymbol = new Map(contracts.map((c) => [c.symbol, c]));
  return symbols.flatMap((s) => {
    const hit = bySymbol.get(s);
    return hit ? [hit] : [];
  });
}
