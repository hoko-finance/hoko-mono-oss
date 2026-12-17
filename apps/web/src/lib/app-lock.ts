import { useSyncExternalStore } from 'react';
import { platformCapabilities } from '../platform';

/**
 * The Face ID / Touch ID app lock (#2341, epic #2345): when to lock. The
 * screen and the native calls are components/app-lock.tsx; this file is the
 * state machine and its storage, free of React and Capacitor so the timing
 * rules are tested on their own.
 *
 * Rules:
 * - off by default; turning it on needs a passed owner check first (the
 *   settings row);
 * - on: locked on a cold start, and on coming back after the app has been
 *   inactive for `APP_LOCK_AFTER_MS` or longer;
 * - while the app is inactive the page is covered (`away`), so coming back
 *   after the timeout never flashes the account before the lock is drawn;
 * - only a passed owner check unlocks; a failed or cancelled one leaves the
 *   lock up.
 */

/**
 * How long the app may be away before it locks again: 5 minutes. Short
 * trips — to the exchange's app for a 2FA code, a message, the app switcher
 * — come back without a prompt (asking for Face ID every few seconds is how
 * a lock gets switched off); a phone left on a table for longer than a
 * coffee does not. Banking apps sit in the same range.
 */
export const APP_LOCK_AFTER_MS = 5 * 60_000;

/**
 * Per device in localStorage, not an account setting: the lock is about who
 * holds this phone, and the biometry it checks is this phone's. Synced, it
 * would lock an iPad that has no Face ID enrolled or show in a browser
 * that has no prompt at all. It must also be readable synchronously before
 * the first frame (a server read would draw the account first).
 */
export const APP_LOCK_KEY = 'hoko-app-lock';

export interface AppLockState {
  enabled: boolean;
  /** Only a passed owner check clears it */
  locked: boolean;
  /** The app is not the active app: the page is covered */
  away: boolean;
  /** When it went away (ms), while `away` */
  awayAt: number | null;
  /**
   * Bumped when the lock has just come down on its own (cold start, back
   * after the timeout): the screen asks for Face ID once without a tap.
   * Not bumped when the app comes back from Face ID's own dialog — a
   * cancelled prompt would otherwise reopen itself for ever
   */
  prompt: number;
}

export type AppLockEvent =
  | { type: 'inactive'; at: number }
  | { type: 'active'; at: number }
  | { type: 'unlocked'; at: number }
  | { type: 'enable' }
  | { type: 'disable' };

/** A cold start: locked straight away when the lock is on */
export function initialAppLock(enabled: boolean): AppLockState {
  return {
    enabled,
    locked: enabled,
    away: false,
    awayAt: null,
    prompt: enabled ? 1 : 0,
  };
}

export function appLockReducer(s: AppLockState, e: AppLockEvent): AppLockState {
  switch (e.type) {
    case 'inactive':
      // Several inactive edges in a row (Control Center, then home) keep
      // the first one's time
      if (!s.enabled || s.away) return s;
      return { ...s, away: true, awayAt: e.at };
    case 'active': {
      if (!s.away) return s;
      const gone = e.at - (s.awayAt ?? e.at);
      // A clock set backwards while away counts as too long, not as zero
      const expired = gone >= APP_LOCK_AFTER_MS || gone < 0;
      const locked = s.enabled && (s.locked || expired);
      return {
        ...s,
        away: false,
        awayAt: null,
        locked,
        prompt: locked && !s.locked ? s.prompt + 1 : s.prompt,
      };
    }
    case 'unlocked':
      // The check itself makes the app inactive (the system dialog): the
      // time spent in it doesn't count towards locking again
      return { ...s, locked: false, awayAt: s.away ? e.at : null };
    case 'enable':
      // Only after a passed check (the settings row): stays unlocked
      return { ...s, enabled: true, locked: false };
    case 'disable':
      return { ...s, enabled: false, locked: false, away: false, awayAt: null };
  }
}

function readEnabled(): boolean {
  // Only where the platform has the lock: a stray key in a browser's
  // storage must never cover the web app
  if (!platformCapabilities().appLock) return false;
  try {
    return localStorage.getItem(APP_LOCK_KEY) === '1';
  } catch {
    return false;
  }
}

function writeEnabled(on: boolean): void {
  try {
    if (on) localStorage.setItem(APP_LOCK_KEY, '1');
    else localStorage.removeItem(APP_LOCK_KEY);
  } catch {
    // Storage refused: the lock lasts this session only
  }
}

let state: AppLockState | null = null;
const listeners = new Set<() => void>();

/** Read at first use — the first render — so a cold start starts locked */
export function getAppLock(): AppLockState {
  state ??= initialAppLock(readEnabled());
  return state;
}

export function dispatchAppLock(e: AppLockEvent): void {
  const prev = getAppLock();
  const next = appLockReducer(prev, e);
  if (next === prev) return;
  if (next.enabled !== prev.enabled) writeEnabled(next.enabled);
  state = next;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Run `fn` once the lock is down: now when it isn't up, else right after
 * the owner check passes. For things that must not happen behind the lock,
 * such as a notification tap's navigation (#2343) — the page it opens is
 * what the user sees on unlocking, not something that loaded while the
 * phone was on someone else's table. Returns a cancel.
 */
export function whenUnlocked(fn: () => void): () => void {
  if (!getAppLock().locked) {
    fn();
    return () => {};
  }
  const off = subscribe(() => {
    if (getAppLock().locked) return;
    off();
    fn();
  });
  return off;
}

export function useAppLock(): AppLockState {
  return useSyncExternalStore(subscribe, getAppLock, getAppLock);
}

/** Tests only: forget the state, so the next read is a cold start */
export function resetAppLockForTest(): void {
  state = null;
}
