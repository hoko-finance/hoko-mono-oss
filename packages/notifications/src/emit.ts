import { type Db, schema } from '@hoko/db';
import {
  isPushableCategory,
  type NotificationCategory,
  type NotificationPayload,
  type NotificationPreferences,
  sanitizeNotificationPath,
  shouldDeliver,
} from '@hoko/schemas/notification-payload';
import { and, eq, gte, like, sql } from 'drizzle-orm';
import { tokenTail } from './apns';
import { type NotifyLang, resolveUserLang } from './i18n';
import { notificationDeliveredEventOf, publishLiveNotification } from './live';
import { nativePushConfigured, sendNativePush } from './native-push';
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
  telegramThreadAnchors,
} = schema;

/**
 * The single exit point for notifications. All five event sources go through
 * here; no separate inserts + separate sends.
 *
 * Three invariants:
 * 1. **Persist first, then send**: the `notifications` row is both the in-app
 *    record and the sole criterion for "has this been sent". If the insert is
 *    a no-op (`(user_id, dedupe_key)` conflict), it was already sent; return.
 * 2. **Delivery failure doesn't roll back**: a push that can't go out must
 *    not cost the in-app list a row — the user should still see it with the
 *    app open. So sending happens outside the transaction and swallows all
 *    exceptions.
 * 3. **Filtering only on the server**: category toggles and do-not-disturb
 *    are judged against each delivery endpoint's own `preferences` snapshot
 *    (Chrome requires `userVisibleOnly` subscriptions to show on receipt;
 *    silently dropping in the SW is judged as abuse and eventually gets push
 *    permission revoked).
 * 4. **Language is decided here**: event sources hand over `render(lang)`
 *    rather than finished strings, and the language comes from the
 *    recipient's account (see resolveUserLang in i18n.ts). A callback rather
 *    than each source looking it up itself, so "copy in the recipient's
 *    language" is **structurally impossible to miss** — when adding an event
 *    source, render's signature forces you to use lang.
 */

/** The readable part of a notification, rendered in the recipient's language */
export interface NotificationText {
  title: string;
  body?: string | undefined;
}

export interface NotificationEvent {
  userId: string;
  category: NotificationCategory;
  /**
   * Produces title and body in the recipient's language. **Synchronous pure
   * function**: it's called before the insert, so no DB queries or requests
   * inside.
   */
  render: (lang: NotifyLang) => NotificationText;
  /**
   * In-app relative path; invalid ones (cross-site / protocol-relative /
   * containing backslashes) are dropped, not replaced with a fallback
   */
  url?: string | undefined;
  /**
   * Dedupe key; the event source guarantees the same event yields the same
   * value. E.g. `fill:{orderId}:{filledQty}`,
   * `tpsl:{conditionalId}:{revision}`, `expiry:{positionId}:24h`,
   * `liq:{positionId}:10`.
   */
  dedupeKey: string;
  /**
   * System notifications with the same tag replace rather than stack;
   * defaults are aggregated by category
   */
  tag?: string | undefined;
  /**
   * Suppression window (optional): if any notification starting with
   * `keyPrefix` was sent within `windowMs`, this one isn't sent at all (and
   * **doesn't land in the in-app list**).
   *
   * Distinct from `dedupeKey`: the dedupe key covers "the same event", the
   * suppression window covers "the same kind of event recurring in a short
   * time". Typical case: conditional-order execution failures — the retry
   * path can fail several times within a minute or two, and after failing it
   * may go back to active and trigger-and-fail again, while the user already
   * knew from the first one; every later one just restates it.
   *
   * The check lives in the `notifications` table rather than sender memory:
   * an engine restart replays the monitoring loop and zeroes in-memory
   * timers, exactly when users are most likely to be bombarded.
   *
   * Under concurrency two events with the same prefix may both pass the
   * check and both be inserted (different dedupeKeys, so the unique index
   * can't stop them). No lock here: event sources are serial single-item
   * streams, one extra send just means one missed suppression, and a
   * cross-process lock isn't worth it.
   */
  cooldown?: { keyPrefix: string; windowMs: number } | undefined;
  /**
   * Thread key: all notifications of one order share one value. Persisted to
   * `notifications.thread_key`, and drives Telegram's reply chain (later
   * messages in the group hang under the anchor) and the Web Push tag.
   *
   * Orthogonal to `dedupeKey` — the dedupe key answers "has this been sent",
   * the thread key answers "which order does this belong to". E.g.
   * `order:{opening order id}`; position-level events use a separate
   * `position:` namespace — don't mix them into order threads.
   */
  threadKey?: string | undefined;
  /**
   * Urgent: bypasses the user's do-not-disturb hours on delivery (category
   * toggles are still respected). Only for events that "may lose money if not
   * handled right away" — e.g. a broken key on an account with
   * platform-managed stop-losses (#416)
   */
  urgent?: boolean | undefined;
  /**
   * Which delivery channels this one event may use (absent = all). For
   * events whose source carries its own choice — a price alert's per-alert
   * channels (#2025, user decision 2026-12-08). Narrows, never widens: the
   * category switch and quiet hours still apply on the channels left, and a
   * channel switched off here is not held for the morning digest either
   * (the user said not to send it there at all).
   */
  channels?: DeliveryChannels | undefined;
}

