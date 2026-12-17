/**
 * Exchanges' public candle wire format (#2407): symbol / interval mapping,
 * row parsing, and the history-page request. Pure functions — no network, no
 * credentials — so both sides use one copy: the adapters
 * (`@hoko/exchange-adapters`, api / engine) and the web, whose chart fetches
 * history pages straight from the exchange (`apps/web/src/lib/direct-candles.ts`).
 * A field read differently on the two sides would draw a seam where the api's
 * latest page meets the browser's older ones.
 */
export * from './bitget';
export * from './history';
export * from './okx';
