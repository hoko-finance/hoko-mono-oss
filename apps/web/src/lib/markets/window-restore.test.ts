import { expect, test } from 'bun:test';
import {
  BLOCKED_MS,
  createWindowRestore,
  FORGET_MS,
  SETTLE_MS,
  type WindowBounds,
} from './window-restore';

const A = 'aaaaaaaa';
const B = 'bbbbbbbb';
const BOX: WindowBounds = { x: 10, y: 20, w: 1200, h: 800 };

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};

/** One browser: storage and locks shared, time moved by hand */
function browser() {
  const data = new Map<string, string>();
  const held: { name: string; mode: string }[] = [];
  let queue: { name: string; mode: string; grant: () => void }[] = [];
  let timers: { at: number; fn: () => void }[] = [];
  let now = 1000;
  const pages = new Set<(key: string, value: string | null) => void>();

  const pump = () => {
    for (const q of [...queue]) {
      const others = held.filter((h) => h.name === q.name);
      if (
        others.length > 0 &&
        (q.mode === 'exclusive' || others.some((h) => h.mode === 'exclusive'))
      ) {
        continue;
      }
      queue = queue.filter((x) => x !== q);
      held.push(q);
      q.grant();
    }
  };

  /** What the browser does when asked for a window */
  const asked: { layout: string | null; bounds: WindowBounds | undefined }[] =
    [];

  function page(over: { reloaded?: boolean; scope?: string; paper?: boolean }) {
    const mine = new Set<() => void>();
    const session = new Map<string, string>();
    let gone = false;
    let hear = (_key: string, _value: string | null) => {};
    const write = (key: string, value: string | null) => {
      if (gone || (data.get(key) ?? null) === value) return;
      if (value === null) data.delete(key);
      else data.set(key, value);
      for (const cb of [...pages]) if (cb !== hear) cb(key, value);
    };
    const listeners = new Set<typeof hear>();
    hear = (key, value) => {
      for (const cb of [...listeners]) cb(key, value);
    };
    pages.add(hear);
    const windows = createWindowRestore({
      scope: over.scope ?? 'did:a',
      paperOnLiveHost: over.paper ?? false,
      store: {
        get length() {
          return data.size;
        },
        key: (i) => [...data.keys()][i] ?? null,
        getItem: (k) => data.get(k) ?? null,
        setItem: write,
        removeItem: (k) => write(k, null),
      },
      session: {
        getItem: (k) => session.get(k) ?? null,
        setItem: (k, v) => void session.set(k, v),
        removeItem: (k) => void session.delete(k),
      },
      locks: {
        query: async () => ({
          held: held.map((h) => ({ name: h.name })),
          pending: [],
        }),
        request: ((
          name: string,
          options: LockOptions,
          run: (lock: unknown) => unknown,
        ) =>
          new Promise((resolve, reject) => {
            const entry = {
              name,
              mode: options.mode ?? 'exclusive',
              grant: () =>
                queueMicrotask(async () => {
                  const free = () => {
                    const i = held.indexOf(entry);
                    if (i >= 0) held.splice(i, 1);
                    pump();
                  };
                  mine.add(free);
                  await run({});
                  free();
                  resolve(undefined as never);
                }),
            };
            options.signal?.addEventListener('abort', () => {
              if (!queue.includes(entry)) return;
              queue = queue.filter((q) => q !== entry);
              reject(new DOMException('aborted', 'AbortError'));
            });
            queue.push(entry);
            pump();
          })) as LockManager['request'],
      },
      now: () => now,
      schedule: (fn, ms) => {
        const timer = { at: now + ms, fn: () => !gone && fn() };
        timers.push(timer);
        return () => {
          timers = timers.filter((x) => x !== timer);
        };
      },
      onStorage: (cb) => {
        listeners.add(cb);
        return () => void listeners.delete(cb);
      },
      reloaded: over.reloaded ?? false,
      open: (layout, bounds) => void asked.push({ layout, bounds }),
    });
    return {
      windows,
      session,
      /** The process is gone: nothing of it runs or writes any more */
      kill() {
        gone = true;
        pages.delete(hear);
        for (const free of mine) free();
      },
    };
  }

  return {
    data,
    asked,
    /** A layout window, as the app's window that opened it leaves it */
    async layout(id: string | null, bounds = BOX, paper = false) {
      const p = page({ paper });
      p.windows.watchClosed();
      const box = { ...bounds };
      const saved: WindowBounds[] = [];
      const tracked = p.windows.track(
        id,
        () => ({ ...box }),
        (s) => saved.push(s),
      );
      await settle();
      return {
        ...p,
        box,
        saved,
        tracked,
        close() {
          tracked.closing();
          p.kill();
        },
      };
    },
    /** The app's own window */
    async main(over: Parameters<typeof page>[0] = {}) {
      const p = page(over);
      p.windows.watchClosed();
      const run = p.windows.restore();
      await settle();
      return { ...p, run };
    },
    page,
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = timers
          .filter((x) => x.at <= end)
          .sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers = timers.filter((x) => x !== next);
        now = Math.max(now, next.at);
        next.fn();
        await settle();
      }
      now = end;
    },
  };
}

