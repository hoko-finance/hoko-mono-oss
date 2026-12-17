import { createHash } from 'node:crypto';
import type { TelegramMessage } from '@chat-adapter/telegram';
import { createTelegramAdapter } from '@chat-adapter/telegram';
import type { Content, PostableAst } from 'chat';
import { Chat, link, paragraph, root, strong, text } from 'chat';
import { absoluteUrl, notificationConfig, telegramLinkable } from './config';
import { withSendDeadline } from './deadline';
import { DEFAULT_NOTIFY_LANG, type NotifyLang, nt } from './i18n';
import { createMemoryState } from './memory-state';

/**
 * Telegram delivery channel, built on the Vercel Chat SDK (`chat` +
 * `@chat-adapter/telegram`).
 *
 * This file does only two things externally:
 * - **outbound**: send a notification to a chat (`sendTelegramNotification`);
 * - **inbound**: **delegate** handling of the `/start` / `/stop` / `/status`
 *   commands to the host (`startTelegramInbound`); this file never touches
 *   the database.
 *
 * Binding semantics are decided entirely by the host; this only cleans up
 * the Telegram-side identity (chat id / type / operator) and hands it over.
 */

/** Telegram chat context: the host uses it to determine/establish ownership */
export interface TelegramChatContext {
  /**
   * Group chats are negative, so always passed as a string, same type as
   * `telegram_bindings.chat_id` in the DB
   */
  chatId: string;
  chatType: 'private' | 'group' | 'supergroup' | 'channel';
  /**
   * Telegram user id that issued the command (the operator in groups, the
   * chat owner in DMs)
   */
  telegramUserId: string | null;
  /** @username or name, for identification in the UI only */
  displayName: string | null;
}

/**
 * Handlers for inbound commands. The return value is the reply to the user
 * (plain text). On throw this module replies with a generic failure message
 * and logs it — internal error text is never sent to Telegram.
 */
export interface TelegramInboundHandlers {
  /** `/start <code>`: redeem the one-time code and create the binding */
  onLink(ctx: TelegramChatContext, code: string): Promise<string>;
  /** `/start` (no argument): tell the user to get the binding link in-app */
  onStartWithoutCode(ctx: TelegramChatContext): Promise<string>;
  /** `/stop`: unbind this chat */
  onUnlink(ctx: TelegramChatContext): Promise<string>;
  /** `/status`: report this chat's current binding status */
  onStatus(ctx: TelegramChatContext): Promise<string>;
}

export interface TelegramNotificationMessage {
  title: string;
  body?: string | undefined;
  /**
   * Recipient language. Title and body are already rendered per language by
   * the event source (see emitNotification's render); it's needed here for
   * **the "在 Hoko 中查看" (View in Hoko) line at the end of the message** —
   * that line isn't in the event source's hands but added by the delivery
   * layer, and missing it would leave a Chinese line at the end of every
   * English notification.
   */
  lang?: NotifyLang | undefined;
  /**
   * In-app relative path; turned into an absolute URL appended to the message
   */
  url?: string | undefined;
  /**
   * Thread key. When set, an extra `#hoko_xxxxxxxx` line is added at the end
   * of the body (see threadHashtag) — a fallback for the reply chain: once the
   * anchor message is deleted the quote block disappears, but the hashtag
   * depends on no single message existing, and one tap still finds all of
   * this order's messages.
   */
  threadKey?: string | undefined;
}

export type TelegramSendOutcome =
  | {
      ok: true;
      /**
       * The SDK's **composite message id** (`{chatId}:{messageId}`). The
       * reply-chain anchor table stores it (see telegram_thread_anchors), and
       * it's passed back as-is as `replyToMessageId` when quoting — the
       * adapter validates the chat half when decoding, safer than storing a
       * bare message_id.
       */
      messageId: string;
    }
  | {
      ok: false;
      /**
       * This link is dead (user blocked the bot, kicked it from the group,
       * deleted their account); retrying is pointless, and the host should
       * disable this binding rather than accumulate a failure count.
       */
      dead: boolean;
      reason: string;
    };

