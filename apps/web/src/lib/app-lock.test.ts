import { afterEach, describe, expect, test } from 'bun:test';
import { setupDom } from '../test/dom';
import {
  APP_LOCK_AFTER_MS,
  APP_LOCK_KEY,
  type AppLockEvent,
  type AppLockState,
  appLockReducer,
  dispatchAppLock,
  getAppLock,
  initialAppLock,
  resetAppLockForTest,
} from './app-lock';

setupDom();

const g = globalThis as { __HOKO_PLATFORM__?: string };
afterEach(() => {
  g.__HOKO_PLATFORM__ = undefined;
  localStorage.clear();
  resetAppLockForTest();
});

const run = (s: AppLockState, ...events: AppLockEvent[]) =>
  events.reduce(appLockReducer, s);
const MIN = 60_000;

describe('when the app locks (#2341)', () => {
  test('cold start: locked and asking when on, open when off', () => {
    expect(initialAppLock(true)).toMatchObject({ locked: true, prompt: 1 });
    expect(initialAppLock(false)).toMatchObject({ locked: false, prompt: 0 });
  });

  test('a short trip away comes back unlocked, covered only while away', () => {
    const s0 = run(initialAppLock(true), { type: 'unlocked', at: 0 });
    const away = run(s0, { type: 'inactive', at: 1_000 });
    expect(away).toMatchObject({ away: true, locked: false });
    const back = run(away, {
      type: 'active',
      at: 1_000 + APP_LOCK_AFTER_MS - 1,
    });
    expect(back).toMatchObject({ away: false, locked: false, prompt: 1 });
  });

  test('back after the timeout: locked, and asks on its own once', () => {
    expect(APP_LOCK_AFTER_MS).toBe(5 * MIN);
    const s = run(
      initialAppLock(true),
      { type: 'unlocked', at: 0 },
      { type: 'inactive', at: 1_000 },
      { type: 'active', at: 1_000 + APP_LOCK_AFTER_MS },
    );
    expect(s).toMatchObject({ locked: true, away: false, prompt: 2 });
  });

  test('several inactive edges keep the first one’s time', () => {
    const s = run(
      initialAppLock(true),
      { type: 'unlocked', at: 0 },
      { type: 'inactive', at: 0 },
      { type: 'inactive', at: 4 * MIN },
      { type: 'active', at: 5 * MIN },
    );
    expect(s.locked).toBe(true);
  });

  test('a clock set backwards while away locks', () => {
    const s = run(
      initialAppLock(true),
      { type: 'unlocked', at: 10 * MIN },
      { type: 'inactive', at: 10 * MIN },
      { type: 'active', at: 1 * MIN },
    );
    expect(s.locked).toBe(true);
  });

  test('setting off: never covers, never locks', () => {
    const s = run(
      initialAppLock(false),
      { type: 'inactive', at: 0 },
      { type: 'active', at: 60 * MIN },
    );
    expect(s).toMatchObject({ locked: false, away: false, prompt: 0 });
  });

  test('turning it off while locked opens the app', () => {
    const s = run(initialAppLock(true), { type: 'disable' });
    expect(s).toMatchObject({ enabled: false, locked: false });
  });

  test('the Face ID dialog’s own inactive / active round trip asks nothing again', () => {
    // Locked; the prompt makes the app inactive; the user cancels
    const s = run(
      initialAppLock(true),
      { type: 'inactive', at: 0 },
      { type: 'active', at: 3_000 },
    );
    expect(s).toMatchObject({ locked: true, prompt: 1 });
  });

  test('an unlock that took long (passcode typed slowly) doesn’t relock on return', () => {
    const s = run(
      initialAppLock(true),
      { type: 'inactive', at: 0 },
      { type: 'unlocked', at: 6 * MIN },
      { type: 'active', at: 6 * MIN + 500 },
    );
    expect(s.locked).toBe(false);
  });

  test('enabling (after a passed check) does not lock right away', () => {
    expect(run(initialAppLock(false), { type: 'enable' })).toMatchObject({
      enabled: true,
      locked: false,
    });
  });
});

describe('the stored setting', () => {
  test('iOS: read on first use, written on enable / disable', () => {
    g.__HOKO_PLATFORM__ = 'ios';
    localStorage.setItem(APP_LOCK_KEY, '1');
    expect(getAppLock()).toMatchObject({ enabled: true, locked: true });
    dispatchAppLock({ type: 'disable' });
    expect(localStorage.getItem(APP_LOCK_KEY)).toBeNull();
    dispatchAppLock({ type: 'enable' });
    expect(localStorage.getItem(APP_LOCK_KEY)).toBe('1');
  });

  test('a browser and the desktop app ignore a stray key', () => {
    localStorage.setItem(APP_LOCK_KEY, '1');
    expect(getAppLock().enabled).toBe(false);
    resetAppLockForTest();
    window.hokoDesktop = { platform: 'electron' };
    try {
      expect(getAppLock().enabled).toBe(false);
    } finally {
      window.hokoDesktop = undefined;
    }
  });
});
