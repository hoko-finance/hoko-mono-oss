/**
 * `@hoko/position-risk`: the **single implementation** of position risk
 * metrics, shared by api / engine / web.
 *
 * Why this package exists: the direction check for liquidation distance used
 * to live only in `apps/engine/src/liq-alerts/monitor.ts`. The position
 * management page needs the same number server-side, and copying it would be
 * a second implementation — and getting that check backwards raises no error;
 * it just makes a position "already moving away from liquidation" alert in
 * the opposite direction too (or stay silent when it should alert). Only one
 * function shared by engine's alerts and the page's health indicator keeps
 * the two definitions permanently identical.
 *
 * Package constraints (same as `@hoko/tpsl-domain`):
 * - **No imports from any `apps/*`**; holds no db / redis / network handles;
 * - Pure functions: inputs are snapshots already fetched, outputs are numbers,
 *   no I/O at all.
 *
 * Unit conventions (**the most error-prone part of this package**):
 * - Every output ending in `Usd` is in US dollars; unsuffixed ones are in the
 *   **contract quote currency**.
 * - Coin-margined instruments (coin-margined options, inverse contracts)
 *   denominate margin / notional in the underlying coin and are **not
 *   converted to USD** — this package holds no index price, so when it can't
 *   convert it leaves the value absent (see the `positionRisk` comment) and
 *   never treats a quote-currency number as dollars.
 */

export * from './close-pnl';
export * from './liquidation';
export * from './portfolio';
export * from './position';
export * from './quote';
export * from './snapshot-skew';
export * from './stop-loss-protection';
