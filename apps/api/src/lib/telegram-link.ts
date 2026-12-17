import { randomBytes } from 'node:crypto';
import { schema } from '@hoko/db';
import {
  nt,
  resolveUserLang,
  startTelegramInbound,
  type TelegramChatContext,
  type TelegramInbound,
  telegramBotUserName,
  telegramConfigured,
  telegramDeepLink,
  telegramInboundMode,
} from '@hoko/notifications';
import type { TelegramLinkCode, TelegramStatus } from '@hoko/schemas';
import { and, eq } from 'drizzle-orm';
import { db } from './db';
import { extendLock } from './lock';
import { latestPreferences } from './notifications';
import { redis } from './redis';

const { telegramBindings, users } = schema;

/**
 * Telegram binding: issuing/redeeming one-time codes, adding/removing binding
 * records, and the lifecycle of the Bot's inbound path.
 *
 * The flow is deliberately "the app issues a code → the user sends it to the
 * Bot" rather than the reverse (the Bot issues a code → the user pastes it
 * back into the app): the latter makes the user paste back and forth between
 * two apps, while the former needs just one tap on a deep link
 * (`t.me/<bot>?start=<code>`; Telegram sends the code as the `/start`
 * argument automatically), completing in a single tap on mobile.
 */

// ---------- One-time codes ----------

/**
 * A code lives only 10 minutes in Redis and is **burned on use**.
 *
 * Why not persisted: it's the credential for "who your trade notifications
 * can be pushed to"; keeping it long-term has no benefit and adds one more
 * sensitive asset needing expiry cleanup. 10 minutes is enough for "tap the
 * button → switch to Telegram → send", yet short enough that a glimpsed code
 * is practically useless.
 */
const LINK_CODE_TTL_MS = 10 * 60_000;
const LINK_CODE_PREFIX = 'tg:link:';

/**
 * 24 uppercase base32 chars (without the confusable 0/O/1/I) — it may well be
 * read aloud or typed by hand
 */
function generateCode(): string {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  // The 32-char alphabet divides 256 evenly, so byte % 32 has no modulo bias
  return [...randomBytes(12)].map((b) => alphabet.charAt(b % 32)).join('');
}

export async function issueTelegramLinkCode(
  userId: string,
): Promise<TelegramLinkCode> {
  const code = generateCode();
  await redis.set(
    `${LINK_CODE_PREFIX}${code}`,
    userId,
    'PX',
    LINK_CODE_TTL_MS,
    'NX',
  );
  return {
    code,
    deepLink: telegramDeepLink(code),
    botUserName: telegramBotUserName(),
    expiresAt: new Date(Date.now() + LINK_CODE_TTL_MS).toISOString(),
  };
}

/**
 * Redeem: `GETDEL` is atomic, so if the same code is sent twice concurrently
 * only one gets the userId. On Redis too old for GETDEL it degrades to
 * get + del — that path has a very narrow duplicate window, but binding the
 * same chat twice is idempotent in itself (`chat_id` is unique, the second
 * goes through upsert), so the consequence is just one extra write, not
 * binding the wrong person.
 */
async function burnCode(code: string): Promise<string | null> {
  const key = `${LINK_CODE_PREFIX}${code}`;
  try {
    return await redis.getdel(key);
  } catch {
    const userId = await redis.get(key);
    if (userId) await redis.del(key);
    return userId;
  }
}

// ---------- Binding records ----------

export async function telegramStatusFor(
  userId: string,
): Promise<TelegramStatus> {
  const rows = telegramConfigured()
    ? await db.query.telegramBindings.findMany({
        where: eq(telegramBindings.userId, userId),
      })
    : [];
  return {
    configured: telegramConfigured(),
    botUserName: telegramBotUserName(),
    bindings: rows.map((row) => ({
      id: row.id,
      displayName: row.displayName,
      chatType: row.chatType,
      enabled: row.enabled,
      createdAt: row.createdAt.toISOString(),
      lastErrorAt: row.lastErrorAt?.toISOString() ?? null,
    })),
  };
}

