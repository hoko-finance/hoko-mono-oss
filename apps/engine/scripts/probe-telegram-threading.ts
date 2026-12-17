/**
 * Probe: what each of the two candidate approaches to "group by order" for
 * Telegram notifications looks like.
 *
 * Usage: bun --env-file=../../.env run scripts/probe-telegram-threading.ts
 *
 * **Only sends messages; changes no code and writes no DB** (bypasses
 * emitNotification, leaving no rows in the in-app list).
 * After running, check the look in Telegram and compare with the objective
 * criteria printed to the console.
 *
 * ## Why it must be tested for real
 * Chat SDK's Telegram adapter **doesn't set `reply_to_message_id` /
 * `reply_parameters` on outbound at all** (the payload has only chat_id /
 * message_thread_id / parse_mode / reply_markup), it doesn't implement
 * `Adapter.reply?()` either, and PostableAst has no passthrough for platform
 * parameters. So a "reply chain" can only be done by calling the Bot API
 * ourselves — which puts MarkdownV2 escaping back in our hands, a pitfall
 * we've hit before. This script answers "is that cost worth paying".
 *
 * ## Three parts
 * - Probe A (objective criterion): after MarkdownV2 escaping of a hashtag
 *   (`_` → `\_`), does Telegram still recognize it as a hashtag entity?
 *   **Read `entities` from the sendMessage response body**, not by eye.
 *   This decides whether "zero-infrastructure hashtag grouping" holds.
 * - Probe B (real look): via the **existing send path** (the SDK's
 *   thread.post + AST rendering) send an order's three lifecycle
 *   notifications, each body with a hashtag line. Check the layout and
 *   whether the hashtags are clickable.
 * - Probe C (reply chain): call the Bot API directly, showing the look of
 *   both quote styles, "reply to anchor" and "reply to previous", and send
 *   once each **with/without** `allow_sending_without_reply` — proving that
 *   without the fallback, once the user deletes the anchor message, that
 *   order's later alerts 400 and can't be sent.
 */

import { schema } from '@hoko/db';
import {
  accountLine,
  bodyLines,
  notificationConfig,
  sendTelegramNotification,
} from '@hoko/notifications';
import { eq } from 'drizzle-orm';
import { db } from '../src/lib/db';

/**
 * A hardcoded thread_key simulating "the same order": in the real
 * implementation = opening order id / groupId
 */
const THREAD_KEY = '7f3a9c21-4b5e-4d0a-9c31-8e2f6a1d0b77';
const SYMBOL = 'BTC-25DEC26-100000-C';
/**
 * Contract-level tag: Telegram hashtags accept only letters, digits and
 * underscores, so `-` becomes `_`
 */
const TAG_SYMBOL = `#${SYMBOL.replace(/-/g, '_')}`;
/**
 * Order-level short tag: first 8 chars of thread_key, short and unique
 * enough
 */
const TAG_ORDER = `#hoko_${THREAD_KEY.slice(0, 8)}`;

/**
 * Process-level fallback. Every fetch above has its own try/catch, but if a
 * single one slips through, Bun's default printer dumps the whole error
 * object, `path` (containing the token) included, to the terminal. This
 * seals that exit.
 */
process.on('uncaughtException', (e) => {
  console.error(
    `[probe] 未捕获异常：${e instanceof Error ? `${e.name}: ${e.message}` : 'unknown'}`,
  );
  process.exit(1);
});
process.on('unhandledRejection', (e) => {
  console.error(
    `[probe] 未处理的 rejection：${e instanceof Error ? `${e.name}: ${e.message}` : 'unknown'}`,
  );
  process.exit(1);
});

const telegramConfig = notificationConfig().telegram;
if (!telegramConfig) {
  console.error('TELEGRAM_BOT_TOKEN 没配');
  process.exit(1);
}
// Rebound so the function declarations below (hoisted, so outside the
// narrowing above) see it non-null
const telegram = telegramConfig;
const binding = await db.query.telegramBindings.findFirst({
  where: eq(schema.telegramBindings.enabled, true),
});
if (!binding) {
  console.error('没有启用中的 Telegram 绑定');
  process.exit(1);
}
const CHAT = binding.chatId;
const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.userId, binding.userId),
  columns: { exchange: true, apiKeyMasked: true, simulated: true },
});
const ACCOUNT_LINE = account
  ? accountLine(
      {
        exchange: account.exchange,
        apiKeyMasked: account.apiKeyMasked,
        simulated: account.simulated,
      },
      // The probe only checks Telegram's reply-chain shape; fixed Chinese
      // copy is fine
      'zh',
    )
  : 'OKX（模拟盘）';

