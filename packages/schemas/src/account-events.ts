import { z } from 'zod';
import { timestampMs } from './common';
import { inAppPath, notificationCategory } from './notification';
import { priceAlert } from './price-alert';

/**
 * Per-user account events pushed to the browser over the private WS
 * (#2060, Discussion #2059): `acct:{did}:events`, the frontend subscribes
 * to the alias `acct:me:events` (api ws/hub.ts swaps the two).
 *
 * Unlike `acct:{did}:orders` / `positions`, which are bare "refetch" signals
 * the web never parses, these carry data the page acts on (which sound to
 * play), so the payload is a schema both sides import.
 *
 * Published by whichever process writes the notification (engine for
 * platform-monitored legs and its OKX plan-order claim, api for claimed
 * exchange-executed legs), **only when that notification row was actually
 * inserted** (`emitNotification` returning true): the `(user_id,
 * dedupe_key)` unique index then dedupes across processes — an api / engine
 * race on the same exchange order pushes once.
 *
 * Pub/sub, no replay: a page not connected at that moment never gets it
 * (a tab hidden past the WS hidden-disconnect, a closed page). That is the
 * accepted limit — a sound minutes late is worse than none.
 */

/** The channel engine / api publish to (`did` is the Privy DID) */
export function accountEventsChannel(did: string): string {
  return `acct:${did}:events`;
}

/** What the browser subscribes to: the hub resolves `me` to its DID */
export const ACCOUNT_EVENTS_ALIAS = 'acct:me:events';

/**
 * Which kind of protective leg fired. `breakeven`: the backstop stop placed
 * at break-even (#1488) — always "the gain was kept". `null`: a reduce-only
 * close whose leg couldn't be told (an exchange-executed child with no
 * matching leg, the OKX plan-order fast claim); the page then goes by the
 * PnL sign
 */
export const TPSL_FIRED_ROLES = ['tp', 'sl', 'breakeven'] as const;
export type TpslFiredRole = (typeof TPSL_FIRED_ROLES)[number];

export const tpslFiredEvent = z.object({
  type: z.literal('tpsl-fired'),
  /** The notification's dedupe key: one id per fill, shared by every tab */
  id: z.string().min(1).max(256),
  accountId: z.uuid(),
  symbol: z.string().min(1).max(64),
  marketType: z.enum(['perp', 'option']),
  role: z.enum(TPSL_FIRED_ROLES).nullable(),
  /**
   * Gross close PnL (fees excluded, position average price; `closePnl` /
   * `closePnlFromSnapshot`), in the quote currency; null when unreadable.
   * Gross on purpose: a stop moved to break-even nets a small loss after
   * fees, and should still sound like "the gain was kept"
   */
  pnl: z.number().finite().nullable(),
  ts: timestampMs,
});
export type TpslFiredEvent = z.infer<typeof tpslFiredEvent>;

/**
 * A chart price alert fired on the server (#2025): the page rings the alert
 * sound once across its tabs, shows the toast and refreshes its list. The
 * alert rides along **as recorded after this firing**, so the toast reads
 * its name / note / condition without waiting for the list to refetch, and
 * an alert deleted a moment later still describes itself.
 */
export const priceAlertFiredEvent = z.object({
  type: z.literal('price-alert-fired'),
  /** The notification's dedupe key (`price:{alertId}:{firedAt}`) */
  id: z.string().min(1).max(256),
  alert: priceAlert,
  direction: z.enum(['up', 'down']),
  /** The level it reached (a line's level at that tick, a channel bound) */
  level: z.number().finite(),
  /** The tick price that crossed */
  price: z.number().finite(),
  /** The ticks straddling the level were far apart: may have rung late */
  late: z.boolean(),
  ts: timestampMs,
});
export type PriceAlertFiredEvent = z.infer<typeof priceAlertFiredEvent>;

/**
 * A notification that was just delivered to this user (#2336), for the
 * desktop app to show as a system notification while it runs: Electron has
 * no browser push service, so Web Push never reaches it.
 *
 * Published from `deliverToUser` (`@hoko/notifications` emit.ts) next to
 * the Web Push / Telegram fan-out, by whichever process delivers — api or
 * engine — so it inherits that function's once-per-row guarantee and its
 * per-event narrowing (`channels.push === false` → not published).
 *
 * `payload` is **the very object Web Push sends** (title / body already
 * rendered in the recipient's language, category, url, tag). The two
 * switches are `deliverToUser`'s own options, carried so the page can apply
 * the same `shouldDeliver` to its local preferences — category switches
 * and quiet hours are judged by the receiver here because a desktop app has
 * no server-side preference snapshot of its own (Web Push keeps one per
 * subscription row).
 *
 * Browsers ignore it (the platform seam's `liveNotifications` is off there:
 * Web Push / the Service Worker already covers them). Older pages fail the
 * parse and drop it, like any unknown event type.
 */
export const notificationDeliveredEvent = z.object({
  type: z.literal('notification'),
  /**
   * The in-app row's id (`notifications.id`), or a one-off id for a test
   * notification: the receiver dedupes by it
   */
  id: z.string().min(1).max(256),
  payload: z.object({
    title: z.string().min(1),
    body: z.string().optional(),
    category: notificationCategory.optional(),
    url: inAppPath.optional(),
    tag: z.string().max(256).optional(),
    timestamp: timestampMs.optional(),
  }),
  /** `deliverToUser`'s `bypassQuietHours` (an urgent event, #416) */
  bypassQuietHours: z.boolean(),
  /**
   * `deliverToUser`'s `ignorePreferences`: only "send test notification",
   * which must show even in quiet hours
   */
  ignorePreferences: z.boolean(),
  ts: timestampMs,
});
export type NotificationDeliveredEvent = z.infer<
  typeof notificationDeliveredEvent
>;

export const accountEvent = z.discriminatedUnion('type', [
  tpslFiredEvent,
  priceAlertFiredEvent,
  notificationDeliveredEvent,
]);
export type AccountEvent = z.infer<typeof accountEvent>;

/**
 * A platform-monitored leg's kind (`notifyKindOf`) → its role, or
 * undefined for a leg that isn't take-profit / stop-loss (`entry` opens a
 * position, `timed_close` is a scheduled exit). Trailing legs are `tp` /
 * `sl` rows like any other; the break-even ratchet stays `sl`
 */
export function tpslFiredRoleOfKind(kind: string): TpslFiredRole | undefined {
  if (kind === 'tp' || kind === 'sl') return kind;
  if (kind === 'breakeven_backstop') return 'breakeven';
  return undefined;
}