/** Per-event channel switches; absent or true = may use it */
export interface DeliveryChannels {
  push?: boolean | undefined;
  telegram?: boolean | undefined;
}

/**
 * Consecutive failures before this push endpoint is removed (410/404/403
 * skip the count and are deleted immediately)
 */
const PUSH_FAILURE_LIMIT = 5;

/**
 * Emits a notification: lands in the in-app list, and is sent out only if
 * the insert succeeded.
 * @returns true = a new event (persisted and delivery attempted); false =
 *          already sent / within the suppression window, nothing done
 */
export async function emitNotification(
  db: Db,
  event: NotificationEvent,
): Promise<boolean> {
  if (event.cooldown && (await inCooldown(db, event.userId, event.cooldown))) {
    return false;
  }
  const url = sanitizeNotificationPath(event.url) ?? null;
  /**
   * Language is fixed **before the insert**: the `notifications` row is also
   * the in-app list's display content, and in-app and push must say the same
   * thing. The cost is that historical notifications aren't rewritten when
   * the user changes language — an inherent trade-off of storing rendered
   * output; storing structured payloads and rendering on read is another
   * matter.
   */
  const lang = await resolveUserLang(db, event.userId);
  const text = event.render(lang);
  const inserted = await db
    .insert(notifications)
    .values({
      userId: event.userId,
      category: event.category,
      title: text.title,
      body: text.body ?? null,
      url,
      dedupeKey: event.dedupeKey,
      threadKey: event.threadKey ?? null,
    })
    .onConflictDoNothing({
      target: [notifications.userId, notifications.dedupeKey],
    })
    .returning({ id: notifications.id });

  if (inserted.length === 0) return false;

  await deliverToUser(
    db,
    event.userId,
    {
      title: text.title,
      ...(text.body ? { body: text.body } : {}),
      category: event.category,
      ...(url ? { url } : {}),
      tag: pushTagOf(event),
      timestamp: Date.now(),
    },
    {
      lang,
      ...(event.threadKey ? { threadKey: event.threadKey } : {}),
      ...(event.urgent ? { bypassQuietHours: true } : {}),
      ...(event.channels ? { channels: event.channels } : {}),
      notificationId: inserted[0]?.id,
    },
  );
  return true;
}

/**
 * Web Push tag: system notifications with the same tag **replace each other**
 * (`renotify` only decides whether a replacement re-alerts; it doesn't
 * change "the later one covers the earlier").
 *
 * The default has changed twice, both times because it was too broad:
 * - first it was the **category name**, so same-category notifications ate
 *   each other — a "止盈已执行" (TP executed) popup got replaced half an hour
 *   later by another order's "止损执行失败" (SL execution failed) (the SW
 *   didn't set `renotify` back then, so the replacement didn't even alert);
 * - then the **thread key**, narrowing it to one order, which sufficed at the
 *   time. But a thread key's job is "these messages belong to one thread",
 *   and it naturally widens over time — once options switched to grouping by
 *   contract (see thread-key.ts), a buy fill from hours earlier on the same
 *   contract would be knocked out by a sell fill.
 *
 * Now the default is the **dedupe key**: it's the identity of "this one
 * event", one value per event by design. Equal tags only happen when the
 * same event is re-pushed, which is the only case where replacement should
 * happen. Callers that want several notifications to replace each other pass
 * `tag` explicitly — that should be their own decision, not a side effect of
 * the thread key.
 *
 * Exported **only for testability**: this rule fails completely silently —
 * notifications still pop up, just knocking out the previous one, with no
 * error and no log anywhere.
 */