test('quit and opened again: the windows come back where they were', async () => {
  const b = browser();
  const main = await b.main();
  const a = await b.layout(A);
  const d = await b.layout(null);
  // Moved: no event tells, it is noticed
  a.box.x = 2000;
  await b.advance(4000);
  // No window's last write arrives when Chromium quits
  a.kill();
  d.kill();
  main.kill();

  await b.advance(3_600_000);
  const again = await b.main();
  expect(b.asked).toEqual([]);
  await b.advance(SETTLE_MS);
  expect(b.asked).toEqual([
    { layout: A, bounds: { ...BOX, x: 2000 } },
    { layout: null, bounds: BOX },
  ]);
  const back = await b.layout(A, { ...BOX, x: 2000, h: 768 });
  // The browser made it smaller than asked: the page is told, to put it right
  expect(back.saved).toEqual([{ ...BOX, x: 2000 }]);
  await b.layout(null);
  expect(again.run.get()).toEqual({ missing: 0, phase: 'idle' });
  await b.advance(60_000);
  expect(again.run.get().phase).toBe('idle');
  expect(b.asked).toHaveLength(2);
});

test('quitting where the last writes do arrive: the same', async () => {
  const b = browser();
  const main = await b.main();
  const a = await b.layout(A);
  const c = await b.layout(B);
  a.close();
  await b.advance(1000);
  c.close();
  main.kill();
  await b.advance(60_000);
  await b.main();
  await b.advance(SETTLE_MS);
  expect(b.asked.map((x) => x.layout)).toEqual([A, B]);
});

test('closed while the app goes on: stays closed', async () => {
  const b = browser();
  const main = await b.main();
  const a = await b.layout(A);
  const c = await b.layout(B);
  a.close();
  await b.advance(FORGET_MS);
  main.kill();
  c.kill();
  await b.main();
  await b.advance(SETTLE_MS);
  expect(b.asked.map((x) => x.layout)).toEqual([B]);
});

test('the main window closed first: a layout window forgets the others just as well', async () => {
  const b = browser();
  const main = await b.main();
  const a = await b.layout(A);
  const c = await b.layout(B);
  main.kill();
  a.close();
  await b.advance(FORGET_MS);
  c.close();
  await b.main();
  await b.advance(SETTLE_MS);
  expect(b.asked.map((x) => x.layout)).toEqual([B]);
});

test('a layout window refreshed, however slowly, keeps its record', async () => {
  const b = browser();
  const main = await b.main();
  const a = await b.layout(A);
  a.close();
  await b.advance(FORGET_MS * 3);
  const after = await b.layout(A);
  await b.advance(FORGET_MS * 3);
  main.kill();
  after.kill();
  await b.main();
  await b.advance(SETTLE_MS);
  expect(b.asked.map((x) => x.layout)).toEqual([A]);
});

test('a window that shows another layout is recorded under that one only', async () => {
  const b = browser();
  const a = await b.layout(A);
  a.tracked.stop();
  a.windows.track(B, () => BOX);
  await settle();
  a.kill();
  await b.main();
  await b.advance(SETTLE_MS);
  expect(b.asked.map((x) => x.layout)).toEqual([B]);
});

test('windows still open are not opened again', async () => {
  const b = browser();
  const main = await b.main();
  await b.layout(A);
  // Another main window (Cmd+N), or the main one refreshed
  const second = await b.main();
  await b.advance(SETTLE_MS + BLOCKED_MS);
  expect(second.run.get().phase).toBe('idle');
  main.kill();
  await b.main({ reloaded: true });
  await b.advance(SETTLE_MS + BLOCKED_MS);
  expect(b.asked).toEqual([]);
});

