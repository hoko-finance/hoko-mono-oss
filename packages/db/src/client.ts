import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

/**
 * Check for a transaction-mode pooler (PgBouncer / Supabase Supavisor): port
 * 6543, or `pgbouncer=true` explicitly in the connection string. Session mode
 * (5432) and direct connections don't count.
 */
function isTransactionPooler(databaseUrl: string): boolean {
  try {
    const u = new URL(databaseUrl);
    return u.port === '6543' || u.searchParams.get('pgbouncer') === 'true';
  } catch {
    return false;
  }
}

/**
 * `pool_size` of the production database (Supabase Supavisor) in **session
 * mode**: 30 since 2026-09-23 (previously 15; Max client connections has a
 * separate fixed cap of 200, not the bottleneck here).
 *
 * It's in code not to be read — nothing at runtime can query the other side's
 * config — but so the budget below, "sum of per-process quotas + headroom ≤
 * it", is **verifiable** (see tests/db-pool-budget.test.ts). When the Pool
 * Size changes in the Supabase dashboard, change it here too, or that test
 * guards a stale number.
 */
export const SESSION_POOL_SIZE = 30;

/**
 * Reserved for things that aren't long-running services: migrations,
 * `db:smoke`, one-off scripts, real-database tests in `tests/`, a human's psql.
 * They come and go unpredictably and can't be registered in advance, so the
 * budget must leave room for them.
 */
export const POOL_HEADROOM = 8;

/**
 * Connection quotas for long-running services.
 *
 * ## Why they must be set explicitly instead of taking postgres.js defaults
 *
 * The defaults are `max: 10` + `idle_timeout: null` (see `src/index.js` in
 * postgres 3.4.9). The latter means idle connections are **never released**,
 * reclaimed only by `max_lifetime` (about 1 hour, with jitter). Production
 * uses Supavisor **session mode**: one client connection holds one backend
 * connection exclusively until disconnect. So api(10) + engine(10) = 20
 * against `pool_size: 15` is **oversubscribed by configuration** — after one
 * burst fills both, the pool stays stuck until the next `max_lifetime`
 * round, and meanwhile every query fails with
 * `(EMAXCONNSESSION) max clients reached in session mode`, endpoints return
 * 500, and the panel shows "暂时取不到数据，状态无法确认" (Data temporarily
 * unavailable, status cannot be confirmed) (Issue #382; PostHog evidence:
 * since 09-14, 100% of HTTP-layer DB failures had this cause).
 *
 * So "sum of client pool max ≤ pool_size" is a **hard constraint in session
 * mode, not a tuning knob**.
 *
 * ## Why not switch back to transaction mode (6543) to get around it
 *
 * That path was tried and reverted: under concurrency Supavisor splits
 * transactions with named prepared statements across backend connections, the
 * COMMIT lands on a connection with no open transaction, the original
 * transaction is reset and rolled back by the pool, with zero client errors
 * and endpoints still returning 200 (see the `isTransactionPooler` comment
 * above in this file and 6b926ed).
 *
 * ## How the numbers are split
 *
 * api serves user requests with the highest concurrency (four panel lists +
 * the 3s position fast tier + the background sync attached to each read), so
 * it gets the larger share; engine is a self-scheduled long-running loop with
 * controllable concurrency, so it gets the smaller share. Together 18, plus
 * `POOL_HEADROOM` 8 is 26, leaving a little margin under 30.
 *
 * engine's modules share its one pool; a new module adds no quota as long
 * as its own peak is a connection or two. The price alert monitor (#2025)
 * is one: a reload query a minute (more only while users edit alerts) and
 * one short `for update` transaction per firing or expiry.
 */
export const API_POOL_MAX = 12;
export const ENGINE_POOL_MAX = 6;

/**
 * Max concurrent rounds of **panel-read-triggered full background sync** in
 * the api process (options + perps share one quota) (#835; the gate is in
 * `apps/api/src/lib/sync-trigger-gate.ts`).
 *
 * Read triggers used to have only "10s per-account cooldown + in-flight
 * dedup", with no global cap: with many online users, each starts a round
 * per tick, each round has several transactions (snapshot delete+insert,
 * order reconciliation, fill writes, plan order rebuild, lot projection), and
 * on top of the 12 concurrent scheduled-fallback rounds that can fill
 * `API_POOL_MAX`, with the same outcome as #382 — writes the **user is waiting
 * on**, like placing and canceling orders, queue up until they 500.
 *
 * Half the pool: a sync round spends most of its time on exchange REST and
 * holds a connection only briefly inside transactions, so 6 concurrent rounds
 * usually come nowhere near 6 connections; even if each holds one, **the
 * read-trigger path** can't take more than half. When full, the trigger is
 * **skipped** rather than queued (rationale at the gate).
 *
 * **This is not the whole process's upper bound**: scheduled fallback sync in
 * the same process (options and perps each `SCHEDULED_SYNC_CONCURRENCY = 6`,
 * 12 rounds total) doesn't pass this gate and isn't in this budget — the
 * worst case is 12 + 6 + 3 = 21 rounds sharing 12 connections, with nothing
 * reserved for HTTP requests themselves. Bringing scheduled fallback into the
 * same overall budget is #836's job; this constant only keeps "the
 * read-trigger path" bounded (previously read triggers had no cap at all).
 */
export const API_READ_SYNC_MAX = 6;