export async function setTelegramBindingEnabled(
  userId: string,
  id: string,
  enabled: boolean,
): Promise<boolean> {
  const updated = await db
    .update(telegramBindings)
    .set({
      enabled,
      // Re-enabling means "the user believes the link has recovered": clear
      // the broken-link traces, or the UI would keep showing an error long
      // since resolved
      ...(enabled ? { failureCount: 0, lastErrorAt: null } : {}),
    })
    .where(
      and(eq(telegramBindings.userId, userId), eq(telegramBindings.id, id)),
    )
    .returning({ id: telegramBindings.id });
  return updated.length > 0;
}

export async function deleteTelegramBinding(
  userId: string,
  id: string,
): Promise<boolean> {
  const deleted = await db
    .delete(telegramBindings)
    .where(
      and(eq(telegramBindings.userId, userId), eq(telegramBindings.id, id)),
    )
    .returning({ id: telegramBindings.id });
  return deleted.length > 0;
}

// ---------- Inbound commands ----------

/**
 * In an unbound chat, **Chinese and English side by side**, not one or the
 * other by language.
 *
 * These few lines are exactly the one place where language can't be read:
 * the chat isn't bound to any account yet, so `users.lang` doesn't apply,
 * and Telegram's `language_code` is the sender's client setting, not
 * necessarily the language they chose in Hoko. Since we can't guess right,
 * write both — this path is taken once in a lifetime, and a few extra lines
 * beat half the users not understanding. Replies after binding can read the
 * account language and are no longer side by side.
 */
const HELP_TEXT = [
  '这是 Hoko 的通知机器人。',
  '要接收通知，请在 Hoko 网页版的「通知中心 → Telegram 通知」里点「绑定 Telegram」，',
  '再点那里给出的链接回到这个对话即可。',
  '',
  'This is the Hoko notification bot.',
  'To receive notifications, open Notifications → Telegram in the Hoko web app,',
  'tap “Link Telegram”, then follow the link it gives you back to this chat.',
  '',
  '可用命令 / Commands:',
  '/status — 查看本会话的绑定状态 / show this chat’s link status',
  '/stop — 解除本会话的绑定 / unlink this chat',
].join('\n');

/**
 * `/start <code>`: redeem the code and create the binding.
 *
 * `chat_id` is unique; on conflict **ownership is reassigned** (same reason
 * as the push endpoint: a Telegram chat can belong to only one Hoko user;
 * binding by someone else means a different person, and two coexisting rows
 * would send the previous user's fill reports to the next one).
 * Preferences for the new binding are seeded from that user's most recently
 * reported set, so the user doesn't have to reset the switches.
 */
async function handleLink(
  ctx: TelegramChatContext,
  code: string,
): Promise<string> {
  const userId = await burnCode(code.trim().toUpperCase());
  if (!userId) return staleCodeReply(ctx);
  // A code issued just before the account was deleted (#2333) must not bind
  // a chat to the anonymous shell; same reply as a stale code
  const owner = await db.query.users.findFirst({
    where: eq(users.id, userId),
    columns: { deletedAt: true },
  });
  if (!owner || owner.deletedAt) return staleCodeReply(ctx);
  const preferences = (await latestPreferences(userId)) ?? {};
  await db
    .insert(telegramBindings)
    .values({
      userId,
      chatId: ctx.chatId,
      chatType: ctx.chatType,
      telegramUserId: ctx.telegramUserId,
      displayName: ctx.displayName,
      preferences,
      enabled: true,
    })
    .onConflictDoUpdate({
      target: telegramBindings.chatId,
      set: {
        userId,
        chatType: ctx.chatType,
        telegramUserId: ctx.telegramUserId,
        displayName: ctx.displayName,
        preferences,
        enabled: true,
        failureCount: 0,
        lastErrorAt: null,
      },
    });
  return nt(
    await resolveUserLang(db, userId),
    'tg-linked-fill-reports-tp-sl-triggers',
  );
}

