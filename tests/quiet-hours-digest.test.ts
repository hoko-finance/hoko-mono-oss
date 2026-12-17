/**
 * Telegram messages held back by quiet hours, and the morning digest (#1962).
 *
 * The incident: five live fills between 04:47 and 07:19 Beijing time reached
 * the in-app list but never Telegram — quiet hours dropped them, nothing was
 * logged (nothing had been attempted), and the user woke up to an empty chat.
 *
 * What must hold:
 * 1. Only what **quiet hours alone** stopped is held: outside quiet hours it
 *    is sent as before, a switched-off category is dropped as before.
 * 2. Once the chat's quiet hours end, one digest per chat; the claim is the
 *    delete, so a second pass sends nothing.
 * 3. The digest says it is late and dates every item — a 04:47 fill
 *    arriving at 08:00 must not read as a new order.
 * 4. A category muted during the night is not delivered in the morning.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import {
  digestTimeLabel,
  emitNotification,
  flushQuietDigests,
  type PushTarget,
  QUIET_DIGEST_MAX_ITEMS,
  QUIET_DIGEST_PUSH_MAX_ITEMS,
  renderQuietDigest,
  renderQuietDigestPush,
  resetNotificationConfig,
  stillQuiet,
  utcOffsetLabel,
} from '@hoko/notifications';
import type {
  NotificationPayload,
  NotificationPreferences,
} from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/** UTC+8 in the getTimezoneOffset() convention */
const CST = -480;

describe('digest text', () => {
  const prefs: NotificationPreferences = {
    categories: {},
    quietHours: true,
    tzOffsetMinutes: CST,
  };
  // 2026-12-03 20:47 UTC = 12-04 04:47 UTC+8
  const at = (h: number, m: number) => new Date(Date.UTC(2026, 11, 3, h, m));

  test('says it is a late delivery, not a new order, and names the clock', () => {
    const { title, body } = renderQuietDigest(
      [
        {
          title: '已成交 · SOXL-USDT-PERP',
          body: '永续买入 10 @ 32.1\nBITGET · bg_1a*****',
          createdAt: at(20, 47),
        },
      ],
      'zh',
      prefs,
    );
    expect(title).toBe('🌙 免打扰时段补发 · 1 条');
    expect(body).toContain('现在补发，不是新的委托或成交');
    expect(body).toContain('23:00–08:00');
    expect(body).toContain('时间为 UTC+8');
  });

  test('every item carries when it happened, on the chat clock, with the date (the window spans midnight)', () => {
    const { body } = renderQuietDigest(
      [
        { title: 'A', body: null, createdAt: at(15, 40) }, // 12-03 23:40
        { title: 'B', body: 'line', createdAt: at(20, 47) }, // 12-04 04:47
      ],
      'zh',
      prefs,
    );
    expect(body).toContain('[12-03 23:40] A');
    expect(body).toContain('[12-04 04:47] B\nline');
    expect(body.indexOf('[12-03 23:40]')).toBeLessThan(
      body.indexOf('[12-04 04:47]'),
    );
  });

  test('past the cap the rest is counted, not dropped silently', () => {
    const items = Array.from(
      { length: QUIET_DIGEST_MAX_ITEMS + 3 },
      (_, i) => ({
        title: `T${i}`,
        body: null,
        createdAt: at(20, i),
      }),
    );
    const { title, body } = renderQuietDigest(items, 'zh', prefs);
    expect(title).toContain(`${QUIET_DIGEST_MAX_ITEMS + 3} 条`);
    expect(body).toContain(`T${QUIET_DIGEST_MAX_ITEMS - 1}`);
    expect(body).not.toContain(`T${QUIET_DIGEST_MAX_ITEMS}\n`);
    expect(body).toContain('另有 3 条未列出');
  });

  test('English recipients get English, including the "not new" line', () => {
    const { title, body } = renderQuietDigest(
      [{ title: 'Filled · BTC-USDT-PERP', body: null, createdAt: at(20, 47) }],
      'en',
      prefs,
    );
    expect(title).toBe('🌙 Held during quiet hours · 1');
    expect(body).toContain('They are not new orders or fills');
    expect(body).not.toMatch(/[一-鿿]/);
  });

  test('push digest: same title, a one-line "not new" note, one dated line per item, overflow counted', () => {
    const items = Array.from(
      { length: QUIET_DIGEST_PUSH_MAX_ITEMS + 2 },
      (_, i) => ({
        title: `已成交 · T${i}`,
        body: '永续买入 1\nBITGET · bg_1a*****',
        createdAt: at(20, 40 + i),
      }),
    );
    const { title, body } = renderQuietDigestPush(items, 'zh', prefs);
    expect(title).toBe(`🌙 免打扰时段补发 · ${items.length} 条`);
    const lines = body.split('\n');
    expect(lines[0]).toBe('免打扰时段的补发，不是新的委托或成交（UTC+8）');
    expect(lines[1]).toBe('[12-04 04:40] 已成交 · T0');
    // Titles only: bodies stay in the in-app list
    expect(body).not.toContain('永续买入');
    expect(lines).toHaveLength(1 + QUIET_DIGEST_PUSH_MAX_ITEMS + 1);
    expect(lines.at(-1)).toContain('另有 2 条未列出');
  });

  test('offset labels and time labels', () => {
    expect(utcOffsetLabel(CST)).toBe('UTC+8');
    expect(utcOffsetLabel(0)).toBe('UTC');
    expect(utcOffsetLabel(-330)).toBe('UTC+5:30');
    expect(utcOffsetLabel(300)).toBe('UTC-5');
    expect(digestTimeLabel(at(20, 47).getTime(), CST)).toBe('12-04 04:47');
  });
});