export function pushTagOf(event: {
  tag?: string | undefined;
  dedupeKey: string;
  /**
   * Accepted in the signature but **deliberately** unused: the regression
   * looks like "casually use the thread key as the tag", and without this
   * parameter that regression couldn't even be expressed in a test (a
   * criterion that spins idle is worse than none — it makes people think the
   * rule is locked down).
   */
  threadKey?: string | undefined;
}): string {
  return event.tag ?? event.dedupeKey;
}

/**
 * Escaping for LIKE prefix matching. `%` `_` `\\` have meaning in patterns,
 * and their presence in a dedupe key (e.g. a symbol with underscores) would
 * silently widen the suppression window to unrelated notifications.
 * Postgres LIKE's default escape character is backslash, so no ESCAPE clause
 * is needed.
 */
export function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Already sent a notification with the same prefix within the suppression
 * window? Uses the `(user_id, created_at desc)` index
 */
async function inCooldown(
  db: Db,
  userId: string,
  cooldown: { keyPrefix: string; windowMs: number },
): Promise<boolean> {
  const since = new Date(Date.now() - cooldown.windowMs);
  const hit = await db.query.notifications.findFirst({
    columns: { id: true },
    where: and(
      eq(notifications.userId, userId),
      gte(notifications.createdAt, since),
      like(notifications.dedupeKey, `${escapeLikePrefix(cooldown.keyPrefix)}%`),
    ),
  });
  return hit !== undefined;
}

/**
 * Delivers one payload to all of the user's delivery endpoints (Web Push
 * endpoints + native app devices + Telegram chats).
 *
 * Exposed separately for "send test notification": that one shouldn't enter
 * the in-app list or take up a dedupe key. Only the test path may pass
 * `ignorePreferences: true` — a test the user tapped must pop up even during
 * do-not-disturb hours, or the user just sees "tapped and nothing happened".
 */
