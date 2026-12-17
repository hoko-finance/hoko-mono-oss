import { trackEvent, warnLocal } from '@hoko/telemetry';
import type { authFailureCode } from './auth-failure';
import type { SegmentClock } from './segment-clock';

/**
 * Per-pass observability for the scheduled fallback syncs (the option / perp
 * schedulers) (#834).
 *
 * Why: these two schedulers are api's first capacity bottleneck (Discussion
 * #827), yet "how long a pass takes, how many accounts it scanned, whether
 * ticks were skipped" used to be estimated from code comments — overrunning
 * ticks were silently skipped with zero output, so drift in the cycle was
 * invisible and there was no way to judge when to tier / shard (#836).
 *
 * Stats are pure functions + one small stateful object shared by both
 * schedulers rather than copied into each: if field definitions drifted, the
 * two curves on the same chart would no longer be comparable.
 */

/**
 * Slow threshold for a single-account sync. At a 60s interval with
 * concurrency 6, an account holding a worker for 15s eats a quarter of that
 * worker's cycle; past the threshold doSync logs a segment breakdown
 * (definition follows the perp position read endpoint's
 * POSITIONS_SLOW_READ_MS), zero output otherwise.
 */
export const SLOW_ACCOUNT_SYNC_MS = 15_000;

/**
 * Called in doSync's finally: logs a segment breakdown when the whole round
 * exceeds the slow threshold.
 *
 * stdout only (warnLocal): this line carries the account id, one per slow
 * account per pass; in Error tracking it would scatter into per-account
 * fingerprints and eat quota. "How many slow accounts" is already in each
 * pass event's slow_account_count; this line only answers "which segment was
 * slow". All callers (timer, read trigger, manual sync) reach here — a slow
 * read-triggered sync is a capacity signal too; `background` distinguishes
 * the timer path.
 */
export function logSlowSync(
  tag: string,
  accountId: string,
  background: boolean,
  clock: SegmentClock,
  warn: (msg: string) => void = warnLocal,
): void {
  const total = clock.total();
  if (total <= SLOW_ACCOUNT_SYNC_MS) return;
  warn(
    `${tag} slow sync ${total}ms account=${accountId} background=${background} ${clock.summary()}`,
  );
}

/**
 * Dedupe window for drift warnings: once drift happens it usually persists,
 * so one per pass would just flood
 */
const DRIFT_WARN_DEDUPE_MS = 60 * 60_000;

/**
 * Event name follows `[object]_[action]` (internal plan "Error Telemetry
 * (PostHog) Plan", "business events")
 */
export const SCHEDULED_PASS_EVENT = 'scheduled_sync_pass_completed';

export type SchedulerName = 'option' | 'perp';

export type AccountSyncOutcome =
  | 'ok'
  | 'failed'
  | 'rate_limited'
  | 'throttled'
  | 'blocked';

/**
 * The full set of auth fault codes. Codes come from one place,
 * `authFailureCode` (invalid key / IP not allowlisted); this is a Record over
 * its return type: if a code is added there and not here, typecheck goes red
 * instead of silently counting the new code's accounts as failed.
 */
const AUTH_FAULT_CODES: Record<ReturnType<typeof authFailureCode>, true> = {
  invalid_key: true,
  ip_rejected: true,
};

