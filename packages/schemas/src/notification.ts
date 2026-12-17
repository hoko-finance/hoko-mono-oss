import { z } from 'zod';
import {
  hasUrlControlChar,
  isKnownPushEndpoint,
  NOTIFICATION_CATEGORIES,
  type NotificationCategory,
} from './notification-payload';

export * from './notification-payload';

/**
 * Request/response schemas of the notification module (all `/notifications`
 * endpoints + Telegram binding). Pure payloads and delivery rules live in
 * `notification-payload.ts` (dependency-free; the Service Worker imports it
 * too).
 */

export const notificationCategory = z.enum(
  NOTIFICATION_CATEGORIES as readonly [
    NotificationCategory,
    ...NotificationCategory[],
  ],
);

/**
 * In-app path. Only same-origin relative paths are accepted: this value ends
 * up in `notification.data.url` and is passed by the SW to openWindow, so
 * allowing absolute URLs would open a "click to get redirected" entry.
 * Backslashes are blocked too — some browsers resolve `/\evil.com` as a
 * protocol-relative cross-site URL.
 */
export const inAppPath = z
  .string()
  .max(512)
  .refine(
    (v) =>
      v.startsWith('/') &&
      !v.startsWith('//') &&
      !v.includes('\\') &&
      !hasUrlControlChar(v),
    '必须是同源站内相对路径',
  );

// —— Preferences ——

function isKnownTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export const notificationPreferences = z.object({
  /**
   * Category toggles. A lenient partial: when the frontend adds/removes
   * categories, what old clients report shouldn't be rejected wholesale;
   * missing keys are treated as "on" on the sending side (see
   * shouldDeliver).
   */
  categories: z.partialRecord(notificationCategory, z.boolean()).default({}),
  quietHours: z.boolean().default(true),
  /**
   * User time zone offset (`getTimezoneOffset()` convention, -480 for
   * UTC+8). Quiet hours must follow the user's routine, and the users table
   * has no time zone column, so it's reported with the subscription. Clamped
   * to UTC-14 ~ UTC+14.
   */
  tzOffsetMinutes: z.number().int().min(-840).max(840).optional(),
  /**
   * The user's display time zone as an IANA name (#1876, epic #1877):
   * `America/New_York`, `Asia/Shanghai`, `UTC`. Quiet hours follow it —
   * the clock the user picked for the whole app — and the sender works out
   * the offset **at send time**, so a DST switch or a trip doesn't leave the
   * window an hour off until the next sync (`tzOffsetMinutes` is a snapshot).
   * Wins over `tzOffsetMinutes`; old clients without it keep using that.
   *
   * A name the runtime's Intl doesn't know is **dropped, not rejected**:
   * the field rides on the push subscribe request too, so a 400 here would
   * stop the user enabling push at all (a browser on newer tzdata than the
   * server's ICU, `Etc/Unknown` from an undetectable zone) — for a field
   * that only fine-tunes quiet hours, with `tzOffsetMinutes` right beside
   * it as the fallback. Same leaning as shouldDeliver: when unsure, deliver
   * (review of release #1884).
   */
  timeZone: z
    .string()
    .max(64)
    .refine(isKnownTimeZone, 'unknown time zone')
    .optional()
    .catch(undefined),
});
export type NotificationPreferences = z.infer<typeof notificationPreferences>;

// —— Web Push subscriptions ——

/** Shape of the browser's `PushSubscription.toJSON()` */
export const pushSubscriptionInput = z.object({
  endpoint: z
    .url()
    .max(2048)
    .refine(isKnownPushEndpoint, '不是已知推送服务的端点'),
  keys: z.object({
    p256dh: z.string().min(1).max(256),
    auth: z.string().min(1).max(256),
  }),
});
export type PushSubscriptionInput = z.infer<typeof pushSubscriptionInput>;