export function telegramConfigured(): boolean {
  return notificationConfig().telegram !== null;
}

/**
 * The bot's @username. Prefers the configured one (validated); otherwise
 * takes **the real value the running adapter parsed from getMe** — when the
 * env var is wrong or unset, this fallback still lets the deep link be built.
 * With neither (bot not started, or identity not yet resolved) returns null,
 * and the frontend falls back to "copy this command and send it to the bot".
 */
export function telegramBotUserName(): string | null {
  const configured = notificationConfig().telegram?.botUserName;
  if (configured) return configured;
  const resolved = inboundAdapter?.userName;
  // The placeholder before the adapter resolves its identity is 'bot', which
  // isn't a real username; don't build deep links with it
  return resolved && resolved !== 'bot' ? resolved : null;
}

/**
 * Which inbound mode will be used. **Must be answerable before starting the
 * bot**: polling mode takes the leader lock first and then starts polling,
 * rather than starting and then stopping — Telegram's getUpdates is mutually
 * exclusive, and a newcomer **terminates** the previous one (both terminate
 * each other, and updates land randomly on either side), so even a momentary
 * overlap loses commands.
 */
export function telegramInboundMode(): 'webhook' | 'polling' | null {
  const config = notificationConfig().telegram;
  if (!config) return null;
  return config.webhookUrl ? 'webhook' : 'polling';
}

/**
 * `t.me/<bot>?start=<code>` deep link; null when no bot username is
 * configured (the frontend has the user send the code manually instead)
 */
export function telegramDeepLink(code: string): string | null {
  const userName = telegramBotUserName();
  return userName
    ? `https://t.me/${userName}?start=${encodeURIComponent(code)}`
    : null;
}

// —— Chat instances ——

/**
 * Outbound-only instance: `mode: 'webhook'` is hard-coded **deliberately**,
 * guaranteeing that constructing this instance never starts a long-polling
 * loop as a side effect. Auto mode on "a long-running process with no
 * webhook registered" starts polling automatically — engine and jobs just
 * want to send a message and must never become a second update consumer
 * merely by importing this module (Telegram's getUpdates is **mutually
 * exclusive**; two processes polling at once steal each other's messages,
 * showing up as binding commands randomly lost).
 *
 * Hosts that want inbound call `startTelegramInbound`, which builds a
 * separate instance with an explicitly configured mode.
 */
function buildChat(mode: 'webhook' | 'polling') {
  const telegram = notificationConfig().telegram;
  if (!telegram) throw new Error('telegram not configured');
  const adapter = createTelegramAdapter({
    botToken: telegram.botToken,
    mode,
    /**
     * `userName` **must be passed explicitly**, even as an empty string.
     *
     * The adapter's constructor does
     * `config.userName ?? process.env.TELEGRAM_BOT_USERNAME` — omit the field
     * and it reads the env var itself, completely bypassing our validation of
     * that value in `normalizeBotUserName`. Observed consequences with the
     * display name "Hoko Terminal" in `.env`:
     *   adapter.userName = "Hoko Terminal"
     *   DM `/start ABC`                → parsed normally
     *   group `/start@HokoTerminalBot` → **null, command silently dropped**
     * because `parseSlashCommand` compares the name after `@` with
     * `this.userName`, and on mismatch treats the command as not addressed to
     * itself. DMs have no `@` suffix so the problem is invisible there, while
     * group binding breaks entirely — and neither side reports an error.
     *
     * An empty string helps because it's **not** nullish, so `??` doesn't
     * fall through to the env var; and `hasExplicitUserName` is false, so the
     * adapter self-heals in `ensureBotIdentity()` with the real username from
     * getMe. That is, with this variable wrong or even entirely unset, the bot
     * still works; deep links just can't be built until the identity is
     * resolved.
     */
    userName: telegram.botUserName ?? '',
    ...(telegram.webhookSecret ? { secretToken: telegram.webhookSecret } : {}),
    /**
     * Since 4.39.0, webhook mode requires `secretToken` **at construction**
     * (4.38.1 didn't). The outbound instance always uses `mode: 'webhook'`
     * (see postingChat below for why), and outbound handles no inbound
     * updates at all — environments without a secret (local, deployments with
     * polling inbound) would therefore throw right at `new TelegramAdapter`,
     * killing notifications entirely.
     *
     * Hence: **explicitly allow it when there's no secret**. The inbound
     * instance takes a different path — api's env schema and
     * startTelegramInbound both fail closed when mode==='webhook' without a
     * secret, and those checks are unaffected by this line.
     */
    ...(telegram.webhookSecret ? {} : { allowUnverifiedWebhooks: true }),
  });
  const chat = new Chat({
    userName: telegram.botUserName ?? 'hoko',
    adapters: { telegram: adapter },
    state: createMemoryState(),
    // Process the same update only once if delivered twice (webhook retries,
    // overlapping polling windows)
    dedupeTtlMs: 600_000,
  });
  // Keep a separate reference to the adapter: shutdown must call its
  // stopPolling directly — see stop()
  return { chat, adapter };
}

