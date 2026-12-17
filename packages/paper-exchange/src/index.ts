/**
 * `@hoko/paper-exchange`: the pure core of Hoko paper trading (epic #1904,
 * Discussion #1895) — rules, matching, margin, triggers, funding, downtime
 * replay and the ledger.
 *
 * Why one package of pure functions: the paper client in api (#1898) and
 * the matching loop in engine (#1900) both decide fills, margin and
 * liquidation. Two implementations would drift, and a drift here shows up
 * as "the order panel said 1,000 USDT available, the engine rejected it".
 *
 * Package constraints (locked by `purity.test.ts` and biome.jsonc):
 * - No database, no Redis, no network: inputs are snapshots the caller
 *   already holds (book, ticker, candles, positions, ledger entries).
 * - Only apps/api and apps/engine may import it; web / jobs / other
 *   packages are blocked by `noRestrictedImports`.
 */

export * from './analytics';
export * from './funding';
export * from './ledger';
export * from './margin';
export * from './matching';
export * from './options';
export * from './replay';
export * from './rules';
export * from './triggers';