describe('stillQuiet follows the same rule delivery used to hold', () => {
  const prefs: NotificationPreferences = {
    categories: {},
    quietHours: true,
    tzOffsetMinutes: CST,
  };
  test('07:59 UTC+8 still quiet, 08:00 not', () => {
    expect(stillQuiet(prefs, Date.UTC(2026, 11, 3, 23, 59))).toBe(true);
    expect(stillQuiet(prefs, Date.UTC(2026, 11, 4, 0, 0))).toBe(false);
  });
  test('quiet hours switched off or time zone unknown → send now, do not wait', () => {
    const night = Date.UTC(2026, 11, 3, 20, 0);
    expect(stillQuiet({ ...prefs, quietHours: false }, night)).toBe(false);
    expect(stillQuiet({ categories: {}, quietHours: true }, night)).toBe(false);
  });
});

// —— Real DB: hold on emit, claim on flush ——

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'quiet-hours-digest',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '免打扰暂存与补发摘要的真库回归',
});

/** Id range owned by this file: ...-0000001962xx */
const id = (n: number) =>
  `00000000-0000-4000-8000-0000001962${String(n).padStart(2, '0')}`;
const USER = id(1);
const BINDING = id(2);
const DEVICE = id(3);
/** Someone else who logs in on the same device later */
const OTHER_USER = id(4);
const CHAT = '-1001962000001';
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/test-1962';

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

/**
 * Offset (getTimezoneOffset convention) that puts "now" at the given local
 * hour — emitNotification judges quiet hours with Date.now(), which a test
 * can't move, so the chat's time zone moves instead
 */
function offsetForLocalHour(hour: number): number {
  const now = new Date();
  const utcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return utcMinutes - hour * 60;
}

async function setPrefs(prefs: NotificationPreferences): Promise<void> {
  await conn().execute(sql`
    update hoko.telegram_bindings
       set preferences = ${JSON.stringify(prefs)}::jsonb
     where id = ${BINDING}
  `);
  await conn().execute(sql`
    update hoko.push_subscriptions
       set preferences = ${JSON.stringify(prefs)}::jsonb
     where id = ${DEVICE}
  `);
}

async function heldOnDevice(): Promise<number> {
  const rows = await conn().execute(sql`
    select count(*)::int as n from hoko.push_quiet_deferrals
     where subscription_id = ${DEVICE}
  `);
  return (rows[0] as { n: number }).n;
}

/** The device's digest, swallowed: these cases are about the chat */
const noPush = async () => ({ ok: true as const });

/** Records pushes instead of sending them */
function pushRecorder() {
  const pushed: { endpoint: string; payload: NotificationPayload }[] = [];
  const sendPush = async (target: PushTarget, payload: NotificationPayload) => {
    pushed.push({ endpoint: target.endpoint, payload });
    return { ok: true as const };
  };
  return { pushed, sendPush };
}

async function held(): Promise<number> {
  const rows = await conn().execute(sql`
    select count(*)::int as n from hoko.telegram_quiet_deferrals
     where binding_id = ${BINDING}
  `);
  return (rows[0] as { n: number }).n;
}