// ---------- Direct Bot API (the SDK can't send replies; see the file
// header) ----------

/**
 * All MarkdownV2 reserved characters. Missing one means a 400, and it's hard
 * to tell what went wrong
 */
const MDV2 = /[_*[\]()~`>#+\-=|{}.!\\]/g;
const esc = (s: string) => s.replace(MDV2, (c) => `\\${c}`);

interface SendResult {
  ok: boolean;
  messageId?: number;
  entities?: { type: string; offset: number; length: number }[];
  error?: string;
}

/**
 * Send one message via the Bot API directly.
 *
 * ⚠️ **Errors must never be rethrown as is**: Bun's fetch error object has a
 * `path` property whose value is the full request URL — that is,
 * `…/bot<TOKEN>/sendMessage`. The first version didn't catch it, and one
 * ECONNRESET printed the Bot Token into the terminal and log files. Every API
 * that puts a secret in the URL has this property; always try/catch and
 * surface only our own message.
 * (The equivalent production risk is covered by telemetry's scrubTokens —
 * verified that the token's secret part becomes `***`, leaving only the
 * public numeric bot id; but local scripts don't go through that layer.)
 */
async function sendRaw(args: {
  text: string;
  parseMode?: 'MarkdownV2';
  replyTo?: number;
  allowWithoutReply?: boolean;
}): Promise<SendResult> {
  const payload: Record<string, unknown> = {
    chat_id: CHAT,
    text: args.text,
    ...(args.parseMode ? { parse_mode: args.parseMode } : {}),
    ...(args.replyTo
      ? {
          reply_parameters: {
            message_id: args.replyTo,
            ...(args.allowWithoutReply
              ? { allow_sending_without_reply: true }
              : {}),
          },
        }
      : {}),
  };
  // ECONNRESET is normal on this path (direct Telegram connections are flaky
  // anyway); retry three times
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(
        `https://api.telegram.org/bot${telegram.botToken}/sendMessage`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      const json = (await res.json()) as {
        ok: boolean;
        description?: string;
        result?: {
          message_id: number;
          entities?: { type: string; offset: number; length: number }[];
        };
      };
      // Business-level rejections (400, etc.) aren't retried: the answer is
      // the same however many times
      if (!json.ok || !json.result) {
        return { ok: false, error: json.description ?? `HTTP ${res.status}` };
      }
      return {
        ok: true,
        messageId: json.result.message_id,
        entities: json.result.entities ?? [],
      };
    } catch (e) {
      // Take only name/message, **never** touch the error's other properties
      // (`path` contains the token)
      const brief = e instanceof Error ? `${e.name}: ${e.message}` : 'unknown';
      if (attempt === 3) return { ok: false, error: `网络失败 ${brief}` };
      await new Promise((r) => setTimeout(r, attempt * 1_500));
    }
  }
  return { ok: false, error: 'unreachable' };
}

const hashtags = (r: SendResult) =>
  (r.entities ?? []).filter((e) => e.type === 'hashtag').length;

// ================= Probe A: does escaping kill the hashtag? =================
console.log(
  '【探针 A】hashtag 实体检测 —— 判据取 sendMessage 响应体的 entities\n',
);

const plain = await sendRaw({
  text: `【探针 A1】纯文本（不带 parse_mode）\n${TAG_SYMBOL}  ${TAG_ORDER}`,
});
console.log(
  `  A1 纯文本：ok=${plain.ok} hashtag 实体 ${hashtags(plain)} 个${plain.error ? ` err=${plain.error}` : ''}`,
);

const escaped = await sendRaw({
  parseMode: 'MarkdownV2',
  text: `${esc('【探针 A2】MarkdownV2（下划线被转义成 \\_）')}\n${esc(TAG_SYMBOL)}  ${esc(TAG_ORDER)}`,
});
console.log(
  `  A2 MarkdownV2：ok=${escaped.ok} hashtag 实体 ${hashtags(escaped)} 个${escaped.error ? ` err=${escaped.error}` : ''}`,
);
console.log(
  hashtags(escaped) === hashtags(plain) && hashtags(plain) > 0
    ? '  ✅ 转义不影响 hashtag 检测 → 零基建的按订单归组成立\n'
    : '  ⚠️ 两者不一致 → hashtag 方案要重新掂量（见上面的实体计数）\n',
);

// ========= Probe B: "by order" via the existing SDK path =========
console.log('【探针 B】现有发送路径 + 正文 hashtag 行（看真实观感）\n');

