import { describe, expect, test } from 'bun:test';
import { type DailyTask, msUntilNextUtc, startDailyTasks } from './daily-tasks';

const at = (iso: string) => Date.parse(iso);

describe('msUntilNextUtc', () => {
  test('before the time of day → today; past it / exactly on it → tomorrow', () => {
    expect(msUntilNextUtc(at('2026-10-14T03:30:00Z'), 4, 0)).toBe(30 * 60_000);
    expect(msUntilNextUtc(at('2026-10-14T04:00:00Z'), 4, 0)).toBe(
      24 * 60 * 60_000,
    );
    expect(msUntilNextUtc(at('2026-10-14T05:00:00Z'), 4, 0)).toBe(
      23 * 60 * 60_000,
    );
  });

  test('across month end', () => {
    expect(msUntilNextUtc(at('2026-10-31T23:00:00Z'), 3, 0)).toBe(
      4 * 60 * 60_000,
    );
  });
});

/** Hand-cranked timer: records each setTimer; the test decides when to fire */
function fakeClock(startIso: string) {
  let now = at(startIso);
  const pending: { fn: () => void; due: number; id: number }[] = [];
  let nextId = 0;
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++;
      pending.push({ fn, due: now + ms, id });
      return id;
    },
    clearTimer: (id: unknown) => {
      const i = pending.findIndex((p) => p.id === id);
      if (i !== -1) pending.splice(i, 1);
    },
    /** Advance to the next due timer and fire it; returns the fire time */
    fireNext: () => {
      pending.sort((a, b) => a.due - b.due);
      const p = pending.shift();
      if (!p) throw new Error('没有待触发的定时器');
      now = p.due;
      p.fn();
      return new Date(now).toISOString();
    },
    pendingCount: () => pending.length,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('startDailyTasks', () => {
  test('catches up once after start, then runs daily at the UTC clock time', async () => {
    const clock = fakeClock('2026-10-14T10:00:00Z');
    const runs: string[] = [];
    const task: DailyTask = {
      name: 't',
      hourUtc: 4,
      minuteUtc: 0,
      run: async () => {
        runs.push(new Date(clock.now()).toISOString());
        return undefined;
      },
    };
    const h = startDailyTasks([task], { startupDelayMs: 60_000, ...clock });

    // Yield once between ticks: a tick before the previous round settles is
    // skipped as "still running" (next test)
    expect(clock.fireNext()).toBe('2026-10-14T10:01:00.000Z');
    await flush();
    expect(clock.fireNext()).toBe('2026-10-15T04:00:00.000Z');
    await flush();
    expect(clock.fireNext()).toBe('2026-10-16T04:00:00.000Z');
    await flush();
    expect(runs).toEqual([
      '2026-10-14T10:01:00.000Z',
      '2026-10-15T04:00:00.000Z',
      '2026-10-16T04:00:00.000Z',
    ]);
    await h.stop();
    expect(clock.pendingCount()).toBe(0);
  });

  test('skips a tick if the previous run is unfinished; stop waits for the in-flight run to settle', async () => {
    const clock = fakeClock('2026-10-14T03:59:00Z');
    let release: () => void = () => {};
    let started = 0;
    let finished = 0;
    const task: DailyTask = {
      name: 'slow',
      hourUtc: 4,
      minuteUtc: 0,
      run: async () => {
        started++;
        await new Promise<void>((r) => {
          release = r;
        });
        finished++;
        return 'done';
      },
    };
    const h = startDailyTasks([task], { startupDelayMs: 1_000, ...clock });
    clock.fireNext(); // Startup catch-up: stuck
    clock.fireNext(); // 04:00: previous round still running → skipped
    expect(started).toBe(1);

    let stopped = false;
    const stopping = h.stop().then(() => {
      stopped = true;
    });
    await flush();
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(finished).toBe(1);
    expect(clock.pendingCount()).toBe(0);
  });

  test('a task throwing does not affect the next tick', async () => {
    const clock = fakeClock('2026-10-14T00:00:00Z');
    let calls = 0;
    const task: DailyTask = {
      name: 'boom',
      hourUtc: 3,
      minuteUtc: 0,
      run: async () => {
        calls++;
        throw new Error('db down');
      },
    };
    const h = startDailyTasks([task], { startupDelayMs: 1, ...clock });
    clock.fireNext();
    await flush();
    clock.fireNext();
    await flush();
    expect(calls).toBe(2);
    await h.stop();
  });
});