test('a refresh is not a launch', async () => {
  const b = browser();
  (await b.layout(A)).kill();
  await b.main({ reloaded: true });
  await b.advance(SETTLE_MS + BLOCKED_MS);
  expect(b.asked).toEqual([]);
});

test('two main windows opened together: one of them restores', async () => {
  const b = browser();
  (await b.layout(A)).kill();
  await Promise.all([b.main(), b.main()]);
  await b.advance(SETTLE_MS);
  expect(b.asked.map((x) => x.layout)).toEqual([A]);
  await b.layout(A);
  await b.advance(SETTLE_MS + BLOCKED_MS);
  expect(b.asked).toHaveLength(1);
});

// React's StrictMode mounts, unmounts and mounts again in one go
test('started, stopped and started again: still restores', async () => {
  const b = browser();
  (await b.layout(A)).kill();
  const p = b.page({});
  p.windows.restore().dispose();
  p.windows.restore();
  await settle();
  await b.advance(SETTLE_MS);
  expect(b.asked.map((x) => x.layout)).toEqual([A]);
});

test('refused by the browser: says how many, and each click asks for the rest', async () => {
  const b = browser();
  for (const id of [A, B]) (await b.layout(id)).kill();
  const main = await b.main();
  await b.advance(SETTLE_MS);
  expect(main.run.get()).toEqual({ missing: 2, phase: 'opening' });
  await b.advance(BLOCKED_MS);
  expect(main.run.get()).toEqual({ missing: 2, phase: 'blocked' });

  b.asked.length = 0;
  main.run.retry();
  // Within the click itself
  expect(b.asked).toHaveLength(2);
  await b.layout(A);
  expect(main.run.get()).toEqual({ missing: 1, phase: 'opening' });
  await b.advance(BLOCKED_MS);
  expect(main.run.get()).toEqual({ missing: 1, phase: 'blocked' });

  b.asked.length = 0;
  main.run.retry();
  expect(b.asked.map((x) => x.layout)).toEqual([B]);
  // Or by hand from the layout menu: gone from the offer either way
  await b.layout(B);
  expect(main.run.get()).toEqual({ missing: 0, phase: 'idle' });
});

test('refused, then the page refreshed (pop-ups just allowed): tries again', async () => {
  const b = browser();
  (await b.layout(A)).kill();
  const main = await b.main();
  await b.advance(SETTLE_MS + BLOCKED_MS);
  b.asked.length = 0;
  main.kill();
  const p = b.page({ reloaded: true });
  for (const [k, v] of main.session) p.session.set(k, v);
  p.windows.watchClosed();
  p.windows.restore();
  await settle();
  await b.advance(SETTLE_MS);
  expect(b.asked.map((x) => x.layout)).toEqual([A]);
});

test('refused and quit without an answer: offered next time too', async () => {
  const b = browser();
  const a = await b.layout(A);
  a.close();
  const main = await b.main();
  await b.advance(SETTLE_MS + BLOCKED_MS + FORGET_MS);
  main.kill();
  b.asked.length = 0;
  await b.main();
  await b.advance(SETTLE_MS);
  expect(b.asked.map((x) => x.layout)).toEqual([A]);
});

test('not wanted back: forgotten', async () => {
  const b = browser();
  (await b.layout(A)).kill();
  const main = await b.main();
  await b.advance(SETTLE_MS + BLOCKED_MS);
  main.run.dismiss();
  expect(main.run.get().phase).toBe('idle');
  expect(b.data.size).toBe(0);
});

test('accounts, live and paper keep their own', async () => {
  const b = browser();
  (await b.layout(A)).kill();
  (await b.layout(B, BOX, true)).kill();
  await b.main({ scope: 'did:b' });
  await b.advance(SETTLE_MS);
  expect(b.asked).toEqual([]);
  await b.main({ paper: true });
  await b.advance(SETTLE_MS);
  expect(b.asked.map((x) => x.layout)).toEqual([B]);
});

test('records that make no sense open nothing odd', async () => {
  const b = browser();
  b.data.set('hoko-markets-window:did:a:../evil', '{}');
  b.data.set(`hoko-markets-window:did:a:${A}`, 'not json');
  b.data.set(
    `hoko-markets-window:did:a:${B}`,
    '{"at":1,"bounds":{"x":"1","y":0,"w":-5,"h":1}}',
  );
  await b.main();
  await b.advance(SETTLE_MS);
  expect(b.asked).toEqual([{ layout: B, bounds: undefined }]);
});
