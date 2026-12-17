/**
 * Cross-process mutex (Redis SET NX PX + token-compare release).
 *
 * ⚠️ This file and `apps/engine/src/lib/lock.ts` are **two copies of the same
 * implementation**; key format and semantics must match verbatim — both sides
 * lock the same resource (closing the same contract on the same account), and
 * once the key drifts each locks its own thing and mutual exclusion fails
 * completely. Change here, change there too (`lock.test.ts` has pinned
 * key-format assertions, one copy per side; drift fails the tests directly).
 * engine doesn't import apps/api (the shared layer stops at packages), so per
 * the repo's existing convention this is copied rather than extracted into a
 * shared layer.
 *
 * Purpose and limits: the protected resource lives at the **exchange** (out of
 * process), so there's no fencing token — a lock-holding process that hits a
 * GC pause or outlives its TTL will still send orders, so this lock is only
 * best-effort mutual exclusion, **not** a hard guarantee. None of the
 * callers' existing checks (live position clamp, reduceOnly, idempotency
 * keys) may be removed because the lock exists; the lock only shrinks the
 * read-modify-write race window from a few hundred ms to nearly zero.
 */

import { randomBytes } from 'node:crypto';
import { redis } from './redis';

/**
 * Serialization lock key for closing the same contract.
 *
 * ⚠️ Cross-process contract: engine's `OptionExecutor.executeClose` (the
 * same-named function in `apps/engine/src/lib/lock.ts`) must use the same
 * format.
 */
export function closeLockKey(accountId: string, symbol: string): string {
  return `lock:close:${accountId}:${symbol}`;
}

/**
 * Release script: delete only if the token is still the one we wrote.
 * Without this compare, "TTL expired → lock changes hands → the slow process
 * comes back and DELs" deletes someone else's lock and defeats mutual
 * exclusion entirely — the most classic way to get a Redis lock wrong.
 */
