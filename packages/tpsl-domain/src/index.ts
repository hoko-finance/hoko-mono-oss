/**
 * `@hoko/tpsl-domain`: the **single domain-layer implementation** of TP/SL
 * orchestration, shared by `apps/api` routes and `apps/engine` workers.
 *
 * Why this package exists: propagation runs execute in engine (a
 * long-running polling process), while the planning and transaction bodies
 * for amend / rebind / attach / cancel originally lived in
 * `apps/api/src/lib/tpsl-amend.ts` — and `apps/engine` **cannot import
 * `apps/api`** (sharing stops at packages; that's why lock.ts exists in two
 * copies). Duplicating hundreds of lines of CAS-bearing correctness logic is
 * unacceptable.
 *
 * Package constraints (review criteria):
 * - **No imports from any `apps/*`**;
 * - **No db / redis singletons**: each app does its own
 *   `createDb(env.DATABASE_URL)`, so every function here takes `db` (or a
 *   transaction handle `tx`) as a parameter, and locks are injected via an
 *   interface.
 */

export * from './amend';
export * from './breakeven-line';
export * from './child-orders';
export * from './claim-child-orders';
export * from './coverage';
export * from './group-id';
export * from './ledger-basis';
export * from './order-eligibility';
export * from './position-entry';
export * from './propagation';
export * from './rebind';
export * from './symbol';
