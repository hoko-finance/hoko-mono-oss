import { describe, expect, test } from 'bun:test';
import { createPacer, type PaceDeps, type Quota } from './direct-pace';

/**
 * A virtual clock and one browser's shared storage: windows made from the
 * same `browser()` see each other's slots, as over localStorage
 */
function browser() {
  let now = 1_000_000;
  const store = new Map<string, number>();
  const sleepers: { at: number; wake: () => void }[] = [];
  const window = (over: Partial<PaceDeps> = {}) =>
    createPacer({
      now: () => now,
      sleep: (ms) =>
        new Promise((wake) => sleepers.push({ at: now + ms, wake })),
      read: (k) => store.get(k) ?? null,
      write: (k, at) => store.set(k, at),
      exclusive: async (_k, fn) => fn(),
      ...over,
    });
  /** Lets everything that can happen by `ms` from now happen, in order */
  const run = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      for (let i = 0; i < 500; i++) await Promise.resolve();
      sleepers.sort((a, b) => a.at - b.at);
      const next = sleepers[0];
      if (!next || next.at > end) break;
      sleepers.shift();
      now = Math.max(now, next.at);
      next.wake();
    }
    now = end;
  };
  return { window, run, store, now: () => now };
}

const Q: Quota = { key: 'bitget', max: 20, windowMs: 1_000 };

/** The most sends in any window of `ms` */
function peak(sends: number[], ms: number): number {
  return Math.max(
    ...sends.map((s) => sends.filter((t) => t >= s && t < s + ms).length),
  );
}

describe('createPacer', () => {
  test('three windows together stay within the quota, and all get through', async () => {
    const b = browser();
    const sends: number[] = [];
    const windows = [b.window(), b.window(), b.window()];
    for (const w of windows) {
      for (let i = 0; i < 40; i++) {
        void w.turn(Q).then(() => sends.push(b.now()));
      }
    }
    await b.run(15_000);
    expect(sends).toHaveLength(120);
    expect(peak(sends, Q.windowMs)).toBeLessThanOrEqual(Q.max);
    // And it isn't slower than it has to be: ~14 a second
    expect(Math.max(...sends) - Math.min(...sends)).toBeLessThan(9_000);
  });

  test('a page left on one chart does not wait', async () => {
    const b = browser();
    let sent = 0;
    const w = b.window();
    for (let i = 0; i < 4; i++) void w.turn(Q).then(() => sent++);
    await b.run(0);
    expect(sent).toBe(4);
  });

  test('a pause in one window holds the others back too', async () => {
    const b = browser();
    const one = b.window();
    const two = b.window();
    await one.pause(Q, 600);
    const from = b.now();
    let at = 0;
    void two.turn(Q).then(() => {
      at = b.now();
    });
    await b.run(2_000);
    expect(at - from).toBe(600);
  });

  test('another quota is not held back', async () => {
    const b = browser();
    const w = b.window();
    await w.pause(Q, 5_000);
    let sent = false;
    void w.turn({ ...Q, key: 'okx:last' }).then(() => {
      sent = true;
    });
    await b.run(0);
    expect(sent).toBe(true);
  });

  test('skipped turns use no slot', async () => {
    const b = browser();
    const w = b.window();
    const before = b.store.get(Q.key);
    let through = 0;
    for (let i = 0; i < 50; i++) {
      void w.turn(Q, () => true).then(() => through++);
    }
    await b.run(0);
    expect(through).toBe(50);
    expect(b.store.get(Q.key)).toBe(before);
  });

  test('a stored time far ahead (the clock was set back) is ignored', async () => {
    const b = browser();
    b.store.set(Q.key, b.now() + 3_600_000);
    let sent = false;
    void b
      .window()
      .turn(Q)
      .then(() => {
        sent = true;
      });
    await b.run(0);
    expect(sent).toBe(true);
  });

  test('a turn that fails does not block the ones behind it', async () => {
    const b = browser();
    let calls = 0;
    const w = b.window({
      exclusive: async (_k, fn) => {
        if (calls++ === 0) throw new Error('lock');
        return fn();
      },
    });
    const first = w.turn(Q).then(
      () => 'ok',
      () => 'failed',
    );
    const second = w.turn(Q).then(() => 'ok');
    await b.run(0);
    expect(await first).toBe('failed');
    expect(await second).toBe('ok');
  });
});
