/**
 * The single definition of notification payloads and delivery rules —
 * shared by frontend pages, the Service Worker, and the server-side sender.
 *
 * This file must stay **dependency-free and DOM-free** (not even zod):
 * - `apps/web/src/sw.ts` uses `tsconfig.worker.json` (lib has only
 *   WebWorker, no DOM); once anything like window/document is referenced
 *   here, the worker-side typecheck goes red;
 * - The Service Worker bundle loads on every push, and dragging zod into it
 *   is pure waste.
 * So the zod request/response schemas live in `notification.ts` in the same
 * directory, which depends on this file one-way.
 *
 * This file is exported via the `@hoko/schemas/notification-payload`
 * subpath, so importing it doesn't pull in the schemas index (which has zod
 * and every business schema).
 */

/**
 * Notification categories. Aligned item by item with "通知设置"
 * (Notification settings) in design mock 5d; the server uses the same ids as
 * `category` when pushing, so the user's toggles actually hit their target.
 */
export type NotificationCategory =
  | 'fill'
  | 'tpsl'
  | 'expiry'
  | 'liq'
  | 'copy'
  | 'market'
  | 'commission'
  /**
   * Account faults: key invalid / egress IP not whitelisted, needing the user
   * to fix it on the exchange (#416)
   */
  | 'account'
  /**
   * Chart price alerts evaluated by engine (#2025). Pushable, and **not**
   * exempt from quiet hours (user decision 2026-12-08): a night firing goes
   * into the morning digest (#1962) like a fill
   */
  | 'price';

export const NOTIFICATION_CATEGORIES: readonly NotificationCategory[] = [
  'fill',
  'tpsl',
  'expiry',
  'liq',
  'copy',
  'market',
  'commission',
  'account',
  'price',
];

export function isNotificationCategory(
  value: unknown,
): value is NotificationCategory {
  return (
    typeof value === 'string' &&
    (NOTIFICATION_CATEGORIES as readonly string[]).includes(value)
  );
}

/**
 * Categories that only go to the in-app list and are never sent out (neither
 * push nor Telegram). Same basis as the "渠道" (Channels) column on the
 * frontend settings page: those two items say "站内" (In-app).
 */
const IN_APP_ONLY: readonly NotificationCategory[] = ['market', 'commission'];

/** Whether this category may be sent out (Web Push / Telegram) */
export function isPushableCategory(category: NotificationCategory): boolean {
  return !IN_APP_ONLY.includes(category);
}

/** Payload shared by server pushes and locally generated notifications */
export interface NotificationPayload {
  title: string;
  body?: string;
  category?: NotificationCategory;
  /**
   * In-app path to open on click (only same-origin relative paths accepted,
   * see safeNotificationUrl)
   */
  url?: string;
  /**
   * Notifications with the same tag replace each other instead of stacking.
   * Aggregated by category by default: when three liquidation alerts fire in
   * a row for one position, users want the latest, not three identical
   * entries in the notification center.
   */
  tag?: string;
  /** Trigger time (ms). Defaults to the current time at the receiver */
  timestamp?: number;
}

/**
 * Lenient parsing of push bodies: server field evolution (one field more or
 * less) shouldn't make the SW throw — errors thrown in the push event are
 * invisible to users and show up as "the push arrived but nothing popped
 * up". Returns null when no usable title can be found, and the caller
 * decides whether to show a fallback.
 */
export function parseNotificationPayload(
  raw: unknown,
): NotificationPayload | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const title = typeof o.title === 'string' ? o.title.trim() : '';
  if (!title) return null;
  return {
    title,
    ...(typeof o.body === 'string' ? { body: o.body } : {}),
    ...(isNotificationCategory(o.category) ? { category: o.category } : {}),
    ...(typeof o.url === 'string' ? { url: o.url } : {}),
    ...(typeof o.tag === 'string' ? { tag: o.tag } : {}),
    ...(typeof o.timestamp === 'number' ? { timestamp: o.timestamp } : {}),
  };
}

// —— How a pushed notification is shown ——

/**
 * The options a **server** notification is shown with — one definition for
 * the two places that show them: the Service Worker (Web Push, browsers)
 * and the desktop app's page (`notification` events, #2336). A plain object
 * rather than DOM `NotificationOptions`: this file stays DOM-free; both
 * callers' option types accept it.
 */