/**
 * Deliberately an inferred type rather than bare `Chat`: the existence of
 * `chat.webhooks.telegram` comes from the literal type of `adapters`;
 * annotating as `Chat` degrades it to `Record<string, Adapter>`, leaving
 * webhooks with only a possibly-undefined index signature.
 */
type BotChat = ReturnType<typeof buildChat>['chat'];

let outboundChat: BotChat | null = null;
/**
 * Whether the outbound instance is initialized. Since 4.39.0, posting without
 * initialize **hangs** (observed: a full 2 minutes with no output; in the
 * 4.38.1 days it sent directly). Webhook-mode initialize does only one getMe —
 * read-only, never touching webhook config, let alone reaching startPolling.
 */
let outboundReady: Promise<void> | null = null;
/**
 * Inbound instance (if the host started one). Outbound reuses it first,
 * saving a getMe and a connection
 */
const inboundChat: BotChat | null = null;
/**
 * Inbound adapter: needed to stop polling, and `telegramBotUserName` reads the
 * resolved real identity from it
 */
let inboundAdapter: ReturnType<typeof buildChat>['adapter'] | null = null;

/**
 * Chat instance used for outbound.
 *
 * `mode: 'webhook'` is hard-coded **deliberately** (see the buildChat
 * comment): auto mode on "a long-running process with no webhook registered"
 * starts polling automatically; engine and jobs just want to send a message
 * and must never become a second update consumer merely by importing this
 * module — `getUpdates` is mutually exclusive, and two consumers knock out
 * each other's `/start`.
 */
async function postingChat(): Promise<BotChat> {
  if (inboundChat) return inboundChat;
  if (!outboundChat) {
    outboundChat = buildChat('webhook').chat;
    outboundReady = outboundChat.initialize();
  }
  // A failed initialize doesn't block sending (getMe network errors are
  // swallowed internally), but we wait for it to settle
  await outboundReady?.catch(() => undefined);
  return outboundChat;
}

// —— Outbound ——