/**
 * Body of POST /notifications/subscriptions. **One endpoint serves two
 * paths**:
 *
 * - With a Bearer token (page-side "开启推送" (Enable push) and preference
 *   changes): upsert by the identity in the token;
 * - Without a token but with `previousEndpoint` (the SW's
 *   `pushsubscriptionchange`): when the browser rotates the subscription the
 *   page may not even be open and no Privy token is available, so ownership
 *   can only be claimed via the old endpoint.
 *
 * The two paths differ greatly in privileges, so `preferences` only takes
 * effect on the authenticated path: unauthenticated claim requests may only
 * "swap the endpoint", not change preferences on the side (otherwise holding
 * an old endpoint would let anyone change someone else's toggles).
 */
export const upsertPushSubscriptionRequest = z.object({
  subscription: pushSubscriptionInput,
  preferences: notificationPreferences.optional(),
  previousEndpoint: z.url().max(2048).optional(),
});
export type UpsertPushSubscriptionRequest = z.infer<
  typeof upsertPushSubscriptionRequest
>;

export const deletePushSubscriptionRequest = z.object({
  endpoint: z.url().max(2048),
});

/**
 * Subscription write receipt. `claimed` = went through the unauthenticated
 * endpoint-swap path
 */
export const pushSubscriptionResult = z.object({
  ok: z.literal(true),
  claimed: z.boolean(),
});

// —— Native app push tokens (#2342) ——

/**
 * Native platforms with a push channel. iOS only for now; Android (FCM) is
 * #2386 and joins this enum then — the table stores it as text, so that is
 * no migration.
 */
export const devicePushPlatform = z.enum(['ios']);
export type DevicePushPlatform = z.infer<typeof devicePushPlatform>;

/**
 * Which APNs host the token belongs to. TestFlight and App Store builds are
 * `production`; only an Xcode debug build is `sandbox`. A token sent to the
 * other host is rejected (BadDeviceToken) and deleted, so the app states it.
 */
export const apnsEnvironment = z.enum(['production', 'sandbox']);
export type ApnsEnvironment = z.infer<typeof apnsEnvironment>;

/**
 * An APNs device token as the app hands it over: hex. 32 bytes today;
 * Apple documents it as variable length, so up to 200 bytes is accepted.
 * Lowercased so the same device can't end up as two rows by letter case.
 */
export const apnsDeviceToken = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{32,400}$/, '不是 APNs 设备 token（十六进制）')
  .transform((v) => v.toLowerCase());

/**
 * Body of POST /notifications/devices. Sent by the app on every launch
 * (tokens can change after a restore or reinstall); idempotent.
 *
 * `preferences` works like on the Web Push subscribe call: when present it
 * is synced to all of the user's delivery endpoints; when absent the device
 * starts from the user's latest preferences rather than "everything on".
 */
export const registerDevicePushTokenRequest = z.object({
  platform: devicePushPlatform,
  token: apnsDeviceToken,
  /**
   * Absent = the server's `APNS_ENV` default (production). The app (#2343)
   * always sends it
   */
  environment: apnsEnvironment.optional(),
  bundleId: z.string().trim().min(1).max(200).optional(),
  appVersion: z.string().trim().min(1).max(64).optional(),
  preferences: notificationPreferences.optional(),
});
export type RegisterDevicePushTokenRequest = z.infer<
  typeof registerDevicePushTokenRequest
>;

/** Body of DELETE /notifications/devices (sign-out, push switched off) */
export const unregisterDevicePushTokenRequest = z.object({
  platform: devicePushPlatform,
  token: apnsDeviceToken,
});

export const devicePushTokenResult = z.object({
  ok: z.literal(true),
  /**
   * Whether this server can send to the platform at all (APNs key set).
   * Registering still succeeds when it can't — the row waits for the key
   */
  configured: z.boolean(),
});

// —— In-app list ——