const RELEASE_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0
`;

/**
 * Max wait for a single Redis op: Redis jitter must not slow the exit channel
 * (with lazyConnect, commands queue while not connected)
 */
const REDIS_OP_TIMEOUT_MS = 2_000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms),
    ),
  ]);
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export type LockOutcome<T> =
  /** Got the lock (including fail-open pass when Redis is down); fn has run */
  | { acquired: true; value: T }
  /**
   * Lock held by someone else; fn **did not** run — the caller decides
   * whether to retry or return an error
   */
  | { acquired: false };

/**
 * Run fn while holding the lock.
 *
 * - **fail-open**: when Redis is unavailable/times out, run anyway and warn.
 *   The trade-off is clear — refusing to run would block the user's
 *   stop-loss/close in a moving market, worse than falling back to the
 *   "no lock" status quo; and without the lock the live position clamp is
 *   still there, so it's not completely undefended.
 * - `ttlMs` only matters if **the holder crashes** (on the normal path
 *   finally releases immediately), so err on the large side: letting a second
 *   close through is exactly what this lock prevents.
 * - After a SET timeout the command may still land (ioredis keeps it in the
 *   offline queue and sends it if Redis recovers within ~10.5s; or the
 *   connection is half-dead and the reply is late). No extra compensation
 *   here: the RELEASE in finally when fn ends goes on the same connection,
 *   queued after that SET, so a landed lock lives at most until fn ends — and
 *   fn is the very close being executed. The fail-closed `withRequiredLock`
 *   doesn't run fn; see `abandonAcquire`.
 */
export async function withLock<T>(
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
): Promise<LockOutcome<T>> {
  const token = randomBytes(16).toString('hex');
  let contended = false;
  try {
    const set = await withTimeout(
      redis.set(key, token, 'PX', ttlMs, 'NX'),
      REDIS_OP_TIMEOUT_MS,
    );
    contended = set !== 'OK';
  } catch (e) {
    // fail-open: failing to acquire doesn't block the business flow, but must
    // leave a trace (repeated occurrences = Redis is in trouble, everything
    // has degraded to "no lock", and the race window is open again)
    console.warn(
      `[lock] acquire failed, proceeding unlocked key=${key}: ${errMsg(e)}`,
    );
  }
  if (contended) return { acquired: false };

  try {
    return { acquired: true, value: await fn() };
  } finally {
    try {
      await withTimeout(
        redis.eval(RELEASE_LUA, 1, key, token),
        REDIS_OP_TIMEOUT_MS,
      );
    } catch (e) {
      // Release failure doesn't affect this run's result; TTL backstops the
      // lock
      console.warn(`[lock] release failed key=${key}: ${errMsg(e)}`);
    }
  }
}

/**
 * Order-level tpsl orchestration lock key (per-order handling of re-attach /
 * cancel settings / rebind / template propagation).
 *
 * ⚠️ Cross-process contract: api and engine must match verbatim (engine's
 * propagation worker and api's routes may change the same order's leg set
 * concurrently).
 *
 * **Lock order is fixed: `lock:close` → `lock:tpsl-order`**: any operation
 * that changes the leg set of an (account, symbol) must first **hold** the
 * close lock before taking the order lock. The order lock alone can't stop
 * "building legs for a position that's disappearing while a close is in
 * flight" — executor's live position check prevents a naked sell, but leaves
 * a string of no_position soft-retry legs while the user sees "已保护"
 * (Protected).
 */
export function tpslOrderLockKey(localOrderId: string): string {
  return `lock:tpsl-order:${localOrderId}`;
}

/**
 * Template propagation's create-run lock (protects only the small create-run
 * transaction)
 */
export function tpslPropagateLockKey(templateId: string): string {
  return `lock:tpsl-propagate:${templateId}`;
}

export type RequiredLockOutcome<T> =
  | { acquired: true; value: T }
  /** Lock held by someone else; fn **did not** run — the caller returns 409 */
  | { acquired: false };

/**
 * Redis unavailable/timed out: `withRequiredLock` throws this (the caller
 * returns 503, never fail-open)
 */
export class LockUnavailableError extends Error {
  constructor(cause: string) {
    super(`lock unavailable: ${cause}`);
    this.name = 'LockUnavailableError';
  }
}

/**
 * Abandon a lock attempt whose reply never came: fire-and-forget a
 * token-compare RELEASE.
 *
 * #1101: a lock timeout only means **we** stop waiting; the SET NX itself is
 * still in ioredis's offline queue (or sent with the reply not yet back). If
 * Redis recovers within ~10.5s it lands anyway, leaving a lock nobody will
 * release: on `lock:close` it makes engine's stop-loss `executeClose` keep
 * getting `close_locked` and soft back off until the TTL expires (measured
 * locally: Redis stopped for 3s then recovered, and the 30s lock stuck around
 * to the end).
 *
 * RELEASE goes on the same connection and ioredis sends FIFO, so it always
 * executes right after that SET; the token compare ensures only our own lock
 * is deleted. The two commands either both land or are both rejected, so
 * there's no need to await its result or retry.
 */
function abandonAcquire(key: string, token: string): void {
  redis.eval(RELEASE_LUA, 1, key, token).catch(() => undefined);
}

/**
 * Run fn while holding the lock, **never fail-open**.
 *
 * The division is fixed (parallel to `withLock` above; don't swap them):
 * - **exit channels** (executor close, api manual close) use the fail-open
 *   `withLock` — refusing to run would block stop-loss/close, worse than no
 *   lock;
 * - **tpsl orchestration** (re-attach / batch re-attach / cancel settings /
 *   rebind / propagation item / fill re-anchor) uses this function — they're
 *   not exit actions; better to have the user retry than open a window
 *   between close and leg building.
 *
 * Contention → `{acquired:false}` (caller 409); Redis unavailable/timeout →
 * throws `LockUnavailableError` (caller 503).
 */
export async function withRequiredLock<T>(
  key: string,
  ttlMs: number,
  fn: (token: string) => Promise<T>,
): Promise<RequiredLockOutcome<T>> {
  const token = randomBytes(16).toString('hex');
  let set: string | null;
  try {
    set = await withTimeout(
      redis.set(key, token, 'PX', ttlMs, 'NX'),
      REDIS_OP_TIMEOUT_MS,
    );
  } catch (e) {
    // Here it **must not** pass through like withLock: running
    // re-attach/rebind unlocked opens a window nobody can see between close
    // and leg building, and the user pays the cost
    abandonAcquire(key, token);
    throw new LockUnavailableError(errMsg(e));
  }
  if (set !== 'OK') return { acquired: false };
  try {
    return { acquired: true, value: await fn(token) };
  } finally {
    try {
      await withTimeout(
        redis.eval(RELEASE_LUA, 1, key, token),
        REDIS_OP_TIMEOUT_MS,
      );
    } catch (e) {
      console.warn(`[lock] release failed key=${key}: ${errMsg(e)}`);
    }
  }
}

/**
 * Renewal script: PEXPIRE only if the token matches (otherwise it would renew
 * someone else's lock)
 */
const EXTEND_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('pexpire', KEYS[1], ARGV[2])
end
return 0
`;