let seq = 0;
function fill(category: 'fill' | 'tpsl' = 'fill') {
  seq += 1;
  return {
    userId: USER,
    category,
    render: () => ({ title: `T${seq}`, body: `${category}-body-${seq}` }),
    dedupeKey: `test-quiet:${seq}:${Date.now()}`,
  } as const;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.push_subscriptions where id = ${DEVICE}`,
  );
  await db.execute(
    sql`delete from hoko.telegram_bindings where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.notifications where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.notifications where user_id = ${OTHER_USER}`,
  );
  await db.execute(
    sql`delete from hoko.users where id in (${USER}, ${OTHER_USER})`,
  );
}

const NOTIFY_ENV = [
  'TELEGRAM_BOT_TOKEN',
  'VITE_VAPID_PUBLIC_KEY',
  'VAPID_PRIVATE_KEY',
] as const;
const savedEnv = Object.fromEntries(NOTIFY_ENV.map((k) => [k, process.env[k]]));

describe.skipIf(!DB_UP)('hold on emit, one digest on flush (real DB)', () => {
  beforeAll(async () => {
    // Holding needs "Telegram configured"; nothing in this group reaches
    // Telegram: held messages aren't sent, and the flush gets a stub sender
    process.env.TELEGRAM_BOT_TOKEN = 'test-token-1962';
    // Push likewise: only "configured" is needed, nothing is signed
    process.env.VITE_VAPID_PUBLIC_KEY = 'test-public-1962';
    process.env.VAPID_PRIVATE_KEY = 'test-private-1962';
    resetNotificationConfig();
    await cleanup();
    await conn().execute(
      testUsersInsert({
        id: USER,
        privyDid: 'test:quiet-digest-1962',
        termsVersion: '2026-08-10',
      }),
    );
    await conn().execute(
      testUsersInsert({
        id: OTHER_USER,
        privyDid: 'test:quiet-digest-1962-other',
        termsVersion: '2026-08-10',
      }),
    );
    await conn().execute(sql`
      insert into hoko.telegram_bindings (id, user_id, chat_id)
      values (${BINDING}, ${USER}, ${CHAT})
    `);
    await conn().execute(sql`
      insert into hoko.push_subscriptions (id, user_id, endpoint, p256dh, auth)
      values (${DEVICE}, ${USER}, ${ENDPOINT}, 'p256dh', 'auth')
    `);
  });

  afterAll(async () => {
    await cleanup();
    for (const k of NOTIFY_ENV) {
      const v = savedEnv[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetNotificationConfig();
  });

  beforeEach(async () => {
    await conn().execute(sql`
      delete from hoko.telegram_quiet_deferrals where binding_id = ${BINDING}
    `);
    await conn().execute(sql`
      delete from hoko.push_quiet_deferrals where subscription_id = ${DEVICE}
    `);
    await conn().execute(sql`
      update hoko.push_subscriptions set user_id = ${USER} where id = ${DEVICE}
    `);
  });

  test('inside quiet hours a fill is held, not dropped', async () => {
    await setPrefs({
      categories: {},
      quietHours: true,
      tzOffsetMinutes: offsetForLocalHour(3),
    });
    expect(await emitNotification(conn(), fill())).toBe(true);
    expect(await held()).toBe(1);
  });

  test('a category the user switched off is not held (that was their choice)', async () => {
    await setPrefs({
      categories: { fill: false },
      quietHours: true,
      tzOffsetMinutes: offsetForLocalHour(3),
    });
    await emitNotification(conn(), fill());
    expect(await held()).toBe(0);
  });

  test('flush waits while the chat is still quiet, then sends one digest and claims the rows', async () => {
    const night = {
      categories: {},
      quietHours: true,
      tzOffsetMinutes: offsetForLocalHour(3),
    };
    await setPrefs(night);
    await emitNotification(conn(), fill());
    await emitNotification(conn(), fill('tpsl'));
    expect(await held()).toBe(2);

    const sent: { chatId: string; title: string; body?: string }[] = [];
    const send = async (
      chatId: string,
      m: { title: string; body?: string | undefined },
    ) => {
      sent.push({
        chatId,
        title: m.title,
        ...(m.body ? { body: m.body } : {}),
      });
      return { ok: true as const, messageId: `${chatId}:1` };
    };

    // Still 03:00 on the chat's clock: nothing goes out, nothing is claimed
    expect(
      await flushQuietDigests(conn(), Date.now(), {
        sendTelegram: send,
        sendPush: noPush,
      }),
    ).toBe(0);
    expect(await held()).toBe(2);

    // Morning on the chat's clock: one digest for the chat, one for the
    // device (swallowed here, asserted in the push cases)
    await setPrefs({ ...night, tzOffsetMinutes: offsetForLocalHour(9) });
    expect(
      await flushQuietDigests(conn(), Date.now(), {
        sendTelegram: send,
        sendPush: noPush,
      }),
    ).toBe(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.chatId).toBe(CHAT);
    expect(sent[0]?.title).toBe('🌙 免打扰时段补发 · 2 条');
    expect(sent[0]?.body).toContain('不是新的委托或成交');
    expect(await held()).toBe(0);

    // The delete was the claim: a second pass has nothing to send
    expect(
      await flushQuietDigests(conn(), Date.now(), {
        sendTelegram: send,
        sendPush: noPush,
      }),
    ).toBe(0);
    expect(sent).toHaveLength(1);
  });

  test('a category muted during the night is left out of the morning digest', async () => {
    const night = {
      categories: {},
      quietHours: true,
      tzOffsetMinutes: offsetForLocalHour(3),
    };
    await setPrefs(night);
    await emitNotification(conn(), fill());
    await emitNotification(conn(), fill('tpsl'));

    const bodies: string[] = [];
    const send = async (_: string, m: { title: string; body?: string }) => {
      bodies.push(m.body ?? '');
      return { ok: true as const, messageId: 'x:1' };
    };
    await setPrefs({
      categories: { fill: false },
      quietHours: true,
      tzOffsetMinutes: offsetForLocalHour(9),
    });
    expect(
      await flushQuietDigests(conn(), Date.now(), {
        sendTelegram: send,
        sendPush: noPush,
      }),
    ).toBe(2);
    expect(bodies[0]).not.toContain('fill-body');
    expect(bodies[0]).toContain('tpsl-body');
    expect(await held()).toBe(0);
  });

  test('delivery switched off: the pending rows are dropped, nothing is sent', async () => {
    await setPrefs({
      categories: {},
      quietHours: true,
      tzOffsetMinutes: offsetForLocalHour(3),
    });
    await emitNotification(conn(), fill());
    expect(await held()).toBe(1);
    await conn().execute(sql`
      update hoko.telegram_bindings set enabled = false where id = ${BINDING}
    `);
    const send = async () => ({ ok: true as const, messageId: 'x:1' });
    // Disabled delivery: claimed and dropped, nothing sent
    expect(
      await flushQuietDigests(conn(), Date.now(), {
        sendTelegram: send,
        sendPush: noPush,
      }),
    ).toBe(0);
    expect(await held()).toBe(0);
    await conn().execute(sql`
      update hoko.telegram_bindings set enabled = true where id = ${BINDING}
    `);
  });
  test('push: held on the device too, then one system notification with its own tag', async () => {
    const night = {
      categories: {},
      quietHours: true,
      tzOffsetMinutes: offsetForLocalHour(3),
    };
    await setPrefs(night);
    await emitNotification(conn(), fill());
    await emitNotification(conn(), fill('tpsl'));
    expect(await heldOnDevice()).toBe(2);

    const { pushed, sendPush } = pushRecorder();
    const sendTelegram = async () => ({ ok: true as const, messageId: 'x:1' });
    expect(
      await flushQuietDigests(conn(), Date.now(), { sendTelegram, sendPush }),
    ).toBe(0);
    expect(pushed).toHaveLength(0);

    await setPrefs({ ...night, tzOffsetMinutes: offsetForLocalHour(9) });
    // One digest for the chat, one for the device
    expect(
      await flushQuietDigests(conn(), Date.now(), { sendTelegram, sendPush }),
    ).toBe(2);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.endpoint).toBe(ENDPOINT);
    expect(pushed[0]?.payload.title).toBe('🌙 免打扰时段补发 · 2 条');
    expect(pushed[0]?.payload.body).toContain('不是新的委托或成交');
    expect(pushed[0]?.payload.tag).toMatch(/^quiet-digest:/);
    expect(pushed[0]?.payload.url).toBe('/notifications');
    expect(await heldOnDevice()).toBe(0);

    expect(
      await flushQuietDigests(conn(), Date.now(), { sendTelegram, sendPush }),
    ).toBe(0);
    expect(pushed).toHaveLength(1);
  });

  test("push: someone else logged in on the device overnight → the previous owner's fills are not shown to them", async () => {
    const night = {
      categories: {},
      quietHours: true,
      tzOffsetMinutes: offsetForLocalHour(3),
    };
    await setPrefs(night);
    await emitNotification(conn(), fill());
    expect(await heldOnDevice()).toBe(1);
    // Endpoint ownership is reassigned on login (push_subscriptions comment)
    await conn().execute(sql`
      update hoko.push_subscriptions set user_id = ${OTHER_USER}
       where id = ${DEVICE}
    `);
    await setPrefs({ ...night, tzOffsetMinutes: offsetForLocalHour(9) });

    const { pushed, sendPush } = pushRecorder();
    const sendTelegram = async () => ({ ok: true as const, messageId: 'x:1' });
    await flushQuietDigests(conn(), Date.now(), { sendTelegram, sendPush });
    expect(pushed).toHaveLength(0);
    expect(await heldOnDevice()).toBe(0);
  });
});
