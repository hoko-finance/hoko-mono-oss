/**
 * Cross-process mutex (Redis SET NX PX + token-compare release).
 *
 * Purpose and limits: the protected resource lives on the **exchange**
 * (outside the process), so there is no fencing token — a lock holder can
 * keep sending orders after a GC pause or TTL expiry. This lock is therefore
 * only best-effort mutual exclusion, **not** a hard guarantee. None of the
 * callers' existing checks (live position clamp, reduceOnly, idempotency
 * keys) may be removed because of it; the lock only shrinks the
 * read-modify-write race window from hundreds of ms to nearly zero.
 */

import { randomBytes } from 'node:crypto';
import { redis } from './redis';
import { errMsg, withTimeout } from './util';

/**
 * Lock key serializing closes on the same instrument.
 *
 * ⚠️ Cross-process contract: api's `closeOptionPosition`
 * (`apps/api/src/lib/option-order.ts`) must use the exact same format, or
 * each side locks its own key and the lock is meaningless — with no error at
 * all. Changing this function = changing the cross-process contract: both
 * sides' `lock.test.ts` pin the key format, and
 * `tests/lock-cross-impl.test.ts` runs both real modules together against a
 * real Redis to test mutual exclusion.
 */
export function closeLockKey(accountId: string, symbol: string): string {
  return `lock:close:${accountId}:${symbol}`;
}

/**
 * Release script: delete only if the token is still the one we wrote.
 * Without this compare, "TTL expired → lock changes hands → the slow process
 * comes back and DELs" deletes someone else's lock and destroys mutual
 * exclusion entirely — the classic Redis lock mistake.
 */