/**
 * Read-trigger quota for the perp position fast path (#352: only calls
 * getPositions + writes one position snapshot), **separate** from the full
 * sync above: the fast path is the shot a read request soft-waits on, and if
 * a few sluggish full syncs hog its slots, panel positions stop updating.
 *
 * 3 slots: one shot takes about 0.3–0.5s, so 3 slots ≈ 6–10 shots per
 * second, enough for 20–30 users sitting on the positions tab (3s tick) to
 * refresh every tick; beyond that some reads get an old snapshot (the read
 * side already degrades display by syncedAt, and private WS change
 * notifications take the force path, bypassing this gate) rather than
 * saturating the pool.
 * Sum with the full-sync quota is 9 = 3/4 of the pool: the two read-trigger
 * gates together never exceed it (see tests/db-pool-budget.test.ts). The 12
 * scheduled fallback rounds aren't included, so this **does not** reserve 1/4
 * for HTTP requests (see the API_READ_SYNC_MAX comment above and #836).
 */
export const API_POSITIONS_LANE_MAX = 3;

/**
 * Idle time (seconds) before a connection is returned.
 *
 * The default `null` (never returned) is the worst setting in session mode:
 * one daytime peak opens connections up to the cap, and even if idle all day
 * afterwards they're never returned, so other processes can't get any. 30s is
 * long enough for hot paths (3s / 10s polling) to keep holding their
 * connections, while letting the extras from a burst go back.
 */
export const POOL_IDLE_TIMEOUT_SEC = 30;

/**
 * Default idle timeout for pools that don't pass `idleTimeoutSec`. Only the
 * test preload changes it (`tests/preload-db-pool.ts`, via
 * `setDefaultPoolIdleTimeoutSec`); production never does. A setter rather
 * than reading NODE_ENV here: config is read only in each app's env.ts
 * (Biome `noProcessEnv`).
 */
let defaultIdleTimeoutSec = POOL_IDLE_TIMEOUT_SEC;

/**
 * Change the default idle timeout for pools created **after** this call.
 * For the `bun test` preload only — see `tests/preload-db-pool.ts` for why.
 */
export function setDefaultPoolIdleTimeoutSec(sec: number): void {
  defaultIdleTimeoutSec = sec;
}

/**
 * Quota for callers without a registered quota: migrations / smoke tests /
 * one-off scripts / real-database tests in `tests/`. They're mostly serial,
 * so 3 suffice; a small value makes "forgot to pass it" show up as slowness
 * rather than as some production process silently taking 10 slots (which has
 * no symptom until the pool is saturated).
 */
export const POOL_MAX_DEFAULT = 3;

export interface DbPoolOptions {
  /**
   * Max connections this process may hold. **The default is deliberately
   * small**: forgetting to pass it should mean "slow", not "silently eats 10
   * slots" — long-running services pass `API_POOL_MAX` / `ENGINE_POOL_MAX`
   * explicitly, and other callers (scripts, tests) are fine with the small
   * quota.
   */
  max?: number;
  /**
   * Idle return timeout (seconds). Defaults to POOL_IDLE_TIMEOUT_SEC (the
   * `bun test` preload lowers it, see setDefaultPoolIdleTimeoutSec)
   */
  idleTimeoutSec?: number;
}

/**
 * When connecting through a transaction-mode pooler, postgres.js prepared
 * statements (on by default) must be turned off.
 *
 * This isn't a performance trade-off but **silent data loss**: under
 * concurrency Supavisor splits transactions with named prepared statements
 * across backend connections, the COMMIT lands on a connection with no open
 * transaction (Postgres returns just a warning and counts it as success), and
 * the original transaction is then reset and rolled back by the pool — the
 * client sees no error at all, endpoints return 200 as usual, and rows from
 * `RETURNING` were never actually persisted.
 *
 * Measured (isolated schema on the production database, 8 concurrent × 6
 * transactions, consistent across three runs):
 *   6543 + prepare default on → 48 client successes, 46 persisted (2 lost)
 *   6543 + prepare: false     → 48 / 48
 *   5432 (session mode)       → 48 / 48
 * Production hoko.tpsl_templates lost 8/11 creations because of this (see
 * pg_stat_statements and the dead tuple count).
 *
 * Long-running services should use session mode (5432) or direct connections
 * anyway; this downgrade is only a fallback, so the same silent failure
 * doesn't recur if the connection string is ever pointed back at 6543.
 */
export function createDb(databaseUrl: string, pool: DbPoolOptions = {}) {
  const viaTxPooler = isTransactionPooler(databaseUrl);
  if (viaTxPooler) {
    console.warn(
      '[db] ⚠️ 检测到事务模式连接池（6543/pgbouncer=true），已关闭预处理语句以避免事务被静默回滚。' +
        '长驻服务建议改用 session 模式（5432）或直连。',
    );
  }
  const client = postgres(databaseUrl, {
    max: pool.max ?? POOL_MAX_DEFAULT,
    idle_timeout: pool.idleTimeoutSec ?? defaultIdleTimeoutSec,
    ...(viaTxPooler ? { prepare: false } : {}),
  });
  return drizzle(client, { schema });
}

export type Db = ReturnType<typeof createDb>;

/**
 * Transaction handle (the argument of `db.transaction(async (tx) => …)`).
 *
 * Domain-layer functions that are "only a transaction body" take this:
 * typing it as `Db` would let callers invoke them outside a transaction,
 * while all of those functions' correctness (all-or-nothing CAS, re-checks
 * under lock) rests on "running in the same transaction as the caller".
 */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
