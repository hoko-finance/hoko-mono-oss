import { describe, expect, test } from 'bun:test';
import { scheduleRefresh } from './perp-positions-stream';

/**
 * "Tail" semantics of change notifications (Issue #353): when an account gets
 * several frames in quick succession, the running getPositions round may
 * already be on the wire and miss the change behind a later frame — so after
 * it finishes there must be one more run, and only **one** (ten frames is
 * not ten rounds).
 */
const EV = {
  userId: 'u',
  accountId: 'acc',
  exchange: 'okx' as const,
  kind: 'update' as const,
  ts: 1,
};

describe('scheduleRefresh', () => {
  test('frames arriving while in flight leave a single tail: N frames → 2 rounds', async () => {
    let runs = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const run = async () => {
      runs += 1;
      if (runs === 1) await gate;
    };
    const first = scheduleRefresh(EV, run);
    const p2 = scheduleRefresh({ ...EV, ts: 2 }, run);
    const p3 = scheduleRefresh({ ...EV, ts: 3 }, run);
    expect(runs).toBe(1);
    release();
    await Promise.all([first, p2, p3]);
    expect(runs).toBe(2);
  });

  test('the tail runs with the payload of the last frame, not the first', async () => {
    const seen: number[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const run = async (e: { ts: number }) => {
      seen.push(e.ts);
      if (seen.length === 1) await gate;
    };
    const first = scheduleRefresh({ ...EV, ts: 1 }, run);
    void scheduleRefresh({ ...EV, ts: 2 }, run);
    void scheduleRefresh({ ...EV, ts: 3 }, run);
    release();
    await first;
    expect(seen).toEqual([1, 3]);
  });

  test('more frames during the catch-up round → one more round; capped at 3 rounds, then polling takes over', async () => {
    let runs = 0;
    const gates: (() => void)[] = [];
    const run = async () => {
      runs += 1;
      await new Promise<void>((r) => {
        gates.push(r);
      });
    };
    const task = scheduleRefresh(EV, run);
    // Round 1 running: a frame arrives
    void scheduleRefresh({ ...EV, ts: 2 }, run);
    gates.shift()?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(runs).toBe(2);
    // Round 2 running: another frame → round 3
    void scheduleRefresh({ ...EV, ts: 3 }, run);
    gates.shift()?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(runs).toBe(3);
    // Round 3 running: further frames add nothing (capped)
    void scheduleRefresh({ ...EV, ts: 4 }, run);
    gates.shift()?.();
    await task;
    expect(runs).toBe(3);
  });

  test('a throw in the first round does not swallow the tail', async () => {
    let runs = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const run = async () => {
      runs += 1;
      if (runs === 1) {
        await gate;
        throw new Error('db hiccup');
      }
    };
    const task = scheduleRefresh(EV, run);
    void scheduleRefresh({ ...EV, ts: 2 }, run);
    release();
    await task;
    expect(runs).toBe(2);
  });

  test('different accounts do not affect each other', async () => {
    const seen: string[] = [];
    const run = async (e: { accountId: string }) => {
      seen.push(e.accountId);
    };
    await Promise.all([
      scheduleRefresh({ ...EV, accountId: 'x' }, run),
      scheduleRefresh({ ...EV, accountId: 'y' }, run),
    ]);
    expect(seen.sort()).toEqual(['x', 'y']);
  });
});

/**
 * Review 2026-09-21 item 1: force must not piggyback on the in-flight round —
 * that round's getPositions may have gone out before the change and return
 * the pre-change snapshot. The check is pinned to the source of
 * syncPerpPositions: in the in-flight branch, force must wait for it to
 * settle and then fire its own call.
 *
 * "Wait, then fire" is now handled by `queueAfter` (lib/sync-queue.ts), which
 * additionally guarantees that frames hitting the in-flight round share a
 * single successor round — each firing its own would turn the frames of one
 * partially filled order into several getPositions calls. Sharing is still
 * correct: that round runs after all those frames.
 */
describe('force meeting an in-flight run: always fires once more after it settles', () => {
  test('the in-flight branch of syncPerpPositions', async () => {
    const src = await Bun.file(
      new URL('./perp-activity.ts', import.meta.url),
    ).text();
    const fn = src.slice(
      src.indexOf('export async function syncPerpPositions'),
      src.indexOf('function startPositionsFastLane'),
    );
    expect(fn).toMatch(
      /if \(running\) \{\s*if \(!opts\?\.force\) return running;[\s\S]*?return queueAfter\(\s*queuedPositions,[\s\S]*?return startPositionsFastLane\(/,
    );
  });
});
