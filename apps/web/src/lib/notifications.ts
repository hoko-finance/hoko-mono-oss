import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { type MessageKey, t } from '@/i18n';
import { platformCapabilities } from '../platform';
import { useDisplayTimeZoneChoice } from '../stores/display-prefs';
import { apiUrl } from './api-origin';
import { AUTH_ENABLED } from './auth';
import { errDetail, TIMED_OUT, withTimeout } from './deadline';
import { showPageNotification } from './desktop-notifications';
import { displayTimeZone, zoneOffsetMin } from './display-time';
import { releaseNativePush } from './native-push';
import {
  isQuietHourAt,
  isSuppressedAt,
  type NotificationCategory,
  type NotificationPayload,
} from './notification-payload';
import { getAccessToken } from './privy-token';

export {
  NOTIFICATION_CATEGORIES,
  QUIET_HOURS,
} from './notification-payload';
export type { NotificationCategory, NotificationPayload };

/**
 * Page-side entry for notification capabilities: permission, preferences,
 * locally originated notifications, Web Push subscription.
 *
 * Division of labor with the Service Worker (src/sw.ts):
 * - this file decides "whether to notify" (permission, category toggles,
 *   do-not-disturb) and "what to subscribe";
 * - sw.ts only shows what's already been decided to show, and handles the
 *   navigation on click.
 *
 * A premise we keep tripping over: **notifications must be shown by the
 * Service Worker**. `new Notification()` throws TypeError outright on
 * Android Chrome (only SW notifications are allowed there); only desktop
 * can use it. So the main path always goes through
 * registration.showNotification, with the constructor only as a dev
 * fallback.
 */

// —— Category list (aligned item by item with design mock 5d's "通知设置"
// (Notification settings)) ——

export interface NotificationChannelSetting {
  id: NotificationCategory;
  label: string;
  /**
   * The channel description no longer lives here: it's derived directly from
   * `isPushableCategory(id)` and rendered in the settings panel's
   * `ChannelLabel` (with a tooltip explaining the terms).
   *
   * It used to be a hand-written `channel: string` column, which drifted from
   * the server's definition — `expiry`/`liq` said "Push", yet
   * `emitNotification` unconditionally writes an in-app list row for **every**
   * category, and nobody updated these strings after Telegram was wired in.
   * A hand-written "channel" is a copy bound to go stale; the rule should
   * exist only once (IN_APP_ONLY in @hoko/schemas).
   */
  /**
   * Whether it needs system push permission to take effect (in-app-only
   * categories work even with permission off)
   */
  needsPush: boolean;
  defaultOn: boolean;
}

export const NOTIFICATION_SETTINGS: readonly NotificationChannelSetting[] = [
  {
    id: 'fill',
    label: t('notify-fill-reports'),
    needsPush: true,
    defaultOn: true,
  },
  {
    id: 'tpsl',
    label: t('notify-tp-sl-triggered'),
    needsPush: true,
    defaultOn: true,
  },
  {
    id: 'expiry',
    // This category now covers two things: option contract expiry alerts,
    // and cancellation when an order's lifetime set at placement runs out.
    // Both are "time's up" and share one toggle; the label must say both, or
    // users turning it off would unknowingly also turn off order-lifetime
    // cancellation notices
    label: t('notify-expiry-alerts-option-expiry-order-lifetime'),
    needsPush: true,
    defaultOn: true,
  },
  {
    id: 'liq',
    label: t('notify-liquidation-warnings-margin-buffer-over-50'),
    needsPush: true,
    defaultOn: true,
  },
  {
    // Sent when background sync / conditional order execution finds the key
    // rejected or the IP not allowlisted (#416). Bypasses do-not-disturb
    // when the account has platform-managed TP/SL — with a broken key the
    // SL won't trigger
    id: 'account',
    label: t('notify-account-problems-api-key-invalid-ip'),
    needsPush: true,
    defaultOn: true,
  },
  {
    // Chart price alerts fired on the server (#2025). The master switch;
    // each alert also picks its own channels in its dialog. Not exempt from
    // quiet hours (user decision 2026-12-08)
    id: 'price',
    label: t('notify-price-alerts'),
    needsPush: true,
    defaultOn: true,
  },
  // {
  //   id: 'copy',
  //   label: '跟单异常',
  //   needsPush: true,
  //   defaultOn: true,
  // },
  // {
  //   id: 'market',
  //   label: '行情/机会推荐',
  //   needsPush: false,
  //   defaultOn: false,
  // },
  // The DB's category enum has one more category not in this table: it
  // belongs to the hosted edition only (#900), and its toggle shouldn't
  // appear on the open-source settings page. To expose it in the hosted
  // edition, append the entry via the edition seam; don't add it back here.
];

