import { API_POSITIONS_LANE_MAX, API_READ_SYNC_MAX } from '@hoko/db';

/**
 * Process-wide concurrency gate for background syncs triggered by panel
 * reads (#835).
 *
 * ## Why it's needed
 * When a read endpoint finds data stale it fires-and-forgets a sync round
 * (option / perp `syncIfStale`), and the perp positions tab also soft-waits
 * on a fast-lane call every 3s (`syncPositionsIfStale`). Previously these had
 * only "per-account 10s (fast lane 2s) cooldown + in-flight dedupe", **no
 * global cap**: with many users online, each starting a round per tick on top
 * of the scheduled fallback sync, api's 12 DB connections can be exhausted —
 * `EMAXCONNSESSION` → endpoint 500 → panel "暂时取不到数据" (Data temporarily
 * unavailable), the same failure as #382, dragging down the write requests
 * users are waiting on, like placing and cancelling orders.
 *
 * ## Why full means skip, not queue
 * Queueing only pushes stale data later: by the time it runs that read has
 * long returned, and the next read tick triggers again anyway; the read side
 * already degrades to showing the old snapshot by `syncedAt`. Skipping touches
 * no cooldown window (the Redis window and lastAttemptAt live inside the
 * skipped call and are never reached), so once a slot frees up the next read
 * can trigger as usual.
 *
 * ## How the quota is split
 * Two gates: full-round sync (one shared by options + perps,
 * `API_READ_SYNC_MAX`) and the position fast lane
 * (`API_POSITIONS_LANE_MAX`). They're separate because the fast lane is the
 * call a read request waits on; having its slots taken by full-round syncs
 * that run several seconds means panel positions stop updating. How the
 * values relate to the connection pool is in `packages/db/src/client.ts`,
 * guarded by `tests/db-pool-budget.test.ts`.
 *
 * Read triggers only: the scheduled fallback (`SCHEDULED_SYNC_CONCURRENCY`,
 * scope of #834 / #836), the manual "sync" button and private-WS force syncs
 * don't pass this gate — the latter two are evidence of "the user just did
 * something / the exchange just changed something"; dropping them swallows
 * the result of the user's own action.
 *
 * There's also a full-round sync **caused by the read path** that
 * deliberately bypasses the gate: when the fast lane sees the position
 * **quantity** change, it runs an extra `syncPerpActivity({ force: true })`
 * via `followUpQuantityChange` (perp-activity) to pull fills and close out
 * orders. That's not an oversight: same reason as the private-WS force —
 * it's evidence that "the exchange just changed"; skipping it makes
 * just-filled orders and fill records show up a tick late. And it only
 * happens on quantity changes, so its frequency follows real fills and
 * doesn't scale with users online. Don't add a gate to it.
 */

/**
 * A counting semaphore: only "try to enter", no "wait to enter" — not
 * queueing is the design itself
 */
export interface TriggerGate {
  /**
   * Returns a release function on getting a slot (calling it twice is
   * harmless), null when full
   */
  tryEnter(): (() => void) | null;
  /** Slots currently taken (for observability and unit tests) */
  readonly active: number;
  readonly limit: number;
}

export function createTriggerGate(limit: number): TriggerGate {
  let active = 0;
  return {
    tryEnter() {
      if (active >= limit) return null;
      active++;
      let released = false;
      return () => {
        // Idempotent: release hangs off finally, which both the error and the
        // normal path may reach
        if (released) return;
        released = true;
        active--;
      };
    },
    get active() {
      return active;
    },
    limit,
  };
}

/**
 * Run `run` on getting a slot; the slot is returned when it settles (success
 * or failure). When full, don't run, call `onSkip` and return undefined — the
 * caller then takes its "no sync this time" branch. A pure combinator,
 * exported so unit tests can inject their own gate (don't mock the whole
 * module: bun test's module registry is globally shared).
 */
export function runIfAdmitted<T>(
  gate: TriggerGate,
  run: () => Promise<T>,
  onSkip: () => void,
): Promise<T> | undefined {
  const release = gate.tryEnter();
  if (!release) {
    onSkip();
    return undefined;
  }
  let task: Promise<T>;
  try {
    task = run();
  } catch (e) {
    // A synchronous throw must also return the slot, or a single leak loses
    // one slot forever
    release();
    return Promise.reject(e);
  }
  return task.finally(release);
}

