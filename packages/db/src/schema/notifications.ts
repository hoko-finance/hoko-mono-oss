import { sql } from 'drizzle-orm';
import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { hoko, notificationCategoryEnum } from './hoko';
import { users } from './users';

/**
 * The notification module's three tables: in-app list, Web Push endpoint
 * registry, Telegram chat registry.
 *
 * The in-app list and outbound delivery are two outlets of **the same event**
 * — a `notifications` row is both the record and the sole dedup criterion
 * (`dedupe_key`). Splitting them would inevitably grow two category schemes
 * and two dedup logics.
 */

/**
 * In-app notification list. Event sources write this table; outbound delivery
 * (Push/Telegram) is a side effect after a successful write.
 *
 * `(user_id, dedupe_key)` uniqueness is the foundation of the whole module:
 * event sources mostly fire repeatedly (the sync chain scans every 60s,
 * conditional order crash recovery replays, expiry reminders see the same
 * position every round), so inserts are always `on conflict do nothing`, and
 * **delivery happens only if the insert went in** — one row and one push per
 * event. The dedup key is supplied by the event source, e.g.
 * `fill:{orderId}:{filledQty}`, `expiry:{positionId}:24h`.
 */
export const notifications = hoko.table(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    category: notificationCategoryEnum('category').notNull(),
    title: text('title').notNull(),
    body: text('body'),
    /**
     * **In-app relative path** to navigate to on click; passed through
     * sanitizeNotificationPath before writing
     */
    url: text('url'),
    dedupeKey: text('dedupe_key').notNull(),
    /**
     * Thread key. Three namespaces; builders in thread-key.ts of
     * `@hoko/notifications`:
     * - `option:{acctId}:{symbol}` — **options by contract**. The symbol
     *   carries expiry and strike, so one contract on one account is a
     *   complete thread (buy → TP/SL execution → close → near expiry), capped
     *   at expiry. A close order the user placed themselves has nothing
     *   pointing back to the opening order, so grouping by order left it as
     *   its own thread — which is exactly why it changed to by-contract;
     * - `order:{opening order id}` — **perps etc. by order**. A perp
     *   position's identity is the 4-tuple (account, symbol, side,
     *   marginMode), symbol being just one dimension; by-contract would merge
     *   long/short and cross/isolated into one thread with no expiry cap, so
     *   the thread would grow forever;
     * - perp position events (liquidation alerts, protection without a
     *   parent order) go on the thread of the position's current **round**
     *   (perp_position_epochs): the `order:` thread of the Hoko order that
     *   opened it, or `position:{acctId}:{symbol}:{side}:{marginMode}:{epochMs}`
     *   for a position held before rounds existed. Without the round every
     *   later position in the slot quoted the first one's messages; a round
     *   opened outside Hoko gets no position notices at all.
     *
     * Orthogonal to `dedupe_key`: the dedup key answers "was this sent
     * already", the thread key answers "which trade does this belong to".
     * Delivery uses it to hang Telegram messages on the same reply chain (see
     * telegram_thread_anchors), and the in-app list can collapse by it.
     *
     * Nullable: existing rows predating this column have none, and not every
     * event kind can be grouped.
     */
    threadKey: text('thread_key'),
    readAt: timestamp('read_at', { withTimezone: true }),
    /**
     * Millisecond precision (`(3)`) is a **prerequisite for cursor
     * pagination**, not a casual embellishment.
     *
     * The cursor timestamp is `Date.getTime()` (ms), and the keyset
     * predicate's tie-break branch is `created_at = <cursor time>`; but
     * `now()` is natively microseconds, so without declared precision that
     * equality branch never matches — rows with smaller microseconds within
     * the same millisecond get skipped wholesale when paging. Same origin and
     * reasoning as `orders.created_at` (see the comment there).
     */
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('notifications_user_dedupe_uq').on(t.userId, t.dedupeKey),
    // Supporting index for keyset pagination: column order matches ORDER BY
    // created_at DESC, id DESC, otherwise every page sorts the user's whole
    // partition
    index('notifications_user_created_idx').on(
      t.userId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    // Unread count is asked by the top-bar red dot on every visit, so it uses a
    // partial index instead of a full count
    index('notifications_user_unread_idx')
      .on(t.userId)
      .where(sql`${t.readAt} is null`),
    // Fetch all notifications of one trade by thread key (in-app list
    // collapsing, troubleshooting replay)
    index('notifications_user_thread_idx')
      .on(t.userId, t.threadKey)
      .where(sql`${t.threadKey} is not null`),
  ],
);

