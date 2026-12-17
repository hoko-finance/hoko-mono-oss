import { schema } from '@hoko/db';
import { notificationConfig } from '@hoko/notifications';
import type {
  ApnsEnvironment,
  DevicePushPlatform,
  ListNotificationsResponse,
  NotificationCategory,
  NotificationGroup,
  NotificationItem,
  NotificationPreferences,
  PushSubscriptionInput,
} from '@hoko/schemas';
import {
  NOTIFICATION_GROUPS,
  NOTIFICATION_PAGE_SIZE,
  notificationPreferences,
} from '@hoko/schemas';
import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
} from 'drizzle-orm';
import { db } from './db';
import { decodeCursor, encodeCursor } from './keyset';

const {
  devicePushQuietDeferrals,
  devicePushTokens,
  notifications,
  pushSubscriptions,
  telegramBindings,
} = schema;

/**
 * Local read/write of the in-app notification list and the push subscription
 * ledger.
 *
 * Producing notifications (store + send) is `emitNotification` in
 * `@hoko/notifications` — that part is shared by multiple processes (both
 * api and engine send); this only handles the "user views their own
 * notifications" side.
 */

// ---------- In-app list ----------

/**
 * Cursor-paginated read. Cursor encode/decode reuses the `perp-activity`
 * scheme (base64url of `(timestamp, id)`, opaque to the client) rather than a
 * new format — the fate of two coexisting cursor formats is that someday
 * someone feeds A's cursor to B's decoder and silently gets the first page
 * back.
 *
 * `notifications.created_at` is `timestamptz(3)`, aligned with the cursor's
 * millisecond precision, so the tie-break branch `created_at = <cursor>` can
 * actually hit (with the default microsecond precision, rows within the same
 * millisecond would be skipped wholesale; see the column comment).
 */
export async function listNotifications(
  userId: string,
  opts: {
    cursor?: string;
    /**
     * Page size; defaults to NOTIFICATION_PAGE_SIZE. The schema already
     * clamps to 1..200; this is just a fallback
     */
    limit?: number;
    category?: NotificationCategory;
    group?: NotificationGroup;
    unread?: boolean;
  },
): Promise<ListNotificationsResponse> {
  const cursor = decodeCursor(opts.cursor);
  const pageSize =
    opts.limit && Number.isFinite(opts.limit)
      ? Math.min(Math.max(Math.trunc(opts.limit), 1), 200)
      : NOTIFICATION_PAGE_SIZE;
  // Groups are expanded into category sets on the server: if the frontend
  // fetched a page and filtered it itself, a page that happened to be all
  // fill reports would show an empty list with no next page when switching
  // to "跟单" (Copy trading) — filtering and pagination must be on the same
  // side
  const groupCategories =
    !opts.category && opts.group ? NOTIFICATION_GROUPS[opts.group] : null;
  const filters = [
    eq(notifications.userId, userId),
    ...(opts.category ? [eq(notifications.category, opts.category)] : []),
    ...(groupCategories
      ? [inArray(notifications.category, [...groupCategories])]
      : []),
    ...(opts.unread ? [isNull(notifications.readAt)] : []),
    ...(cursor?.ts
      ? [
          or(
            lt(notifications.createdAt, cursor.ts),
            and(
              eq(notifications.createdAt, cursor.ts),
              lt(notifications.id, cursor.id),
            ),
          ) as ReturnType<typeof or>,
        ]
      : []),
  ];

  // Fetch one extra row to tell whether there's a next page, saving a
  // count(*)
  const rows = await db.query.notifications.findMany({
    where: and(...filters),
    orderBy: [desc(notifications.createdAt), desc(notifications.id)],
    limit: pageSize + 1,
  });
  const page = rows.slice(0, pageSize);
  const last = page.at(-1);

  return {
    items: page.map(toItem),
    // Unread count is independent of this page's filter: the top-bar red dot
    // asks "how many unread in total", and must not become the copy-trading
    // unread count just because the user is sitting on the "跟单" (Copy
    // trading) filter
    unreadCount: await unreadCount(userId),
    nextCursor:
      rows.length > pageSize && last
        ? encodeCursor(last.createdAt, last.id)
        : null,
  };
}

