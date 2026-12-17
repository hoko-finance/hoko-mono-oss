import type { ExchangeId, ExchangePublicDataCatalog } from '@hoko/schemas';
import { bitgetPublicData } from './adapters/bitget/public-data-catalog';
import { deribitPublicData } from './adapters/deribit/public-data-catalog';
import { okxPublicData } from './adapters/okx/public-data-catalog';
import type { PublicDataProvider } from './core/public-data';

/**
 * Public-data catalogs by exchange (#2188) — the extension point for new
 * adapters: Hyperliquid / Derive each add a `public-data-catalog.ts` beside
 * their adapter and one line here when they merge. An exchange absent from
 * this table is answered with 404 by the api, never with an empty catalog.
 *
 * Kept apart from the adapter registry (`registerAdapter`) on purpose: the
 * catalog is static data plus pure functions, and the api serves it without
 * instantiating any client.
 */
const PROVIDERS: Partial<Record<ExchangeId, PublicDataProvider>> = {
  okx: okxPublicData,
  bitget: bitgetPublicData,
  deribit: deribitPublicData,
};

export function publicDataProvider(
  exchange: string,
): PublicDataProvider | undefined {
  return Object.hasOwn(PROVIDERS, exchange)
    ? PROVIDERS[exchange as ExchangeId]
    : undefined;
}

export function publicDataCatalogs(): ExchangePublicDataCatalog[] {
  return Object.values(PROVIDERS).map((p) => p.catalog);
}

export function publicDataExchanges(): ExchangeId[] {
  return Object.keys(PROVIDERS) as ExchangeId[];
}