export async function deliverToUser(
  db: Db,
  userId: string,
  payload: NotificationPayload,
  options: {
    ignorePreferences?: boolean;
    /**
     * When set, Telegram hangs this message under the group's anchor (see
     * fanoutTelegram)
     */
    threadKey?: string;
    /**
     * Recipient language. The "在 Hoko 中查看" (View in Hoko) line at the end
     * of Telegram messages is added by the delivery layer itself, not part of
     * the title/body rendered by the event source, so it must be told which
     * language separately. If omitted it's looked up — `deliverToUser` is also
     * called standalone by "send test notification", where emitNotification
     * hasn't looked it up already.
     */
    lang?: NotifyLang;
    /** Bypass do-not-disturb hours (see NotificationEvent.urgent) */
    bypassQuietHours?: boolean;
    /**
     * The in-app row this payload came from. Only with it can a Telegram
     * message that quiet hours stopped be **held for the morning digest**
     * (#1962) — the digest is rebuilt from these rows. "Send test
     * notification" has no row and nothing to hold.
     */
    notificationId?: string | undefined;
    /** See NotificationEvent.channels */
    channels?: DeliveryChannels;
  } = {},
): Promise<void> {
  const category = payload.category;
  // Categories that are never sent out (market/commission are in-app only by
  // design) stop here, saving a pointless subscription-table query
  if (category && !isPushableCategory(category) && !options.ignorePreferences) {
    return;
  }
  const now = Date.now();
  const allow = (preferences: unknown): boolean =>
    options.ignorePreferences ||
    !category ||
    shouldDeliver(
      category,
      preferences as NotificationPreferences | null,
      now,
      {
        bypassQuietHours: options.bypassQuietHours === true,
      },
    );

  /**
   * Stopped **only** by quiet hours: the same decision with the quiet-hours
   * exemption on would have delivered. A switched-off category stays dropped
   * (the user's explicit choice); this is what the morning digest owes them
   * (#1962). Judged with the same `now` as `allow`, so the two can't straddle
   * 08:00 and disagree.
   */
  const heldByQuietHours = (preferences: unknown): boolean =>
    !options.ignorePreferences &&
    category !== undefined &&
    options.notificationId !== undefined &&
    !allow(preferences) &&
    shouldDeliver(
      category,
      preferences as NotificationPreferences | null,
      now,
      { bypassQuietHours: true },
    );

  const lang = options.lang ?? (await resolveUserLang(db, userId));
  const quiet = {
    held: heldByQuietHours,
    notificationId: options.notificationId,
  };
  const push = options.channels?.push !== false;
  await Promise.all([
    push ? fanoutPush(db, userId, payload, allow, quiet) : undefined,
    /**
     * Native app devices (#2342): the same `payload`, the same `allow` and
     * the same quiet-hours hold as Web Push — a phone is one more push
     * endpoint with its own preference snapshot, not a channel with rules
     * of its own. Gated by the event's push switch for the same reason.
     */
    push ? fanoutNative(db, userId, payload, allow, quiet) : undefined,
    /**
     * The desktop app's copy (#2336, live.ts). Same `payload` object as Web
     * Push, behind the same gates above (pushable category, the event's
     * push channel). Unlike the endpoint fan-outs it is **not** filtered
     * here: a desktop app has no preference row of its own, so the page
     * applies `shouldDeliver` to its local preferences with the two
     * switches carried along. Not held for the morning digest either —
     * there is nobody to hold it for: the app is either running now or
     * gets nothing (the in-app list still has the row).
     */
    push
      ? publishLiveNotification(
          userId,
          notificationDeliveredEventOf({
            id: options.notificationId ?? `oneoff:${crypto.randomUUID()}`,
            payload,
            bypassQuietHours: options.bypassQuietHours === true,
            ignorePreferences: options.ignorePreferences === true,
            now,
          }),
        )
      : undefined,
    options.channels?.telegram === false
      ? undefined
      : fanoutTelegram(
          db,
          userId,
          payload,
          allow,
          lang,
          options.threadKey,
          quiet,
        ),
  ]);
}

/**
 * What quiet hours held back from one delivery endpoint, for the morning
 * digest (#1962): which endpoints count as held, and the in-app row to hold.
 */
interface QuietHold {
  held: (preferences: unknown) => boolean;
  notificationId: string | undefined;
}

function logHoldFailure(
  channel: 'push' | 'native' | 'telegram',
  userId: string,
  notificationId: string,
): (error: unknown) => void {
  // Losing the hold costs one line in the digest, never the in-app row;
  // logged because it is otherwise invisible
  return (error) =>
    console.warn(
      `[notify] quiet-hours hold failed channel=${channel} user=${userId} notification=${notificationId}: ${
        error instanceof Error ? error.message : error
      }`,
    );
}

