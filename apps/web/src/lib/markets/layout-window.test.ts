import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { setupDom } from '../../test/dom';
import {
  canOpenLayoutWindow,
  openLayoutWindow,
  openPopup,
  reportLayoutWindow,
} from './layout-window';

setupDom();

const A = 'aaaaaaaa';
const B = 'bbbbbbbb';
const g = globalThis as { __HOKO_PLATFORM__?: string };

/** What other windows claim, as the hub tells it (layout-hub.ts) */
function fakeHub() {
  const watchers = new Set<(used: ReadonlySet<string | null>) => void>();
  return {
    watchers,
    hub: {
      watchInUse(cb: (used: ReadonlySet<string | null>) => void) {
        watchers.add(cb);
        return () => void watchers.delete(cb);
      },
    },
    claim(...ids: (string | null)[]) {
      for (const cb of [...watchers]) cb(new Set(ids));
    },
  };
}
/** Time is up only when the test says so */
function manualTimer() {
  const due = new Set<() => void>();
  return {
    schedule: (fn: () => void) => {
      due.add(fn);
      return () => void due.delete(fn);
    },
    fire: () => {
      for (const fn of [...due]) fn();
    },
    due,
  };
}
let open: ReturnType<typeof spyOn<Window, 'open'>>;
let spies: { mockRestore(): void }[] = [];

const device = (
  userAgent: string,
  touch = 0,
  standalone: boolean | undefined = undefined,
) => {
  spies.push(
    spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent),
    spyOn(navigator, 'maxTouchPoints', 'get').mockReturnValue(touch),
  );
  Object.defineProperty(navigator, 'standalone', {
    value: standalone,
    configurable: true,
  });
};

beforeEach(() => {
  open = spyOn(window, 'open').mockImplementation(() => null);
  Object.defineProperty(navigator, 'locks', { value: {}, configurable: true });
});
afterEach(() => {
  open.mockRestore();
  Reflect.deleteProperty(navigator, 'locks');
  for (const s of spies) s.mockRestore();
  spies = [];
  Reflect.deleteProperty(navigator, 'standalone');
  Reflect.deleteProperty(window, 'hokoDesktop');
  g.__HOKO_PLATFORM__ = undefined;
});

describe('in a browser', () => {
  test('a sized window on the layout’s address, on a thread of its own', async () => {
    const { hub, claim } = fakeHub();
    const { schedule } = manualTimer();
    const results = [A, null].map((id) =>
      openLayoutWindow(id, false, hub, schedule),
    );
    expect(open.mock.calls.map((c) => c[0])).toEqual([
      `/markets?solo=1&layout=${A}`,
      '/markets?solo=1&layout=default',
    ]);
    const features = String(open.mock.calls[0]?.[2]);
    expect(Number(/width=(\d+)/.exec(features)?.[1])).toBeGreaterThanOrEqual(
      1024,
    );
    expect(features.split(',')).toContain('noopener');
    claim(A, null);
    expect(await Promise.all(results)).toEqual(['opened', 'opened']);
  });

  // Told by the address: it is recorded and comes back with the app (#2554)
  test('from an installed app’s window: marked as one of its windows', () => {
    spies.push(
      spyOn(window, 'matchMedia').mockReturnValue({
        matches: true,
      } as MediaQueryList),
    );
    openPopup(A, { x: -900, y: 40, w: 1300, h: 900 });
    expect(open.mock.calls[0]?.slice(0, 2)).toEqual([
      `/markets?solo=app&layout=${A}`,
      '_blank',
    ]);
    expect(String(open.mock.calls[0]?.[2]).split(',')).toEqual([
      'noopener',
      'popup',
      'width=1300',
      'height=900',
      'left=-900',
      'top=40',
    ]);
  });

  // Asked for after an `await`, Safari takes the popup for an unwanted one
  test('opens within the click itself', async () => {
    const { hub, claim } = fakeHub();
    const { schedule } = manualTimer();
    const result = openLayoutWindow(A, false, hub, schedule);
    expect(open).toHaveBeenCalledTimes(1);
    claim(A);
    await result;
  });

  test('no window claims the layout in time: probably blocked, can be tried again', async () => {
    const { hub, claim, watchers } = fakeHub();
    const timer = manualTimer();
    const first = openLayoutWindow(A, false, hub, timer.schedule);
    claim(B);
    timer.fire();
    expect(await first).toBe('blocked');
    expect(watchers.size).toBe(0);
    const again = openLayoutWindow(A, false, hub, timer.schedule);
    expect(open).toHaveBeenCalledTimes(2);
    claim(A, B);
    expect(await again).toBe('opened');
    expect(watchers.size + timer.due.size).toBe(0);
  });

  // Its charts may load slowly, or not show at all in a narrow window: it
  // never claims the layout then, and was reported as blocked
  test('the window reports in before its charts: opened, on that layout only', async () => {
    const { hub } = fakeHub();
    const timer = manualTimer();
    let result: string | undefined;
    void openLayoutWindow(A, false, hub, timer.schedule).then((r) => {
      result = r;
    });
    reportLayoutWindow(new URLSearchParams(`layout=${B}`));
    reportLayoutWindow(new URLSearchParams());
    await new Promise((r) => setTimeout(r, 30));
    expect(result).toBeUndefined();
    reportLayoutWindow(new URLSearchParams(`layout=${A}`));
    await new Promise((r) => setTimeout(r, 30));
    expect(result).toBe('opened');
    // Not claimed yet: another click must still not open it twice
    expect(await openLayoutWindow(A, false, hub, timer.schedule)).toBe(
      'in-use',
    );
    expect(open).toHaveBeenCalledTimes(1);
    timer.fire();
    void openLayoutWindow(A, false, hub, timer.schedule);
    expect(open).toHaveBeenCalledTimes(2);
    timer.fire();
  });

  test('in another window, or on its way there: no second one', async () => {
    const { hub, claim } = fakeHub();
    const { schedule } = manualTimer();
    expect(await openLayoutWindow(A, true, hub, schedule)).toBe('in-use');
    expect(open).not.toHaveBeenCalled();
    const first = openLayoutWindow(A, false, hub, schedule);
    expect(await openLayoutWindow(A, false, hub, schedule)).toBe('in-use');
    expect(open).toHaveBeenCalledTimes(1);
    claim(A);
    expect(await first).toBe('opened');
  });

  test('without Web Locks nothing can be told: no false alarm', async () => {
    Object.defineProperty(navigator, 'locks', {
      value: undefined,
      configurable: true,
    });
    const { hub } = fakeHub();
    const { schedule } = manualTimer();
    expect(await openLayoutWindow(A, false, hub, schedule)).toBe('opened');
  });
});

