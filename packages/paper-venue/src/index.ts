/**
 * `@hoko/paper-venue`: the paper venue — its storage layer (#1897) and,
 * from #1898, PaperTradingClient, the shared fill / trigger / funding
 * operations (venue.ts) and the adapter factory that installs it.
 *
 * Why a package of its own instead of growing `@hoko/paper-exchange`: that
 * one stays pure (no database, no network; its purity test and Biome lock
 * that), so the matching / margin rules can be tested and reasoned about
 * without a database. Everything that touches the `paper_*` tables lives
 * here, and only here may import `@hoko/db/paper`.
 *
 * Only apps/api and apps/engine may import this package (biome.jsonc).
 */

export * from './bus';
export * from './client';
export * from './factory';
export * from './instance';
export * from './mapping';
export * from './market';
export * from './options';
export * from './store';
export * from './venue';
