import { type Db, schema } from '@hoko/db';
import {
  isPushableCategory,
  isQuietHourAt,
  type NotificationCategory,
  type NotificationPreferences,
  QUIET_HOURS,
  quietHoursOffsetOf,
} from '@hoko/schemas/notification-payload';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { recordNativeOutcome } from './emit';
import { type NotifyLang, nt, resolveUserLang } from './i18n';
import {
  type NativePushSender,
  nativePushConfigured,
  sendNativePush,
} from './native-push';
import { pushConfigured, sendPush } from './push';
import { sendTelegramNotification, telegramConfigured } from './telegram';

const {
  devicePushQuietDeferrals,
  devicePushTokens,
  notifications,
  pushQuietDeferrals,
  pushSubscriptions,
  telegramBindings,
  telegramQuietDeferrals,
} = schema;

/**
 * The morning digest of what quiet hours held back (#1962), for both outward
 * channels: Telegram chats and Web Push devices.
 *
 * Quiet hours used to **drop** outward delivery: a night of fills left only
 * in-app rows, the chat stayed silent and the phone never lit up — which
 * reads exactly like "notifications are broken" (2026-12-04, five live fills
 * between 04:47 and 07:19 Beijing time). Delivery now holds what quiet hours
 * alone stopped (telegram_quiet_deferrals / push_quiet_deferrals); this pass
 * sends each chat / device **one** summary once its local time is out of
 * quiet hours.
 *
 * One summary, not a replay: replaying five fills at 08:00 as five ordinary
 * messages would look like five new fills. The title and the first line say
 * these are late, and every item carries the time it happened.
 */

/**
 * Items listed in one Telegram digest. Telegram caps a message at 4096
 * characters; a fill item is ~120, so ten leave plenty of room, and past ten
 * the in-app list is the better place to read them anyway.
 */
export const QUIET_DIGEST_MAX_ITEMS = 10;

/**
 * Items listed in one push digest: titles only, one line each. A system
 * notification shows a few lines before it truncates (lock screens fewer),
 * and the whole encrypted payload must stay under ~4 KB.
 */
export const QUIET_DIGEST_PUSH_MAX_ITEMS = 5;

/**
 * Per-item body cap: bodies are short by construction (three lines for a
 * fill), this only keeps one odd item from eating the message
 */
const ITEM_BODY_MAX_CHARS = 300;

