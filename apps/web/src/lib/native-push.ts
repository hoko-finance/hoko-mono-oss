import type {
  NotificationPreferences,
  RegisterDevicePushTokenRequest,
} from '@hoko/schemas';
import { useSyncExternalStore } from 'react';
import {
  appVersion,
  type NativePushEnvironment,
  type NativePushMessage,
  nativePushShell,
} from '../platform';
import { api } from './api';
import { whenUnlocked } from './app-lock';
import { errDetail } from './deadline';
import { RecentIds } from './desktop-notifications';
import { safeNotificationUrl } from './notification-payload';

/**
 * Native push in the iOS app (#2343, server side #2342): the APNs device
 * token is registered with the api, which sends to it next to Web Push and
 * Telegram, filtered by the same preferences.
 *
 * Division of labour, as with Web Push (lib/notifications.ts):
 * - this file asks for permission, registers / releases the token, and
 *   decides where a tap goes and whether a push that arrives in the
 *   foreground is shown;
 * - the server decides **whether** to send (categories, quiet hours), from
 *   the preferences this device sends along;
 * - the runtime (components/native-push-runtime.tsx) wires it to the router
 *   and the toasts.
 *
 * Kept free of lib/notifications.ts (which imports this file for logout):
 * the preferences come in as an argument.
 */

const PLATFORM = 'ios' as const;

export type NativePushStatus =
  /** Not looked at yet this launch */
  | { kind: 'idle' }
  /** Not the iOS app, or its shell didn't start */
  | { kind: 'unavailable' }
  /** Never asked: the system dialog can still be shown */
  | { kind: 'prompt' }
  /** Switched off; only the Settings app can turn it back on */
  | { kind: 'denied' }
  | { kind: 'registering' }
  /**
   * The server has the token. `configured: false` = it has no APNs key yet,
   * so nothing is sent until it does (the row waits for it)
   */
  | { kind: 'registered'; configured: boolean }
  | { kind: 'failed'; detail?: string };

let status: NativePushStatus = { kind: 'idle' };
const listeners = new Set<() => void>();

function setStatus(next: NativePushStatus): NativePushStatus {
  status = next;
  for (const l of listeners) l();
  return next;
}

export function nativePushStatus(): NativePushStatus {
  return status;
}

export function useNativePushStatus(): NativePushStatus {
  return useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    },
    nativePushStatus,
    nativePushStatus,
  );
}

/** The token the server was last given this launch (for logout) */
let registeredToken: string | null = null;

/**
 * The body of `POST /notifications/devices`. Pure, for the tests.
 *
 * `environment` comes from the native side (HokoAppPlugin.swift): the APNs
 * host is decided by the provisioning profile the app was signed with, not
 * by anything the web bundle could know at build time — the same bundle
 * goes into a Debug run and a TestFlight upload.
 */
export function deviceRegistration(input: {
  token: string;
  environment: NativePushEnvironment;
  bundleId: string | null;
  appVersion: string | null;
  preferences?: NotificationPreferences;
}): RegisterDevicePushTokenRequest {
  return {
    platform: PLATFORM,
    token: input.token,
    environment: input.environment,
    ...(input.bundleId ? { bundleId: input.bundleId } : {}),
    ...(input.appVersion ? { appVersion: input.appVersion } : {}),
    ...(input.preferences ? { preferences: input.preferences } : {}),
  };
}

/**
 * Deadline for the api calls: they sit behind the settings button and the
 * logout path, and fetch's own timeout is minutes
 */
const API_TIMEOUT_MS = 10_000;

const init = () => ({ init: { signal: AbortSignal.timeout(API_TIMEOUT_MS) } });

let inFlight: Promise<NativePushStatus> | null = null;

/**
 * Register this device for push: permission → APNs token → the api.
 *
 * `ask`: show the system dialog when permission was never asked. Without
 * it a `prompt` state is only reported (a refresh must never pop a dialog).
 * `preferences`: what this device syncs for Web Push too
 * (`preferencesPayload`); leave it out when the server's copy hasn't been
 * read yet — the device then starts from the user's latest preferences
 * instead of overwriting every endpoint with this device's stale ones.
 *
 * Idempotent and meant to run on every launch while signed in: a token
 * can change after a restore or a reinstall, and the server reassigns a
 * token that changed accounts. Never throws.
 */