/**
 * Thread tag: `#hoko_` + the first 8 hex chars of sha256(`thread_key`).
 *
 * ## It's the reply chain's **fallback**, not decoration
 * The reply chain depends on the anchor message staying alive. Once the user
 * deletes it, `allow_sending_without_reply` delivers later messages as usual,
 * just without the quote block — and the SDK's return value can't tell
 * (`SentMessage.raw` is always null, `replyTo` always undefined, both cases
 * identical field by field; verified), so we **have no way of knowing** the
 * downgrade happened, and that chain can never be reconnected.
 * A hashtag depends on no single message existing: it's an entity in each
 * message's own body, and one tap finds all of the order's messages in the
 * chat. The anchor dies, the association survives.
 *
 * ## Why not a readable `#BTC_USDT_PERP`
 * A perp position's identity is the 4-tuple `(account, symbol, side,
 * marginMode)`, of which symbol is one dimension — one tag would mix long and
 * short, cross and isolated, and positions on different exchange accounts.
 * Option symbols are far finer, but still collide across accounts.
 * Disambiguating would mean stuffing something like the masked key into the
 * tag — long, and leaking internal info. So only this **precise but
 * unreadable** one remains: derived from a uuid, no collisions.
 *
 * ## Why a hash rather than truncating the uuid
 * `thread_key` has three shapes (`option:{acctId}:{symbol}`, `order:{uuid}`,
 * `position:{acctId}:{symbol}`), and a prefix of the latter two yields no
 * distinguishing fragment. A hash treats them all alike, and can be
 * recomputed forward when debugging:
 * `sha256(thread_key).slice(0, 8)`.
 */
export function threadHashtag(threadKey: string): string {
  return `#hoko_${createHash('sha256').update(threadKey).digest('hex').slice(0, 8)}`;
}

/**
 * Renders a notification into an **mdast AST** (`PostableAst`) rather than a
 * markdown string.
 *
 * A very subtle pitfall was hit here: when `thread.post()` gets a **string**,
 * the adapter's `resolveParseMode` simply returns `"plain"` — the whole
 * message is delivered verbatim as plain text, **without `parse_mode`**. So
 * the `\-` and `\.` we escaped for MarkdownV2 ourselves are **displayed
 * literally** to the user:
 *     *已成交 · BTC\-USDT\-PERP*
 *     永续卖出 0\.1266 @ 79600\.2 · BITGET
 * and bold didn't apply either. One such message actually went out in
 * production.
 *
 * Only passing `{ ast }` takes the MarkdownV2 branch, **with escaping handled
 * by the SDK's `fromAst`** — so we must never escape again here, or it
 * becomes double escaping.
 *
 * Why AST rather than `{ markdown }`: the latter has the SDK first **parse**
 * our string as markdown, and `_` in trading pairs or `*` in amounts could
 * be taken as syntax. An AST states "this is plain text" directly, with no
 * parsing ambiguity.
 *
 * As a bonus, rendering via the SDK gets us two things our own
 * implementation missed: **truncation at 4096 chars**, and **falling back to
 * plain text and resending when MarkdownV2 parsing fails**
 * (`withTelegramMarkdownFallback`) — the latter means that if escaping ever
 * misses a character, the notification just loses formatting rather than
 * failing entirely.
 *
 * Exported only for testability: this is the only place where **the
 * delivery layer adds its own content to the message** (the
 * "在 Hoko 中查看" (View in Hoko) line isn't in the title/body rendered by
 * the event source), and so the place most likely to miss the language.
 */
export function renderMessage(
  message: TelegramNotificationMessage,
): PostableAst {
  const blocks: Content[] = [paragraph([strong([text(message.title)])])];
  if (message.body) blocks.push(paragraph(withLineBreaks(message.body)));
  // Omit the whole line when the URL can't become a link: Telegram silently
  // drops the link entity, leaving an unclickable "在 Hoko 中查看" (View in
  // Hoko), worse than nothing (see telegramLinkable)
  if (telegramLinkable()) {
    blocks.push(
      paragraph([
        link(absoluteUrl(message.url), [
          text(nt(message.lang ?? DEFAULT_NOTIFY_LANG, 'tg-view-hoko')),
        ]),
      ]),
    );
  }
  // The thread tag gets its own paragraph, last: it's for "tap to see all of
  // this order's messages" and shouldn't mix into the body competing for
  // attention
  if (message.threadKey) {
    blocks.push(paragraph([text(threadHashtag(message.threadKey))]));
  }
  return { ast: root(blocks) };
}