/**
 * Per-account result classification (#834 review items 1, 2). The two kinds
 * that didn't hit the exchange are listed separately and excluded from
 * latency percentiles — #836 needs to answer "how many exchange calls a pass
 * actually made, and how long each took"; near-zero samples mixed in collapse
 * p50 to a few ms and drag p95 down too (review measured 40 real 1–6s samples
 * mixed with near-zero ones: p50 3500→1000, p95 5750→5500), and the ok /
 * failed counts get distorted as well.
 *
 * - `failed`: `null` = syncXxxActivity threw itself (the scheduler's catch
 *   turns it into null), or an error code not in the kinds below.
 * - `rate_limited`: handled completely differently from "upstream is down"
 *   (the former means concurrency / cadence too dense, the latter just
 *   waits); folding it into failed makes them indistinguishable — the code is
 *   sync-error's `rate_limited`.
 * - `blocked`: auth-fault backoff (`autoSyncBlockedBy`), returns the fault
 *   code directly without hitting the exchange. An account with an invalid
 *   key stays in the scan set as long as it has positions / in-flight orders;
 *   counting it as failed would keep failed_count inflated for a long time,
 *   looking like an exchange outage. The pass that first discovers the fault
 *   did hit the exchange and lands here too: it's likewise an account state
 *   "the user must fix, waiting won't help", not an upstream fault, and one
 *   fewer percentile sample doesn't matter.
 * - `throttled`: within the cooldown / Redis window it just reports current
 *   state (the account was just synced by a read trigger), near-zero time.
 *   Detection doesn't change the return shape: a real sync's `syncedAt` is
 *   "now" taken during the sync, so never earlier than the call start; a
 *   throttled report returns the previous time, always earlier (undefined for
 *   accounts never synced successfully). **Edge case**: piggybacking on an
 *   in-flight round (inflight dedupe) returns that round's real result, and
 *   if that round started before this call, `syncedAt` is also earlier than
 *   the call start and counts as throttled — it really made no extra exchange
 *   call for this invocation, and the volume is small; accepted.
 */
export function classifyAccountSync(
  r: {
    error?: string;
    errorDetail?: string;
    syncedAt?: number;
  } | null,
  /**
   * Wall clock before calling syncXxxActivity (Date.now(), same clock as
   * syncedAt)
   */
  calledAt: number,
): AccountSyncOutcome {
  if (r === null) return 'failed';
  if (r.error) {
    if (r.error in AUTH_FAULT_CODES) return 'blocked';
    return r.errorDetail === 'rate_limited' ? 'rate_limited' : 'failed';
  }
  if (r.syncedAt === undefined || r.syncedAt < calledAt) return 'throttled';
  return 'ok';
}

/**
 * The two kinds that don't hit the exchange: near-zero time, excluded from
 * percentiles (see classifyAccountSync for why)
 */
function hitExchange(outcome: AccountSyncOutcome): boolean {
  return outcome !== 'throttled' && outcome !== 'blocked';
}

export interface AccountSyncSample {
  exchange: string;
  ms: number;
  outcome: AccountSyncOutcome;
}

/**
 * Nearest-rank percentile (same definition as the engine heartbeat's
 * percentile, so the two sides' curves are comparable)
 */
export function percentile(
  sorted: readonly number[],
  p: number,
): number | undefined {
  if (sorted.length === 0) return undefined;
  const i = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[i] ?? 0);
}

export interface ScheduledPassInput {
  scheduler: SchedulerName;
  /**
   * All exchanges this scheduler covers: each emits a column, 0 included, so
   * the curve doesn't break into "no data"
   */
  exchanges: readonly string[];
  intervalMs: number;
  concurrency: number;
  samples: readonly AccountSyncSample[];
  /**
   * Whole-pass wall clock: includes closing out orphan orders and fetching
   * the scan set, i.e. "how long this pass held the scheduler"
   */
  passMs: number;
  /**
   * Of which fetching the scan set (incl. closing out orphan orders): visible
   * separately when the scan-set SQL slows as accounts grow.
   * undefined = this pass failed before the scan set was fetched
   */
  targetsMs: number | undefined;
  skippedTicks: number;
  /**
   * Whole pass threw (#834 review item 3): when a pass-level step such as
   * closing out orphan orders / fetching the scan set fails, an event is
   * still emitted, with fields up to the moment of failure. The typical case
   * is the connection-pool exhaustion of #382 — the failure moment when this
   * curve is needed most must not be the one with a gap.
   */
  passFailed: boolean;
  /**
   * Number of panel-read-triggered background syncs skipped by the
   * concurrency gate during this pass (#835); keys are event property names
   * (options `triggered_sync_skips`; perps also `triggered_positions_skips`).
   * Not the same as skipped_ticks: that's the timer's own ticks, this is
   * read-triggered syncs.
   */
  triggeredSkips?: Readonly<Record<string, number>>;
}