const readSyncGate = createTriggerGate(API_READ_SYNC_MAX);
const positionsLaneGate = createTriggerGate(API_POSITIONS_LANE_MAX);

/**
 * Cumulative count (monotonic) of triggers skipped due to the concurrency cap
 * since process start, by kind. This module only counts, never reports:
 * reporting belongs to #834's per-round observability event, which takes the
 * difference of two readings as the increment.
 */
const skipCounts = { option: 0, perp: 0, perpPositions: 0 };

export function triggeredSyncSkipCounts(): Readonly<{
  option: number;
  perp: number;
  perpPositions: number;
}> {
  // Return a snapshot, not a live reference: callers store it to diff, and a
  // live reference would change with it, making the diff always 0
  return { ...skipCounts };
}

/**
 * Pre-check before a read trigger enters the gate: whether this call to
 * `sync{Option,Perp}Activity` would really start a new sync round.
 *
 * While in flight (`inflight` has the account) a non-force call just
 * piggybacks on that round; within the throttle window (`lastAttemptAt` less
 * than `minIntervalMs` ago) it just reports current state — the return value
 * is discarded in the read trigger's fire-and-forget anyway, so entering or
 * not yields the same result. But letting them into the gate wastes slots:
 * the round they piggyback on (often started by the scheduled fallback) runs
 * several seconds, slots are held by a pile of "waits that do nothing", the
 * new syncs that should start get skipped instead, and the skip count is
 * inflated — while #834 uses that count to calibrate the cap.
 *
 * The check matches the "in flight / throttled" steps at the entry of
 * `sync{Option,Perp}Activity` exactly, and **that is the authority**: change
 * the throttle logic there and change this too. Missing it doesn't affect
 * correctness (the entry still blocks), it only costs an extra slot. Each
 * pipeline's `inflight` / `lastAttemptAt` are its own module variables, so
 * the caller passes them in and the pre-check itself exists only once.
 */
export interface ReadSyncThrottle {
  inflight: ReadonlyMap<string, unknown>;
  lastAttemptAt: ReadonlyMap<string, number>;
  minIntervalMs: number;
}

export function readTriggerWouldStart(
  accountId: string,
  throttle: ReadSyncThrottle,
  now: number = Date.now(),
): boolean {
  if (throttle.inflight.has(accountId)) return false;
  const attempted = throttle.lastAttemptAt.get(accountId);
  return !(attempted && now - attempted < throttle.minIntervalMs);
}

/**
 * Entry for a read endpoint that finds an account's data stale: pre-check
 * first (see above), enter the gate only if a new sync is really needed.
 * Returning undefined means either "no need to start" or "gate full,
 * skipped" — no difference to a fire-and-forget caller; only the latter
 * counts as a skip.
 */
export function admitStaleReadSync<T>(
  kind: 'option' | 'perp',
  accountId: string,
  throttle: ReadSyncThrottle,
  run: () => Promise<T>,
): Promise<T> | undefined {
  if (!readTriggerWouldStart(accountId, throttle)) return undefined;
  return admitReadTriggeredSync(kind, run);
}

/**
 * Read-triggered full-round sync: options and perps share one gate, skip
 * counts are kept separately
 */
export function admitReadTriggeredSync<T>(
  kind: 'option' | 'perp',
  run: () => Promise<T>,
): Promise<T> | undefined {
  return runIfAdmitted(readSyncGate, run, () => {
    skipCounts[kind]++;
  });
}

/**
 * Read-triggered perp position fast lane: its own small gate, not competing
 * for slots with full-round syncs
 */
export function admitPositionsFastLane<T>(
  run: () => Promise<T>,
): Promise<T> | undefined {
  return runIfAdmitted(positionsLaneGate, run, () => {
    skipCounts.perpPositions++;
  });
}

/**
 * Current usage of both gates (for unit tests asserting "fully released";
 * also readable for observability)
 */
export function triggerGateUsage(): Readonly<{
  readSync: number;
  positionsLane: number;
}> {
  return {
    readSync: readSyncGate.active,
    positionsLane: positionsLaneGate.active,
  };
}
