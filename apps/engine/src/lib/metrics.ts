import { trackEvent } from '@hoko/telemetry';

/**
 * engine task metrics: throughput, duration, success/failure.
 *
 * Previously engine only had "broken" data (console hook + process-level
 * exceptions + exchange errors); a success left no trace at all — so the
 * **success rate couldn't be computed** (no denominator), and nobody knew how
 * long a conditional order took from trigger to acceptance, which is this
 * product's core promise. Worse, silent failures like "a loop stopped without
 * throwing" left the dashboards quiet until a user complained.
 *
 * Two outputs, one entry point (`measureTask`):
 *
 * 1. **Discrete tasks** (`discrete: true`) — conditional-order execution,
 *    template propagation runs. Low frequency, high value per run: one event
 *    each, directly usable for success rate and duration distribution.
 * 2. **High-frequency loops** — DB scans, chase amends, liquidation alert
 *    evaluation. **Never one event each**: a 3s scan loop alone is 28,800 a
 *    day and chasing is more; quota and engine would both blow up. These only
 *    accumulate in-process and emit one `engine_heartbeat` summary every 60s.
 *
 * The heartbeat doubles as a **liveness probe**: once a (module, task) has
 * appeared, every later window reports it (even with count=0). A stopped loop
 * → the curve drops to 0 rather than "no data", which on a chart looks
 * exactly like "all fine".
 */

/**
 * Heartbeat window. 60s: enough to squeeze high-frequency loops to one event
 * per minute, without detecting failures too late
 */
const WINDOW_MS = 60_000;

/**
 * Cap on duration samples kept per series. Beyond it, reservoir sampling
 * replaces entries — simply dropping later samples would make percentiles
 * reflect only the first part of the window (missing exactly the part where
 * things get slower).
 */
const MAX_SAMPLES = 500;

interface Series {
  module: string;
  task: string;
  count: number;
  ok: number;
  failed: number;
  /** Duration samples (ms); empty for pure counter series */
  samples: number[];
  /** Total samples seen this window, for reservoir sampling */
  seen: number;
}

const series = new Map<string, Series>();
let timer: ReturnType<typeof setInterval> | undefined;
/**
 * When any measured task last completed (ok or failed): the engine's
 * progress clock for the liveness probe (lib/health-file.ts). Starts at load
 * so a just-started engine isn't reported stuck before its first round.
 */
let lastProgressAt = Date.now();

export function taskProgressAt(): number {
  return lastProgressAt;
}

function seriesOf(module: string, task: string): Series {
  const key = `${module}|${task}`;
  let s = series.get(key);
  if (!s) {
    s = { module, task, count: 0, ok: 0, failed: 0, samples: [], seen: 0 };
    series.set(key, s);
  }
  return s;
}

function addSample(s: Series, ms: number): void {
  s.seen += 1;
  if (s.samples.length < MAX_SAMPLES) {
    s.samples.push(ms);
    return;
  }
  // Reservoir sampling: the nth sample replaces an existing one with
  // probability MAX/n, so percentiles aren't biased toward the window start
  const i = Math.floor(Math.random() * s.seen);
  if (i < MAX_SAMPLES) s.samples[i] = ms;
}

function percentile(sorted: number[], p: number): number | undefined {
  if (sorted.length === 0) return undefined;
  const i = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[i] ?? 0);
}

/**
 * Run a task and record it. Exceptions propagate as usual — **never swallowed
 * here**: swallowing would disable upstream retries, failure finalization and
 * alerts; breaking business logic for a metric is backwards.
 */
export async function measureTask<T>(
  module: string,
  task: string,
  run: () => Promise<T>,
  opts?: {
    /**
     * Emit a separate event (only for low-frequency discrete tasks, never for
     * high-frequency loops)
     */
    discrete?: boolean;
    /**
     * Event properties; evaluated only when discrete, non-sensitive fields
     * only
     */
    props?: () => Record<string, unknown>;
  },
): Promise<T> {
  const startedAt = performance.now();
  const s = seriesOf(module, task);
  try {
    const result = await run();
    finish(s, startedAt, 'ok', task, opts);
    return result;
  } catch (e) {
    finish(s, startedAt, 'failed', task, opts);
    throw e;
  }
}

function finish(
  s: Series,
  startedAt: number,
  outcome: 'ok' | 'failed',
  task: string,
  opts?: { discrete?: boolean; props?: () => Record<string, unknown> },
): void {
  const durationMs = Math.round(performance.now() - startedAt);
  lastProgressAt = Date.now();
  s.count += 1;
  if (outcome === 'ok') s.ok += 1;
  else s.failed += 1;
  addSample(s, durationMs);

  if (!opts?.discrete) return;
  let props: Record<string, unknown> = {};
  try {
    props = opts.props?.() ?? {};
  } catch {
    // A failure evaluating properties shouldn't stop the event from going out
  }
  // Same naming as the frontend funnels: `${task}_succeeded|failed`
  trackEvent(`${task}_${outcome === 'ok' ? 'succeeded' : 'failed'}`, {
    ...props,
    module: s.module,
    duration_ms: durationMs,
  });
}

/**
 * Timing for loop bodies (used inside `try { … } finally { … }`).
 *
 * Same aggregation as `measureTask`, but without extracting the loop body
 * into a function — those loops often run to hundreds of lines with their own
 * `finally` (resetting a polling flag and such); forcing a wrapper function
 * is too large a change and easier to get wrong. Just put the returned
 * `done()` into the existing finally.
 *
 * Counts as success by default; a loop with its own catch branch can call
 * `done('failed')` explicitly.
 */
export function beginCycle(
  module: string,
  task: string,
): (outcome?: 'ok' | 'failed') => void {
  const startedAt = performance.now();
  let settled = false;
  return (outcome = 'ok') => {
    if (settled) return;
    settled = true;
    finish(seriesOf(module, task), startedAt, outcome, task);
  };
}

/** Pure counter (things with no duration, e.g. market-data message count) */
export function incr(module: string, task: string, n = 1): void {
  const s = seriesOf(module, task);
  s.count += n;
  s.ok += n;
}

/**
 * Emit the current window's aggregates and reset. Series with no activity in
 * the window are emitted too (count=0); see file header
 */
function emitWindow(): void {
  for (const s of series.values()) {
    const sorted = [...s.samples].sort((a, b) => a - b);
    trackEvent('engine_heartbeat', {
      module: s.module,
      task: s.task,
      count: s.count,
      ok_count: s.ok,
      failed_count: s.failed,
      p50_ms: percentile(sorted, 50),
      p95_ms: percentile(sorted, 95),
      max_ms: sorted.length ? sorted[sorted.length - 1] : undefined,
      window_ms: WINDOW_MS,
    });
    s.count = 0;
    s.ok = 0;
    s.failed = 0;
    s.samples = [];
    s.seen = 0;
  }
}

export function startEngineHeartbeat(): void {
  if (timer) return;
  timer = setInterval(emitWindow, WINDOW_MS);
  // The heartbeat shouldn't pin the process to the event loop (an unref'd
  // timer doesn't block exit on shutdown)
  timer.unref?.();
}

/**
 * Call on shutdown: emit the last partial window, or the final minute's data
 * before a crash is lost
 */
export function stopEngineHeartbeat(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
  emitWindow();
}

/** Test-only */
export function resetEngineMetrics(): void {
  series.clear();
  lastProgressAt = Date.now();
  if (timer) clearInterval(timer);
  timer = undefined;
}