export function registerNativePush(options: {
  ask: boolean;
  preferences?: NotificationPreferences;
}): Promise<NativePushStatus> {
  // One at a time: the settings button and the launch registration can
  // meet, and two dialogs / two POSTs gain nothing. A call that may ask
  // waits for one that may not, then goes again
  const previous = inFlight;
  const run = (async () => {
    if (previous) {
      const done = await previous;
      if (!options.ask || done.kind !== 'prompt') return done;
    }
    return attempt(options);
  })();
  inFlight = run;
  void run.finally(() => {
    if (inFlight === run) inFlight = null;
  });
  return run;
}

async function attempt(options: {
  ask: boolean;
  preferences?: NotificationPreferences;
}): Promise<NativePushStatus> {
  const shell = nativePushShell();
  if (!shell) return setStatus({ kind: 'unavailable' });
  try {
    let permission = await shell.permission();
    if (permission === 'prompt' && options.ask) {
      permission = await shell.requestPermission();
    }
    if (permission === 'denied') return setStatus({ kind: 'denied' });
    if (permission === 'prompt') return setStatus({ kind: 'prompt' });
    if (status.kind !== 'registered') setStatus({ kind: 'registering' });
    const [token, environment] = await Promise.all([
      shell.register(),
      shell.environment(),
    ]);
    const res = await api.notifications.devices.$post(
      {
        json: deviceRegistration({
          token,
          environment,
          bundleId: shell.bundleId,
          appVersion: appVersion().shell,
          preferences: options.preferences,
        }),
      },
      init(),
    );
    if (!res.ok) {
      return setStatus({ kind: 'failed', detail: `HTTP ${res.status}` });
    }
    const body = await res.json();
    registeredToken = token;
    return setStatus({ kind: 'registered', configured: body.configured });
  } catch (e) {
    console.error('[native-push] 注册推送失败:', e);
    return setStatus({ kind: 'failed', detail: errDetail(e) });
  }
}

/**
 * Re-read the permission after the app comes back to the front (the user
 * may have switched it in Settings) and register if it was just turned on.
 * No dialog, and no request while nothing changed — this runs on every
 * return to the app.
 */
export async function refreshNativePush(
  preferences?: NotificationPreferences,
): Promise<void> {
  const shell = nativePushShell();
  if (!shell || inFlight) return;
  try {
    const permission = await shell.permission();
    if (permission === 'granted') {
      if (status.kind !== 'registered') {
        await registerNativePush({ ask: false, preferences });
      }
      return;
    }
    setStatus({ kind: permission });
  } catch (e) {
    console.error('[native-push] 读取通知权限失败:', e);
  }
}

/**
 * Before logout: detach this device's token from the current user, so the
 * next person to pick up the phone doesn't get the previous account's fills
 * on the lock screen. Needs the current session, so it runs **before**
 * logout (with `releasePushOnLogout`'s time box). The APNs registration
 * itself stays: the next login registers the same token again.
 */
export async function releaseNativePush(): Promise<void> {
  const shell = nativePushShell();
  if (!shell) return;
  try {
    // Not registered this launch yet (logout right after a cold start): iOS
    // hands back the same token at once when permission is granted
    const token =
      registeredToken ??
      ((await shell.permission()) === 'granted'
        ? await shell.register()
        : null);
    forgetNativePush();
    if (!token) return;
    await api.notifications.devices.$delete(
      { json: { platform: PLATFORM, token } },
      init(),
    );
  } catch (e) {
    console.error('[native-push] 注销推送失败:', e);
  }
}

/**
 * Forget this launch's registration without telling the server: after an
 * account deletion (#2333) the server has already removed the user's
 * tokens in the same transaction, and a DELETE from a deleted account would
 * only come back as `account_deleted`.
 */
export function forgetNativePush(): void {
  registeredToken = null;
  if (status.kind !== 'unavailable') setStatus({ kind: 'idle' });
}