const RELEASE_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0
`;

/**
 * Wait cap for a single Redis op: Redis jitter must not slow down the exit
 * path (under lazyConnect, commands queue while not yet connected)
 */
const REDIS_OP_TIMEOUT_MS = 2_000;

/**
 * What a `withLock` holder can ask about its lock while fn runs (#1546).
 *
 * The lock renews itself in the background (every ttl / 3, token-compared),
 * so a critical section longer than the TTL keeps it; what fn still has to
 * do is **ask once before the irreversible step** (placing the close):
 * `confirm()` renews right then and answers false only when the lock is
 * provably no longer ours (expired or taken over) — then a second closer may
 * already be selling off the same position read, and the caller must stop
 * rather than oversell. Redis unavailable answers true — the fail-open
 * case `withLock` already accepts at acquire — until no renewal has landed
 * for longer than the TTL: from then on the key may have expired and been
 * taken by a process that can reach Redis, so it answers false (#1571). A
 * holder past `LOCK_MAX_HOLD_MS` answers false too (renewal stops there).
 */
export interface LockLease {
  /** A background renewal found the lock no longer ours */
  readonly lost: boolean;
  /** Renew now; false = the lock is provably not ours any more */
  confirm(): Promise<boolean>;
}

/** The lease of a fail-open run without a lock: nothing to lose */
const UNLOCKED_LEASE: LockLease = {
  lost: false,
  confirm: async () => true,
};

/**
 * Keep a held lock alive until `stop()`: renew every ttl / 3 by token, so a
 * holder that runs past the TTL isn't silently replaced. A crashed holder
 * stops renewing, so the TTL still frees the lock after a crash — the only
 * case it was ever meant for.
 */
/**
 * Longest a holder keeps renewing (#1571). Renewal exists so a close whose
 * conflict clearing reads back each cancel (#1499) can run past the TTL; it
 * must not keep a lock alive for a holder that is stuck (process alive, fn
 * never returning) — that blocks every close on the contract, stop-losses
 * included, for good, where before #1546 the TTL freed it after 150s. Far
 * above any real close (a few TTLs of read-backs); past it the lease counts
 * as lost: `confirm()` answers false, renewal stops and the TTL frees the key.
 */
export const LOCK_MAX_HOLD_MS = 10 * 60_000;

export function heldLease(
  key: string,
  token: string,
  ttlMs: number,
  now: () => number = Date.now,
): { lease: LockLease; stop: () => void } {
  let lost = false;
  let inFlight = false;
  const since = now();
  /** When the key last provably carried our token with a fresh TTL */
  let lastExtended = since;
  const lose = (why: string) => {
    lost = true;
    console.warn(`[lock] lost while held key=${key} (${why})`);
  };
  const renew = async (): Promise<boolean> => {
    if (lost) return false;
    if (now() - since > LOCK_MAX_HOLD_MS) {
      lose(`held past ${LOCK_MAX_HOLD_MS}ms`);
      return false;
    }
    const r = await tryExtendLock(key, token, ttlMs);
    if (r === 'extended') {
      lastExtended = now();
    } else if (r === 'lost') {
      lose('taken over or expired');
    } else if (now() - lastExtended > ttlMs) {
      // Redis unreachable from here for longer than the TTL (#1571): the
      // key may have expired and been taken by a process that can reach
      // Redis. "Unavailable" alone stays fail-open (as at acquire), but not
      // past the point where the lock can no longer be ours
      lose(`no renewal for over ${ttlMs}ms`);
    }
    return !lost;
  };
  const timer = setInterval(
    () => {
      if (inFlight) return;
      inFlight = true;
      // tryExtendLock already folds Redis errors into 'unavailable'; the
      // catch only keeps an unexpected throw out of the unhandled path
      void renew()
        .catch(() => false)
        .finally(() => {
          inFlight = false;
        });
    },
    Math.max(1, Math.floor(ttlMs / 3)),
  );
  // Never keep the process alive for a renewal
  timer.unref?.();
  return {
    lease: {
      get lost() {
        return lost;
      },
      confirm: renew,
    },
    stop: () => clearInterval(timer),
  };
}

export type LockOutcome<T> =
  /** Lock acquired (incl. fail-open when Redis is down); fn has run */
  | { acquired: true; value: T }
  /**
   * Lock held by someone else; fn has **not** run — the caller decides
   * whether to retry or give up
   */
  | { acquired: false };

/**
 * Run fn while holding the lock.
 *
 * - **fail-open**: when Redis is down / times out, run anyway and warn. The
 *   trade-off is clear — refusing to run would block the user's stop-loss /
 *   close mid-market, worse than falling back to the "no lock" status quo;
 *   and without the lock the live position clamp still stands, so it isn't
 *   defenseless.
 * - `ttlMs` only matters when **the holder crashes** (the normal path
 *   releases in finally right away), so err on the large side: letting a
 *   second close through is exactly what this lock is meant to block.
 * - The lock renews itself while fn runs (#1546, see `LockLease`): the
 *   close's worst case grew past any fixed TTL once conflict clearing read
 *   back each cancel (#1499), and a lock that expires mid-close lets a
 *   second closer sell the same position. fn checks `lease.confirm()` before
 *   its irreversible step.
 * - A SET that timed out may still land (ioredis keeps it in the offline
 *   queue and sends it if Redis recovers within ~10.5s; or the connection is
 *   half-dead and the ack is late). No extra compensation here: the finally
 *   RELEASE when fn ends goes over the same connection, queued after that
 *   SET, so a landed lock lives at most until fn ends — and fn is the close
 *   being executed anyway. The fail-closed `withRequiredLock` doesn't run fn;
 *   see `abandonAcquire`.
 */
export async function withLock<T>(
  key: string,
  ttlMs: number,
  fn: (lease: LockLease) => Promise<T>,
): Promise<LockOutcome<T>> {
  const token = randomBytes(16).toString('hex');
  let contended = false;
  let held = false;
  try {
    const set = await withTimeout(
      redis.set(key, token, 'PX', ttlMs, 'NX'),
      REDIS_OP_TIMEOUT_MS,
    );
    contended = set !== 'OK';
    held = set === 'OK';
  } catch (e) {
    // fail-open: a failed acquire doesn't block the business, but it must
    // leave a trace (repeated occurrences = Redis trouble; everything then
    // degrades to "no lock" and the race window reopens)
    console.warn(
      `[lock] acquire failed, proceeding unlocked key=${key}: ${errMsg(e)}`,
    );
  }
  if (contended) return { acquired: false };

  const run = held ? heldLease(key, token, ttlMs) : undefined;
  try {
    return { acquired: true, value: await fn(run?.lease ?? UNLOCKED_LEASE) };
  } finally {
    run?.stop();
    try {
      await withTimeout(
        redis.eval(RELEASE_LUA, 1, key, token),
        REDIS_OP_TIMEOUT_MS,
      );
    } catch (e) {
      // A failed release doesn't affect this run's result; the TTL is the
      // fallback
      console.warn(`[lock] release failed key=${key}: ${errMsg(e)}`);
    }
  }
}

/**
 * Per-order TP/SL orchestration lock key (attach / unset / rebind / per-order
 * template propagation).
 *
 * ⚠️ Cross-process contract: api and engine must match character for
 * character (engine's propagation worker and api's routes can modify the
 * same order's leg set concurrently).
 *
 * **Lock order is fixed: `lock:close` → `lock:tpsl-order`**: any operation
 * that changes the leg set of an (account, symbol) must **hold** the close
 * lock before taking the order lock. The order lock alone can't stop
 * "building legs for a position that is disappearing while a close is in
 * flight" — executor's live position fallback prevents a naked sell, but
 * leaves a trail of no_position soft-retry legs while the user sees
 * "protected".
 */
export function tpslOrderLockKey(localOrderId: string): string {
  return `lock:tpsl-order:${localOrderId}`;
}

/**
 * Template propagation run-creation lock (guards only the small create-run
 * transaction)
 */
export function tpslPropagateLockKey(templateId: string): string {
  return `lock:tpsl-propagate:${templateId}`;
}

export type RequiredLockOutcome<T> =
  | { acquired: true; value: T }
  /** Lock held by someone else; fn has **not** run — the caller returns 409 */
  | { acquired: false };

/**
 * Redis down / timed out: `withRequiredLock` throws this (the caller returns
 * 503; never fail-open)
 */
export class LockUnavailableError extends Error {
  constructor(cause: string) {
    super(`lock unavailable: ${cause}`);
    this.name = 'LockUnavailableError';
  }
}

/**
 * Abandon an acquire whose ack never came: fire a token-compare RELEASE
 * without waiting for its result.
 *
 * #1101: an acquire timeout only means **we** stopped waiting; the SET NX
 * itself is still in ioredis's offline queue (or sent, ack pending). If Redis
 * recovers within ~10.5s it still lands, leaving a lock nobody will release:
 * on `lock:close` it makes engine's stop-loss `executeClose` keep getting
 * `close_locked` and soft-back-off until the TTL expires (measured locally:
 * Redis stopped for 3s then recovered, and the 30s lock lingered to the end).
 *
 * RELEASE goes over the same connection and ioredis sends FIFO, so it always
 * executes right after that SET; the token compare ensures only our own lock
 * is deleted. The two commands either both land or are both rejected, so
 * there is no need to wait for the result or retry.
 */
function abandonAcquire(key: string, token: string): void {
  redis.eval(RELEASE_LUA, 1, key, token).catch(() => undefined);
}

/**
 * Run fn while holding the lock, **never fail-open**.
 *
 * Fixed division of labor (sits alongside `withLock` above; don't pick the
 * wrong one):
 * - **Exit paths** (executor close, api manual close) use the fail-open
 *   `withLock` — refusing to run would block stop-loss / close, worse than
 *   no lock;
 * - **TP/SL orchestration** (attach / bulk attach / unset / rebind /
 *   propagation item / fill re-anchoring) uses this one — these aren't exit
 *   actions; better to make the user retry than to open a window between
 *   close and leg creation.
 *
 * Contention → `{acquired:false}` (caller returns 409); Redis down / timed
 * out → throws `LockUnavailableError` (caller returns 503).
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
    // This **must not** let it through like withLock does: attaching /
    // rebinding without the lock opens an invisible window between close and
    // leg creation, and the user pays for it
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
 * Renewal script: PEXPIRE only when the token matches (otherwise we'd extend
 * someone else's lock)
 */
const EXTEND_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('pexpire', KEYS[1], ARGV[2])
end
return 0
`;