export interface QuietDigestItem {
  title: string;
  body: string | null;
  createdAt: Date;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * `getTimezoneOffset()` convention (-480 for UTC+8) → `UTC+8`, `UTC-3:30`,
 * `UTC`. An offset rather than the IANA name: "Asia/Shanghai" tells a reader
 * less than "UTC+8" about which clock the times are on.
 */
export function utcOffsetLabel(tzOffsetMinutes: number): string {
  const east = -tzOffsetMinutes;
  if (east === 0) return 'UTC';
  const sign = east > 0 ? '+' : '-';
  const abs = Math.abs(east);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `UTC${sign}${h}${m ? `:${pad2(m)}` : ''}`;
}

/**
 * `MM-DD HH:mm` on the chat's clock. The date is kept on purpose: the window
 * spans midnight, so "23:40" and "04:47" in one digest are on different days.
 */
export function digestTimeLabel(atMs: number, tzOffsetMinutes: number): string {
  const d = new Date(atMs - tzOffsetMinutes * 60_000);
  return `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(
    d.getUTCHours(),
  )}:${pad2(d.getUTCMinutes())}`;
}

/**
 * The digest's text. Pure, so the wording rules (says it's late, every item
 * has its time, overflow is counted) are testable without a chat.
 *
 * Times use the offset **at each item's own moment** (a DST switch can fall
 * inside the night); the intro names the offset at the first item.
 */
export function renderQuietDigest(
  items: readonly QuietDigestItem[],
  lang: NotifyLang,
  preferences: NotificationPreferences | null | undefined,
): { title: string; body: string } {
  const offsetAt = (ms: number) => quietHoursOffsetOf(preferences, ms) ?? 0;
  const first = items[0]?.createdAt.getTime() ?? Date.now();
  const listed = items.slice(0, QUIET_DIGEST_MAX_ITEMS);
  const window = `${pad2(QUIET_HOURS.startHour)}:00–${pad2(QUIET_HOURS.endHour)}:00`;
  const blocks = [
    nt(lang, 'quiet-digest-intro', {
      window,
      tz: utcOffsetLabel(offsetAt(first)),
    }),
    ...listed.map((item) => {
      const at = item.createdAt.getTime();
      const head = `[${digestTimeLabel(at, offsetAt(at))}] ${item.title}`;
      const body = item.body?.trim();
      if (!body) return head;
      const clipped =
        body.length > ITEM_BODY_MAX_CHARS
          ? `${body.slice(0, ITEM_BODY_MAX_CHARS - 1)}…`
          : body;
      return `${head}\n${clipped}`;
    }),
  ];
  const rest = items.length - listed.length;
  if (rest > 0) blocks.push(nt(lang, 'quiet-digest-more', { count: rest }));
  return {
    title: nt(lang, 'quiet-digest-title', { count: items.length }),
    body: blocks.join('\n\n'),
  };
}

/**
 * The push digest: same title, a one-line "these are late" note, then one
 * `[MM-DD HH:mm] title` line per item. Titles only — a system notification is
 * a glance, the full bodies are a tap away in the in-app list.
 */
export function renderQuietDigestPush(
  items: readonly QuietDigestItem[],
  lang: NotifyLang,
  preferences: NotificationPreferences | null | undefined,
): { title: string; body: string } {
  const offsetAt = (ms: number) => quietHoursOffsetOf(preferences, ms) ?? 0;
  const first = items[0]?.createdAt.getTime() ?? Date.now();
  const listed = items.slice(0, QUIET_DIGEST_PUSH_MAX_ITEMS);
  const lines = [
    nt(lang, 'quiet-digest-push-intro', {
      tz: utcOffsetLabel(offsetAt(first)),
    }),
    ...listed.map((item) => {
      const at = item.createdAt.getTime();
      return `[${digestTimeLabel(at, offsetAt(at))}] ${item.title}`;
    }),
  ];
  const rest = items.length - listed.length;
  if (rest > 0) lines.push(nt(lang, 'quiet-digest-more', { count: rest }));
  return {
    title: nt(lang, 'quiet-digest-title', { count: items.length }),
    body: lines.join('\n'),
  };
}

/**
 * Whether a chat / device is still inside its quiet hours right now — the
 * same rule delivery used to hold the message (shouldDeliver): unknown time
 * zone or quiet hours switched off both mean "not quiet", so the digest goes
 * out on the next pass instead of waiting for a morning that will never be
 * judged.
 */
export function stillQuiet(
  preferences: NotificationPreferences | null | undefined,
  nowMs: number,
): boolean {
  if (preferences?.quietHours === false) return false;
  const offset = quietHoursOffsetOf(preferences, nowMs);
  return offset !== undefined && isQuietHourAt(nowMs, offset);
}

/**
 * The claimed notifications still worth delivering, oldest first:
 * - **still the endpoint owner's**: a push endpoint is reassigned when
 *   someone else logs in on the device, and a chat when someone else binds
 *   it — the previous owner's fills must not land on the next person's
 *   screen;
 * - **still wanted**: the category may have been switched off during the
 *   night, and the digest shouldn't deliver what the user just muted.
 */
async function claimedItems(
  db: Db,
  notificationIds: readonly string[],
  ownerId: string,
  preferences: NotificationPreferences | null,
): Promise<QuietDigestItem[]> {
  if (notificationIds.length === 0) return [];
  const rows = await db
    .select({
      category: notifications.category,
      title: notifications.title,
      body: notifications.body,
      createdAt: notifications.createdAt,
    })
    .from(notifications)
    .where(
      and(
        inArray(notifications.id, [...notificationIds]),
        eq(notifications.userId, ownerId),
      ),
    )
    .orderBy(asc(notifications.createdAt));
  return rows.filter(
    (row) =>
      isPushableCategory(row.category as NotificationCategory) &&
      preferences?.categories?.[row.category as NotificationCategory] !== false,
  );
}

export interface QuietDigestDeps {
  /** Tests swap the senders; production always uses the real ones */
  sendTelegram?: typeof sendTelegramNotification;
  sendPush?: typeof sendPush;
  sendNative?: NativePushSender;
}

/**
 * One pass: every chat and device with held messages whose quiet hours are
 * over gets one digest. Returns how many digests were sent (for the
 * scheduler's log line).
 *
 * The claim is `DELETE … RETURNING`: whichever pass deletes the rows owns
 * them, so two passes (or a pass racing a restart) can't both send. The
 * flip side is deliberate: a send that fails is **not** re-queued — a timeout
 * may well have been delivered, and neither Telegram's sendMessage nor Web
 * Push has an idempotency key, so a retry risks the same digest twice (same
 * rule as deadline.ts). The in-app rows are still there either way.
 *
 * A message held just before 08:00 whose insert lands after this pass's
 * delete simply waits for the next pass (the endpoint is out of quiet hours,
 * so it goes out a minute later as a one-item digest) — nothing is stranded.
 */
export async function flushQuietDigests(
  db: Db,
  nowMs: number,
  deps: QuietDigestDeps = {},
): Promise<number> {
  const [chats, devices, apps] = await Promise.all([
    telegramConfigured()
      ? flushTelegram(db, nowMs, deps.sendTelegram ?? sendTelegramNotification)
      : 0,
    pushConfigured() ? flushPush(db, nowMs, deps.sendPush ?? sendPush) : 0,
    nativePushConfigured('ios')
      ? flushNative(db, nowMs, deps.sendNative ?? sendNativePush)
      : 0,
  ]);
  return chats + devices + apps;
}

async function flushTelegram(
  db: Db,
  nowMs: number,
  send: typeof sendTelegramNotification,
): Promise<number> {
  const pending = await db
    .selectDistinct({
      id: telegramBindings.id,
      userId: telegramBindings.userId,
      chatId: telegramBindings.chatId,
      enabled: telegramBindings.enabled,
      preferences: telegramBindings.preferences,
    })
    .from(telegramQuietDeferrals)
    .innerJoin(
      telegramBindings,
      eq(telegramQuietDeferrals.bindingId, telegramBindings.id),
    );

  let sent = 0;
  for (const binding of pending) {
    const preferences = binding.preferences as NotificationPreferences | null;
    // Delivery switched off (by the user, or by a dead chat): claimed and
    // dropped — holding the rows would only replay them on re-enable, hours
    // or days late
    if (binding.enabled && stillQuiet(preferences, nowMs)) continue;

    const claimed = await db
      .delete(telegramQuietDeferrals)
      .where(eq(telegramQuietDeferrals.bindingId, binding.id))
      .returning({ notificationId: telegramQuietDeferrals.notificationId });
    if (!binding.enabled) continue;
    const items = await claimedItems(
      db,
      claimed.map((c) => c.notificationId),
      binding.userId,
      preferences,
    );
    if (items.length === 0) continue;

    const lang = await resolveUserLang(db, binding.userId);
    const text = renderQuietDigest(items, lang, preferences);
    const outcome = await send(binding.chatId, {
      title: text.title,
      body: text.body,
      lang,
      url: '/notifications',
    });
    if (outcome.ok) {
      sent += 1;
      continue;
    }
    // Same visibility rule as fanoutTelegram: a lost digest is otherwise
    // traceable nowhere
    console.warn(
      `[notify] quiet-hours digest failed channel=telegram user=${binding.userId} binding=${binding.id} items=${items.length} reason=${outcome.reason}`,
    );
    if (outcome.dead) {
      await db
        .update(telegramBindings)
        .set({ enabled: false, lastErrorAt: new Date() })
        .where(eq(telegramBindings.id, binding.id))
        .catch(() => undefined);
    }
  }
  return sent;
}

async function flushPush(
  db: Db,
  nowMs: number,
  send: typeof sendPush,
): Promise<number> {
  const pending = await db
    .selectDistinct({
      id: pushSubscriptions.id,
      userId: pushSubscriptions.userId,
      endpoint: pushSubscriptions.endpoint,
      p256dh: pushSubscriptions.p256dh,
      auth: pushSubscriptions.auth,
      preferences: pushSubscriptions.preferences,
    })
    .from(pushQuietDeferrals)
    .innerJoin(
      pushSubscriptions,
      eq(pushQuietDeferrals.subscriptionId, pushSubscriptions.id),
    );

  let sent = 0;
  for (const device of pending) {
    const preferences = device.preferences as NotificationPreferences | null;
    if (stillQuiet(preferences, nowMs)) continue;

    const claimed = await db
      .delete(pushQuietDeferrals)
      .where(eq(pushQuietDeferrals.subscriptionId, device.id))
      .returning({ notificationId: pushQuietDeferrals.notificationId });
    const items = await claimedItems(
      db,
      claimed.map((c) => c.notificationId),
      device.userId,
      preferences,
    );
    if (items.length === 0) continue;

    const lang = await resolveUserLang(db, device.userId);
    const text = renderQuietDigestPush(items, lang, preferences);
    const outcome = await send(
      { endpoint: device.endpoint, p256dh: device.p256dh, auth: device.auth },
      {
        title: text.title,
        body: text.body,
        url: '/notifications',
        /**
         * Its own tag, unique per pass: the SW replaces notifications that
         * share a tag, and the digest must neither knock out a fresh
         * notification nor be knocked out by the next one (see pushTagOf)
         */
        tag: `quiet-digest:${nowMs}`,
        timestamp: nowMs,
      },
    );
    if (outcome.ok) {
      sent += 1;
      continue;
    }
    console.warn(
      `[notify] quiet-hours digest failed channel=push user=${device.userId} status=${outcome.status ?? '-'} timeout=${outcome.timedOut ? 1 : 0} items=${items.length} reason=${outcome.reason}`,
    );
    // A dead endpoint (410 / 404 / off the allowlist) is deleted here as in
    // fanoutPush; ordinary failures and timeouts only log — this pass doesn't
    // feed the strike counter that ends in deleting a live endpoint
    if (outcome.dead) {
      await db
        .delete(pushSubscriptions)
        .where(eq(pushSubscriptions.id, device.id))
        .catch(() => undefined);
    }
  }
  return sent;
}

/**
 * Native app devices (#2342): the same digest as Web Push (same renderer,
 * same claim, same "still the owner's / still wanted" filter); only the
 * sender and the row differ. A dead token is deleted exactly as delivery
 * deletes it (recordNativeOutcome).
 */
async function flushNative(
  db: Db,
  nowMs: number,
  send: NativePushSender,
): Promise<number> {
  const pending = await db
    .selectDistinct({
      id: devicePushTokens.id,
      userId: devicePushTokens.userId,
      platform: devicePushTokens.platform,
      token: devicePushTokens.token,
      environment: devicePushTokens.environment,
      preferences: devicePushTokens.preferences,
      failureCount: devicePushTokens.failureCount,
    })
    .from(devicePushQuietDeferrals)
    .innerJoin(
      devicePushTokens,
      eq(devicePushQuietDeferrals.deviceTokenId, devicePushTokens.id),
    );

  let sent = 0;
  for (const device of pending) {
    const preferences = device.preferences as NotificationPreferences | null;
    if (stillQuiet(preferences, nowMs)) continue;

    const claimed = await db
      .delete(devicePushQuietDeferrals)
      .where(eq(devicePushQuietDeferrals.deviceTokenId, device.id))
      .returning({ notificationId: devicePushQuietDeferrals.notificationId });
    const items = await claimedItems(
      db,
      claimed.map((c) => c.notificationId),
      device.userId,
      preferences,
    );
    if (items.length === 0) continue;

    const lang = await resolveUserLang(db, device.userId);
    const text = renderQuietDigestPush(items, lang, preferences);
    const outcome = await send(
      {
        platform: device.platform,
        token: device.token,
        environment: device.environment,
      },
      {
        title: text.title,
        body: text.body,
        url: '/notifications',
        // Same reason as the Web Push digest: a tag of its own per pass
        tag: `quiet-digest:${nowMs}`,
        timestamp: nowMs,
      },
    );
    if (outcome.ok) sent += 1;
    await recordNativeOutcome(db, device, outcome, {
      userId: device.userId,
      what: 'digest',
    });
  }
  return sent;
}