async function fanoutPush(
  db: Db,
  userId: string,
  payload: NotificationPayload,
  allow: (preferences: unknown) => boolean,
  quiet: QuietHold,
): Promise<void> {
  const rows = await db.query.pushSubscriptions.findMany({
    where: eq(pushSubscriptions.userId, userId),
  });
  /**
   * Held, not dropped (#1962) — same as the Telegram side: a device that
   * stayed dark all night gets one system notification in the morning
   * (quiet-digest.ts). Only when VAPID is configured: a process that can't
   * push has nothing to owe.
   */
  const notificationId = quiet.notificationId;
  if (notificationId && pushConfigured()) {
    const held = rows.filter((row) => quiet.held(row.preferences));
    if (held.length > 0) {
      await db
        .insert(pushQuietDeferrals)
        .values(held.map((row) => ({ subscriptionId: row.id, notificationId })))
        .onConflictDoNothing()
        .catch(logHoldFailure('push', userId, notificationId));
    }
  }
  await Promise.all(
    rows
      .filter((row) => allow(row.preferences))
      .map(async (row) => {
        const outcome = await sendPush(
          { endpoint: row.endpoint, p256dh: row.p256dh, auth: row.auth },
          payload,
        );
        if (outcome.ok) {
          // Reset on success: sporadic network failures shouldn't accumulate
          // into "5 strikes and a live endpoint is deleted"
          if (row.failureCount > 0) {
            await db
              .update(pushSubscriptions)
              .set({
                failureCount: 0,
                lastErrorAt: null,
                lastSeenAt: new Date(),
              })
              .where(eq(pushSubscriptions.id, row.id))
              .catch(() => undefined);
          }
          return;
        }
        if (outcome.reason === 'vapid_not_configured') return;
        // Same reason as the Telegram side: non-fatal failures used to be
        // silent, and get reset by the next success
        console.warn(
          `[notify] push delivery failed user=${userId} status=${outcome.status ?? '-'} timeout=${outcome.timedOut ? 1 : 0} reason=${outcome.reason}`,
        );
        /**
         * **Timeouts don't count as failures** (see deadline.ts). A timeout
         * only means "we couldn't wait any longer"; the push service may well
         * have accepted it. And this counter ends in
         * `delete(pushSubscriptions)` — a live endpoint with 5 timeouts in a
         * row during a few minutes of upstream jitter gets deleted, after
         * which the user never receives pushes again, with no hint in the UI.
         * Treating "don't know" as evidence of "broken" puts the whole cost on
         * the user.
         *
         * Only `lastErrorAt` is recorded: so debugging can see how slow this
         * path got and for how long.
         */
        if (outcome.timedOut) {
          await db
            .update(pushSubscriptions)
            .set({ lastErrorAt: new Date() })
            .where(eq(pushSubscriptions.id, row.id))
            .catch(() => undefined);
          return;
        }
        const next = row.failureCount + 1;
        if (outcome.dead || next >= PUSH_FAILURE_LIMIT) {
          console.warn(
            `[notify] dropping push endpoint user=${userId} status=${outcome.status} reason=${outcome.reason}`,
          );
          await db
            .delete(pushSubscriptions)
            .where(eq(pushSubscriptions.id, row.id))
            .catch(() => undefined);
          return;
        }
        await db
          .update(pushSubscriptions)
          .set({ failureCount: next, lastErrorAt: new Date() })
          .where(eq(pushSubscriptions.id, row.id))
          .catch(() => undefined);
      }),
  );
}

/**
 * Native app devices (#2342). Mirrors fanoutPush, with one difference in
 * what deletes a row: only a token Apple calls dead (410 / BadDeviceToken /
 * Unregistered). There is no strike-out — every other APNs error (wrong
 * topic, wrong key, 429, 5xx) is as likely ours as the device's, and a
 * strike counter would let one bad deploy delete every user's phone. The
 * count is kept for observability only; the app re-registers on launch.
 *
 * No retry, ever: a 429 / 5xx / timeout is logged and the in-app row stays
 * (deadline.ts — an APNs request has no idempotency key either).
 */
async function fanoutNative(
  db: Db,
  userId: string,
  payload: NotificationPayload,
  allow: (preferences: unknown) => boolean,
  quiet: QuietHold,
): Promise<void> {
  // No key for any platform (paper host, self-hosted): skip the query too —
  // a process that can't send has nothing to hold either
  if (!nativePushConfigured('ios')) return;
  const rows = await db.query.devicePushTokens.findMany({
    where: eq(devicePushTokens.userId, userId),
  });
  const sendable = rows.filter((row) => nativePushConfigured(row.platform));
  const notificationId = quiet.notificationId;
  if (notificationId) {
    const held = sendable.filter((row) => quiet.held(row.preferences));
    if (held.length > 0) {
      await db
        .insert(devicePushQuietDeferrals)
        .values(held.map((row) => ({ deviceTokenId: row.id, notificationId })))
        .onConflictDoNothing()
        .catch(logHoldFailure('native', userId, notificationId));
    }
  }
  await Promise.all(
    sendable
      .filter((row) => allow(row.preferences))
      .map(async (row) => {
        const outcome = await sendNativePush(
          {
            platform: row.platform,
            token: row.token,
            environment: row.environment,
          },
          payload,
        );
        await recordNativeOutcome(db, row, outcome, {
          userId,
          what: 'delivery',
        });
      }),
  );
}

