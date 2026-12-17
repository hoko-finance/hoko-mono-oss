import type { EditionSchedulersSeam } from './cloud-seam-types';
import { type DailyTasksHandle, startDailyTasks } from './lib/daily-tasks';
import { SELF_HOSTED_DAILY_TASKS } from './lib/self-hosted-tasks';

/**
 * Edition scheduled-task seam · source-available edition (#903): the public
 * edition has no jobs, so the daily tasks the hosted edition triggers via
 * jobs are run by the api process itself on the same schedule. Task list and
 * mutual exclusion in lib/self-hosted-tasks.ts, scheduling in
 * lib/daily-tasks.ts.
 */
let handle: DailyTasksHandle | null = null;

export const startEditionSchedulers: EditionSchedulersSeam['startEditionSchedulers'] =
  () => {
    if (handle) return;
    handle = startDailyTasks(SELF_HOSTED_DAILY_TASKS);
  };

export const stopEditionSchedulers: EditionSchedulersSeam['stopEditionSchedulers'] =
  async () => {
    const h = handle;
    handle = null;
    await h?.stop();
  };