export interface SystemNotificationOptions {
  body: string;
  /**
   * A later notification with the same tag replaces the earlier one. The
   * server now sends the tag by **grouping key** (the same order), not the
   * category name — grouping by category would let "止盈已执行" (TP
   * executed) be swallowed by another order's "止损执行失败" (SL execution
   * failed) half an hour later, two totally unrelated orders.
   */
  tag: string;
  /**
   * **Replacement must re-alert**. `renotify` defaulting to false means
   * "swap quietly, no sound" — so a follow-up alert for the same order
   * replaces the earlier one **without any signal**, and the user only sees
   * it after pulling down the notification shade. Alerts must never behave
   * like that: replacing is to avoid stacking, not to avoid disturbing.
   * (The spec requires renotify to come with a tag; there's always a tag
   * here.)
   */
  renotify: true;
  icon: string;
  badge: string;
  /**
   * Not in TS's NotificationOptions (in the spec it's a Chrome extension),
   * but the Android notification shade sorts by it; without it, a
   * late-delivered old notification gets inserted ahead of the newest one
   */
  timestamp: number;
  data: { url: string };
}

export function systemNotificationOptions(
  payload: NotificationPayload,
  nowMs: number,
): SystemNotificationOptions {
  return {
    body: payload.body ?? '',
    tag: payload.tag ?? payload.category ?? 'hoko',
    renotify: true,
    icon: '/pwa-192.png',
    badge: '/pwa-192.png',
    timestamp: payload.timestamp ?? nowMs,
    data: { url: payload.url ?? '/notifications' },
  };
}

// —— Quiet hours ——

/**
 * Quiet hours: 23:00–08:00 (design mock 5d). Liquidation alerts are exempt,
 * see isSuppressedNow
 */
export const QUIET_HOURS = { startHour: 23, endHour: 8 } as const;

/**
 * Categories exempt from quiet hours: "your money is about to vanish" must be
 * said even at midnight
 */
const QUIET_EXEMPT: readonly NotificationCategory[] = ['liq'];

/**
 * Whether the given moment falls within quiet hours **in the user's time
 * zone** (spans midnight, so "or" rather than "and").
 *
 * `tzOffsetMinutes` follows `Date.prototype.getTimezoneOffset()`, i.e.
 * minutes of "UTC minus local" (-480 for UTC+8). The server must judge by
 * the user's time zone with this convention when sending: quiet hours follow
 * the user's routine, not the server room's — with the machine on UTC and
 * the user on UTC+8, judging by server time turns "don't wake me at night"
 * into "don't bother me in the afternoon", wrong both ways.
 */
export function isQuietHourAt(nowMs: number, tzOffsetMinutes: number): boolean {
  const localHour = new Date(nowMs - tzOffsetMinutes * 60_000).getUTCHours();
  return localHour >= QUIET_HOURS.startHour || localHour < QUIET_HOURS.endHour;
}

/**
 * Whether now falls within quiet hours (local basis: uses this machine's
 * time zone directly)
 */
export function isQuietHour(now: Date): boolean {
  return isQuietHourAt(now.getTime(), now.getTimezoneOffset());
}

/**
 * Whether this category should be swallowed by quiet hours at the given
 * moment (the decision entry before the server sends). The category
 * exemption comes before the time window: `liq` is never swallowed.
 */
export function isSuppressedAt(
  category: NotificationCategory | undefined,
  nowMs: number,
  tzOffsetMinutes: number,
): boolean {
  if (category && QUIET_EXEMPT.includes(category)) return false;
  return isQuietHourAt(nowMs, tzOffsetMinutes);
}

/**
 * Whether a locally generated notification should be swallowed by quiet
 * hours.
 *
 * Only for notifications **generated locally** (notify in
 * `apps/web/src/lib/notifications.ts`). Server pushes don't go through here:
 * Chrome requires every `userVisibleOnly` push to show a notification, and
 * silently swallowing one gets it replaced by a "此站点已在后台更新" (This
 * site has been updated in the background) system notice, and repeated
 * offenses get push permission revoked. Push-side quiet hours and category
 * toggles are always applied by the server per the preferences synced at
 * subscription.
 */