/**
 * **Anchor** registry for Telegram reply chains: the first message of a thread
 * in a given chat.
 *
 * Later notifications in the same thread all point `reply_parameters` at it,
 * so one trade's messages form a chain in the chat, and tapping the quote
 * block jumps back to the opening message.
 *
 * ## Three non-obvious design choices
 *
 * **The primary key must include `chat_id`**. Telegram message_id is a small
 * integer **per chat** (observed as consecutive 86 / 87 / 88 within one chat)
 * and meaningless across chats; a user may well bind both a private chat and
 * a team group at once, each with its own numbering. Keying only on
 * thread_key would quote a private-chat id in the group, pointing at some
 * completely unrelated message.
 *
 * **Store the anchor, not the latest message**. Writes are always
 * `on conflict do nothing` — the first one naturally wins, anchor semantics
 * come for free, and each thread only ever has one row, not growing with
 * message count. Quoting the anchor rather than the previous message also
 * reads better: Telegram shows only one level of quote, so the quote is
 * always the informative "已成交 · 开仓" (Filled · Open) message, not another
 * alert.
 *
 * **Anchors have no expiry** (the read side fetches by primary key only, see
 * anchorFor in emit.ts). The TTL was carried over from the "group by
 * position" design — keys were reused then and had to be split by time
 * window; after switching to by-order, keys are uuids, never reused, and the
 * need to split vanished, while the harm of a TTL is real: for an option like
 * `BTC-25DEC26` expiring four months out, notifications triggered a week after
 * opening would no longer get a quote block — precisely when "which trade is
 * this" matters most. `created_at` is kept only for a future cleanup scan,
 * not the read path.
 */
export const telegramThreadAnchors = hoko.table(
  'telegram_thread_anchors',
  {
    /**
     * Telegram chat id (same source as telegram_bindings.chat_id; negative for
     * groups, hence stored as text)
     */
    chatId: text('chat_id').notNull(),
    /** Same as notifications.thread_key */
    threadKey: text('thread_key').notNull(),
    /**
     * Telegram message_id within that chat (small integer, stored as text so
     * the two places don't disagree)
     */
    messageId: text('message_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.chatId, t.threadKey] }),
    // Cleanup scan for stale anchors (delete by time range), not for the read
    // path — reads use the primary key
    index('telegram_thread_anchors_created_idx').on(t.createdAt),
  ],
);

/**
 * Device-level Web Push endpoint registry.
 *
 * `endpoint` is unique rather than `(user_id, endpoint)`: when a different
 * user logs in on the same device the endpoint stays the same, so ownership
 * must be **reassigned** rather than two rows coexisting — otherwise the
 * previous user's notifications would be pushed to the next person's device.
 */
export const pushSubscriptions = hoko.table(
  'push_subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    /**
     * Preference snapshot (category toggles + do-not-disturb + user timezone
     * offset). Filtered on before sending: Chrome requires `userVisibleOnly`
     * subscriptions to show a notification on receipt, and silently dropping
     * by toggle in the SW is judged as abuse, so filtering can only be done
     * server-side.
     */
    preferences: jsonb('preferences').notNull().default({}),
    /**
     * **Deprecated, always null** (#878): it used to store the raw UA string
     * and had no readers anywhere in the repo. The privacy policy states device
     * info is stored only as hashes, and this column slipped through. A
     * migration cleared existing values and writers have stopped writing.
     * **The column is kept, not dropped** (#879 decision): always null with no
     * readers, it does no harm; dropping it would require a separate release
     * with "migration ordered after api / engine" — the notifications package's
     * findMany has no column list, so processes still running the old schema
     * would select this column and fail every push.
     */
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    /**
     * Consecutive failure count; 410/404 delete the row immediately, other
     * errors accumulate up to a threshold before deletion
     */
    failureCount: integer('failure_count').notNull().default(0),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('push_subscriptions_endpoint_uq').on(t.endpoint),
    index('push_subscriptions_user_idx').on(t.userId),
  ],
);