/**
 * Lays out a multi-line body as a "text / break / text" node sequence.
 *
 * Uses `break` (rendered as a single `\n`) rather than separate paragraphs:
 * the latter add a blank line between lines, stretching three body lines to
 * seven lines tall, which takes a lot of room in a phone's notification
 * list. Line breaks in the body are "line breaks within one paragraph",
 * semantically a break anyway.
 */
function withLineBreaks(body: string): Content[] {
  const nodes: Content[] = [];
  body.split('\n').forEach((line, i) => {
    if (i > 0) nodes.push({ type: 'break' });
    nodes.push(text(line));
  });
  return nodes;
}

/**
 * Classifies Chat SDK / Telegram errors into "this link is dead" vs "this
 * attempt failed".
 *
 * Judged by `AdapterError.code` (duck-typed, to avoid pulling in
 * `@chat-adapter/shared` just for this):
 * - `PERMISSION_DENIED` (403) = the user blocked the bot or kicked it from
 *   the group;
 * - `NOT_FOUND` (404) = the chat is gone;
 * - 400 maps to `VALIDATION_ERROR`; among those "chat not found" and "user is
 *   deactivated" are dead links too, while the rest (message format and the
 *   like) are our own bugs and must keep being reported.
 * Rate limits and network errors all count as "this attempt failed"; the
 * next notification is sent as usual.
 */
function classify(error: unknown): { dead: boolean; reason: string } {
  const code = (error as { code?: string } | null)?.code;
  const reason = error instanceof Error ? error.message : String(error);
  if (code === 'PERMISSION_DENIED' || code === 'NOT_FOUND') {
    return { dead: true, reason };
  }
  if (code === 'VALIDATION_ERROR') {
    const lowered = reason.toLowerCase();
    const dead =
      lowered.includes('chat not found') ||
      lowered.includes('user is deactivated') ||
      lowered.includes('bot was blocked') ||
      lowered.includes('bot was kicked') ||
      // After a regular group is upgraded to a supergroup the old chat id is
      // permanently void (responds with migrate_to_chat_id). Without marking
      // it dead the binding stays enabled forever, every notification is
      // lost and failure_count grows without bound; marked dead, delivery
      // stops and the row is kept, so the user can just re-bind in the new
      // group
      lowered.includes('upgraded to a supergroup');
    return { dead, reason };
  }
  return { dead: false, reason };
}

/**
 * Warms up the outbound instance at startup. **Hosts should call it once,
 * fire-and-forget, during startup.**
 *
 * Why it's indispensable: SDK outbound must `initialize()` first (which
 * includes a getMe), and `postingChat()` waits for it to settle — so that
 * getMe becomes a **single point of blocking** for the whole outbound path.
 * Hit once locally: getMe hung for over three minutes before ending in a
 * NetworkError, and meanwhile **every notification queued up behind it**
 * (in the logs, a whole scenario sat between `Initializing chat instance...`
 * and `Failed to fetch Telegram bot identity`). The direct Bot API era had no
 * such dependency; it appeared after switching back to the SDK.
 *
 * Warming up can't remove that stall, only move it to startup, when no
 * notifications are pending yet. So **don't await it** — if startup waits on
 * it, the blocking just moves from notifications to process startup, which is
 * worse.
 *
 * If api started inbound (`startTelegramInbound`), `postingChat()` reuses the
 * inbound instance directly and calling this again just idles; but
 * non-leader instances don't start inbound and still need it.
 */
export function warmTelegramOutbound(): void {
  if (!telegramConfigured()) return;
  void postingChat().catch(() => undefined);
}

/**
 * Sends one notification to the given chat. Never throws — a delivery failure
 * shouldn't take down the event source's transaction
 */