function toItem(row: typeof notifications.$inferSelect): NotificationItem {
  return {
    id: row.id,
    category: row.category,
    title: row.title,
    body: row.body,
    url: row.url,
    readAt: row.readAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function unreadCount(userId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(notifications)
    .where(and(eq(notifications.userId, userId), isNull(notifications.readAt)));
  return row?.n ?? 0;
}

/**
 * Mark as read. No ids = mark all read.
 *
 * `read_at is null` is a **required** condition, not an optimization:
 * without it "mark all read" would reset the timestamps of rows read three
 * months ago to now, flattening any future sorting/stats by read time.
 */
export async function markNotificationsRead(
  userId: string,
  ids: string[] | undefined,
): Promise<{ updated: number; unreadCount: number }> {
  if (ids && ids.length === 0) {
    return { updated: 0, unreadCount: await unreadCount(userId) };
  }
  const updated = await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(
      and(
        eq(notifications.userId, userId),
        isNull(notifications.readAt),
        ...(ids ? [inArray(notifications.id, ids)] : []),
      ),
    )
    .returning({ id: notifications.id });
  return { updated: updated.length, unreadCount: await unreadCount(userId) };
}

// ---------- Push subscription ledger ----------

/**
 * Upsert a push endpoint.
 *
 * `endpoint` is a globally unique key, and on conflict **ownership
 * changes**: when a different user logs in on the same device the browser
 * endpoint stays the same; if two rows coexisted keyed by
 * `(user_id, endpoint)`, the previous user's notifications would be pushed
 * to the next person's device. This is the easiest thing in this module to
 * get wrong and the hardest to catch in tests.
 */
export async function upsertPushSubscription(
  userId: string,
  subscription: PushSubscriptionInput,
  preferences: NotificationPreferences | undefined,
): Promise<void> {
  const now = new Date();
  await db
    .insert(pushSubscriptions)
    .values({
      userId,
      endpoint: subscription.endpoint,
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth,
      preferences: preferences ?? {},
      lastSeenAt: now,
    })
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: {
        userId,
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
        // Keep the stored preferences when none are given: SW-side
        // resubscribe requests carry no preferences, and overwriting with
        // `{}` would quietly reset all of the user's toggles to default
        ...(preferences ? { preferences } : {}),
        // UA plaintext is no longer stored (#878); cleared proactively on
        // conflict, so values written by old api during the deploy window
        // also vanish on the next resubscribe
        userAgent: null,
        lastSeenAt: now,
        failureCount: 0,
        lastErrorAt: null,
      },
    });
  await trimPushSubscriptions(userId);
}

/**
 * Clear leftover UA plaintext in the DB (#883); returns the number of rows
 * cleared. Called once by the hosted edition's daily privacy retention
 * cleanup.
 *
 * Migration 0062 cleared existing rows once, but migrations run before api:
 * **new** subscriptions handled by old api during the deploy window still
 * write the UA, and the upsert above only clears on conflict (same endpoint
 * resubscribing). #879 (drop the column) was decided against, and no other
 * step clears it again, so it hangs off the daily task as a fallback — which
 * also upholds the public promise "no UA plaintext in the DB": if some path
 * writes it back in the future, it's cleared the next day. The table is only
 * "users × devices" in size; one UPDATE.
 */
export async function clearPushSubscriptionUserAgents(): Promise<number> {
  const cleared = await db
    .update(pushSubscriptions)
    .set({ userAgent: null })
    .where(isNotNull(pushSubscriptions.userAgent))
    .returning({ id: pushSubscriptions.id });
  return cleared.length;
}

/**
 * Max push endpoints kept per user. A person's real device count won't reach
 * two digits; uncapped, every notification fans out to all endpoints, and
 * registering thousands of endpoints would amplify one notification into
 * thousands of outbound requests. Excess is evicted oldest by lastSeenAt —
 * the one that hasn't checked in the longest is most likely long dead.
 */
const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 20;

async function trimPushSubscriptions(userId: string): Promise<void> {
  const stale = await db
    .select({ id: pushSubscriptions.id })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, userId))
    .orderBy(desc(pushSubscriptions.lastSeenAt))
    .offset(MAX_PUSH_SUBSCRIPTIONS_PER_USER);
  if (stale.length === 0) return;
  await db.delete(pushSubscriptions).where(
    inArray(
      pushSubscriptions.id,
      stale.map((r) => r.id),
    ),
  );
}