// —— Preferences (persisted locally; a copy is synced to the server after
// subscribing) ——

interface NotificationPrefsState {
  categories: Record<NotificationCategory, boolean>;
  /**
   * Do-not-disturb master switch (fixed window 23:00–08:00; liquidation
   * alerts exempt)
   */
  quietHours: boolean;
  setCategory: (id: NotificationCategory, on: boolean) => void;
  setQuietHours: (on: boolean) => void;
}

const DEFAULT_CATEGORIES = Object.fromEntries(
  NOTIFICATION_SETTINGS.map((s) => [s.id, s.defaultOn]),
) as Record<NotificationCategory, boolean>;

export const useNotificationPrefs = create<NotificationPrefsState>()(
  persist(
    (set) => ({
      categories: DEFAULT_CATEGORIES,
      quietHours: true,
      setCategory: (id, on) =>
        set((s) => ({ categories: { ...s.categories, [id]: on } })),
      setQuietHours: (quietHours) => set({ quietHours }),
    }),
    {
      name: 'hoko-notifications',
      // When a category is added, existing users' localStorage lacks that
      // key, and undefined would be read as "off". Merging into defaults
      // makes new categories take their default.
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<NotificationPrefsState>;
        return {
          ...current,
          ...p,
          categories: { ...DEFAULT_CATEGORIES, ...(p.categories ?? {}) },
        };
      },
    },
  ),
);

// —— Capability detection ——

const VAPID_PUBLIC_KEY = (
  import.meta.env.VITE_VAPID_PUBLIC_KEY as string | undefined
)?.trim();

export interface NotificationSupport {
  /**
   * Can show system notifications (both Notification API and Service Worker
   * present)
   */
  notifications: boolean;
  /** Can receive server push (PushManager present) */
  push: boolean;
  /**
   * This build has a VAPID public key; without one, only locally originated
   * notifications
   */
  pushConfigured: boolean;
  /** Opened as a standalone window / home-screen app */
  standalone: boolean;
  /**
   * In iOS/iPadOS Safari tabs the notification API doesn't exist at all; the
   * app must first be "添加到主屏幕" (Added to Home Screen) (iOS 16.4+). This
   * is reported separately, or users would only see "不支持" (Unsupported)
   * without knowing there's a fix.
   */
  needsInstall: boolean;
}

function isIos(): boolean {
  // iPadOS 13+ UAs pose as Mac; the touch-point count fills the gap
  return (
    /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    // iOS Safari doesn't implement display-mode; use its own private flag
    (navigator as { standalone?: boolean }).standalone === true
  );
}

export function notificationSupport(): NotificationSupport {
  if (typeof window === 'undefined') {
    return {
      notifications: false,
      push: false,
      pushConfigured: false,
      standalone: false,
      needsInstall: false,
    };
  }
  const hasSw = 'serviceWorker' in navigator;
  const hasNotification = 'Notification' in window;
  const standalone = isStandalone();
  return {
    notifications: hasSw && hasNotification,
    // The platform gate: Electron's Chromium has PushManager but no push
    // service behind it (see webPush in src/platform/types.ts)
    push: hasSw && 'PushManager' in window && platformCapabilities().webPush,
    pushConfigured: Boolean(VAPID_PUBLIC_KEY),
    standalone,
    needsInstall: isIos() && !standalone && !hasNotification,
  };
}

/**
 * The one line under the permission card saying how notifications reach
 * this device. Pure so the desktop branch (#2336) is testable without
 * rendering the card.
 *
 * Desktop first: Electron has no Web Push (the seam's `webPush` is off, so
 * `push` is false), and the browser line "only while the page is open" is
 * both vaguer and wrong about the fix — the desktop app shows them itself
 * while its window is open, and Telegram covers it when closed.
 */