export async function sendTelegramNotification(
  chatId: string,
  message: TelegramNotificationMessage,
  options: {
    /**
     * Hang under this message (the reply-chain anchor of the same order).
     * Takes the SDK's **composite id** (`{chatId}:{messageId}`) — the adapter
     * validates the chat half when decoding, safer than passing a bare
     * message_id: Telegram message_ids are small per-chat integers, and
     * quoting a DM's id in a group would quote some completely unrelated
     * message.
     *
     * It doesn't fail when the quoted message has been deleted: the adapter's
     * `buildReplyParameters` always sets `allow_sending_without_reply`, so the
     * message is delivered as usual, just without a quote block (verified).
     * ⚠️ But **this downgrade is undetectable** — in the SDK's return object
     * `raw` is always null and `replyTo` always undefined, so attached and
     * unattached returns are identical field by field. Hence dead anchors
     * aren't cleaned up and that chain restarts only with the next order;
     * association falls back to the body's hashtag (see threadHashtag).
     */
    replyToMessageId?: string | undefined;
  } = {},
): Promise<TelegramSendOutcome> {
  if (!telegramConfigured()) {
    return { ok: false, dead: false, reason: 'telegram_not_configured' };
  }
  try {
    /**
     * Timeout gate: see deadline.ts. A stuck send would stall the sync path
     * calling it (observed hanging for 130 seconds). Timeouts are **not
     * resent** — the request may have been delivered, and resending means the
     * same stop-loss notification twice.
     *
     * ⚠️ `postingChat()` **must be inside the gate**. It awaits the getMe in
     * `initialize()`, the longest blocking stretch on the whole outbound path:
     * both observed incidents recorded in this file (over three minutes in the
     * warm-up comment, two minutes in the `outboundReady` comment) are about
     * it. With the gate wrapping only `post/reply`, the first notification
     * after a cold start, and every one while the warm-up shot happens to be
     * stuck, all queue up on this line — exactly the scenario this gate exists
     * to prevent, with not a single one prevented.
     */
    const sent = await withSendDeadline(
      (async () => {
        const thread = (await postingChat()).thread(`telegram:${chatId}`);
        const payload = renderMessage(message);
        return options.replyToMessageId
          ? await thread.reply(options.replyToMessageId, payload)
          : await thread.post(payload);
      })(),
      'telegram_send',
    );
    return { ok: true, messageId: sent.id };
  } catch (error) {
    return { ok: false, ...classify(error) };
  }
}

// —— Inbound ——

export interface TelegramInbound {
  /** In webhook mode, forwarded from the host's HTTP route */
  handleWebhook(request: Request): Promise<Response>;
  mode: 'webhook' | 'polling';
  stop(): Promise<void>;
}

/** Digs the Telegram-side identity out of the SDK's slash command event */
function contextOf(raw: unknown): TelegramChatContext | null {
  const message = raw as TelegramMessage | undefined;
  const chat = message?.chat;
  if (!chat) return null;
  const from = message?.from;
  const displayName =
    from?.username ??
    [from?.first_name, from?.last_name].filter(Boolean).join(' ') ??
    null;
  return {
    chatId: String(chat.id),
    chatType: chat.type,
    telegramUserId: from ? String(from.id) : null,
    displayName: displayName || null,
  };
}

/**
 * Starts the inbound path. **A process should call this only once**, and in
 * polling mode only one process in the whole deployment should run it
 * (Telegram's getUpdates is mutually exclusive; see the leader lock in
 * apps/api).
 */