export const notificationItem = z.object({
  id: z.uuid(),
  category: notificationCategory,
  title: z.string(),
  body: z.string().nullable(),
  url: z.string().nullable(),
  readAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type NotificationItem = z.infer<typeof notificationItem>;

export const NOTIFICATION_PAGE_SIZE = 30;

/**
 * The four filters in the UI (design mock 5d) are **coarse groups** of the
 * eight `category` values.
 *
 * Groups must be interpreted by the server, not by the frontend filtering a
 * fetched page itself: if a page of 30 happens to be all fill reports,
 * switching to "跟单" (Copy trading) would show an empty list with no next
 * page — while the user's copy trading notifications are right on page two.
 * Pagination and filtering must happen on the same side.
 */
export const NOTIFICATION_GROUPS = {
  // Price alerts (#2025) are about the user's markets: with the trade ones
  trade: ['fill', 'tpsl', 'expiry', 'liq', 'price'],
  copy: ['copy'],
  system: ['market', 'commission', 'account'],
} as const satisfies Record<string, readonly NotificationCategory[]>;

export const notificationGroup = z.enum(
  Object.keys(NOTIFICATION_GROUPS) as ['trade', 'copy', 'system'],
);
export type NotificationGroup = z.infer<typeof notificationGroup>;

export const listNotificationsQuery = z.object({
  /**
   * Keyset cursor (base64url string of `(timestamp, id)`, opaque to clients).
   * Offset pagination duplicates/skips rows when "new notifications arrive
   * while paging", and the notification feed is exactly something that keeps
   * growing.
   */
  cursor: z.string().max(128).optional(),
  /**
   * Page size. Default `NOTIFICATION_PAGE_SIZE`; max 200 — same basis as the
   * other list endpoints (see activityListQuery); beyond that, use export
   * rather than paging.
   */
  limit: z.coerce.number().int().min(1).max(200).optional(),
  /** Exactly one category */
  category: notificationCategory.optional(),
  /**
   * The UI's coarse group (mutually exclusive with category; category wins
   * when both are given)
   */
  group: notificationGroup.optional(),
  /** Unread only */
  unread: z.enum(['1']).optional(),
});

export const listNotificationsResponse = z.object({
  items: z.array(notificationItem),
  /** Next-page cursor; null = reached the end */
  nextCursor: z.string().nullable(),
  /**
   * Total unread count (independent of this page's filters; it's what the top
   * bar's red dot uses)
   */
  unreadCount: z.number().int().nonnegative(),
});
export type ListNotificationsResponse = z.infer<
  typeof listNotificationsResponse
>;

/** Mark as read. No ids = mark all read */
export const markNotificationsReadRequest = z.object({
  ids: z.array(z.uuid()).max(200).optional(),
});

export const markNotificationsReadResponse = z.object({
  updated: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
});

// —— Telegram binding ——

/**
 * One-time code for binding. The user taps "绑定 Telegram" (Bind Telegram) in
 * the app to get a code and deep link, then sends `/start <code>` to the Bot
 * to complete binding.
 *
 * The code lives in Redis for only 10 minutes and burns after use: it's a
 * credential for **who notifications can be pushed to**; persisting it long
 * term has no benefit and only adds another asset needing expiry cleanup.
 */
export const telegramLinkCode = z.object({
  code: z.string(),
  /**
   * `https://t.me/<bot>?start=<code>`; null when the bot username isn't
   * configured
   */
  deepLink: z.string().nullable(),
  botUserName: z.string().nullable(),
  expiresAt: z.iso.datetime(),
});
export type TelegramLinkCode = z.infer<typeof telegramLinkCode>;

export const telegramBinding = z.object({
  id: z.uuid(),
  /**
   * Telegram chat display name (@username or name), only for recognition in
   * the UI, never a criterion
   */
  displayName: z.string().nullable(),
  chatType: z.enum(['private', 'group', 'supergroup', 'channel']),
  enabled: z.boolean(),
  createdAt: z.iso.datetime(),
  /**
   * Time of the last delivery failure; non-null means this channel may be
   * broken
   */
  lastErrorAt: z.iso.datetime().nullable(),
});
export type TelegramBinding = z.infer<typeof telegramBinding>;

export const telegramStatus = z.object({
  /**
   * Whether the server has a Bot Token configured; when false the frontend
   * truthfully says "未接入" (Not connected) rather than erroring
   */
  configured: z.boolean(),
  botUserName: z.string().nullable(),
  bindings: z.array(telegramBinding),
});
export type TelegramStatus = z.infer<typeof telegramStatus>;

export const updateTelegramBindingRequest = z.object({
  enabled: z.boolean(),
});
