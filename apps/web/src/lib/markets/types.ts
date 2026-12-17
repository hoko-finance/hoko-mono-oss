import type { ExchangeId } from '@hoko/schemas';
import type { DataProvider } from '@luxalgo/vela';

/**
 * Export shapes of the 「行情」 (Markets) page's two seams (open-source path;
 * both implementations are typed by these, see the seam files' headers).
 */

/**
 * Whether this user may open the page, as a hook: `undefined` while the
 * answer loads. `lib/markets/access.ts` (hosted: the live terminal asks the
 * server's allowlist, paper is open) / `access.oss.ts` (public edition:
 * open — the self-hoster is the user).
 *
 * `enabled: false` = don't ask yet (the nav on a narrow screen, where the
 * entry never shows): an implementation that has to ask returns `undefined`
 * instead of sending the request
 */
export type UseMarketsAccess = (opts?: {
  enabled?: boolean;
}) => boolean | undefined;

/**
 * A venue a window can show beyond ours (OKX / Bitget through our api), fed
 * by a market-data source of its own (`lib/markets/venues.ts`: Vela's
 * built-in Binance / Hyperliquid sources, in every edition)
 */
export interface ExtraVenue {
  id: ExchangeId;
  /** Display name in the exchange picker */
  name: string;
  /** The Vela data provider, registered under `id` */
  create: () => DataProvider;
  /** The venue's perpetual on a base coin (`BTC` → `BTCUSDT.P`) */
  symbolFor: (base: string) => string;
}