/**
 * When a code can't be redeemed, distinguish two cases rather than lumping
 * them into one "already used or expired".
 *
 * The most common such tap is "the deep link tapped a second time"
 * (Telegram's `/start` button stays in the chat, and tapping it again while
 * scrolling back is routine) — the binding actually succeeded long ago, and
 * an "expired, please get a new one" pushes the user through a flow they
 * don't need, or makes them suspect the feature is broken. So first check
 * whether **this chat** is currently bound: if so, just tell them it worked.
 *
 * Conversely, only when unbound is a new code really needed.
 *
 * The check uses only chat_id, same as `/status`, and echoes no Hoko-side
 * identity info (anyone can add the Bot to a group and send a code; see the
 * handleStatus comment).
 */
async function staleCodeReply(ctx: TelegramChatContext): Promise<string> {
  const row = await db.query.telegramBindings.findFirst({
    where: eq(telegramBindings.chatId, ctx.chatId),
  });
  // Not bound means no account to read the language from: same situation as
  // HELP_TEXT, Chinese and English side by side
  if (!row) {
    return [
      '此验证码已失效（有效期 10 分钟，且只能用一次），当前对话也还未绑定。请回到 Hoko 重新获取。',
      'This code has expired (valid for 10 minutes, single use) and this chat is not linked. Get a new one in Hoko.',
    ].join('\n\n');
  }
  const lang = await resolveUserLang(db, row.userId);
  return row.enabled
    ? nt(lang, 'tg-code-already-used-chat-linked-nothing')
    : nt(lang, 'tg-code-already-used-chat-linked-but');
}

async function handleUnlink(ctx: TelegramChatContext): Promise<string> {
  // Read the language before deleting: after deletion there's no userId left
  // to look up
  const before = await db.query.telegramBindings.findFirst({
    where: eq(telegramBindings.chatId, ctx.chatId),
  });
  const deleted = await db
    .delete(telegramBindings)
    .where(eq(telegramBindings.chatId, ctx.chatId))
    .returning({ id: telegramBindings.id });
  if (deleted.length === 0) {
    return [
      '这个对话本来就没有绑定任何 Hoko 账户。',
      'This chat is not linked to any Hoko account.',
    ].join('\n\n');
  }
  return nt(
    await resolveUserLang(db, before?.userId ?? ''),
    'tg-unlinked-chat-no-longer-receive-hoko',
  );
}

/**
 * `/status` deliberately **echoes no Hoko-side identity info** (neither email
 * nor user id appears).
 *
 * Anyone can add the Bot to a group and send `/status`; if it said "bound to
 * xxx@example.com", it would become a hole that trades a chat id for account
 * info. It answers just one bit: "is this chat bound".
 */
async function handleStatus(ctx: TelegramChatContext): Promise<string> {
  const row = await db.query.telegramBindings.findFirst({
    where: eq(telegramBindings.chatId, ctx.chatId),
  });
  if (!row) {
    return `这个对话尚未绑定 Hoko 账户。 / This chat is not linked to a Hoko account.\n\n${HELP_TEXT}`;
  }
  const lang = await resolveUserLang(db, row.userId);
  return row.enabled
    ? nt(lang, 'tg-linked-delivering-send-stop-unlink')
    : nt(lang, 'tg-linked-but-delivery-currently-off-may');
}

// ---------- Bot lifecycle ----------

/**
 * Leader lock for long polling.
 *
 * Telegram's `getUpdates` is **mutually exclusive**, and not as "the
 * newcomer is rejected" but "the newcomer **terminates** the previous one" —
 * two instances polling at once terminate each other, updates land randomly
 * on either side, and binding commands work only sometimes, with neither side
 * erroring.
 *
 * So the lock must be **acquired before polling starts**, not "start, then
 * stop on finding we're not leader": even a momentary overlap is enough to
 * knock out a `/start` in flight (the very first local dev run hit
 * `Conflict: terminated by other getUpdates request`).
 *
 * The webhook mode doesn't have this problem (Telegram pushes to only one
 * address), so that path doesn't take the lock.
 */