/**
 * Claim path for `pushsubscriptionchange`: **unauthenticated**.
 *
 * When the browser rotates a subscription the page may not even be open,
 * and the SW can't get a Privy token, so ownership can only be claimed by
 * the old endpoint. This path is therefore treated as external input:
 * - an old endpoint not found is **silently dropped** with no user info
 *   echoed (otherwise it becomes a probe that "trades an endpoint string for
 *   whether a user exists");
 * - only the endpoint may change, **never the preferences** (getting hold of
 *   an old endpoint and changing someone else's toggles is unacceptable).
 *
 * @returns Whether ownership was actually claimed
 */
export async function claimPushSubscription(
  previousEndpoint: string,
  subscription: PushSubscriptionInput,
): Promise<boolean> {
  const previous = await db.query.pushSubscriptions.findFirst({
    where: eq(pushSubscriptions.endpoint, previousEndpoint),
  });
  if (!previous) return false;
  // Browser subscription rotation never changes push service: old and new
  // endpoints must be on the same host. Without this check, anyone holding
  // an old endpoint string could redirect someone else's notifications to an
  // endpoint they registered
  if (!samePushService(previous.endpoint, subscription.endpoint)) return false;
  if (previous.endpoint !== subscription.endpoint) {
    // The new endpoint may already exist (browser subscribed first, raised
    // the event later); delete it first to avoid a unique-key collision
    await db
      .delete(pushSubscriptions)
      .where(eq(pushSubscriptions.endpoint, subscription.endpoint));
  }
  await db
    .update(pushSubscriptions)
    .set({
      endpoint: subscription.endpoint,
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth,
      lastSeenAt: new Date(),
      failureCount: 0,
      lastErrorAt: null,
    })
    .where(eq(pushSubscriptions.id, previous.id));
  return true;
}

function samePushService(a: string, b: string): boolean {
  try {
    return new URL(a).host === new URL(b).host;
  } catch {
    return false;
  }
}

/**
 * Delete a ledger row. Deleted by `(user_id, endpoint)` rather than endpoint
 * alone: the endpoint string comes from the request body, and deleting by it
 * alone would mean "anyone who knows the endpoint string can turn off anyone's
 * push".
 */
export async function deletePushSubscription(
  userId: string,
  endpoint: string,
): Promise<void> {
  await db
    .delete(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.userId, userId),
        eq(pushSubscriptions.endpoint, endpoint),
      ),
    );
}

/**
 * Write the latest preference snapshot to **all** of the user's delivery
 * targets (push endpoints + native app devices + Telegram chats).
 *
 * Each delivery target stores its own copy rather than joining one of the
 * user's settings: the send side thus is always just "read this row, decide
 * by this row", without needing to know whether another channel exists (a
 * user may well bind only Telegram and never enable browser push). The cost
 * is one extra write here; well worth it.
 */
export async function syncNotificationPreferences(
  userId: string,
  preferences: NotificationPreferences,
): Promise<void> {
  await Promise.all([
    db
      .update(pushSubscriptions)
      .set({ preferences })
      .where(eq(pushSubscriptions.userId, userId)),
    db
      .update(devicePushTokens)
      .set({ preferences })
      .where(eq(devicePushTokens.userId, userId)),
    db
      .update(telegramBindings)
      .set({ preferences })
      .where(eq(telegramBindings.userId, userId)),
  ]);
}

/**
 * The user's preferences (server is authoritative): the copy from the most
 * recently reported push endpoint, then the most recently registered native
 * device, then the Telegram binding's copy. **An empty snapshot `{}` counts as none** — rows
 * registered via the SW resubscribe path carry no preferences, and
 * backfilling the frontend with it as "the user's choice" would wipe all of
 * the user's toggles to default.
 *
 * New Telegram bindings use it as the initial value; `GET /preferences` lets
 * the frontend take it as authoritative on entry.
 */
export async function latestPreferences(
  userId: string,
): Promise<NotificationPreferences | null> {
  const pushRows = await db
    .select({ preferences: pushSubscriptions.preferences })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, userId))
    .orderBy(desc(pushSubscriptions.lastSeenAt))
    .limit(5);
  const deviceRows = await db
    .select({ preferences: devicePushTokens.preferences })
    .from(devicePushTokens)
    .where(eq(devicePushTokens.userId, userId))
    .orderBy(desc(devicePushTokens.updatedAt))
    .limit(5);
  const tgRows = await db
    .select({ preferences: telegramBindings.preferences })
    .from(telegramBindings)
    .where(eq(telegramBindings.userId, userId))
    .limit(5);
  for (const row of [...pushRows, ...deviceRows, ...tgRows]) {
    const parsed = notificationPreferences.safeParse(row.preferences);
    if (parsed.success && hasUserChoice(row.preferences)) return parsed.data;
  }
  return null;
}