/**
 * Writes one native send's outcome back to its row — shared by delivery and
 * the morning digest so the two can't disagree on what deletes a device.
 */
export async function recordNativeOutcome(
  db: Db,
  row: { id: string; token: string; failureCount: number },
  outcome: Awaited<ReturnType<typeof sendNativePush>>,
  context: { userId: string; what: 'delivery' | 'digest' },
): Promise<void> {
  if (outcome.ok) {
    if (row.failureCount > 0) {
      await db
        .update(devicePushTokens)
        .set({ failureCount: 0, lastError: null, lastErrorAt: null })
        .where(eq(devicePushTokens.id, row.id))
        .catch(() => undefined);
    }
    return;
  }
  if (outcome.reason === 'apns_not_configured') return;
  // The token's tail only: it is a delivery address
  console.warn(
    `[notify] native push ${context.what} failed user=${context.userId} device=${row.id} token=${tokenTail(row.token)} status=${outcome.status ?? '-'} timeout=${outcome.timedOut ? 1 : 0} reason=${outcome.reason}`,
  );
  if (outcome.dead) {
    await db
      .delete(devicePushTokens)
      .where(eq(devicePushTokens.id, row.id))
      .catch(() => undefined);
    return;
  }
  await db
    .update(devicePushTokens)
    .set({
      failureCount: sql`${devicePushTokens.failureCount} + 1`,
      lastError: outcome.reason.slice(0, 200),
      lastErrorAt: new Date(),
    })
    .where(eq(devicePushTokens.id, row.id))
    .catch(() => undefined);
}

/**
 * Gets this thread's anchor (first message) in the chat. If none, returns
 * undefined and this notification becomes the new anchor.
 *
 * **Deliberately no expiry**. It used to filter to 7 days, carried over from
 * the "group by position" scheme — there keys were reused (a position closed
 * and reopened kept the same key), so a time window was needed to split
 * them. After switching to per-order keys they're uuids, never reused, and
 * the need to split vanished on the spot, while the harm of a TTL is real:
 * for an option like `BTC-25DEC26` expiring four months out, notifications
 * triggered a week after opening could no longer get a quote block —
 * exactly when "which order is this" matters most.
 */
async function anchorFor(
  db: Db,
  chatId: string,
  threadKey: string,
): Promise<string | undefined> {
  const row = await db.query.telegramThreadAnchors
    .findFirst({
      columns: { messageId: true },
      where: and(
        eq(telegramThreadAnchors.chatId, chatId),
        eq(telegramThreadAnchors.threadKey, threadKey),
      ),
    })
    .catch(() => undefined);
  return row?.messageId;
}

/**
 * Records the anchor. `on conflict do nothing` = **the first one wins
 * naturally**, giving anchor semantics for free, and each thread stays one
 * row forever, not growing with message count.
 *
 * Write failures are always swallowed: the anchor is just a nice-to-have for
 * "can the next one hang under it", and must never cause an already-sent
 * notification to be judged failed.
 */
async function recordAnchor(
  db: Db,
  chatId: string,
  threadKey: string,
  messageId: string,
): Promise<void> {
  await db
    .insert(telegramThreadAnchors)
    .values({ chatId, threadKey, messageId })
    .onConflictDoNothing({
      target: [telegramThreadAnchors.chatId, telegramThreadAnchors.threadKey],
    })
    .catch(() => undefined);
}

