import { beforeEach, expect, test } from 'bun:test';
import {
  handlePreloadError,
  isReloadingForStaleChunk,
  PRELOAD_RELOAD_WINDOW_MS,
  resetPreloadReloadStateForTest,
  shouldReloadOnPreloadError,
} from './preload-error-reload';

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

function fakeEvent() {
  const e = { prevented: false, preventDefault: () => {} };
  e.preventDefault = () => {
    e.prevented = true;
  };
  return e;
}

beforeEach(() => resetPreloadReloadStateForTest());

test('no record, window passed, unreadable record, clock moved back: all reload', () => {
  expect(shouldReloadOnPreloadError(null, 1_000)).toBe(true);
  expect(shouldReloadOnPreloadError(0, PRELOAD_RELOAD_WINDOW_MS + 1)).toBe(
    true,
  );
  expect(shouldReloadOnPreloadError(Number.NaN, 1_000)).toBe(true);
  expect(shouldReloadOnPreloadError(5_000, 1_000)).toBe(true);
});

test('just reloaded within the window: no reload again (prevents loops)', () => {
  expect(shouldReloadOnPreloadError(1_000, 1_000 + 500)).toBe(false);
  expect(
    shouldReloadOnPreloadError(1_000, 1_000 + PRELOAD_RELOAD_WINDOW_MS),
  ).toBe(false);
});

test('first failure: records the time, intercepts the event, reloads once', () => {
  const storage = memoryStorage();
  const e = fakeEvent();
  let reloads = 0;
  const handled = handlePreloadError(e, {
    storage,
    now: () => 42_000,
    reload: () => reloads++,
  });
  expect(handled).toBe(true);
  expect(e.prevented).toBe(true);
  expect(reloads).toBe(1);
  expect(isReloadingForStaleChunk()).toBe(true);
  expect(storage.getItem('hoko:preload-error-reload-at')).toBe('42000');
});

test('other chunks failing concurrently while the reload is under way: all swallowed, no repeat reload', () => {
  const storage = memoryStorage();
  let reloads = 0;
  const deps = { storage, now: () => 1, reload: () => reloads++ };
  handlePreloadError(fakeEvent(), deps);
  const second = fakeEvent();
  expect(handlePreloadError(second, deps)).toBe(true);
  expect(second.prevented).toBe(true);
  expect(reloads).toBe(1);
});

test('still failing after reload: not intercepted, the error goes to the ErrorBoundary', () => {
  const storage = memoryStorage({ 'hoko:preload-error-reload-at': '10000' });
  const e = fakeEvent();
  let reloads = 0;
  const handled = handlePreloadError(e, {
    storage,
    now: () => 12_000,
    reload: () => reloads++,
  });
  expect(handled).toBe(false);
  expect(e.prevented).toBe(false);
  expect(reloads).toBe(0);
  expect(isReloadingForStaleChunk()).toBe(false);
});

test('sessionStorage read/write throws: no auto reload (could not prevent a loop)', () => {
  const e = fakeEvent();
  let reloads = 0;
  const handled = handlePreloadError(e, {
    storage: {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {},
    },
    now: () => 1,
    reload: () => reloads++,
  });
  expect(handled).toBe(false);
  expect(e.prevented).toBe(false);
  expect(reloads).toBe(0);
});