// —— Tap → page ——

/**
 * Any absolute base will do: only the path is kept. Not the page's own
 * origin — in the app that is `capacitor://localhost`, a non-special scheme
 * whose `URL.origin` is the string "null" for every host, so the
 * same-origin check in `safeNotificationUrl` would pass `capacitor://evil`
 * as readily as `capacitor://localhost`.
 */
const PATH_BASE = 'https://app.invalid';

/**
 * Where a push opens, as an in-app path. Only same-origin relative paths
 * from the payload's `url`; anything else (an absolute URL, `//host`,
 * `javascript:`, control characters, not a string) opens the notification
 * center. A push never leads out of the app.
 */
export function nativePushPath(raw: unknown): string {
  const target = new URL(safeNotificationUrl(raw, PATH_BASE));
  return `${target.pathname}${target.search}${target.hash}`;
}

let routerNavigate: ((path: string) => void) | undefined;
/** A tap that came before the router (cold start, or before sign-in) */
let pendingPath: string | null = null;
let cancelPending: () => void = () => {};

function go(path: string): void {
  // Behind the app lock (#2341): wait for the owner check, then open it.
  // A newer tap replaces one still waiting
  cancelPending();
  cancelPending = whenUnlocked(() => {
    cancelPending = () => {};
    if (routerNavigate) routerNavigate(path);
    else pendingPath = path;
  });
}

/** Set by the runtime, which holds the router; a waiting tap goes now */
export function setNativePushNavigator(
  next: ((path: string) => void) | undefined,
): void {
  routerNavigate = next;
  if (next && pendingPath) {
    const path = pendingPath;
    pendingPath = null;
    go(path);
  }
}

/**
 * Taps already acted on, by iOS's request id. The tap that launched the app
 * is held natively (ios/App/App/PushNotificationRelay.swift) and handed to
 * the first listener only, but a listener re-attached across a remount, or
 * a native replay, must not open the page a second time — by then the user
 * may have moved on.
 */
let tapsSeen = new RecentIds(50);

export function handleNativePushTap(message: NativePushMessage): void {
  if (!tapsSeen.claim(message.id)) return;
  go(nativePushPath(message.data.url));
}

/** A click on the foreground toast: the same landing as a tap */
export function openNativePushPath(path: string): void {
  go(path);
}

// —— In the foreground ——

export interface ForegroundToast {
  /**
   * react-toastify's id: one per `tag`, so a newer push about the same
   * thing (the server's collapse id, e.g. the same order filling further)
   * replaces the toast instead of stacking a second one
   */
  toastId: string;
  title: string;
  body?: string;
  path: string;
}

function stringOf(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

/**
 * The toast for a push that arrived while the app is in front (iOS shows
 * no banner then, capacitor.config.ts), or null for one already shown.
 *
 * Dedupe by `tag` + `timestamp` (the server stamps both on every delivery
 * of one notification; iOS's own request id is the fallback): the same
 * delivery seen twice — a listener added twice across a remount, a
 * redelivery — shows once. A *new* push with the same tag is not a
 * duplicate; it updates the toast in place (same `toastId`).
 */
export function foregroundToastOf(
  message: NativePushMessage,
  seen: RecentIds,
): ForegroundToast | null {
  const tag = stringOf(message.data.tag);
  const stamp = message.data.timestamp;
  const key = `${tag ?? ''}|${
    typeof stamp === 'number' || typeof stamp === 'string'
      ? String(stamp)
      : message.id
  }`;
  if (!seen.claim(key)) return null;
  const title = message.title ?? stringOf(message.data.title);
  if (!title) return null;
  return {
    toastId: `native-push:${tag ?? message.id}`,
    title,
    ...(message.body ? { body: message.body } : {}),
    path: nativePushPath(message.data.url),
  };
}

export { RecentIds };

/** Tests only */
export function resetNativePushForTest(): void {
  status = { kind: 'idle' };
  registeredToken = null;
  inFlight = null;
  routerNavigate = undefined;
  pendingPath = null;
  cancelPending = () => {};
  tapsSeen = new RecentIds(50);
  listeners.clear();
}
