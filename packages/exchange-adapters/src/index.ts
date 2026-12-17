export * from './core/broker-code';
export * from './core/capabilities';
export * from './core/client-order-id';
export * from './core/clients';
export * from './core/errors';
export * from './core/market-env';
export { PRE_WRITE_READ_TIMEOUT_MS } from './core/pre-write';
export * from './core/public-data';
export { PUBLIC_REST_TIMEOUT_MS } from './core/public-rest';
export * from './core/registry';
export * from './core/requests';
export * from './core/subscription';
export * from './public-data-catalogs';
export { rawSymbolOf } from './raw-symbol';

import { bitgetAdapter } from './adapters/bitget';
import { deribitAdapter } from './adapters/deribit';
import { okxAdapter } from './adapters/okx';
import { registerAdapter } from './core/registry';

// Phase 1 prioritizes OKX and Bitget; options prioritize OKX and Deribit.
// TODO: binance / bybit / hyperliquid
registerAdapter(okxAdapter);
registerAdapter(bitgetAdapter);
registerAdapter(deribitAdapter);

// Hosted-only Broker / partner-side endpoints (report pulls, OKX channel
// attribution lookup) are not in the main entry: they are commercial-only and
// exported via the `@hoko/exchange-adapters/cloud` subpath (#897).

/**
 * Bitget order-nature and protection-leg classification (substring checks on
 * the semantics of `delegateType`). Exported so smoke and diagnostic scripts
 * can assert on them directly: if these two rules break, it is **completely
 * silent** — `kind` / `triggerLeg` become undefined, claim and notification
 * each quietly do one thing less, and nothing anywhere errors.
 * `bitgetIsReduceOnly` likewise (diagnostic scripts must state, row by row,
 * which check blocked it).
 */
export * from './adapters/bitget/private-exports';
export { bitgetAdapter, deribitAdapter, okxAdapter };