export async function startTelegramInbound(
  handlers: TelegramInboundHandlers,
): Promise<TelegramInbound | null> {
  const config = notificationConfig().telegram;
  if (!config) return null;

  const mode = telegramInboundMode() ?? 'polling';
  /**
   * Webhook mode fails closed: `POST /notifications/telegram/webhook` is a
   * deliberately unauthenticated open endpoint (Telegram doesn't send a
   * Privy token), and its authenticity relies **solely** on
   * `x-telegram-bot-api-secret-token` — with an empty secret the adapter
   * validates nothing, and anyone could craft an update body impersonating
   * any chat to send `/stop` and remove someone else's binding.
   * Running the bot is optional, but the combination "running, with no
   * validation" must never exist.
   * (api's env schema already rejects this config combination at startup;
   * this is a second gate, so engine / jobs or any future host that doesn't
   * go through that schema won't slip through.)
   */
  if (mode === 'webhook' && !config.webhookSecret) {
    throw new Error(
      'TELEGRAM_WEBHOOK_SECRET_TOKEN is required when TELEGRAM_WEBHOOK_URL is set',
    );
  }
  const { chat, adapter } = buildChat(mode);
  inboundAdapter = adapter;

  const reply = async (
    raw: unknown,
    run: (ctx: TelegramChatContext) => Promise<string>,
  ): Promise<string> => {
    const ctx = contextOf(raw);
    // These two replies can't know the language: the former didn't even
    // resolve a chat, the latter means the handler already threw.
    // Same situation as HELP_TEXT (see api's telegram-link.ts): Chinese and
    // English side by side.
    if (!ctx) {
      return '无法识别这个会话，请在与 Bot 的私聊里重试。 / Could not identify this chat — try again in a direct message with the bot.';
    }
    try {
      return await run(ctx);
    } catch (error) {
      // Never send internal error text out: it may contain user ids, SQL
      // fragments and the like
      console.error(
        // No chat id: console is hijacked into PostHog, and redaction can't
        // scrub a purely numeric id
        '[telegram] handler failed:',
        error instanceof Error ? error.stack : error,
      );
      return '处理失败，请稍后再试。 / Something went wrong, please try again shortly.';
    }
  };

  chat.onSlashCommand('/start', async (event) => {
    const code = event.text.trim();
    const answer = await reply(event.raw, (ctx) =>
      code ? handlers.onLink(ctx, code) : handlers.onStartWithoutCode(ctx),
    );
    await event.channel.post(answer);
  });

  chat.onSlashCommand('/stop', async (event) => {
    await event.channel.post(await reply(event.raw, handlers.onUnlink));
  });

  chat.onSlashCommand('/status', async (event) => {
    await event.channel.post(await reply(event.raw, handlers.onStatus));
  });

  // Webhook mode must actively register the callback URL with Telegram;
  // polling is started by initialize itself
  if (mode === 'webhook' && config.webhookUrl) {
    await setWebhook(config.botToken, config.webhookUrl, config.webhookSecret);
  }
  await chat.initialize();

  return {
    mode,
    handleWebhook: (request) => chat.webhooks.telegram(request),
    async stop() {
      inboundAdapter = null;
      // **Polling must be stopped explicitly**: `chat.shutdown()` only calls
      // each adapter's `disconnect()`, and the Telegram adapter has no such
      // method — so shutdown logs "closed" while the polling loop keeps
      // calling getUpdates in the background.
      // The symptom is highly confusing: process logs show the bot stopped,
      // while Telegram sees two consumers mutually
      // `Conflict: terminated by other getUpdates request`.
      // (Hit on the very first local run: the error kept scrolling in the
      // logs after shutdown.)
      await adapter.stopPolling().catch(() => undefined);
      await chat.shutdown();
    },
  };
}

/**
 * Registers the webhook. `drop_pending_updates` is deliberately false:
 * binding commands queued during a rolling deploy were really sent by users,
 * and dropping them means users just see "tapped the link, nothing
 * happened".
 */
async function setWebhook(
  botToken: string,
  url: string,
  secret: string | null,
): Promise<void> {
  const res = await fetch(
    `https://api.telegram.org/bot${botToken}/setWebhook`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url,
        allowed_updates: ['message'],
        drop_pending_updates: false,
        ...(secret ? { secret_token: secret } : {}),
      }),
    },
  );
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    description?: string;
  } | null;
  if (!body?.ok) {
    throw new Error(
      `setWebhook failed: ${body?.description ?? `HTTP ${res.status}`}`,
    );
  }
}
