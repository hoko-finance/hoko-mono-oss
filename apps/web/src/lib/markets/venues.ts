import type { DataProvider } from '@luxalgo/vela';
import { BinanceProvider } from '@luxalgo/vela/providers/binance';
import { HyperliquidProvider } from '@luxalgo/vela/providers/hyperliquid';
import { BRANDFETCH_LOGOS, venueLogoUrl } from '../symbol-logo';
import type { ExtraVenue } from './types';

/**
 * The same logos as our own windows: Vela's sources bring their own (Ledger's
 * crypto icon CDN); with Brandfetch on, the status line shows what the
 * symbol search does. Set on the instance, over the class's method. Without a
 * client ID the venue's own icons stay
 */
function withOurLogos(p: DataProvider): DataProvider {
  if (BRANDFETCH_LOGOS) p.resolveSymbolIcon = (d) => venueLogoUrl(d.ticker);
  return p;
}

/**
 * Venues the 「行情」 page shows beyond ours, through Vela's built-in market
 * data (`@luxalgo/vela/providers`): the browser reads the venue's public API
 * directly, keyless — nothing passes through our servers. In every edition
 * (hosted, public, paper): the providers are part of Vela's Apache-2.0 core
 * with no terms of their own (#2270; Discussion #938's "may not be
 * redistributed" was LuxAlgo's own licensed site data, misread). Once the
 * perps page trades a venue, it moves to our api (the page's own venues) and
 * leaves this list.
 *
 * No trade jump and no price alerts on these windows: the perps page can't
 * trade them and the engine has no market data for them
 */
export const EXTRA_VENUES: readonly ExtraVenue[] = [
  {
    id: 'binance',
    name: 'Binance',
    create: () => withOurLogos(new BinanceProvider()),
    // USDT-margined perpetual
    symbolFor: (base) => `${base}USDT.P`,
  },
  {
    id: 'hyperliquid',
    name: 'Hyperliquid',
    create: () => withOurLogos(new HyperliquidProvider()),
    // Perps are the bare coin on Hyperliquid
    symbolFor: (base) => base,
  },
];
