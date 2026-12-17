import { describe, expect, test } from 'bun:test';
import { holdInOneTab } from './one-tab-hold';

/**
 * Web Locks as the browser does it: one holder per name, the rest queue in
 * order; a queued request aborted by its signal rejects and never runs
 */
function fakeLocks() {
  const queues = new Map<string, (() => void)[]>();
  const held = new Set<string>();
  const next = (name: string) => {
    const q = queues.get(name) ?? [];
    const run = q.shift();
    if (run) run();
    else held.delete(name);
  };
  return {
    request: ((
      name: string,
      opts: { signal?: AbortSignal },
      cb: (lock: unknown) => Promise<void>,
    ) =>
      new Promise<void>((resolve, reject) => {
        const run = () => {
          held.add(name);
          void cb({ name }).finally(() => {
            resolve();
            next(name);
          });
        };
        if (!held.has(name)) {
          run();
          return;
        }
        const q = queues.get(name) ?? [];
        q.push(run);
        queues.set(name, q);
        opts.signal?.addEventListener('abort', () => {
          const i = q.indexOf(run);
          if (i >= 0) q.splice(i, 1);
          reject(new DOMException('aborted', 'AbortError'));
        });
      })) as unknown as LockManager['request'],
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('holding in one tab', () => {
  test('one tab holds; the next takes over when it lets go', async () => {
    const locks = fakeLocks();
    const holding: string[] = [];
    const tab = (id: string) =>
      holdInOneTab(
        'k',
        () => {
          holding.push(id);
          return () => holding.splice(holding.indexOf(id), 1);
        },
        locks,
      );
    const releaseA = tab('a');
    const releaseB = tab('b');
    await tick();
    expect(holding).toEqual(['a']);
    releaseA();
    await tick();
    expect(holding).toEqual(['b']);
    releaseB();
    await tick();
    expect(holding).toEqual([]);
  });

  test('letting go while still queued: never holds, nothing thrown', async () => {
    const locks = fakeLocks();
    let held = 0;
    const releaseA = holdInOneTab('k', () => () => {}, locks);
    const releaseB = holdInOneTab(
      'k',
      () => {
        held++;
        return () => {};
      },
      locks,
    );
    releaseB();
    releaseA();
    await tick();
    expect(held).toBe(0);
  });

  test('without Web Locks every tab holds (better one socket too many)', () => {
    let held = 0;
    const release = holdInOneTab(
      'k',
      () => {
        held++;
        return () => held--;
      },
      undefined,
    );
    expect(held).toBe(1);
    release();
    expect(held).toBe(0);
  });
});