export function pushStatusRow(s: {
  liveNotifications: boolean;
  push: boolean;
  pushConfigured: boolean;
  subscribed: boolean;
}): { key: MessageKey; tone: 'muted' | 'warning' | 'up' } {
  if (s.liveNotifications) {
    return {
      key: 'misc-desktop-app-notifications-while-window-open',
      tone: 'muted',
    };
  }
  if (s.pushConfigured && s.push) {
    return s.subscribed
      ? {
          key: 'misc-subscribed-background-push-notifications-arrive-even',
          tone: 'up',
        }
      : {
          key: 'misc-not-subscribed-background-push-now-notifications',
          tone: 'muted',
        };
  }
  return {
    key: s.push
      ? 'misc-build-has-no-push-public-key-so'
      : 'misc-browser-does-not-support-web-push-so',
    tone: 'warning',
  };
}

// —— Permission ——

export type NotificationPermissionState =
  | NotificationPermission
  | 'unsupported';

function readPermission(): NotificationPermissionState {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  return Notification.permission;
}

/**
 * Permission state. Browsers don't dispatch a "permission changed" event
 * (the Permissions API's change works for notifications only on some
 * engines), and users may well switch to browser settings, change it and
 * come back, so it's re-read whenever the page becomes visible again.
 */
export function useNotificationPermission(): {
  permission: NotificationPermissionState;
  request: () => Promise<NotificationPermissionState>;
} {
  const permission = useSyncExternalStore(
    subscribeToPermissionChanges,
    readPermission,
    () => 'unsupported' as const,
  );
  const request = useCallback(async () => {
    if (!('Notification' in window)) return 'unsupported' as const;
    const next = await Notification.requestPermission();
    emitPermissionChange();
    return next;
  }, []);
  return { permission, request };
}

const permissionListeners = new Set<() => void>();

function emitPermissionChange(): void {
  for (const l of permissionListeners) l();
}

