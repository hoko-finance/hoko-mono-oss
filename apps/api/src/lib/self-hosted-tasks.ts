import {
  ADHOC_TEMPLATE_REAP_TIME_BUDGET_MS,
  reapOrphanAdhocTemplates,
} from './adhoc-template-reaper';
import type { DailyTask } from './daily-tasks';
import { db } from './db';
import { withLock } from './lock';
import { clearPushSubscriptionUserAgents } from './notifications';

/**
 * Daily tasks the api process runs on its own schedule in the source-available
 * edition (#903; seam `edition-schedulers.oss.ts`).
 *
 * In the hosted edition these are triggered by jobs calling
 * `/internal/jobs/*` on schedule; the open-source edition has no jobs, yet they
 * can't sit idle:
 * - without reaping, one-off strategy orphan rows are held back only by the
 *   quota, and the backlog only grows (#471);
 * - the push-subscription plaintext-UA fallback cleanup (#883) guards the
 *   public promise that "no plaintext UA is stored in the DB".
 *
 * **Times match the cron of the corresponding hosted jobs tasks**
 * (`edition-schedulers.seam.test.ts` checks each one in the private repo), so
 * ops intuition doesn't diverge between editions:
 * - UA cleanup is part of the hosted daily anti-fraud task (`anti-fraud`,
 *   03:00 UTC); the open-source edition keeps only this step;
 * - one-off strategy reaping `adhoc-template-reaper`, 04:00 UTC.
 *
 * Mutual exclusion: api is currently deployed as a single instance
 * (apps/api/AGENTS.md "single-instance assumption"), but this still takes a
 * Redis lock — if someone runs a second instance they don't double-run, at
 * the cost of one SET NX. The lock is fail-open (`withLock`): if Redis is down
 * it runs anyway; running these twice concurrently just repeats an idempotent
 * UPDATE. The TTL is several times the per-run cap, so if the process is
 * killed midway the lock expires on its own and the next tick runs normally.
 */

const LOCK_TTL_MS = 10 * 60_000;

async function locked(
  name: string,
  fn: () => Promise<string>,
): Promise<string | undefined> {
  const r = await withLock(`lock:daily-task:${name}`, LOCK_TTL_MS, fn);
  return r.acquired ? r.value : '另一个实例正在跑，跳过';
}

export const PUSH_UA_CLEAR_TASK: DailyTask = {
  name: 'push-subscription-ua-clear',
  hourUtc: 3,
  minuteUtc: 0,
  run: () =>
    locked('push-subscription-ua-clear', async () => {
      const n = await clearPushSubscriptionUserAgents();
      return `cleared=${n}`;
    }),
};

export const ADHOC_TEMPLATE_REAP_TASK: DailyTask = {
  name: 'adhoc-template-reap',
  hourUtc: 4,
  minuteUtc: 0,
  run: () =>
    locked('adhoc-template-reap', async () => {
      const r = await reapOrphanAdhocTemplates(db);
      if (r.more) {
        // Same as the hosted internal endpoint: budget exhausted with work
        // left. Normal on the first run over the backlog; every day means the
        // batch count is set too small
        console.warn(
          `[daily-task] adhoc-template-reap: backlog remains after ${ADHOC_TEMPLATE_REAP_TIME_BUDGET_MS}ms budget (reaped=${r.reaped})`,
        );
      }
      return `reaped=${r.reaped} more=${r.more}`;
    }),
};

export const SELF_HOSTED_DAILY_TASKS: readonly DailyTask[] = [
  PUSH_UA_CLEAR_TASK,
  ADHOC_TEMPLATE_REAP_TASK,
];