/**
 * Event properties for one pass (snake_case, flat not nested: PostHog trends
 * group most easily by top-level properties).
 *
 * With no accounts it **still reports 0** rather than omitting: same as the
 * engine heartbeat "when the loop stops the curve drops to 0, rather than
 * showing no data" — without it, "no accounts to scan this minute" and "the
 * scheduler stopped running" look identical on the chart. Only the leader
 * instance reaches reporting (runScheduledPass runs inside the leader lock),
 * one per scheduler per minute, a manageable volume. Percentiles are omitted
 * rather than filled with 0 when there are no samples, so aggregates like
 * averages aren't skewed.
 */
export function summarizeScheduledPass(
  input: ScheduledPassInput,
): Record<string, string | number | boolean | undefined> {
  const { samples } = input;
  const byExchange: Record<string, number> = {};
  for (const ex of input.exchanges) byExchange[`accounts_${ex}`] = 0;
  const counts: Record<AccountSyncOutcome, number> = {
    ok: 0,
    failed: 0,
    rate_limited: 0,
    throttled: 0,
    blocked: 0,
  };
  let slow = 0;
  for (const s of samples) {
    const key = `accounts_${s.exchange}`;
    byExchange[key] = (byExchange[key] ?? 0) + 1;
    counts[s.outcome] += 1;
    if (s.ms > SLOW_ACCOUNT_SYNC_MS) slow += 1;
  }
  // performance.now() has fractions: round before sorting so max and
  // percentiles share one definition (whole milliseconds)
  const sorted = samples
    .filter((s) => hitExchange(s.outcome))
    .map((s) => Math.round(s.ms))
    .sort((a, b) => a - b);
  return {
    scheduler: input.scheduler,
    accounts: samples.length,
    ...byExchange,
    ok_count: counts.ok,
    failed_count: counts.failed,
    rate_limited_count: counts.rate_limited,
    throttled_count: counts.throttled,
    blocked_count: counts.blocked,
    slow_account_count: slow,
    pass_failed: input.passFailed,
    pass_ms: Math.round(input.passMs),
    targets_ms:
      input.targetsMs === undefined ? undefined : Math.round(input.targetsMs),
    account_p50_ms: percentile(sorted, 50),
    account_p95_ms: percentile(sorted, 95),
    account_max_ms: sorted.length ? sorted[sorted.length - 1] : undefined,
    skipped_ticks: input.skippedTicks,
    ...input.triggeredSkips,
    // The direct signal of cycle drift: computed at the reporter, so the
    // dashboard needn't compare pass_ms with the interval
    drifted: input.passMs > input.intervalMs,
    interval_ms: input.intervalMs,
    concurrency: input.concurrency,
  };
}

export interface SchedulerMetricsDeps {
  track: (event: string, props: Record<string, unknown>) => void;
  warn: (msg: string) => void;
  now: () => number;
}

/**
 * Stateful observability for one scheduler: skipped-tick count + per-pass
 * reporting + drift-warning dedupe.
 *
 * Skipped ticks accumulate in the tick's "previous pass still running"
 * branch and are emitted and reset with the event when **the running pass**
 * finishes — the skipped ticks were caused by that pass, so attributing them
 * to it keeps cause and effect aligned.
 *
 * Drift warnings go through console.warn (into Error tracking via the hook):
 * it's a signal for a human to look at, while the event itself only feeds
 * trend charts. Deduped hourly so persistent drift doesn't flood.
 *
 * `deps` is injectable only for tests (not mocking the whole @hoko/telemetry
 * — bun test's module registry is globally shared, and a mock would
 * contaminate other tests).
 */