describe('where the entry shows', () => {
  const MAC =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15';
  const cases: [string, Parameters<typeof device>, boolean][] = [
    ['desktop browser', [MAC], true],
    ['a Mac’s Dock app', [MAC, 0, true], true],
    ['iPad browser', [MAC, 5, false], true],
    ['iPad home-screen app', [MAC, 5, true], false],
    [
      'iPhone',
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)', 5],
      false,
    ],
    [
      'Android phone',
      ['Mozilla/5.0 (Linux; Android 16) Chrome/140 Mobile Safari/537.36', 5],
      false,
    ],
    [
      'Android tablet',
      ['Mozilla/5.0 (Linux; Android 16) Chrome/140 Safari/537.36', 5],
      true,
    ],
  ];
  for (const [name, args, shown] of cases) {
    test(`${name}: ${shown}`, () => {
      device(...args);
      expect(canOpenLayoutWindow()).toBe(shown);
    });
  }

  test('not in the iOS / Android apps', () => {
    g.__HOKO_PLATFORM__ = 'ios';
    expect(canOpenLayoutWindow()).toBe(false);
    g.__HOKO_PLATFORM__ = 'android';
    expect(canOpenLayoutWindow()).toBe(false);
  });
});

describe('in the desktop app', () => {
  test('a shell from before it: hidden, `window.open` would leave the app', () => {
    window.hokoDesktop = {
      platform: 'electron',
      windowRole: 'main',
      openChartWindow: async () => {},
    };
    expect(canOpenLayoutWindow()).toBe(false);
  });

  test('asks the shell with the id alone, in use or not; never window.open', async () => {
    const asked: unknown[] = [];
    window.hokoDesktop = {
      platform: 'electron',
      openLayoutWindow: async (id) => void asked.push(id),
    };
    expect(canOpenLayoutWindow()).toBe(true);
    expect(await openLayoutWindow(A, false, fakeHub().hub)).toBe('opened');
    expect(await openLayoutWindow(null, true, fakeHub().hub)).toBe('opened');
    expect(asked).toEqual([A, null]);
    expect(open).not.toHaveBeenCalled();
  });

  test('refused', async () => {
    window.hokoDesktop = {
      platform: 'electron',
      openLayoutWindow: () => Promise.reject(new Error('six')),
    };
    expect(await openLayoutWindow(A, false, fakeHub().hub)).toBe('failed');
  });
});