async function fanoutTelegram(
  db: Db,
  userId: string,
  payload: NotificationPayload,
  allow: (preferences: unknown) => boolean,
  lang: NotifyLang,
  threadKey: string | undefined,
  quiet: QuietHold,
): Promise<void> {
  const rows = await db.query.telegramBindings.findMany({
    where: and(
      eq(telegramBindings.userId, userId),
      eq(telegramBindings.enabled, true),
    ),
  });
  /**
   * Held, not dropped (#1962): before this a fill at 04:47 never reached the
   * chat at all and the user woke up to silence. The digest pass
   * (quiet-digest.ts) sends these as one summary once the chat's quiet hours
   * end. Only when Telegram is configured — a process that can't send (the
   * paper deployment blanks the token) has nothing to owe.
   */
  const notificationId = quiet.notificationId;
  if (notificationId && telegramConfigured()) {
    const held = rows.filter((row) => quiet.held(row.preferences));
    if (held.length > 0) {
      await db
        .insert(telegramQuietDeferrals)
        .values(held.map((row) => ({ bindingId: row.id, notificationId })))
        .onConflictDoNothing()
        .catch(logHoldFailure('telegram', userId, notificationId));
    }
  }
  await Promise.all(
    rows
      .filter((row) => allow(row.preferences))
      .map(async (row) => {
        /**
         * Anchors are looked up by **(chat, thread)**: message_id is a small
         * per-chat integer, and quoting a DM's id in a group would quote some
         * completely unrelated message.
         */
        const replyTo = threadKey
          ? await anchorFor(db, row.chatId, threadKey)
          : undefined;
        const outcome = await sendTelegramNotification(
          row.chatId,
          {
            title: payload.title,
            body: payload.body,
            url: payload.url,
            lang,
            // The trailing `#hoko_xxxxxxxx` in the body: fallback for the
            // reply chain, still there if the anchor is deleted
            ...(threadKey ? { threadKey } : {}),
          },
          { ...(replyTo ? { replyToMessageId: replyTo } : {}) },
        );
        if (outcome.ok) {
          /**
           * This became the order's first message → it's the anchor (the
           * insert is a no-op if an anchor exists).
           *
           * There's **no way** to know here whether the reply actually
           * attached: when the quoted message is deleted, the adapter's
           * `allow_sending_without_reply` delivers the message anyway, and in
           * the SDK's return object `raw` is always null and `replyTo` always
           * undefined, so both cases are identical field by field (verified).
           * So dead anchors aren't cleaned up and that chain restarts only
           * with the next order — association falls back to the body's
           * hashtag, see threadHashtag in telegram.ts.
           */
          if (threadKey) {
            await recordAnchor(db, row.chatId, threadKey, outcome.messageId);
          }
          if (row.failureCount > 0) {
            await db
              .update(telegramBindings)
              .set({ failureCount: 0, lastErrorAt: null })
              .where(eq(telegramBindings.id, row.id))
              .catch(() => undefined);
          }
          return;
        }
        if (outcome.reason === 'telegram_not_configured') return;
        // A dead link (blocked / kicked from group / account deleted) stops
        // delivery in place but **keeps the row**: the user can see "this
        // Telegram link is disconnected" in the app and re-bind; deleting it
        // would show "never bound" in the UI, and the user wouldn't know why
        // messages suddenly stopped
        if (outcome.dead) {
          console.warn(
            `[notify] disabling telegram binding user=${userId} reason=${outcome.reason}`,
          );
          await db
            .update(telegramBindings)
            .set({ enabled: false, lastErrorAt: new Date() })
            .where(eq(telegramBindings.id, row.id))
            .catch(() => undefined);
          return;
        }
        /**
         * Sporadic failures used to be **completely silent**: no log, and
         * `failure_count` gets reset by the next success (see above), so "this
         * notification never actually went out" was traceable nowhere. The
         * smoke test lost 1 of 8 sent in a row (locally behind a proxy), and
         * the lost one could well be a stop-loss trigger.
         *
         * The in-app list row is still there (emitNotification persists
         * before sending), so the user sees it on opening the app; but **the
         * phone never buzzed**, and only this log line can tell.
         *
         * Unlike the push side, timeouts **count as usual** here: this
         * `failure_count` has no end state; however high it gets it's just an
         * observable (a dead link goes through the `outcome.dead` branch
         * above, stopping delivery but keeping the row). The push side's
         * counter **deletes the subscription** when full, so that side must
         * exclude timeouts.
         */
        console.warn(
          `[notify] telegram delivery failed user=${userId} binding=${row.id} category=${payload.category ?? '-'} reason=${outcome.reason}`,
        );
        await db
          .update(telegramBindings)
          .set({
            failureCount: sql`${telegramBindings.failureCount} + 1`,
            lastErrorAt: new Date(),
          })
          .where(eq(telegramBindings.id, row.id))
          .catch(() => undefined);
      }),
  );
}