export function createSchedulerMetrics(
  cfg: Omit<
    ScheduledPassInput,
    | 'samples'
    | 'passMs'
    | 'targetsMs'
    | 'skippedTicks'
    | 'triggeredSkips'
    | 'passFailed'
  > & {
    tag: string;
    /**
     * **Cumulative** readings of read-trigger skip counts (#835's
     * triggeredSyncSkipCounts, monotonic since process start); keys are
     * event property names. Each pass reports "this reading − last reading".
     *
     * Counts are per process, and only the leader instance reaches
     * reporting: with multiple instances the event only has the leader
     * process's skips, and the first event after a leader change carries
     * everything the new leader accumulated since its last report (or
     * start). api is a single instance for now (the leader lock only guards
     * the brief overlap during rolling deploys), which is enough; with real
     * multi-instance the counts must move into Redis.
     */
    triggeredSkips?: () => Readonly<Record<string, number>>;
  },
  deps: SchedulerMetricsDeps = {
    track: trackEvent,
    warn: (msg) => console.warn(msg),
    now: Date.now,
  },
) {
  let skippedTicks = 0;
  let lastDriftWarnAt: number | undefined;
  // Baseline taken when the object is built: both schedulers build it at
  // module top level, when counts are still 0
  let lastTriggered = cfg.triggeredSkips?.() ?? {};
  const triggeredDelta = (): Record<string, number> | undefined => {
    if (!cfg.triggeredSkips) return undefined;
    const now = cfg.triggeredSkips();
    const delta: Record<string, number> = {};
    for (const [k, v] of Object.entries(now)) {
      // Monotonic counts shouldn't produce a negative diff; guard anyway so a
      // counter reset some day doesn't report negatives
      delta[k] = Math.max(0, v - (lastTriggered[k] ?? 0));
    }
    lastTriggered = now;
    return delta;
  };
  return {
    noteSkippedTick(): void {
      skippedTicks += 1;
    },
    report(
      samples: readonly AccountSyncSample[],
      passMs: number,
      targetsMs: number | undefined,
      passFailed = false,
    ): ReturnType<typeof summarizeScheduledPass> {
      const props = summarizeScheduledPass({
        scheduler: cfg.scheduler,
        exchanges: cfg.exchanges,
        intervalMs: cfg.intervalMs,
        concurrency: cfg.concurrency,
        samples,
        passMs,
        targetsMs,
        skippedTicks,
        triggeredSkips: triggeredDelta(),
        passFailed,
      });
      skippedTicks = 0;
      deps.track(SCHEDULED_PASS_EVENT, props);
      if (props.drifted) {
        const now = deps.now();
        if (
          lastDriftWarnAt === undefined ||
          now - lastDriftWarnAt >= DRIFT_WARN_DEDUPE_MS
        ) {
          lastDriftWarnAt = now;
          deps.warn(
            `${cfg.tag} scheduled pass took ${props.pass_ms}ms > interval ${cfg.intervalMs}ms (period drifting) accounts=${props.accounts} p95=${props.account_p95_ms}ms max=${props.account_max_ms}ms skipped_ticks=${props.skipped_ticks}`,
          );
        }
      }
      return props;
    },
    /**
     * Run a pass and report: one event in finally whether it succeeds or
     * fails, with `pass_failed: true` on failure; the error is **rethrown
     * as is** (the outer scheduler's `scheduled pass failed` warn still
     * fires). Wrapped here rather than as try/finally inside
     * runScheduledPass: both schedulers share one wrap-up logic, and it can
     * be unit-tested without a database.
     */
    async measurePass(
      run: (pass: PassRecorder) => Promise<void>,
    ): Promise<void> {
      const startedAt = performance.now();
      let targetsAt: number | undefined;
      const samples: AccountSyncSample[] = [];
      let failed = true;
      try {
        await run({
          targetsDone() {
            targetsAt = performance.now();
          },
          record(sample) {
            samples.push(sample);
          },
        });
        failed = false;
      } finally {
        try {
          this.report(
            samples,
            performance.now() - startedAt,
            targetsAt === undefined ? undefined : targetsAt - startedAt,
            failed,
          );
        } catch {
          // Observability must never mask this pass's own exception, nor turn
          // a successful pass into a failure
        }
      }
    },
  };
}

/** The recorder measurePass hands to runScheduledPass */
export interface PassRecorder {
  /**
   * The moment closing out orphan orders + fetching the scan set ends (end
   * point of targets_ms)
   */
  targetsDone(): void;
  record(sample: AccountSyncSample): void;
}
