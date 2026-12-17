import {
  accountEvent,
  type NotificationDeliveredEvent,
  type NotificationPreferences,
} from '@hoko/schemas';
import { focusAppWindow } from '../platform';
import {
  type NotificationPayload,
  safeNotificationUrl,
  shouldDeliver,
  systemNotificationOptions,
} from './notification-payload';

/**
 * The desktop app's notifications (#2336): Electron has no browser push
 * service, so Web Push never reaches it. While the app runs, the server's
 * `notification` events on `acct:me:events` (published by `deliverToUser`
 * next to the Web Push fan-out, carrying **the same payload**) are shown by
 * the page as system notifications. Closed, it gets nothing — Telegram is
 * the fallback, and the settings page says so.
 *
 * Gated by the platform seam (`liveNotifications`, Electron only), so a
 * browser tab — which has Web Push / the Service Worker for this — never
 * shows the event a second time.
 *
 * Why the page and not the Service Worker (`registration.showNotification`,
 * what browsers use): the SW's `notificationclick` focuses with
 * `client.focus()` (doesn't un-minimize an Electron window) and navigates
 * with `client.navigate()` (a full reload) or `clients.openWindow()` — which
 * the shell's window-open handler sends to the **system browser**. A page
 * notification's click stays in this window: the main process brings it
 * forward (`focusAppWindow`) and the router changes page in place. The
 * page's `Notification` constructor is what Electron documents as mapping
 * to OS notifications.
 *
 * The pure parts (parse / decide / dedupe / target path) are exported for
 * the tests; the runtime is `components/desktop-notification-runtime.tsx`.
 */

/** A pushed frame → the delivered notification it carries, or undefined */
export function deliveredNotificationOf(
  data: unknown,
): NotificationDeliveredEvent | undefined {
  const parsed = accountEvent.safeParse(data);
  if (!parsed.success || parsed.data.type !== 'notification') return undefined;
  return parsed.data;
}

/**
 * Whether to show it, by **this app's** preferences — the very decision
 * `deliverToUser` makes for a Web Push endpoint (`allow` in emit.ts), with
 * the event's own switches: a test ignores preferences, an urgent event
 * bypasses quiet hours, an event without a category isn't filtered.
 *
 * Judged here rather than on the server because the desktop app has no
 * preference row there (Web Push keeps one per subscription); `prefs` is
 * the same object this device syncs to the server (`preferencesPayload`),
 * so category switches, quiet hours and the display time zone agree with
 * what a browser on this account would get.
 */
export function shouldShowDelivered(
  event: NotificationDeliveredEvent,
  prefs: NotificationPreferences,
  nowMs: number,
): boolean {
  if (event.ignorePreferences) return true;
  const { category } = event.payload;
  if (!category) return true;
  return shouldDeliver(category, prefs, nowMs, {
    bypassQuietHours: event.bypassQuietHours,
  });
}

/**
 * Ids already handled, newest last, bounded. One event must never pop up
 * twice in this app (a resubscribe, a second listener after a remount);
 * the server already publishes once per in-app row.
 */
export class RecentIds {
  private readonly ids = new Set<string>();

  constructor(private readonly max = 200) {}

  /** true the first time an id is seen, false after */
  claim(id: string): boolean {
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    if (this.ids.size > this.max) {
      const oldest = this.ids.values().next().value;
      if (oldest !== undefined) this.ids.delete(oldest);
    }
    return true;
  }
}

/**
 * Where a click goes, as an in-app path for the router: the same
 * `safeNotificationUrl` the Service Worker uses (same-origin relative only,
 * the notification center otherwise)
 */
export function notificationTargetPath(
  url: string | undefined,
  origin: string,
): string {
  const target = new URL(safeNotificationUrl(url, origin));
  return `${target.pathname}${target.search}${target.hash}`;
}

/** Changes page in place; set by the runtime (it holds the router) */
let routerNavigate: ((path: string) => void) | undefined;

export function setNotificationNavigator(
  next: ((path: string) => void) | undefined,
): void {
  routerNavigate = next;
}

type NotificationCtor = new (
  title: string,
  options?: NotificationOptions,
) => Notification;

/**
 * Shows one notification from the page; a click brings the window forward
 * and opens its page. Throws what the constructor throws (callers report
 * it). Options are the Service Worker's (`systemNotificationOptions`), so
 * the desktop and a browser show the same thing.
 */
export function showPageNotification(
  payload: NotificationPayload,
  Ctor: NotificationCtor = Notification,
): Notification {
  const options: NotificationOptions = systemNotificationOptions(
    payload,
    Date.now(),
  );
  const shown = new Ctor(payload.title, options);
  shown.onclick = (e) => {
    e.preventDefault();
    shown.close();
    focusAppWindow();
    const path = notificationTargetPath(payload.url, window.location.origin);
    if (routerNavigate) routerNavigate(path);
    else window.location.assign(path);
  };
  return shown;
}

export type DeliveredOutcome =
  | 'shown'
  /** Not a delivered-notification frame */
  | 'ignored'
  | 'duplicate'
  /** Category switched off / quiet hours, by the local preferences */
  | 'filtered'
  | 'no-permission'
  | 'failed';

/**
 * One pushed frame, end to end. Claims the id **before** filtering: a
 * repeat of a filtered event stays filtered without being judged again
 * (and can't slip through if quiet hours end in between).
 */
export function handleDeliveredFrame(
  data: unknown,
  deps: {
    seen: RecentIds;
    prefs: () => NotificationPreferences;
    permission: () => NotificationPermission | 'unsupported';
    show: (payload: NotificationPayload) => void;
    now?: () => number;
  },
): DeliveredOutcome {
  const event = deliveredNotificationOf(data);
  if (!event) return 'ignored';
  if (!deps.seen.claim(event.id)) return 'duplicate';
  if (!shouldShowDelivered(event, deps.prefs(), (deps.now ?? Date.now)())) {
    return 'filtered';
  }
  if (deps.permission() !== 'granted') return 'no-permission';
  try {
    deps.show(event.payload);
    return 'shown';
  } catch (e) {
    console.error('[desktop-notify] 系统通知未能弹出:', e);
    return 'failed';
  }
}