const POLLING_LOCK_KEY = 'lock:telegram-poll:leader';

/**
 * Lock TTL and renewal cadence.
 *
 * 45s / 15s rather than longer: when the holder is **hard-killed**
 * (`kill -9`, container OOM, `bun --watch` restart) it can't release the
 * lock, and the successor can only wait for the TTL to expire. Nobody
 * consumes updates during that gap — Telegram keeps them (up to 24h), so no
 * commands are lost, only delayed. 45s is the trade-off between "tolerance
 * for renewal failures" and "leader-change gap".
 */
const POLLING_LOCK_TTL_MS = 45_000;
const POLLING_LOCK_RENEW_MS = 15_000;

/**
 * Retry cadence when not leader (or leadership lost): once the lock frees up
 * some standby takes over, no manual intervention needed
 */
const LEADER_RETRY_MS = 30_000;

/**
 * External dependencies and cadence of the inbound lifecycle. An injection
 * seam just for tests: whether leadership can be retaken after loss can only
 * be verified by actually running "elected → renewal fails → step down →
 * retry takeover" (#1098 was missed by reading the code alone), while really
 * starting inbound connects to Telegram and really waiting the cadence takes
 * over a minute. Production code doesn't change it.
 */
export const telegramLeaderDeps = {
  startInbound: startTelegramInbound,
  configured: telegramConfigured,
  inboundMode: telegramInboundMode,
  lockTtlMs: POLLING_LOCK_TTL_MS,
  renewMs: POLLING_LOCK_RENEW_MS,
  retryMs: LEADER_RETRY_MS,
};

let inbound: TelegramInbound | null = null;
let renewTimer: ReturnType<typeof setInterval> | null = null;
let retryTimer: ReturnType<typeof setInterval> | null = null;
let leaderToken: string | null = null;
let stopping = false;
/**
 * A start is in progress. **Required**: `inbound` is only assigned after
 * `chat.initialize()` returns, which takes two Telegram API calls (getMe +
 * deleteWebhook), several seconds when slow. Without this flag the retry
 * timer would start another attempt before the previous one settles, and both
 * could each spin up a polling loop — exactly the situation this lock
 * prevents (hit once locally overnight: Telegram repeatedly returned
 * `Conflict: terminated by other getUpdates request`).
 */
let starting = false;

const handlers = {
  onLink: handleLink,
  onStartWithoutCode: async () => HELP_TEXT,
  onUnlink: handleUnlink,
  onStatus: handleStatus,
};

/**
 * Start the Bot. Without a configured token it quietly does nothing — local
 * dev shouldn't be blocked from starting by an optional capability.
 *
 * In polling mode a retry timer is set **whether or not this attempt won
 * leadership**: one that lost takes over after the leader instance dies and
 * the lock expires; one that won also relies on it to retake leadership after
 * later stepping down on a renewal failure (Redis restart cleared the lock
 * key, renewal hit a Redis timeout). #1098: previously it was set only on
 * "lost", so a process elected at startup never competed again once it
 * stepped down, and the whole deployment had nobody consuming updates until
 * api restarted. While leader every tick is a no-op (the `inbound` guard at
 * the top of tryStartInbound).
 */
export async function startTelegramBot(): Promise<void> {
  if (!telegramLeaderDeps.configured()) return;
  stopping = false;
  await tryStartInbound();
  if (telegramLeaderDeps.inboundMode() === 'polling' && !retryTimer) {
    retryTimer = setInterval(() => {
      void tryStartInbound();
    }, telegramLeaderDeps.retryMs);
    retryTimer.unref?.();
  }
}