/**
 * Three renewal outcomes:
 * - `extended` — token matched, renewed;
 * - `lost` — the lock is no longer ours (TTL expired or taken over);
 * - `unavailable` — Redis down / timed out; we **don't know** whether the
 *   lock is still ours.
 *
 * Both of the latter must abort (without evidence it's still ours we can't
 * proceed), but they mean different things to the user (#547 item 8): a
 * Redis fault at acquire has always returned 503 `lock_unavailable`, while
 * the same fault at renewal used to be folded into false and reported as 409
 * `lock_lost` — the copy says "operation took too long, lock was released",
 * so whoever debugs it goes hunting slow calls when the truth is Redis is
 * down; it also vanished from monitoring filtered on 5xx.
 */
export type ExtendOutcome = 'extended' | 'lost' | 'unavailable';

/**
 * Renewal (for bulk loops): bulk attach / whole-position unset must run the
 * entire loop **under one close lock**; acquiring/releasing per order lets a
 * close slip in between, ending up with "the first orders got legs, the later
 * ones' positions are already gone".
 *
 * Anything but `extended` → **abort the loop immediately** and report the
 * processed / unprocessed lists to the user truthfully, rather than
 * pretending it all finished.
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
 * Boolean version: for callers that only care whether it's still ours and
 * handle both failures the same (telegram polling leader renewal: on any
 * failure, step down). Callers that must report the reason to the user use
 * `tryExtendLock`.
 */
export async function extendLock(
  key: string,
  token: string,
  ttlMs: number,
): Promise<boolean> {
  return (await tryExtendLock(key, token, ttlMs)) === 'extended';
}

/** Rejection reason returned to the user on renewal failure (ExtendOutcome) */
export type LockRenewFailure = 'lock_lost' | 'lock_unavailable';

/**
 * Status code per reason: lock lost 409 (definitely not done, retryable);
 * lock service unavailable 503 (same as at acquire)
 */
export function lockRenewFailureStatus(reason: LockRenewFailure): 409 | 503 {
  return reason === 'lock_unavailable' ? 503 : 409;
}

/**
 * Renewal hook inside the loop body: false = the lock is no longer ours or
 * can't be confirmed — **abort immediately**.
 *
 * The return is deliberately still boolean: every call site is
 * `if (!(await renew()))`; switching to "true on success, reason string on
 * failure" would make any missed site's `!'lock_lost'` always false — no type
 * error, and orders keep going out with the lock lost. The reason hangs off
 * `failure`, read only after a false return.
 */
export type LockRenew = (() => Promise<boolean>) & {
  readonly failure: LockRenewFailure;
};

/**
 * Renewer for bulk loops that run "the whole loop under one lock",
 * **identical to api's lock.ts character for character** (2026-09-25 review
 * item 10: the two copies had diverged — api had it, engine didn't — so the
 * "identical copies" promise only held for the key format). Renews by elapsed
 * time, not item count: a single operation can take over ten seconds, so
 * "renew every N items" overshoots the TTL after a few slow ones.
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
