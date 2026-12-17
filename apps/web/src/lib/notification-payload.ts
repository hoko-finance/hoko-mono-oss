/**
 * Notification payload and delivery rules — the definitions moved up to
 * `@hoko/schemas/notification-payload`, shared by the frontend pages, the
 * Service Worker and the **server-side sender**. This file only re-exports.
 *
 * Why it must be shared rather than written once per side: do-not-disturb
 * and category-toggle filtering **can only happen on the server** (Chrome
 * requires `userVisibleOnly` subscriptions to show on receipt; silently
 * dropping in the SW gets flagged as abuse), while the frontend's
 * "locally originated notifications" must follow the same rules. Two
 * implementations drift sooner or later, and the drift shows up as "turned
 * off in settings but still pushing" — users just conclude the toggle is
 * broken.
 *
 * Uses the `@hoko/schemas/notification-payload` subpath rather than the
 * package entry: that file has **zero dependencies** (not even zod), so the
 * Service Worker bundle isn't bloated by all of schemas' business schemas —
 * the SW loads it on every push.
 *
 * This file stays as a re-export layer rather than having callers import the
 * package directly because of `tsconfig.worker.json`: it pulls sw.ts and this
 * file into one compilation unit by file name, so changing import paths
 * means reviewing that config too.
 */

export type {
  NotificationCategory,
  NotificationPayload,
  NotificationPreferences,
  SystemNotificationOptions,
} from '@hoko/schemas/notification-payload';
export {
  isNotificationCategory,
  isPushableCategory,
  isQuietHour,
  isQuietHourAt,
  isSuppressedAt,
  isSuppressedNow,
  NOTIFICATION_CATEGORIES,
  parseNotificationPayload,
  QUIET_HOURS,
  safeNotificationUrl,
  sanitizeNotificationPath,
  shouldDeliver,
  systemNotificationOptions,
} from '@hoko/schemas/notification-payload';
