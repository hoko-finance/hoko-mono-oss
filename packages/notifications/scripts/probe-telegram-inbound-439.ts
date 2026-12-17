/**
 * Probe: after upgrading to @chat-adapter/telegram 4.39.0, does the
 * **inbound** half still work?
 *
 * Usage (from packages/notifications):
 *   bun --env-file=../../.env run scripts/probe-telegram-inbound-439.ts
 *
 * ## Why it's safe to run locally
 * Local and production share **the same bot token**, and locally
 * `TELEGRAM_WEBHOOK_URL` is empty → `telegramInboundMode()` returns
 * 'polling' → `startPolling` calls `deleteWebhook`, and **the production
 * webhook is deleted on the spot, silently stopping notifications in
 * production** (an old pitfall recorded in memory).
 *
 * So this script **does not call `startTelegramInbound`**; it builds its own
 * instance with the same config as `buildChat('webhook')`. In 4.39.0, with
 * `mode: 'webhook'`, `resolveRuntimeMode()` returns 'webhook' directly (zero
 * network), and `initialize()` only does `ensureBotIdentity()` (getMe,
 * read-only), **never reaching startPolling**. The only network call in the
 * whole run is that getMe.
 * Nor does it call our own `setWebhook()` — that's code in telegram.ts,
 * unrelated to the adapter.
 *
 * ## What it checks
 * The upgrade's risk lies entirely inside the adapter, and memory records two
 * times this adapter has bitten us on inbound:
 * 1. **`/start@BotName` in groups silently dropped** (`parseSlashCommand`
 *    compares the name after `@` with `this.userName`, and on mismatch treats
 *    it as not addressed to itself; DMs have no `@` suffix so the problem is
 *    completely invisible, and neither side reports an error);
 * 2. **webhook secret validation** — the sole basis for the open endpoint's
 *    authenticity; if it breaks, anyone can craft an update impersonating any
 *    chat to send `/stop` and remove someone else's binding.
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
/**
 * The probe's own fake secret, **deliberately not read from env**.
 *
 * secretToken is only used by the adapter to compare inbound request
 * headers and is never sent to Telegram — so verifying "wrong secret is
 * rejected" needs no real secret at all. A fake one has two more benefits:
 * this entry in local `.env` is empty anyway (only production sets it), and
 * the real secret never enters this script.
 */
const PROBE_SECRET = 'probe-only-secret-not-from-env';

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    pass++;
    console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

// —— Exactly the same arguments as buildChat('webhook') ——
const adapter = createTelegramAdapter({
  botToken: cfg.botToken,
  mode: 'webhook',
  userName: cfg.botUserName ?? '',
  secretToken: PROBE_SECRET,
});
const chat = new Chat({
  userName: cfg.botUserName ?? 'hoko',
  adapters: { telegram: adapter },
  // Exactly the same arguments as buildChat: without state, initialize hits
  // a null pointer at `this._stateAdapter.connect()` (hit on the first run)
  state: createMemoryState(),
  dedupeTtlMs: 600_000,
});

const seen: {
  cmd: string;
  text: string;
  chatId?: string;
  chatType?: string;
}[] = [];
for (const cmd of ['/start', '/stop', '/status'] as const) {
  chat.onSlashCommand(cmd, async (event) => {
    const raw = event.raw as
      | { chat?: { id?: number; type?: string } }
      | undefined;
    seen.push({
      cmd,
      text: event.text.trim(),
      ...(raw?.chat?.id !== undefined ? { chatId: String(raw.chat.id) } : {}),
      ...(raw?.chat?.type ? { chatType: raw.chat.type } : {}),
    });
  });
}

// Webhook-mode initialize only does getMe and never touches webhook config
// (see file header)
await chat.initialize();
const resolvedName = adapter.userName;
console.log(`=== 入站探针 adapter=4.39.0 bot=@${resolvedName} ===\n`);

let updateId = 900_000;
function update(body: {
  chatId: number;
  chatType: 'private' | 'supergroup';
  text: string;
}) {
  updateId += 1;
  const len = body.text.split(' ')[0]?.length ?? 0;
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: Math.floor(Date.UTC(2026, 7, 31) / 1000),
      chat: { id: body.chatId, type: body.chatType },
      from: { id: 42, is_bot: false, first_name: 'Probe', username: 'probe' },
      text: body.text,
      entities: [{ type: 'bot_command', offset: 0, length: len }],
    },
  };
}

async function deliver(payload: unknown, secret: string | null) {
  const res = await chat.webhooks.telegram(
    new Request('https://example.invalid/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(secret ? { 'x-telegram-bot-api-secret-token': secret } : {}),
      },
      body: JSON.stringify(payload),
    }),
  );
  // Handling is dispatched asynchronously; give it a tick
  await new Promise((r) => setTimeout(r, 300));
  return res;
}

// ---------- 1. DM /start <code> ----------
console.log('【1】私聊 `/start <code>`');
await deliver(
  update({ chatId: 7787197357, chatType: 'private', text: '/start ABC123' }),
  PROBE_SECRET,
);
const priv = seen.find((s) => s.cmd === '/start' && s.chatType === 'private');
check('命令被派发到 /start', Boolean(priv), JSON.stringify(priv));
check('一次性码解析正确', priv?.text === 'ABC123', `text=${priv?.text}`);
check('chat id 拿得到（绑定归属的唯一依据）', priv?.chatId === '7787197357');

// ---------- 2. /start@BotName in a group ----------
console.log('\n【2】群里 `/start@BotName <code>` —— memory 记着被静默丢弃过');
if (!resolvedName) {
  console.log('  ⏭️  没解析出 bot username，这一条跳过');
} else {
  await deliver(
    update({
      chatId: -100123456,
      chatType: 'supergroup',
      text: `/start@${resolvedName} GRP777`,
    }),
    PROBE_SECRET,
  );
  const grp = seen.find((s) => s.chatType === 'supergroup');
  check('群里带 @ 后缀的命令没有被丢弃', Boolean(grp), JSON.stringify(grp));
  check('码解析正确', grp?.text === 'GRP777', `text=${grp?.text}`);
}

// ---------- 3. Secret validation ----------
console.log('\n【3】webhook 密钥校验（开放端点真实性的唯一依赖）');
const before = seen.length;
const bad = await deliver(
  update({ chatId: 7787197357, chatType: 'private', text: '/stop' }),
  'wrong-secret',
);
check('密钥不对 → 拒绝', bad.status !== 200, `status=${bad.status}`);
check(
  '且命令没有被执行',
  seen.length === before,
  `新增 ${seen.length - before} 条`,
);

const none = await deliver(
  update({ chatId: 7787197357, chatType: 'private', text: '/stop' }),
  null,
);
check('不带密钥头 → 拒绝', none.status !== 200, `status=${none.status}`);
check(
  '且命令没有被执行',
  seen.length === before,
  `新增 ${seen.length - before} 条`,
);

console.log(`\n=== ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed > 0 ? 1 : 0);