/**
 * The three renewal outcomes:
 * - `extended` — token matches, renewed;
 * - `lost` — the lock is no longer ours (TTL expired or taken over);
 * - `unavailable` — Redis unavailable / timed out; **unknown** whether the
 *   lock is still ours.
 *
 * Both of the latter must abort (without evidence that "it's still ours" we
 * can't proceed), but what's returned to the user differs (#547 item 8): a
 * Redis failure at the acquire step has always returned 503
 * `lock_unavailable`, while the same failure at the renewal step used to be
 * folded into false and reported as 409 `lock_lost` — copy saying "the
 * operation took too long and the lock was released" sends whoever is
 * troubleshooting to chase slow calls, when the truth is Redis was down; it
 * also vanished from monitoring filtered on 5xx.
 */
export type ExtendOutcome = 'extended' | 'lost' | 'unavailable';

/**
 * Renew (for batch loops): batch re-attach/whole-position cancel must run the
 * entire loop **within one close lock**; acquiring/releasing per order lets a
 * close slip into the gaps, ending in "legs built for the first few orders,
 * positions already gone for the last few".
 *
 * Anything other than `extended` → **abort the loop immediately** and return
 * the processed/unprocessed lists to the user truthfully, rather than
 * pretending everything was done.
 */
export async function tryExtendLock(
  key: string,
  token: string,
  ttlMs: number,
): Promise<ExtendOutcome> {
  try {
    const r = await withTimeout(
      redis.eval(EXTEND_LUA, 1, key, token, String(ttlMs)),
      REDIS_OP_TIMEOUT_MS,
    );
    return Number(r) === 1 ? 'extended' : 'lost';
  } catch (e) {
    console.warn(`[lock] extend failed key=${key}: ${errMsg(e)}`);
    return 'unavailable';
  }
}

/**
 * Boolean version: for callers that only care "is it still ours" and handle
 * both failures the same way (telegram polling leader renewal: failing to
 * renew always yields). Callers that must return the reason to the user use
 * `tryExtendLock`.
 */
export async function extendLock(
  key: string,
  token: string,
  ttlMs: number,
): Promise<boolean> {
  return (await tryExtendLock(key, token, ttlMs)) === 'extended';
}

/** Reject reason returned to the user on renewal failure (see ExtendOutcome) */
export type LockRenewFailure = 'lock_lost' | 'lock_unavailable';

/**
 * Status code for the reject reason: lost lock 409 (definitely not done,
 * retryable), lock service unavailable 503 (same as the acquire step)
 */
export function lockRenewFailureStatus(reason: LockRenewFailure): 409 | 503 {
  return reason === 'lock_unavailable' ? 503 : 409;
}

/**
 * Renewal hook inside a loop body: false = the lock is no longer ours or
 * can't be confirmed; **abort immediately**.
 *
 * The return is deliberately still boolean: call sites are all
 * `if (!(await renew()))`; switching to "true on success, a reason string on
 * failure" would make any missed call site's `!'lock_lost'` always false,
 * with no type error, and orders keep going out after the lock is lost. The
 * reason hangs on `failure`, read only after a false return.
 */
export type LockRenew = (() => Promise<boolean>) & {
  readonly failure: LockRenewFailure;
};

/**
 * Renewer for "one lock runs the whole loop" scenarios like batch re-attach /
 * batch protection rebuild.
 *
 * **Renew by elapsed time, not item count**: a single operation (position
 * lookup, order placement) can take a dozen-plus seconds, and "renew every N
 * items" has already crossed the TTL after a few slow operations — once the
 * lock silently expires a close can slip in while the loop keeps building
 * legs/placing orders for the remaining items.
 *
 * In lock.ts rather than written per caller: option batch re-attach and perp
 * position protection rebuild use the same rule, and two implementations
 * would sooner or later diverge on the TTL denominator.
 */
export function lockRenewer(
  locks: [key: string, token: string][],
  ttlMs: number,
): LockRenew {
  let last = Date.now();
  let failure: LockRenewFailure = 'lock_lost';
  const renew = async () => {
    if (Date.now() - last < ttlMs / 3) return true;
    for (const [key, token] of locks) {
      const r = await tryExtendLock(key, token, ttlMs);
      if (r !== 'extended') {
        failure = r === 'unavailable' ? 'lock_unavailable' : 'lock_lost';
        return false;
      }
    }
    last = Date.now();
    return true;
  };
  return Object.defineProperty(renew, 'failure', {
    get: () => failure,
  }) as LockRenew;
}