function hasUserChoice(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const categories = (raw as { categories?: unknown }).categories;
  return (
    'quietHours' in raw ||
    (!!categories &&
      typeof categories === 'object' &&
      Object.keys(categories).length > 0)
  );
}

// ---------- Native app devices (#2342) ----------

/**
 * Max app installs kept per user, same reasoning as
 * MAX_PUSH_SUBSCRIPTIONS_PER_USER: every notification fans out to each, so
 * an unbounded list is an amplifier. Oldest registration goes first.
 */
const MAX_DEVICE_TOKENS_PER_USER = 20;

/**
 * Register (or re-register) an app install's push token. Idempotent — the
 * app calls this on every launch.
 *
 * `(platform, token)` is the key and on conflict **ownership moves**, as
 * with Web Push endpoints: the same phone signed into another account keeps
 * its token, and two rows would put the previous user's fills on the next
 * person's lock screen. A moved token starts over: the new owner's
 * preferences, a clean error record, and nothing the previous owner had
 * held for the morning digest (that is also re-checked on flush).
 *
 * Preferences: the ones sent, else — for a new row or a moved one — the
 * user's latest (`latestPreferences`), so a new phone doesn't start out
 * ignoring the quiet hours the user set on the web. A re-registration
 * without preferences keeps what the row has.
 */
export async function upsertDevicePushToken(
  userId: string,
  input: {
    platform: DevicePushPlatform;
    token: string;
    environment?: ApnsEnvironment | undefined;
    bundleId?: string | undefined;
    appVersion?: string | undefined;
    preferences?: NotificationPreferences | undefined;
  },
): Promise<void> {
  const environment =
    input.environment ??
    notificationConfig().apns?.defaultEnvironment ??
    'production';
  const existing = await db.query.devicePushTokens.findFirst({
    columns: { id: true, userId: true },
    where: and(
      eq(devicePushTokens.platform, input.platform),
      eq(devicePushTokens.token, input.token),
    ),
  });
  const moved = existing !== undefined && existing.userId !== userId;
  let preferences = input.preferences;
  if (!preferences && (!existing || moved)) {
    preferences = (await latestPreferences(userId)) ?? undefined;
  }
  const now = new Date();
  await db.transaction(async (tx) => {
    if (moved && existing) {
      await tx
        .delete(devicePushQuietDeferrals)
        .where(eq(devicePushQuietDeferrals.deviceTokenId, existing.id));
    }
    await tx
      .insert(devicePushTokens)
      .values({
        userId,
        platform: input.platform,
        token: input.token,
        environment,
        bundleId: input.bundleId ?? null,
        appVersion: input.appVersion ?? null,
        preferences: preferences ?? {},
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [devicePushTokens.platform, devicePushTokens.token],
        set: {
          userId,
          environment,
          bundleId: input.bundleId ?? null,
          appVersion: input.appVersion ?? null,
          // A moved token never keeps the previous owner's switches
          ...(preferences ? { preferences } : moved ? { preferences: {} } : {}),
          updatedAt: now,
          failureCount: 0,
          lastError: null,
          lastErrorAt: null,
        },
      });
  });
  await trimDevicePushTokens(userId);
}

async function trimDevicePushTokens(userId: string): Promise<void> {
  const stale = await db
    .select({ id: devicePushTokens.id })
    .from(devicePushTokens)
    .where(eq(devicePushTokens.userId, userId))
    .orderBy(desc(devicePushTokens.updatedAt))
    .offset(MAX_DEVICE_TOKENS_PER_USER);
  if (stale.length === 0) return;
  await db.delete(devicePushTokens).where(
    inArray(
      devicePushTokens.id,
      stale.map((r) => r.id),
    ),
  );
}

/**
 * Remove an install's token (sign-out, push switched off in the app). By
 * `(user_id, platform, token)`: the token comes from the request body, and
 * deleting by it alone would let anyone who learned it turn off someone
 * else's notifications. A token that isn't the caller's is a silent no-op.
 */
export async function deleteDevicePushToken(
  userId: string,
  platform: DevicePushPlatform,
  token: string,
): Promise<void> {
  await db
    .delete(devicePushTokens)
    .where(
      and(
        eq(devicePushTokens.userId, userId),
        eq(devicePushTokens.platform, platform),
        eq(devicePushTokens.token, token),
      ),
    );
}
