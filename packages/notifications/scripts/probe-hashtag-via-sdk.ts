/**
 * Probe: after **the SDK's own MarkdownV2 escaping**, does Telegram still
 * recognize the `#hoko_xxxxxxxx` line in the body as a hashtag entity?
 *
 * Usage: bun --env-file=../../.env run scripts/probe-hashtag-via-sdk.ts
 *
 * The "**we escape it ourselves**" case was verified earlier (the hashtag is
 * still in entities). After switching back to the SDK, escaping moved to its
 * `fromAst`, so that conclusion can't simply carry over — and `raw` in the
 * SDK's return object is always null, so the entities Telegram parsed aren't
 * available.
 *
 * Workaround: `forwardMessage` the bot's own message back into the same chat
 * — **the forward's response body is a complete Message object, with
 * entities**. That gives an objective check instead of eyeballing whether
 * it's blue.
 */
import { notificationConfig } from '../src/config';
import {
  sendTelegramNotification,
  threadHashtag,
  warmTelegramOutbound,
} from '../src/telegram';

const cfg = notificationConfig().telegram;
if (!cfg) process.exit(1);
const CHAT = process.argv[2] ?? '7787197357';
const THREAD = 'order:7f3a9c21-4b5e-4d0a-9c31-8e2f6a1d0b77';
const TAG = threadHashtag(THREAD);

// Outbound needs initialize (including a getMe) before the first send;
// without warming up, this probe hangs there
warmTelegramOutbound();
await new Promise((r) => setTimeout(r, 3_000));

// Use the **product's real send function** (SDK rendering + hashtag line in
// the body)
const sent = await sendTelegramNotification(CHAT, {
  title: '止损已执行 · BTC-25DEC26-100000-C',
  body: '触发价 0.0259，已成交 0.01。\nOKX · cabec*****（模拟盘）',
  threadKey: THREAD,
});
if (!sent.ok) {
  console.error('发送失败:', sent.reason);
  process.exit(1);
}
console.log(`已发送 id=${sent.messageId}，期望标签 ${TAG}`);

const bare = String(sent.messageId).split(':').pop();
/**
 * Direct Telegram access is very flaky locally (a whole run hit
 * ECONNRESET/timeouts many times), hence the retries
 */
async function api(method: string, payload: unknown): Promise<unknown> {
  for (let i = 1; i <= 6; i++) {
    try {
      const r = await fetch(
        `https://api.telegram.org/bot${cfg?.botToken}/${method}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(8000),
        },
      );
      return await r.json();
    } catch (e) {
      // Only take name: the error object's path contains the bot token
      console.log(`  (第 ${i} 次失败: ${e instanceof Error ? e.name : '?'})`);
      if (i === 6) return { ok: false, description: 'all retries failed' };
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
}

const fwd = (await api('forwardMessage', {
  chat_id: CHAT,
  from_chat_id: CHAT,
  message_id: Number(bare),
})) as {
  ok: boolean;
  description?: string;
  result?: {
    message_id: number;
    text?: string;
    entities?: { type: string; offset: number; length: number }[];
  };
};

if (!fwd.ok || !fwd.result) {
  console.error('转发失败（拿不到 entities）:', fwd.description);
  process.exit(1);
}
console.log('\n转发回执里 Telegram 解析出的内容：');
console.log('  text     =', JSON.stringify(fwd.result.text));
console.log('  entities =', JSON.stringify(fwd.result.entities));

/**
 * 4.39.0 **no longer uses `sendMessage` + MarkdownV2** but the rich message
 * API — so the ack has no `text`/`entities`; the parse result lands in
 * `rich_message.blocks`, with the hashtag as a
 * `{ type: 'hashtag', text, hashtag }` node.
 * The first version asserted only on entities, so it went red even when "it
 * was in fact recognized".
 */
const blocks = (fwd.result as { rich_message?: { blocks?: unknown[] } })
  .rich_message?.blocks;
const rendered: string[] = [];
const walk = (n: unknown): void => {
  if (!n || typeof n !== 'object') return;
  const o = n as Record<string, unknown>;
  if (o.type === 'hashtag' && typeof o.text === 'string') rendered.push(o.text);
  for (const v of Object.values(o)) {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') walk(v);
  }
};
(blocks ?? []).forEach(walk);
// Accept the old shape (plain text + entities) too, so this probe doesn't
// break if the SDK ever switches back
for (const e of fwd.result.entities ?? []) {
  if (e.type === 'hashtag') {
    rendered.push(
      (fwd.result?.text ?? '').slice(e.offset, e.offset + e.length),
    );
  }
}
console.log('\n=== 结论 ===');
console.log('  Telegram 认出的 hashtag:', rendered);
const ok = rendered.length === 1 && rendered[0] === TAG;
console.log(
  ok
    ? `  ✅ SDK 转义后标签仍被识别，且与 threadHashtag 一致（${TAG}）`
    : `  ❌ 对不上：期望 ${TAG}`,
);
// Cleanup: delete the forwarded copy (the original stays for people to see
// how it looks)
await api('deleteMessage', {
  chat_id: CHAT,
  message_id: fwd.result.message_id,
});
process.exit(ok ? 0 : 1);