function subscribeToPermissionChanges(onChange: () => void): () => void {
  permissionListeners.add(onChange);
  const onVisible = () => {
    if (document.visibilityState === 'visible') onChange();
  };
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    permissionListeners.delete(onChange);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

// —— Locally originated notifications ——

/**
 * Why it didn't show. Deliberately this fine-grained: the test button and
 * callers need to explain truthfully, or users seeing "nothing happened"
 * just assume it's broken (especially easy to misjudge during
 * do-not-disturb hours).
 */
export type NotifyFailure =
  | 'unsupported'
  | 'denied'
  | 'category-off'
  | 'quiet-hours'
  | 'timeout'
  | 'failed';

/**
 * notify's result. Failure branches carry `detail` (the browser's original
 * exception text).
 *
 * Carrying the original text is half of #306: `catch { return 'failed' }`
 * used to swallow the exception entirely, leaving users and debuggers with
 * only "通知发送失败，请重试" (Notification failed, please retry). The two
 * most common exceptions here — "registered but no active worker" (`no
 * active registration`) and the OS turning off the browser's notifications
 * — need completely different handling, and without the original text
 * there's no telling them apart.
 */
export type NotifyOutcome =
  | { shown: true }
  | { shown: false; reason: NotifyFailure; detail?: string };

/**
 * The deadlines for dealing with the Service Worker / push service.
 *
 * Each of these awaits has a "neither resolve nor reject" mode (see
 * lib/deadline.ts and the comments at each call site), and each sits behind
 * a spinning button. No deadline = the button spins forever without a word,
 * which is exactly what users saw in #306.
 */
const SW_READY_TIMEOUT_MS = 8_000;
const PUSH_SUBSCRIBE_TIMEOUT_MS = 15_000;
const PUSH_UNSUBSCRIBE_TIMEOUT_MS = 15_000;
const SHOW_NOTIFICATION_TIMEOUT_MS = 5_000;

/**
 * Shows a locally generated notification (not via the server).
 *
 * For cases where "the page itself already knows what happened": the app
 * runs in a background tab and a request just came back saying something
 * filled. Notifications that must arrive across devices or after the page
 * is closed can only use Web Push; see subscribeToPush.
 */
export async function notify(
  payload: NotificationPayload,
  options: { ignorePreferences?: boolean } = {},
): Promise<NotifyOutcome> {
  const support = notificationSupport();
  if (!support.notifications) return { shown: false, reason: 'unsupported' };
  if (Notification.permission !== 'granted') {
    return { shown: false, reason: 'denied' };
  }

  if (!options.ignorePreferences) {
    const prefs = useNotificationPrefs.getState();
    if (payload.category && prefs.categories[payload.category] === false) {
      return { shown: false, reason: 'category-off' };
    }
    if (
      prefs.quietHours &&
      isSuppressedAt(payload.category, Date.now(), quietOffsetNow())
    ) {
      return { shown: false, reason: 'quiet-hours' };
    }
  }

  // Desktop app (#2336): the page's own notification, not the Service
  // Worker's — its click handling (focus, navigate) only works from the
  // page there; reasons in desktop-notifications.ts
  if (platformCapabilities().liveNotifications) {
    try {
      showPageNotification(payload);
      return { shown: true };
    } catch (e) {
      console.error('[notify] 通知未能弹出:', e);
      return { shown: false, reason: 'failed', detail: errDetail(e) };
    }
  }

  const opts: NotificationOptions = {
    body: payload.body ?? '',
    tag: payload.tag ?? payload.category ?? 'hoko',
    icon: '/pwa-192.png',
    badge: '/pwa-192.png',
    data: { url: payload.url ?? '/notifications' },
  };

  try {
    const registration = await navigator.serviceWorker.getRegistration();
    if (registration) {
      const done = await withTimeout(
        registration.showNotification(payload.title, opts),
        SHOW_NOTIFICATION_TIMEOUT_MS,
      );
      if (done === TIMED_OUT) {
        console.error('[notify] showNotification 超时:', {
          active: registration.active?.state ?? null,
        });
        return { shown: false, reason: 'timeout' };
      }
      return { shown: true };
    }
    // The only case without a SW is desktop dev (vite dev doesn't register a
    // SW by default, see vite.config.ts). Android Chrome never gets here and
    // shouldn't: the constructor always throws there.
    new Notification(payload.title, opts);
    return { shown: true };
  } catch (e) {
    // The original text goes both to the user and into reporting (console is
    // hooked by telemetry): it's the only clue when debugging
    console.error('[notify] 通知未能弹出:', e);
    return { shown: false, reason: 'failed', detail: errDetail(e) };
  }
}

// —— Web Push subscription ——

/**
 * Server-side subscription ledger. 404s while the api hasn't implemented the
 * route; see the handling in postSubscription
 */
const SUBSCRIPTIONS_PATH = apiUrl('/notifications/subscriptions');

/**
 * The VAPID public key is base64url, while applicationServerKey wants bytes.
 *
 * The return type is pinned to `Uint8Array<ArrayBuffer>`, with the
 * ArrayBuffer created explicitly first: since TS 5.7 Uint8Array carries a
 * generic parameter for its buffer, and `Uint8Array.from(...)` infers
 * `Uint8Array<ArrayBufferLike>` (possibly a SharedArrayBuffer), which
 * doesn't fit BufferSource.
 */
function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padded = base64.padEnd(
    base64.length + ((4 - (base64.length % 4)) % 4),
    '=',
  );
  const raw = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/**
 * Deadline for ledger requests. fetch's own timeout is measured in minutes
 * (about 300s in Chrome), which for a spinning button is forever — all
 * three (subscribe / unsubscribe / preferences) sit behind buttons the user
 * clicks. AbortSignal.timeout rather than a race: it actually aborts the
 * request instead of leaving one still in flight.
 */
const LEDGER_FETCH_TIMEOUT_MS = 10_000;

async function authorizedFetch(
  path: string,
  init: RequestInit,
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json');
  if (AUTH_ENABLED) {
    // Fetching the token can hang too (Privy goes over the network), and it's
    // on the button's wait path as well
    const token = await withTimeout(
      getAccessToken().catch(() => null),
      LEDGER_FETCH_TIMEOUT_MS,
    );
    if (typeof token === 'string')
      headers.set('Authorization', `Bearer ${token}`);
  }
  return fetch(path, {
    ...init,
    headers,
    signal: AbortSignal.timeout(LEDGER_FETCH_TIMEOUT_MS),
  });
}

/**
 * The subscription result singles out "the server doesn't have this route
 * yet".
 *
 * Status quo: the api's /notifications/subscriptions isn't implemented yet
 * (no such branch under apps/api/src/routes). The browser-side
 * subscription itself succeeds — the endpoint is registered with the push
 * service, but nobody knows where to push. Telling the user "开启失败"
 * (Failed to enable) would be wrong, and so would "已开启" (Enabled), so it
 * gets its own state: ready on this device, waiting for the server to
 * connect.
 */
export type PushSyncState = 'synced' | 'server-missing' | 'error';

async function postSubscription(
  subscription: PushSubscription,
): Promise<PushSyncState> {
  try {
    const res = await authorizedFetch(SUBSCRIPTIONS_PATH, {
      method: 'POST',
      body: JSON.stringify({
        subscription: subscription.toJSON(),
        preferences: preferencesPayload(),
      }),
    });
    if (res.ok) return 'synced';
    // 404/405/501 = the backend hasn't wired this route yet; only the rest
    // are real errors
    return res.status === 404 || res.status === 405 || res.status === 501
      ? 'server-missing'
      : 'error';
  } catch {
    return 'error';
  }
}

/**
 * Quiet hours are judged in the **display time zone** (#1876): the clock the
 * user picked for the whole app, browser by default. `getTimezoneOffset()`
 * convention (UTC+8 = -480), what the shared quiet-hours functions take
 */
function quietOffsetNow(now: number = Date.now()): number {
  return -zoneOffsetMin(now);
}

/** Whether quiet hours are on right now, in the display time zone */
export function isQuietHourNow(now: number = Date.now()): boolean {
  return isQuietHourAt(now, quietOffsetNow(now));
}

/**
 * This device's preferences, in the shape the server stores per delivery
 * endpoint. Also what the desktop app judges server notifications by
 * (#2336, desktop-notifications.ts): the same object a browser's Web Push
 * subscription carries to the server
 */
export function preferencesPayload(): {
  categories: Record<NotificationCategory, boolean>;
  quietHours: boolean;
  tzOffsetMinutes: number;
  timeZone: string;
} {
  const { categories, quietHours } = useNotificationPrefs.getState();
  return {
    categories,
    quietHours,
    // Do-not-disturb follows **the user's schedule** and must be judged in
    // the user's time zone. With the server on UTC and the user on UTC+8,
    // judging by server time turns "don't disturb at midnight" into "don't
    // disturb in the afternoon" — wrong both ways.
    // The users table has no time zone column, so it's reported with the
    // preferences. Since #1876 that's the display time zone: by name (the
    // server works out the offset at send time, so DST / trips don't drift)
    // plus the offset now, for servers that predate the name
    timeZone: displayTimeZone(),
    tzOffsetMinutes: quietOffsetNow(),
  };
}

/**
 * The three outcomes of `readyRegistration`. `none` and `stalled` must stay
 * separate: the former is "this environment has no SW at all" (dev, in-app
 * browsers), the latter "installed but never came alive" — only the latter
 * is helped by reloading, and lumping both into "不支持" (Unsupported) would
 * hide the only way out.
 */
type ReadyRegistration =
  | { kind: 'ready'; registration: ServiceWorkerRegistration }
  | { kind: 'none' }
  | { kind: 'stalled' };

async function readyRegistration(): Promise<ReadyRegistration> {
  if (!('serviceWorker' in navigator)) return { kind: 'none' };
  // navigator.serviceWorker.ready hangs forever when no SW was ever
  // registered (as in dev), so ask getRegistration first and say none if
  // there isn't one, rather than leaving the caller hanging
  const existing = await navigator.serviceWorker.getRegistration();
  if (!existing) return { kind: 'none' };
  // Registered ≠ worker alive. When installation fails halfway or the active
  // worker is deemed redundant, `ready` likewise neither resolves nor
  // rejects — the getRegistration guard above can't catch this case (#306:
  // the button spins until the end of time without a word). If it doesn't
  // arrive in time, treat it as "not activated".
  const ready = await withTimeout(
    navigator.serviceWorker.ready,
    SW_READY_TIMEOUT_MS,
  );
  if (ready === TIMED_OUT) {
    console.error('[push] serviceWorker.ready 超时，worker 可能没激活:', {
      active: existing.active?.state ?? null,
      installing: existing.installing?.state ?? null,
      waiting: existing.waiting?.state ?? null,
    });
    return { kind: 'stalled' };
  }
  return { kind: 'ready', registration: ready };
}

export async function currentPushSubscription(): Promise<PushSubscription | null> {
  const outcome = await readyRegistration();
  if (outcome.kind !== 'ready') return null;
  return outcome.registration.pushManager.getSubscription();
}

/**
 * Whether the existing subscription uses the current public key (old
 * browsers without options pass as "yes")
 */
function usesServerKey(
  subscription: PushSubscription,
  key: Uint8Array<ArrayBuffer>,
): boolean {
  const applied = subscription.options?.applicationServerKey;
  if (!applied) return true;
  const bytes = new Uint8Array(applied);
  return bytes.length === key.length && bytes.every((b, i) => b === key[i]);
}

export type PushFailure =
  | 'unsupported'
  | 'not-configured'
  | 'denied'
  | 'sw-stalled'
  | 'timeout'
  | 'failed';

/**
 * Enable server push: request permission (if not granted) → browser
 * subscription → report to the server
 */
export async function subscribeToPush(): Promise<
  | { ok: true; sync: PushSyncState }
  | { ok: false; reason: PushFailure; detail?: string }
> {
  const support = notificationSupport();
  if (!support.push) return { ok: false, reason: 'unsupported' };
  if (!VAPID_PUBLIC_KEY) return { ok: false, reason: 'not-configured' };

  if (Notification.permission !== 'granted') {
    const granted = await Notification.requestPermission();
    emitPermissionChange();
    if (granted !== 'granted') return { ok: false, reason: 'denied' };
  }

  const outcome = await readyRegistration();
  if (outcome.kind === 'none') return { ok: false, reason: 'unsupported' };
  if (outcome.kind === 'stalled') return { ok: false, reason: 'sw-stalled' };
  const registration = outcome.registration;

  const key = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
  try {
    const existing = await registration.pushManager.getSubscription();
    // Check the public key before reusing an old subscription: after a VAPID
    // key pair rotation the old endpoint still "exists" at the push service,
    // but pushes signed with the new private key are rejected with 403.
    // Without the check the UI shows "已订阅" (Subscribed) while nothing
    // arrives, and no amount of clicking recovers it.
    if (existing && !usesServerKey(existing, key)) {
      await existing.unsubscribe().catch(() => undefined);
    }
    // Claim the existing one first: the last attempt may have returned on
    // timeout, with the subscription only really created afterwards
    // (withTimeout races without aborting). Without claiming, this would
    // subscribe again, leaving an orphan endpoint the server doesn't know.
    const current = await registration.pushManager.getSubscription();
    if (current) return { ok: true, sync: await postSubscription(current) };
    // subscribe() registers an endpoint with the push service on the spot
    // (Chrome uses fcm.googleapis.com / mtalk.google.com:5228). When that
    // network is blocked it neither throws nor returns, just hangs, and the
    // panel's busy state never clears (the other half of #306). With a
    // deadline, users at least know to check the network rather than
    // thinking the button is broken.
    const subscription = await withTimeout(
      registration.pushManager.subscribe({
        // Required and must be true: Chrome doesn't accept silent pushes
        userVisibleOnly: true,
        applicationServerKey: key,
      }),
      PUSH_SUBSCRIBE_TIMEOUT_MS,
    );
    if (subscription === TIMED_OUT) {
      console.error('[push] pushManager.subscribe 超时，多半是连不上推送服务');
      return { ok: false, reason: 'timeout' };
    }
    return { ok: true, sync: await postSubscription(subscription) };
  } catch (e) {
    console.error('[push] 订阅失败:', e);
    return { ok: false, reason: 'failed', detail: errDetail(e) };
  }
}

/**
 * Disable server push: unsubscribe the browser endpoint + tell the server to
 * delete the ledger entry (the order can't be reversed; see comments)
 */
export async function unsubscribeFromPush(): Promise<boolean> {
  const subscription = await currentPushSubscription();
  if (!subscription) return true;
  // Tell the server before unsubscribing: the other way round, if
  // unsubscribing succeeds but reporting fails, the server keeps pushing to
  // a dead endpoint until the push service returns 410 and it's passively
  // cleaned up
  await authorizedFetch(SUBSCRIPTIONS_PATH, {
    method: 'DELETE',
    body: JSON.stringify({ endpoint: subscription.endpoint }),
  }).catch(() => undefined);
  // Unsubscribing also goes to the push service to destroy the endpoint and
  // can hang just like subscribe() — leaving the off button's busy state
  // stuck too. A timeout reports "not turned off": the UI says "关闭失败，请重试"
  // (Failed to turn off, please retry), and clicking again reclaims that
  // subscription (if it really was destroyed, getSubscription returns null
  // = off).
  const done = await withTimeout(
    subscription.unsubscribe().catch(() => false),
    PUSH_UNSUBSCRIBE_TIMEOUT_MS,
  );
  if (done === TIMED_OUT) {
    console.error('[push] pushManager.unsubscribe 超时，多半是连不上推送服务');
    return false;
  }
  return done;
}

/**
 * Before logout, detach this device's push endpoint from **the current
 * user** (server ledger), keeping the browser-side subscription.
 *
 * Otherwise the endpoint stays with the previous user: on a shared/borrowed
 * device, their fills, SLs and liquidation alerts (with contract, quantity,
 * masked account) keep popping up on this device's lock screen until
 * someone logs in and re-reports, changing ownership. The browser
 * subscription isn't removed: the next user to log in claims the same
 * endpoint during mount sync (upsert reassigns by endpoint), saving a
 * re-authorization.
 *
 * Must be called **before** logout (it needs the current token), and is
 * time-boxed: failing to detach must not block logout.
 */
export async function releasePushOnLogout(): Promise<void> {
  const webPush = (async () => {
    const subscription = await currentPushSubscription();
    if (!subscription) return;
    await authorizedFetch(SUBSCRIPTIONS_PATH, {
      method: 'DELETE',
      body: JSON.stringify({ endpoint: subscription.endpoint }),
    });
  })().catch(() => undefined);
  // The iOS app's APNs token (#2343), same reason; a no-op elsewhere
  const release = Promise.all([webPush, releaseNativePush()]);
  await withTimeout(release, 3_000);
}

/**
 * Dedicated endpoint for preference sync (independent of whether there's a
 * browser subscription)
 */
const PREFERENCES_PATH = apiUrl('/notifications/preferences');

/**
 * Syncs the latest preferences to the server after a change.
 *
 * Why preferences go to the server: push filtering can only happen on the
 * server. Chrome requires userVisibleOnly subscriptions to show on receipt,
 * and silently dropping in the SW by toggle gets flagged as abuse (see the
 * push handling in sw.ts).
 *
 * **Both are sent**, because the two delivery channels each keep a
 * preference snapshot:
 * - `/subscriptions` also refreshes the snapshot for **this device's** push
 *   endpoint (meaningful only when subscribed);
 * - `/preferences` refreshes **all** of the user's delivery endpoints,
 *   including Telegram — a user may well bind only Telegram and never
 *   enable browser push, in which case there's no subscription row at all,
 *   and sending only the former would leave the toggles with no effect on
 *   Telegram (disabled categories still sent, and users would think the
 *   toggle is broken).
 */
export async function syncPreferences(): Promise<void> {
  const subscription = await currentPushSubscription();
  await Promise.all([
    subscription ? postSubscription(subscription) : Promise.resolve(),
    authorizedFetch(PREFERENCES_PATH, {
      method: 'POST',
      body: JSON.stringify(preferencesPayload()),
      // Preference sync failures needn't bother the user: the next toggle
      // change sends again, and filtering of locally originated
      // notifications happens locally anyway
    }).catch(() => undefined),
  ]);
}

/**
 * On entry, refill local preferences from the **server's** copy first
 * (#428).
 *
 * Preferences used to live only in local localStorage, while mount sync
 * writes the local copy to **all** of the user's delivery endpoints (every
 * device's push endpoint + Telegram). So turning off "成交回报" (Fill
 * reports) on a phone and logging in on a new computer — the new computer
 * defaults to all on, and mounting flips the phone's and Telegram's toggles
 * back to all on; switching accounts in the same browser would even write
 * the previous person's toggles to the next. With the server as the source
 * of truth, the local copy is used as the initial value only if the server
 * never had one.
 *
 * If unavailable (offline / an older server without GET), keep the local
 * copy: back to the previous behavior, no worse.
 */
async function hydratePreferencesFromServer(): Promise<void> {
  try {
    const res = await authorizedFetch(PREFERENCES_PATH, { method: 'GET' });
    if (!res.ok) return;
    const body = (await res.json()) as {
      preferences?: {
        categories?: Partial<Record<NotificationCategory, boolean>>;
        quietHours?: boolean;
      } | null;
    };
    const server = body.preferences;
    if (!server) return;
    useNotificationPrefs.setState({
      categories: { ...DEFAULT_CATEGORIES, ...(server.categories ?? {}) },
      quietHours: server.quietHours ?? true,
    });
  } catch {
    // See the function comment: keep the local copy
  }
}

/**
 * Whether preferences were already synced once this session. Mount sync
 * happens in several places (once at the App root, once in each of the
 * settings panel's two hosts); deduping to once is enough — the POST is
 * idempotent, but there's no need to send it three times.
 */
let syncedThisSession = false;

/**
 * Preference sync: **sent once on mount**, then on every change.
 *
 * The on-mount send was added later and is crucial: preferences carry
 * `tzOffsetMinutes`, and do-not-disturb can only be judged in the user's
 * time zone. Syncing used to happen only on "toggle change", so **users who
 * never touched a toggle** had empty preferences `{}` on the server —
 * do-not-disturb lost its time zone basis (it now fails open without
 * muting, see `shouldDeliver`; before that it was worse, defaulting to UTC,
 * exactly backwards for UTC+8 users).
 *
 * Users who bind only Telegram without browser push are especially likely
 * to hit this path: they have no push subscription at all, so a new
 * Telegram binding had no preferences to inherit.
 */
/** Last display zone a change re-sync went out for (see below) */
let reportedZone: string | undefined;

/**
 * The mount refill from the server has finished (and the sync after it has
 * gone out). Until then nothing else may post preferences: a post carries
 * this device's **local** toggles and is fanned out to every delivery
 * endpoint, so one landing before the refill puts back exactly what #428
 * fixed — another device's toggle change overwritten by this one's stale
 * copy (review of release #1884: the display time zone re-sync below fired
 * on every load, before the refill, for anyone with a non-browser zone)
 */
let hydrated = false;
let markHydrated: () => void = () => {};
let hydratedOnce = newHydratedOnce();

function newHydratedOnce(): Promise<void> {
  return new Promise<void>((resolve) => {
    markHydrated = resolve;
  });
}

/**
 * Resolves once the mount refill above is done, false if it hasn't
 * finished within `timeoutMs`. For anything that fans this device's
 * preferences out to every endpoint — the iOS app's token registration
 * (#2343) carries them — and so must not go before the refill (the #428
 * overwrite). On false the caller sends without preferences.
 */
export async function whenPreferencesHydrated(
  timeoutMs = 10_000,
): Promise<boolean> {
  if (hydrated) return true;
  return (await withTimeout(hydratedOnce, timeoutMs)) !== TIMED_OUT;
}

/**
 * For tests: forget the once-per-page latches above. `bun test` runs every
 * file in one process with one module registry, so any earlier file that
 * renders a host of this hook (the settings panel, the app shell) has
 * already spent the mount refill — a later file that walks the refill
 * sequence then sees no GET at all (#2383: paper-switch-entries rendering
 * NotificationSettingsPanel turned notifications-zone-sync red in full runs
 * only).
 */
export function resetNotificationSyncForTest(): void {
  syncedThisSession = false;
  hydrated = false;
  // A fresh promise too: once resolved, the old one makes
  // whenPreferencesHydrated answer at once even with the flag cleared — the
  // native push runtime then registers on mount instead of waiting
  // (native-push.test.tsx counted two registrations in full runs only)
  hydratedOnce = newHydratedOnce();
  reportedZone = undefined;
}

export function useSyncNotificationPreferences(): void {
  useEffect(() => {
    if (!syncedThisSession) {
      syncedThisSession = true;
      // Refill first, then report: what's reported is thus "the server's
      // toggles + this device's time zone", never overwriting other devices
      // with local toggles (the subscribe callback triggered by the refill
      // sends once more, merged; idempotent)
      void hydratePreferencesFromServer().then(() => {
        hydrated = true;
        markHydrated();
        return syncPreferences();
      });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsub = useNotificationPrefs.subscribe(() => {
      // Clicking several toggles in a row fires multiple times; coalesce and
      // send once at the end
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void syncPreferences(), 800);
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsub();
    };
  }, []);
  // The display time zone changed (status bar clock / settings, #1876):
  // report it so the server's quiet hours move with it. `reportedZone` is
  // module-level because this hook is mounted twice (layout + the settings
  // panel) — one change, one request. The first value seen is only
  // recorded: the mount sync above already carries it.
  //
  // Before the refill is done a change is only recorded, never sent: the
  // sync after the refill reads the zone live (preferencesPayload), so it
  // already carries whatever arrived meanwhile — typically the account's
  // zone applied from cache / server right after the first render, which
  // used to cost an extra request and race the refill on every load
  const zone = useDisplayTimeZoneChoice();
  useEffect(() => {
    if (reportedZone === undefined || !hydrated) {
      reportedZone = zone;
      return;
    }
    if (zone === reportedZone) return;
    reportedZone = zone;
    void syncPreferences();
  }, [zone]);
}