const lifecycle: { title: string; body: string }[] = [
  {
    title: `已成交 · ${SYMBOL}`,
    body: bodyLines(
      '期权买入 0.01 @ 0.0347',
      ACCOUNT_LINE,
      `${TAG_ORDER} ${TAG_SYMBOL}`,
    ),
  },
  {
    title: `止损已执行 · ${SYMBOL}`,
    body: bodyLines(
      '触发价 0.0259，已成交 0.01。',
      ACCOUNT_LINE,
      `${TAG_ORDER} ${TAG_SYMBOL}`,
    ),
  },
  {
    title: `已成交 · ${SYMBOL}`,
    body: bodyLines(
      '期权卖出 0.01 @ 0.0261',
      ACCOUNT_LINE,
      `${TAG_ORDER} ${TAG_SYMBOL}`,
    ),
  },
];
for (const [i, m] of lifecycle.entries()) {
  const out = await sendTelegramNotification(CHAT, {
    title: `【探针 B${i + 1}】${m.title}`,
    body: m.body,
  });
  console.log(
    `  B${i + 1} ${m.title}：${out.ok ? 'ok' : `失败 ${out.reason}`}`,
  );
}
console.log('');

// ================= Probe C: reply chain =================
console.log('【探针 C】回复链（只能直连 Bot API —— SDK 发不出 reply）\n');

const line = (title: string, ...rest: string[]) =>
  [`*${esc(title)}*`, ...rest.map(esc)].join('\n');

const anchor = await sendRaw({
  parseMode: 'MarkdownV2',
  text: line(
    `【探针 C1·锚点】已成交 · ${SYMBOL}`,
    '期权买入 0.01 @ 0.0347',
    ACCOUNT_LINE,
  ),
});
console.log(`  C1 锚点：ok=${anchor.ok} message_id=${anchor.messageId}`);
if (!anchor.ok || !anchor.messageId) {
  console.error(`  锚点没发出去，后面没法测：${anchor.error}`);
  process.exit(1);
}

const toAnchor = await sendRaw({
  parseMode: 'MarkdownV2',
  replyTo: anchor.messageId,
  allowWithoutReply: true,
  text: line(
    `【探针 C2·回锚点】止损已执行 · ${SYMBOL}`,
    '触发价 0.0259，已成交 0.01。',
    ACCOUNT_LINE,
  ),
});
console.log(`  C2 回锚点：ok=${toAnchor.ok} message_id=${toAnchor.messageId}`);

const toPrev = await sendRaw({
  parseMode: 'MarkdownV2',
  replyTo: toAnchor.messageId ?? anchor.messageId,
  allowWithoutReply: true,
  text: line(
    `【探针 C3·回上一条】已成交 · ${SYMBOL}`,
    '期权卖出 0.01 @ 0.0261',
    ACCOUNT_LINE,
  ),
});
console.log(`  C3 回上一条：ok=${toPrev.ok} message_id=${toPrev.messageId}`);

// The case where the user deleted the anchor: use a message_id that
// certainly doesn't exist

const GONE = 1;
const withFallback = await sendRaw({
  parseMode: 'MarkdownV2',
  replyTo: GONE,
  allowWithoutReply: true,
  text: line(
    '【探针 C4·锚点已删 + 兜底】止损执行失败',
    '带 allow_sending_without_reply：应当照常送达，只是没有引用块。',
  ),
});
console.log(
  `  C4 引用目标不存在 + 兜底：ok=${withFallback.ok}${withFallback.error ? ` err=${withFallback.error}` : ''}`,
);

const noFallback = await sendRaw({
  parseMode: 'MarkdownV2',
  replyTo: GONE,
  text: line(
    '【探针 C5·锚点已删 + 无兜底】这条本就不该出现',
    '你要是看到了它，说明 Telegram 不再对失效引用报错，本探针的结论要改。',
  ),
});
console.log(
  `  C5 引用目标不存在 + 无兜底：ok=${noFallback.ok}${noFallback.error ? ` err=${noFallback.error}` : ''}`,
);
console.log(
  noFallback.ok
    ? '  ⚠️ 居然发出去了 —— allow_sending_without_reply 不是硬要求，结论要改'
    : '  ✅ 如预期被拒 → 不带兜底的话，用户删掉锚点后该订单的后续告警全发不出去',
);

console.log(`
—— 请到 Telegram 里对比 ——
  B1/B2/B3：hashtag 归组。点 ${TAG_ORDER} 看能不能搜出这一笔的全部消息
  C1/C2/C3：回复链。看引用块占多高、回锚点与回上一条哪个更好读
  C4：没有引用块但消息在（fail-open 该有的样子）
  C5：不该出现
锚点表要存的就是：chat_id=${CHAT} thread_key=${THREAD_KEY} message_id=${anchor.messageId}`);
process.exit(0);
