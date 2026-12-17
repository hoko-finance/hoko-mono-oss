/**
 * Database connection budget: the quotas of the two long-running processes
 * plus headroom for one-off callers must fit into the production DB's
 * session-mode `pool_size`.
 *
 * Why it deserves a test: this constraint has **no runtime symptom** until
 * the pool is exhausted. Once exhausted, queries fail with
 * `(EMAXCONNSESSION) max clients reached in session mode`, endpoints return
 * 500, and the panel shows "暂时取不到数据，状态无法确认" (data temporarily
 * unavailable, status unconfirmed) — three layers away from "who ate all the
 * connections", and nobody on the scene thinks to count `max` (Issue #382
 * took most of a day).
 *
 * The check is **a relation between numbers**, not source text: if someone
 * later raises API_POOL_MAX, or adds another long-running process and
 * forgets to count it in the budget, this goes red. After changing Pool
 * Size in the Supabase dashboard, SESSION_POOL_SIZE must be updated to match,
 * otherwise this guards a stale number (that part can only be a comment
 * reminder; code can't reach the config on the other side).
 */
import { describe, expect, it } from 'bun:test';
import {
  API_POOL_MAX,
  API_POSITIONS_LANE_MAX,
  API_READ_SYNC_MAX,
  ENGINE_POOL_MAX,
  POOL_HEADROOM,
  POOL_IDLE_TIMEOUT_SEC,
  POOL_MAX_DEFAULT,
  SESSION_POOL_SIZE,
} from '../packages/db/src/client';

describe('database connection budget', () => {
  it('quotas of the two resident processes + headroom fit in the session pool', () => {
    expect(API_POOL_MAX + ENGINE_POOL_MAX + POOL_HEADROOM).toBeLessThanOrEqual(
      SESSION_POOL_SIZE,
    );
  });

  /**
   * Quota for api's read-triggered background sync (#835): a full sync round
   * takes at most half the pool, and together with the position fast lane no
   * more than 3/4. If someone raises either one, or lowers API_POOL_MAX and
   * forgets these two, this goes red.
   *
   * It guards **only the read-triggered path**: the in-process scheduled
   * fallback sync (6 rounds each for options and perps) doesn't pass this
   * gate and isn't in the formula, so this being green **does not mean**
   * HTTP requests have guaranteed connections — bringing scheduled fallback
   * into the total budget is #836's job.
   */
  it('the two read-trigger gates combined stay within 3/4 of the pool (scheduled fallback is excluded, see #836)', () => {
    expect(API_READ_SYNC_MAX).toBeGreaterThan(0);
    expect(API_POSITIONS_LANE_MAX).toBeGreaterThan(0);
    expect(API_READ_SYNC_MAX).toBeLessThanOrEqual(API_POOL_MAX / 2);
    expect(API_READ_SYNC_MAX + API_POSITIONS_LANE_MAX).toBeLessThanOrEqual(
      (API_POOL_MAX * 3) / 4,
    );
  });

  /**
   * The consequence of "forgetting to pass a quota" must be slowness, not
   * quietly eating a big chunk. postgres.js's default max is 10; unless the
   * default here is clearly below it, this design exists in name only.
   */
  it('callers without a registered quota get a small one, clearly below the postgres.js default of 10', () => {
    expect(POOL_MAX_DEFAULT).toBeLessThan(10);
    expect(POOL_MAX_DEFAULT).toBeLessThan(ENGINE_POOL_MAX);
  });

  /**
   * idle_timeout must be finite. The default null means "idle connections are
   * never returned" — that's the other half of why one burst becomes a whole
   * max_lifetime period of unavailability; capping max without it only
   * solves half.
   */
  it('the idle release timeout is finite and shorter than one max_lifetime round (about 1 hour)', () => {
    expect(POOL_IDLE_TIMEOUT_SEC).toBeGreaterThan(0);
    expect(POOL_IDLE_TIMEOUT_SEC).toBeLessThan(3_600);
  });
});
