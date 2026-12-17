/// <reference lib="webworker" />

/**
 * Hoko Terminal's Service Worker (vite-plugin-pwa's injectManifest strategy,
 * bundled by vite into dist/sw.js).
 *
 * Three jobs:
 * 1. Precache the app shell + SPA navigation fallback (opens offline / on
 *    weak networks);
 * 2. Receive Web Push and handle click navigation;
 * 3. When the browser rotates the push subscription, resubscribe
 *    automatically and report back to the server.
 *
 * This runs in the worker global scope, with no window / document /
 * localStorage. Talking to pages is only possible via postMessage and the
 * clients API.
 */

import { clientsClaim } from 'workbox-core';
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import {
  type NotificationPayload,
  parseNotificationPayload,
  safeNotificationUrl,
  systemNotificationOptions,
} from './lib/notification-payload';

declare const self: ServiceWorkerGlobalScope & {
  /** Precache manifest injected by vite-plugin-pwa at build time */
  __WB_MANIFEST: Array<{ url: string; revision: string | null }>;
};

// —— 1. Precache and navigation fallback ——

precacheAndRoute(self.__WB_MANIFEST);
// After a version change, clear caches left by the previous workbox version;
// otherwise they keep piling up on users' devices
cleanupOutdatedCaches();

registerRoute(
  new NavigationRoute(createHandlerBoundToURL('index.html'), {
    // /api/* is reverse-proxied to the backend and must never be swallowed by
    // the index.html fallback: when an API path is opened directly in the
    // address bar, or a third-party redirect comes back with an /api prefix,
    // returning a blob of HTML makes whoever is debugging think the backend
    // is down (this repo has the check "plain-text 404 = frontend / backend
    // deployment mismatch", and an extra HTML fallback here would wreck that
    // check too).
    // `/api-paper/*` is the same thing for a live-host page switched to
    // paper (#2349)
    denylist: [/^\/api(\/|$)/, /^\/api-paper(\/|$)/],
  }),
);

/**
 * A ready new version doesn't take over automatically: registerType is
 * prompt, and only when the user clicks "立即更新" (Update now) does the
 * page send this message, triggering skipWaiting + reload. See
 * components/pwa-prompts.tsx.
 */
self.addEventListener('message', (event: ExtendableMessageEvent) => {
  const data = event.data as { type?: string } | undefined;
  if (data?.type === 'SKIP_WAITING') void self.skipWaiting();
});

// Take over open pages immediately after activation. No conflict with
// skipWaiting above: without skipWaiting the new SW never activates at all;
// once the user clicks update, the takeover should be complete, otherwise
// there's a half-baked state of "the page reloaded but the old SW still
// serves old assets".
clientsClaim();

// —— 2. Web Push ——

/**
 * Language for the fallback copy.
 *
 * On the normal path the push body is already rendered by the server in the
 * account's language (packages/notifications), so the SW needn't know the
 * language; only when **body parsing fails** does the fallback below kick
 * in, and that sentence must follow the user's language. The worker has no
 * localStorage, and when a push arrives the page is usually closed too (no
 * client to ask), so the page writes a mirror into the Cache on each visit
 * and this reads it. See mirrorLangToServiceWorker in lib/pwa.ts.
 *
 * If unreadable, fall back to Chinese — the same rule as the server's
 * DEFAULT_NOTIFY_LANG, kept consistent.
 */
const LANG_CACHE = 'hoko-meta';
const LANG_CACHE_KEY = '/__hoko_lang';

async function readLang(): Promise<'zh' | 'en'> {
  try {
    const hit = await (await caches.open(LANG_CACHE)).match(LANG_CACHE_KEY);
    return (await hit?.text()) === 'en' ? 'en' : 'zh';
  } catch {
    return 'zh';
  }
}

/**
 * Fallback copy when the push body fails to parse (Chrome requires showing a
 * notification for every push received, see below)
 */
const FALLBACK_BODY = {
  zh: '有一条新通知，点击查看',
  en: 'You have a new notification — tap to view',
} as const;

function fallback(lang: 'zh' | 'en'): NotificationPayload {
  return {
    title: 'Hoko Terminal',
    body: FALLBACK_BODY[lang],
    url: '/notifications',
  };
}

/**
 * Reads the push body synchronously. **Must be called in the synchronous
 * phase of the event callback**: after any await the event has settled and
 * `event.data` is no longer guaranteed readable. So this only does "return
 * the payload if it parses, otherwise carry out the plain text"; the
 * language-dependent fallback is filled in asynchronously outside.
 */