export function isSuppressedNow(
  category: NotificationCategory | undefined,
  now: Date,
): boolean {
  return isSuppressedAt(category, now.getTime(), now.getTimezoneOffset());
}

// —— Delivery decision (same basis on server and frontend) ——

/** Preference snapshot synced to the server at subscription */
export interface NotificationPreferences {
  categories: Partial<Record<NotificationCategory, boolean>>;
  quietHours: boolean;
  /**
   * User time zone offset (`getTimezoneOffset()` convention, -480 for
   * UTC+8). The `users` table has no time zone column, and quiet hours must
   * follow the user's routine, so it's reported with the subscription. Old
   * subscriptions without this field are treated as 0 (UTC) — misjudging the
   * window beats silencing a whole category.
   */
  tzOffsetMinutes?: number;
  /**
   * The user's display time zone (IANA, #1876). Wins over `tzOffsetMinutes`:
   * its offset is worked out at send time, so DST and trips don't drift
   */
  timeZone?: string;
}

/**
 * Offset of an IANA zone at `nowMs`, in the `getTimezoneOffset()` convention
 * (minutes of UTC minus local: -480 for UTC+8, 300 for New York in winter).
 * `undefined` when the runtime doesn't know the zone
 */
export function tzOffsetMinutesOf(
  zone: string,
  nowMs: number,
): number | undefined {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    }).formatToParts(nowMs);
  } catch {
    return undefined;
  }
  const n = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? Number.NaN);
  const wall = Date.UTC(
    n('year'),
    n('month') - 1,
    n('day'),
    n('hour'),
    n('minute'),
    n('second'),
  );
  if (!Number.isFinite(wall)) return undefined;
  return Math.round((Math.floor(nowMs / 1000) * 1000 - wall) / 60_000);
}

/**
 * The offset quiet hours are judged at: the named zone's offset right now,
 * else the reported snapshot, else unknown (→ deliver, see shouldDeliver)
 */
export function quietHoursOffsetOf(
  preferences: NotificationPreferences | null | undefined,
  nowMs: number,
): number | undefined {
  const named = preferences?.timeZone
    ? tzOffsetMinutesOf(preferences.timeZone, nowMs)
    : undefined;
  if (named !== undefined) return named;
  return typeof preferences?.tzOffsetMinutes === 'number'
    ? preferences.tzOffsetMinutes
    : undefined;
}

/**
 * Whether a notification should be delivered to a subscriber endpoint (Web
 * Push endpoint / Telegram chat).
 *
 * Three checks in fixed order:
 * 1. Whether the category may be sent out at all (`market`/`commission` only
 *    go to the in-app list);
 * 2. Whether the user turned off this category's toggle (missing counts as
 *    on — a new category shouldn't go silently mute for old subscriptions);
 * 3. Quiet hours (user time zone, `liq` exempt; a single event can be
 *    exempted via `bypassQuietHours`).
 */
export function shouldDeliver(
  category: NotificationCategory,
  preferences: NotificationPreferences | null | undefined,
  nowMs: number,
  /**
   * Per-event quiet-hours exemption (category toggles are still respected —
   * that's the user's explicit choice).
   *
   * Why not a category exemption: the `account` category is usually not
   * urgent (a broken key can wait until tomorrow), except when "the account
   * has platform-managed TP/SL resting" — engine executes with the same key,
   * and with the key broken the SL won't trigger, the same severity as a
   * liquidation alert (decided in #416). Urgency depends on the event.
   */
  options: { bypassQuietHours?: boolean } = {},
): boolean {
  if (!isPushableCategory(category)) return false;
  if (preferences?.categories?.[category] === false) return false;

  // Quiet hours can only apply if we **know the user's time zone**. If we
  // don't, don't mute (fail-open):
  //
  // This used to be `tzOffsetMinutes ?? 0`, i.e. judging by UTC by default.
  // The consequence wasn't "off by a few hours" but **inverted**: for a UTC+8
  // user, UTC 23:00–08:00 is exactly Beijing 07:00–16:00 — the whole workday
  // muted, while 2 a.m. still got through. And "empty preferences" isn't rare
  // at all: when a user only bound Telegram and never touched the toggles,
  // the database stores `{}`.
  //
  // Weighing the two harms: missing a fill report (what the user wanted
  // didn't arrive) is far worse than popping one at a less suitable time
  // (what the user wanted arrived, just at an awkward moment), so when unsure
  // we choose delivery.
  const tzOffsetMinutes = quietHoursOffsetOf(preferences, nowMs);
  if (
    !options.bypassQuietHours &&
    tzOffsetMinutes !== undefined &&
    preferences?.quietHours !== false &&
    isSuppressedAt(category, nowMs, tzOffsetMinutes)
  ) {
    return false;
  }
  return true;
}