/**
 * Telegram chat registry.
 *
 * `chat_id` is unique, for the same reason as `push_subscriptions.endpoint`: a
 * Telegram chat can belong to only one Hoko user, and binding by someone else
 * reassigns ownership. Conversely a user can have several (one private chat +
 * one team group), so `user_id` isn't unique.
 */
export const telegramBindings = hoko.table(
  'telegram_bindings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    /**
     * Telegram chat id. Negative for groups, hence text rather than bigint so
     * the two places don't disagree
     */
    chatId: text('chat_id').notNull(),
    chatType: text('chat_type', {
      enum: ['private', 'group', 'supergroup', 'channel'],
    })
      .notNull()
      .default('private'),
    /**
     * Telegram user id that initiated the binding (equals chat_id for private
     * chats; the operator for groups)
     */
    telegramUserId: text('telegram_user_id'),
    /**
     * @username or name, only for display recognition; never an ownership
     * criterion
     */
    displayName: text('display_name'),
    /** The user can keep the binding but temporarily turn off delivery */
    enabled: boolean('enabled').notNull().default(true),
    /**
     * Preference snapshot, semantics identical to
     * `push_subscriptions.preferences`.
     *
     * Deliberately redundant rather than joining one of the user's push
     * subscriptions: Telegram is an **independent** delivery channel, and a
     * user may well bind only Telegram and never enable browser push (then
     * there are no subscription rows at all). With each delivery endpoint
     * carrying its own snapshot for sending, the send side is always just
     * "read this row, decide by this row", without needing to know whether the
     * other channel exists.
     */
    preferences: jsonb('preferences').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    failureCount: integer('failure_count').notNull().default(0),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('telegram_bindings_chat_uq').on(t.chatId),
    index('telegram_bindings_user_idx').on(t.userId),
  ],
);

/**
 * Telegram messages **held back by quiet hours**, waiting for the morning
 * digest (#1962; the Web Push twin is `push_quiet_deferrals` below).
 *
 * Before this table a notification that fell inside a chat's quiet hours
 * (local 23:00–08:00, on by default) simply never reached Telegram: the
 * in-app row was there, but a night of fills produced no message at all, and
 * waking up to an empty chat reads exactly like "notifications are broken"
 * (2026-12-04: five live fills between 04:47 and 07:19 Beijing time, zero
 * delivery failures in the logs — nothing had been attempted).
 *
 * One row per (chat binding, notification): only what quiet hours alone
 * stopped — a category the user switched off is not held (that was their
 * choice), and `liq` / urgent events went out at the time anyway. The api's
 * digest pass claims a binding's rows with `DELETE … RETURNING` once that
 * chat's local time is out of quiet hours and sends one summary; the delete
 * **is** the claim, so two passes racing can't both send it.
 *
 * Per binding rather than per user: each chat carries its own preference
 * snapshot (time zone, category toggles), so "is it morning yet" and "is this
 * category still wanted" are answered per chat, the same way delivery is.
 * Both foreign keys cascade — an unbound chat or a deleted notification has
 * nothing left to send.
 */
export const telegramQuietDeferrals = hoko.table(
  'telegram_quiet_deferrals',
  {
    bindingId: uuid('binding_id')
      .notNull()
      .references(() => telegramBindings.id, { onDelete: 'cascade' }),
    notificationId: uuid('notification_id')
      .notNull()
      .references(() => notifications.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.bindingId, t.notificationId] })],
);