function readPushData(
  event: PushEvent,
): { payload: NotificationPayload } | { text: string } {
  if (!event.data) return { text: '' };
  try {
    const parsed = parseNotificationPayload(event.data.json());
    if (parsed) return { payload: parsed };
  } catch {
    // Non-JSON push body (some gateways send plain text): falls through to
    // use the whole thing as the body below
  }
  try {
    return { text: event.data.text().trim() };
  } catch {
    return { text: '' };
  }
}

self.addEventListener('push', (event: PushEvent) => {
  // Read the push body synchronously first (see readPushData), then fill in
  // language and display asynchronously
  const raw = readPushData(event);
  // waitUntil is required: once the push callback returns the worker may be
  // reclaimed, and if showNotification hasn't landed by then it looks like
  // "the server sent it but the device stayed silent"
  event.waitUntil(showPush(raw));
});

async function showPush(
  raw: { payload: NotificationPayload } | { text: string },
): Promise<void> {
  // A successfully parsed push body is already rendered by the server in the
  // account's language; no need to read the language mirror
  const payload =
    'payload' in raw
      ? raw.payload
      : await readLang().then((lang) => {
          const fb = fallback(lang);
          return raw.text ? { ...fb, body: raw.text } : fb;
        });
  // Shared with the desktop app's page (#2336); the reasons for tag /
  // renotify / timestamp are on systemNotificationOptions
  const options: NotificationOptions = systemNotificationOptions(
    payload,
    Date.now(),
  );
  // No do-not-disturb or category toggle filtering here: Chrome's
  // userVisibleOnly subscription requires showing a notification for every
  // push received; silently swallowing one gets replaced by the system with
  // "此站点已在后台更新" (This site has been updated in the background), and
  // doing it repeatedly gets the push permission revoked. Filtering is
  // always done server-side by user preferences (preferences are reported
  // with the subscription, see syncPreferences in lib/notifications.ts).
  await self.registration.showNotification(payload.title, options);
}

self.addEventListener('notificationclick', (event: NotificationEvent) => {
  event.notification.close();
  // Same-origin check lives in safeNotificationUrl (locked by
  // tests/web-notification-rules.test.ts)
  const target = safeNotificationUrl(
    (event.notification.data as { url?: unknown } | null)?.url,
    self.location.origin,
  );
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({
        type: 'window',
        // Without this param only pages "already controlled by this SW" are
        // visible; on the first install round that's misread as no windows,
        // so every notification click opens a new tab
        includeUncontrolled: true,
      });
      for (const client of windows) {
        if (new URL(client.url).origin !== self.location.origin) continue;
        await client.focus();
        if (!('navigate' in client)) return;
        // navigate() rejects with TypeError for windows **not controlled by
        // this SW** (a hard refresh bypassed the SW) — and includeUncontrolled
        // above picks out exactly such windows. Swallowing it would make a
        // notification click focus without navigating, so on failure fall
        // back to opening a new window
        const navigated = await client.navigate(target).catch(() => null);
        if (!navigated) await self.clients.openWindow(target);
        return;
      }
      await self.clients.openWindow(target);
    })(),
  );
});

// —— 3. Subscription rotation ——

const VAPID_PUBLIC_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY as
  | string
  | undefined;

/**
 * Duplicated with the same-named function in lib/notifications.ts: the
 * worker side can't import DOM modules
 */
/**
 * The VAPID public key is base64url; applicationServerKey wants bytes.
 *
 * The return type is pinned to `Uint8Array<ArrayBuffer>` with an
 * ArrayBuffer explicitly created first: since TS 5.7 Uint8Array carries the
 * buffer as a generic parameter, and `Uint8Array.from(...)` infers
 * `Uint8Array<ArrayBufferLike>` (possibly a SharedArrayBuffer), which doesn't
 * fit BufferSource.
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
 * The browser rotates the subscription when the push service endpoint
 * becomes invalid (device clock changed, data cleared, vendor-side expiry).
 * Without handling this event, that device silently drops off — the toggle
 * in the UI still says "已开启" (On), but no push ever arrives again. This
 * resubscribes and tells the server the new endpoint.
 */
self.addEventListener('pushsubscriptionchange', (event) => {
  if (!VAPID_PUBLIC_KEY) return;
  const e = event as ExtendableEvent & {
    oldSubscription?: PushSubscription | null;
  };
  e.waitUntil(
    (async () => {
      const next = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
      });
      await fetch('/api/notifications/subscriptions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          subscription: next.toJSON(),
          previousEndpoint: e.oldSubscription?.endpoint,
        }),
        // This request happens in the background with no page, so it can't
        // carry Privy's Bearer token. The server just claims the old
        // subscription's user by previousEndpoint (the endpoint itself is
        // secret-grade)
      }).catch(() => {
        // No point retrying on failure: if the next push can't be delivered,
        // the browser fires this event again
      });
    })(),
  );
});
