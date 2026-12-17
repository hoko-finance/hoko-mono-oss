/**
 * In-process "run once a day at UTC hh:mm" scheduler (#903).
 *
 * Only for the source-available edition: in the hosted edition daily tasks
 * are run by a separate scheduled-task service (jobs) that calls api's
 * internal endpoints with a signature on schedule; the open-source edition
 * has no jobs, so the same work has to be run on schedule by the api process
 * itself (seam `edition-schedulers.oss.ts`).
 *
 * Not setInterval(24h): the interval drifts with startup time, so the clock
 * time it runs at depends on when the last restart was; recomputing a
 * setTimeout for "the next UTC hh:mm" aligns with jobs' cron and doesn't
 * accumulate drift.
 *
 * It also catches up once after startup (after `startupDelayMs`): self-hosted
 * instances are often not online 24/7 (the run-on-a-laptop kind); going by
 * clock time alone, if the machine happens to be off at that moment every day
 * the task never gets a turn. These tasks are idempotent themselves (soft
 * delete / clear a column), so an extra run is harmless.
 *
 * This only decides "when to run", not mutual exclusion: with multiple
 * instances the task takes its own Redis lock (see self-hosted-tasks.ts).
 */

export interface DailyTask {
  /** Name used in logs and the lock key */
  name: string;
  hourUtc: number;
  minuteUtc: number;
  /** Return value is only used for logging */
  run: () => Promise<string | undefined>;
}

export interface DailyTasksHandle {
  /**
   * Stop all timers and wait for the in-flight round to finish (shutdown must
   * not cut an UPDATE off midway)
   */
  stop: () => Promise<void>;
}

/**
 * Delay before the post-startup catch-up: avoids the startup instant
 * (migrations just finished, all schedulers starting at once)
 */
export const DAILY_TASK_STARTUP_DELAY_MS = 60_000;

const DAY_MS = 24 * 60 * 60_000;

/**
 * Milliseconds until the next UTC hh:mm; exactly on the mark counts as
 * tomorrow, so the result is in (0, 24h]
 */
export function msUntilNextUtc(
  nowMs: number,
  hourUtc: number,
  minuteUtc: number,
): number {
  const d = new Date(nowMs);
  const target = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    hourUtc,
    minuteUtc,
  );
  const diff = target - nowMs;
  return diff > 0 ? diff : diff + DAY_MS;
}

export function startDailyTasks(
  tasks: readonly DailyTask[],
  opts: {
    startupDelayMs?: number;
    /** The following three are only for test injection */
    now?: () => number;
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (t: unknown) => void;
  } = {},
): DailyTasksHandle {
  const startupDelayMs = opts.startupDelayMs ?? DAILY_TASK_STARTUP_DELAY_MS;
  const now = opts.now ?? Date.now;
  const setTimer =
    opts.setTimer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      // Timers shouldn't pin the process in the event loop (shutdown is
      // orchestrated by index.ts)
      t.unref?.();
      return t;
    });
  const clearTimer =
    opts.clearTimer ??
    ((t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>));

  let stopped = false;
  const timers = new Map<string, unknown>();
  /** Task name → its in-flight round */
  const inflight = new Map<string, Promise<void>>();

  const runOnce = (task: DailyTask): void => {
    // Previous round still running (slow DB): skip this tick, no stacked
    // concurrency
    if (inflight.has(task.name)) return;
    const p = task
      .run()
      .then((summary) => {
        if (summary) console.log(`[daily-task] ${task.name}: ${summary}`);
      })
      .catch((e) => {
        console.warn(
          `[daily-task] ${task.name} failed: ${e instanceof Error ? e.message : e}`,
        );
      })
      .finally(() => {
        inflight.delete(task.name);
      });
    inflight.set(task.name, p);
  };

  const schedule = (task: DailyTask, ms: number): void => {
    if (stopped) return;
    timers.set(
      task.name,
      setTimer(() => {
        if (stopped) return;
        runOnce(task);
        schedule(task, msUntilNextUtc(now(), task.hourUtc, task.minuteUtc));
      }, ms),
    );
  };

  for (const task of tasks) schedule(task, startupDelayMs);
  console.log(
    `[daily-task] started: ${tasks.map((t) => `${t.name}@${String(t.hourUtc).padStart(2, '0')}:${String(t.minuteUtc).padStart(2, '0')}Z`).join(', ')}`,
  );

  return {
    stop: async () => {
      stopped = true;
      for (const t of timers.values()) clearTimer(t);
      timers.clear();
      await Promise.allSettled([...inflight.values()]);
    },
  };
}