/**
 * Web Push's twin of `telegram_quiet_deferrals` (#1962): notifications quiet
 * hours held back from one push subscription (device), sent as one system
 * notification once that device's quiet hours end. Same claim rule (the
 * digest pass's `DELETE … RETURNING`), same cascades — a dropped endpoint has
 * nowhere to deliver.
 *
 * Its own table rather than a channel column on the Telegram one: each row
 * points at a different registry, and only a real foreign key gives the
 * cascade that clears pending rows when a dead endpoint is deleted.
 */
export const pushQuietDeferrals = hoko.table(
  'push_quiet_deferrals',
  {
    subscriptionId: uuid('subscription_id')
      .notNull()
      .references(() => pushSubscriptions.id, { onDelete: 'cascade' }),
    notificationId: uuid('notification_id')
      .notNull()
      .references(() => notifications.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.subscriptionId, t.notificationId] })],
);

/**
 * Native app push tokens (#2342, epic #2345): one row per device install of
 * the iOS app (APNs). The native twin of `push_subscriptions` — the iOS
 * shell is a WKWebView, and Web Push there only works for a PWA added to
 * the home screen, so the App Store build needs APNs to reach the phone.
 *
 * `(platform, token)` is unique rather than `(user_id, token)`, for the same
 * reason as `push_subscriptions.endpoint`: when someone else logs in on the
 * same phone the token stays the same, so ownership is **reassigned** — two
 * rows would push the previous user's fills to the next person's lock
 * screen.
 *
 * `platform` is a text enum (not a pg enum) so another platform (Android /
 * FCM, #2386) is an app-side change with no migration.
 *
 * `environment` is recorded per token, not configured per server: a
 * TestFlight / App Store build gets **production** tokens and an Xcode debug
 * build **sandbox** ones, and a token sent to the other host is rejected as
 * BadDeviceToken. The app knows which build it is; the server can't guess.
 */
export const devicePushTokens = hoko.table(
  'device_push_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    platform: text('platform', { enum: ['ios'] }).notNull(),
    /** APNs device token (hex). A delivery address: never logged whole */
    token: text('token').notNull(),
    environment: text('environment', {
      enum: ['production', 'sandbox'],
    }).notNull(),
    /**
     * What the app reported, for diagnosis only: the APNs topic always comes
     * from the server's `APNS_BUNDLE_ID`, never from a client
     */
    bundleId: text('bundle_id'),
    appVersion: text('app_version'),
    /**
     * Preference snapshot, same semantics as `push_subscriptions.preferences`
     * (category switches, quiet hours, time zone) and kept in step by the
     * same preference sync
     */
    preferences: jsonb('preferences').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Last (re-)registration; the app registers on every launch */
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    /**
     * Consecutive failures, observability only: dead tokens (410 /
     * BadDeviceToken / Unregistered) are deleted at once, and nothing else
     * deletes a row — a server-side misconfiguration (wrong topic, wrong
     * key) would otherwise wipe every user's device
     */
    failureCount: integer('failure_count').notNull().default(0),
    /** Last APNs reason (`TooManyRequests`, `timeout`, …), no token in it */
    lastError: text('last_error'),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('device_push_tokens_platform_token_uq').on(t.platform, t.token),
    index('device_push_tokens_user_idx').on(t.userId),
  ],
);

/**
 * The native twin of `push_quiet_deferrals` (#1962): notifications quiet
 * hours held back from one app install, sent as one digest once that
 * device's quiet hours end. Same claim rule and cascades.
 */
export const devicePushQuietDeferrals = hoko.table(
  'device_push_quiet_deferrals',
  {
    deviceTokenId: uuid('device_token_id').notNull(),
    notificationId: uuid('notification_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.deviceTokenId, t.notificationId] }),
    // Named explicitly: drizzle's generated name for the first one is 68
    // characters, and Postgres silently truncates identifiers past 63 — the
    // constraint's real name would no longer match the snapshot
    foreignKey({
      name: 'device_push_quiet_deferrals_token_fk',
      columns: [t.deviceTokenId],
      foreignColumns: [devicePushTokens.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'device_push_quiet_deferrals_notification_fk',
      columns: [t.notificationId],
      foreignColumns: [notifications.id],
    }).onDelete('cascade'),
  ],
);