async function tryStartInbound(): Promise<void> {
  if (inbound || starting || stopping || !telegramLeaderDeps.configured()) {
    return;
  }
  const mode = telegramLeaderDeps.inboundMode();
  let myToken: string | null = null;

  // Acquire the lock first, then poll: the other way round this process would
  // actually start getUpdates first, terminating the long poll the leader is
  // waiting on (see the POLLING_LOCK_KEY comment)
  if (mode === 'polling') {
    const token = await acquirePollingLeadership();
    if (!token) return;
    leaderToken = token;
    myToken = token;
    // Renewal starts **immediately**, not after initialize returns:
    // initialization takes two Telegram API calls and may eat most of the TTL
    // on a slow network or when rate-limited; the lock would expire and be
    // grabbed by someone else just as we're "about to start polling", and two
    // instances would poll at once — the very thing the lock guards against
    startRenewTimer();
  }

  starting = true;
  try {
    const started = await telegramLeaderDeps.startInbound(handlers);
    if (!started) {
      await stopInbound();
      return;
    }
    // During initialization the lock may already be lost (a renewal hit a
    // Redis timeout → stopInbound cleared leaderToken and stopped renewal), or
    // the process is shutting down. inbound is still null then, so stopInbound
    // can't reach it; without re-checking here it would keep polling without
    // the lock, terminating getUpdates back and forth with the successor until
    // restart
    if (stopping || (myToken !== null && leaderToken !== myToken)) {
      await started.stop().catch(() => undefined);
      console.warn(
        '[telegram] leadership lost during startup, inbound discarded',
      );
      return;
    }
    inbound = started;
    console.log(`[telegram] bot started mode=${started.mode}`);
  } catch (error) {
    // The Bot failing to start shouldn't take down api: the trading path
    // doesn't depend on it. The lock must be returned, or it'd be held by a
    // process that isn't polling at all, and the whole deployment would have
    // nobody consuming updates
    await stopInbound();
    console.error(
      '[telegram] failed to start bot:',
      error instanceof Error ? error.message : error,
    );
  } finally {
    starting = false;
  }
}

function startRenewTimer(): void {
  if (renewTimer) return;
  renewTimer = setInterval(() => {
    void renewPollingLeadership();
  }, telegramLeaderDeps.renewMs);
  renewTimer.unref?.();
}

export async function stopTelegramBot(): Promise<void> {
  stopping = true;
  if (retryTimer) {
    clearInterval(retryTimer);
    retryTimer = null;
  }
  await stopInbound();
}

async function stopInbound(): Promise<void> {
  if (renewTimer) {
    clearInterval(renewTimer);
    renewTimer = null;
  }
  const current = inbound;
  inbound = null;
  if (current) await current.stop().catch(() => undefined);
  await releaseLeadership();
}

/** In webhook mode, forwarded from `/notifications/telegram/webhook` */
export function telegramWebhookHandler(): TelegramInbound | null {
  return inbound?.mode === 'webhook' ? inbound : null;
}

async function acquirePollingLeadership(): Promise<string | null> {
  const token = randomBytes(16).toString('hex');
  const ok = await redis
    .set(POLLING_LOCK_KEY, token, 'PX', telegramLeaderDeps.lockTtlMs, 'NX')
    .catch(() => null);
  return ok ? token : null;
}

async function renewPollingLeadership(): Promise<void> {
  if (!leaderToken) return;
  // Renewal must check the token (extendLock's Lua does exactly that): when
  // the lock expired and someone else took it, a blind PEXPIRE would renew
  // **someone else's** lock, so both instances think they're leader — back to
  // terminating each other's getUpdates
  const renewed = await extendLock(
    POLLING_LOCK_KEY,
    leaderToken,
    telegramLeaderDeps.lockTtlMs,
  );
  if (renewed) return;
  console.warn('[telegram] lost polling leadership, stopping inbound');
  await stopInbound();
  // The retry timer is still running (startTelegramBot always sets it in
  // polling mode), so once the lock frees up we take over again
}

/**
 * Step down voluntarily so the successor needn't wait for the lock to expire
 * (that gap is conspicuous during rolling deploys). Release must check the
 * token, or it would delete the lock the successor just acquired.
 */
async function releaseLeadership(): Promise<void> {
  const token = leaderToken;
  leaderToken = null;
  if (!token) return;
  const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;
  await redis.eval(RELEASE, 1, POLLING_LOCK_KEY, token).catch(() => undefined);
}
