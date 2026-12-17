/**
 * Probe: prints the **full response data** of two kinds of reply — "quoting
 * an existing message" and "quoting a deleted message" — once along each of
 * two paths:
 *   ① direct Bot API (`reply_parameters` + `allow_sending_without_reply: true`)
 *      — prints Telegram's raw ack in full
 *   ② Chat SDK's `thread.reply()` — prints the SentMessage it returns in full
 *      (functions stripped)
 *
 * Usage: bun --env-file=../../.env run scripts/probe-reply-payloads.ts [chatId]
 */
import { createTelegramAdapter } from '@chat-adapter/telegram';
import { Chat } from 'chat';
import { notificationConfig } from '../src/config';
import { createMemoryState } from '../src/memory-state';

const cfg = notificationConfig().telegram;
if (!cfg) {
  console.error('TELEGRAM_BOT_TOKEN 没配');
  process.exit(1);
}
const CHAT_ID = process.argv[2] ?? '7787197357';
const API = `https://api.telegram.org/bot${cfg.botToken}`;

/**
 * One direct Bot API call; errors surface only our own wording (the error
 * object's path contains the token)
 */
async function api(method: string, payload: unknown): Promise<unknown> {
  try {
    const res = await fetch(`${API}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return await res.json();
  } catch (e) {
    return { ok: false, localError: e instanceof Error ? e.name : 'unknown' };
  }
}

const show = (label: string, v: unknown) =>
  console.log(
    `\n${'═'.repeat(72)}\n${label}\n${'═'.repeat(72)}\n${JSON.stringify(v, null, 2)}`,
  );

/** Functions in SentMessage aren't serializable; strip them, then deep-print */
function plain(v: unknown): unknown {
  return JSON.parse(
    JSON.stringify(v, (_k, val) => (typeof val === 'function' ? '[fn]' : val)),
  );
}

// ══════════ ① Direct Bot API ══════════
const anchorRes = (await api('sendMessage', {
  chat_id: CHAT_ID,
  text: '【直连探针】锚点 —— 这条稍后会被删除',
})) as { ok: boolean; result?: { message_id: number } };
const anchorId = anchorRes.result?.message_id;
console.log(`直连锚点 message_id=${anchorId}`);

show(
  '① 直连 Bot API — reply 到【存在】的消息（allow_sending_without_reply: true）',
  await api('sendMessage', {
    chat_id: CHAT_ID,
    text: '【直连探针 B】引用一条存在的消息',
    reply_parameters: {
      message_id: anchorId,
      allow_sending_without_reply: true,
    },
  }),
);

await api('deleteMessage', { chat_id: CHAT_ID, message_id: anchorId });
console.log(`\n（已删除 message_id=${anchorId}）`);

show(
  '② 直连 Bot API — reply 到【已删除】的消息（allow_sending_without_reply: true）',
  await api('sendMessage', {
    chat_id: CHAT_ID,
    text: '【直连探针 C】引用一条已删除的消息',
    reply_parameters: {
      message_id: anchorId,
      allow_sending_without_reply: true,
    },
  }),
);

// ══════════ ② Chat SDK's thread.reply() ══════════
const adapter = createTelegramAdapter({
  botToken: cfg.botToken,
  mode: 'webhook', // outbound only, never startPolling → never touches the prod webhook
  userName: cfg.botUserName ?? '',
  allowUnverifiedWebhooks: true, // 4.39.0 webhook mode requires secretToken at construction
});
const chat = new Chat({
  userName: cfg.botUserName ?? 'hoko',
  adapters: { telegram: adapter },
  state: createMemoryState(),
});
await chat.initialize(); // under 4.39.0 it hangs without initialize; webhook mode only does getMe
const thread = chat.thread(`telegram:${CHAT_ID}`);

const sdkAnchor = await thread.post('【SDK探针】锚点 —— 这条稍后会被删除');
console.log(`\nSDK 锚点 id=${sdkAnchor.id}`);

show(
  '③ Chat SDK thread.reply() — 引用【存在】的消息',
  plain(await thread.reply(sdkAnchor.id, '【SDK探针 B】引用一条存在的消息')),
);

const bare = String(sdkAnchor.id).split(':').pop();
await api('deleteMessage', { chat_id: CHAT_ID, message_id: Number(bare) });
console.log(`\n（已删除 message_id=${bare}）`);

show(
  '④ Chat SDK thread.reply() — 引用【已删除】的消息',
  plain(await thread.reply(sdkAnchor.id, '【SDK探针 C】引用一条已删除的消息')),
);
process.exit(0);