/**
 * Where a notification click navigates: only **same-origin in-app relative
 * paths** are accepted; everything else falls back to the notification
 * center.
 *
 * Push bodies come from the server (possibly, someday, a compromised one),
 * and passing them straight to openWindow would hand out a "click to get
 * redirected" entry. Two blocks:
 * - Anything not starting with `/` (`https://evil.com`, `javascript:…`) is
 *   dropped;
 * - Anything starting with `//` is dropped too — protocol-relative URLs look
 *   like in-app paths, but `new URL('//evil.com', origin)` resolves
 *   cross-site; this is the easiest one to miss.
 */
export function safeNotificationUrl(raw: unknown, origin: string): string {
  const fallback = new URL('/notifications', origin).href;
  if (typeof raw !== 'string' || !raw.startsWith('/')) return fallback;
  if (raw.startsWith('//') || hasUrlControlChar(raw)) return fallback;
  const resolved = new URL(raw, origin);
  // Beyond the literal checks, verify once more by the parsed result: URL
  // parsing does rewrites the literal checks can't see (removing inner
  // tabs/newlines, treating backslashes as slashes), and if it finally lands
  // cross-site, fall back
  return resolved.origin === new URL(origin).origin ? resolved.href : fallback;
}

/**
 * URL parsing **silently removes** inner tabs / newlines (WHATWG spec), so
 * `/\t/evil.com` passes the literal "doesn't start with //" check yet parses
 * to `//evil.com`. Control characters have no legitimate use in in-app
 * paths, so reject on sight.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: blocking control characters is the whole point
const URL_CONTROL_CHAR = /[\u0000-\u001f\u007f]/;
export function hasUrlControlChar(value: string): boolean {
  return URL_CONTROL_CHAR.test(value);
}

/**
 * Server-side in-app path validation: only same-origin relative paths are
 * accepted; returns undefined otherwise.
 *
 * Unlike `safeNotificationUrl`, **no fallback** — non-compliant addresses
 * should be blocked before writing to the database, not left for the SW to
 * fall back on. The SW fallback is a line of defense, not a license.
 */
export function sanitizeNotificationPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value.startsWith('/') || value.startsWith('//')) return undefined;
  // A backslash is equivalent to `/` in some browsers, so `/\evil.com` would
  // resolve cross-site
  if (value.includes('\\')) return undefined;
  if (hasUrlControlChar(value)) return undefined;
  return value;
}

/**
 * Push service host whitelist (suffix match).
 *
 * Endpoint strings are reported by clients, and web-push sends an HTTPS POST
 * to them — without limits, any logged-in user could use api/engine's
 * **fixed egress IPs** to hit arbitrary host:port (blind SSRF), and with an
 * endpoint that "accepts connections but never responds" could also keep
 * outbound sockets hanging. Browser push endpoints can only land on these
 * push services:
 * - Chromium-based Chrome / Brave / Opera / Samsung etc.: FCM;
 * - Firefox: Mozilla autopush;
 * - Safari (macOS 13+ / iOS 16.4+ PWA): Apple;
 * - Edge: WNS (`*.notify.windows.com`).
 * When a new browser's subscription is rejected (the frontend reports a
 * subscription failure), add its push service domain here.
 */
export const PUSH_SERVICE_HOST_SUFFIXES = [
  'fcm.googleapis.com',
  'android.googleapis.com',
  'push.services.mozilla.com',
  'push.apple.com',
  'notify.windows.com',
] as const;

export function isKnownPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port !== '') return false;
  const host = url.hostname.toLowerCase();
  return PUSH_SERVICE_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
}
