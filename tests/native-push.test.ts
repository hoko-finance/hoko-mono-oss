/**
 * Native app push (#2342, epic #2345): device tokens and the APNs channel,
 * real DB. APNs itself is stubbed (`installNativePushSender`); the request
 * shape against a local HTTP/2 server is packages/notifications/src/
 * apns.test.ts.
 *
 * What must hold:
 * 1. Registering is idempotent, a token that moves to another account
 *    changes owner (never two rows), and starts from the new owner's
 *    preferences; unregistering only ever touches the caller's own row.
 * 2. Delivery hands APNs the same payload Web Push gets, behind the same
 *    gates (pushable category, the event's push switch).
 * 3. Only a dead token (410 / BadDeviceToken / Unregistered) deletes the
 *    row; 429 / 5xx are recorded and never retried.
 * 4. Quiet hours hold exactly what they hold for Web Push, and the morning
 *    digest reaches the phone once.
 * 5. No APNs key = nothing sent, nothing held, no extra query result.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import {
  emitNotification,
  flushQuietDigests,
  installNativePushSender,
  type NativePushOutcome,
  type NativePushTarget,
  pushTagOf,
  resetNotificationConfig,
} from '@hoko/notifications';
import {
  type NotificationPayload,
  type NotificationPreferences,
  registerDevicePushTokenRequest,
} from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

describe('register request schema', () => {
  test('a hex token is lowercased; anything else is refused', () => {
    const ok = registerDevicePushTokenRequest.safeParse({
      platform: 'ios',
      token: `  ${'AB'.repeat(32)}  `,
      environment: 'production',
    });
    expect(ok.success && ok.data.token).toBe('ab'.repeat(32));
    for (const token of ['xyz', 'ab'.repeat(8), `${'ab'.repeat(32)}/x`]) {
      expect(
        registerDevicePushTokenRequest.safeParse({ platform: 'ios', token })
          .success,
      ).toBe(false);
    }
    expect(
      registerDevicePushTokenRequest.safeParse({
        platform: 'android',
        token: 'ab'.repeat(32),
      }).success,
    ).toBe(false);
  });
});

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'native-push',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '原生 App 推送（#2342）的真库用例',
});

/** Id range owned by this file: ...-0000002342xx */
const id = (n: number) =>
  `00000000-0000-4000-8000-0000002342${String(n).padStart(2, '0')}`;
const USER = id(1);
const OTHER = id(2);
const WEB_DEVICE = id(3);
const TOKEN = '2342'.repeat(16);
const TOKEN_B = 'b2342'.repeat(13);

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function rowsOf<T>(q: ReturnType<typeof sql>): Promise<T[]> {
  return (await conn().execute(q)) as unknown as T[];
}

async function device(token = TOKEN) {
  return (
    await rowsOf<{
      id: string;
      user_id: string;
      environment: string;
      bundle_id: string | null;
      app_version: string | null;
      preferences: NotificationPreferences;
      failure_count: number;
      last_error: string | null;
    }>(sql`select * from hoko.device_push_tokens where token = ${token}`)
  )[0];
}

/**
 * Offset (getTimezoneOffset convention) that puts "now" at the given local
 * hour — emitNotification judges quiet hours with Date.now()
 */
function offsetForLocalHour(hour: number): number {
  const now = new Date();
  return now.getUTCHours() * 60 + now.getUTCMinutes() - hour * 60;
}

/**
 * The digest pass is global (every endpoint in the DB); Web Push is stubbed
 * so a dev DB's own pending rows can never be sent from here
 */
const noPush = async () => ({ ok: true as const });

const sent: { target: NativePushTarget; payload: NotificationPayload }[] = [];
let nextOutcomes: NativePushOutcome[] = [];

let seq = 0;
function fill(category: 'fill' | 'tpsl' = 'fill') {
  seq += 1;
  return {
    userId: USER,
    category,
    render: () => ({ title: `T${seq}`, body: `${category}-body-${seq}` }),
    url: '/perps?symbol=BTC-USDT-PERP',
    dedupeKey: `test-2342:${seq}:${Date.now()}`,
  } as const;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const u of [USER, OTHER]) {
    await db.execute(
      sql`delete from hoko.device_push_tokens where user_id = ${u}`,
    );
    await db.execute(
      sql`delete from hoko.push_subscriptions where user_id = ${u}`,
    );
    await db.execute(sql`delete from hoko.notifications where user_id = ${u}`);
  }
  await db.execute(sql`delete from hoko.users where id in (${USER}, ${OTHER})`);
}

const ENV_KEYS = [
  'APNS_KEY_ID',
  'APNS_TEAM_ID',
  'APNS_BUNDLE_ID',
  'APNS_KEY_P8',
  'APNS_KEY_PATH',
  'APNS_ENV',
  'VITE_VAPID_PUBLIC_KEY',
  'VAPID_PRIVATE_KEY',
  'TELEGRAM_BOT_TOKEN',
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

function configureApns(on: boolean): void {
  if (on) {
    const { privateKey } = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    process.env.APNS_KEY_ID = 'KEYID02342';
    process.env.APNS_TEAM_ID = 'TEAM002342';
    process.env.APNS_BUNDLE_ID = 'finance.hoko.terminal';
    process.env.APNS_KEY_P8 = privateKey.export({
      format: 'pem',
      type: 'pkcs8',
    }) as string;
  } else {
    delete process.env.APNS_KEY_P8;
    delete process.env.APNS_KEY_PATH;
  }
  resetNotificationConfig();
}

let lib: typeof import('../apps/api/src/lib/notifications');

describe.skipIf(!DB_UP)('native push (real DB, #2342)', () => {
  beforeAll(async () => {
    for (const k of ENV_KEYS) delete process.env[k];
    // Web Push "configured" only so its holds can be compared; no case here
    // lets a Web Push send happen (all of them are inside quiet hours or
    // have no subscription row)
    process.env.VITE_VAPID_PUBLIC_KEY = 'test-public-2342';
    process.env.VAPID_PRIVATE_KEY = 'test-private-2342';
    configureApns(true);
    installNativePushSender(async (target, payload) => {
      sent.push({ target, payload });
      return nextOutcomes.shift() ?? { ok: true };
    });
    lib = await import('../apps/api/src/lib/notifications');
    await cleanup();
    await conn().execute(
      testUsersInsert(
        {
          id: USER,
          privyDid: 'test:native-push-2342',
          termsVersion: '2026-08-10',
        },
        {
          id: OTHER,
          privyDid: 'test:native-push-2342-other',
          termsVersion: '2026-08-10',
        },
      ),
    );
  });

  afterAll(async () => {
    installNativePushSender(null);
    await cleanup();
    for (const k of ENV_KEYS) {
      const v = savedEnv[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetNotificationConfig();
  });

  beforeEach(async () => {
    sent.length = 0;
    nextOutcomes = [];
    configureApns(true);
    await conn().execute(
      sql`delete from hoko.device_push_tokens where user_id in (${USER}, ${OTHER})`,
    );
    await conn().execute(
      sql`delete from hoko.push_subscriptions where user_id in (${USER}, ${OTHER})`,
    );
  });

  // —— Registration ——

  test('register: one row per token, idempotent, metadata refreshed, preferences kept when not sent', async () => {
    const prefs: NotificationPreferences = {
      categories: { tpsl: false },
      quietHours: false,
    };
    await lib.upsertDevicePushToken(USER, {
      platform: 'ios',
      token: TOKEN,
      environment: 'sandbox',
      bundleId: 'finance.hoko.terminal',
      appVersion: '1.0.0',
      preferences: prefs,
    });
    await lib.upsertDevicePushToken(USER, {
      platform: 'ios',
      token: TOKEN,
      environment: 'production',
      appVersion: '1.0.1',
    });
    const n = await rowsOf<{ n: number }>(
      sql`select count(*)::int as n from hoko.device_push_tokens where token = ${TOKEN}`,
    );
    expect(n[0]?.n).toBe(1);
    expect(await device()).toMatchObject({
      user_id: USER,
      environment: 'production',
      app_version: '1.0.1',
      preferences: prefs,
    });
  });

  test('a new device starts from the user’s latest preferences, not "everything on"', async () => {
    const prefs: NotificationPreferences = {
      categories: { fill: false },
      quietHours: true,
      tzOffsetMinutes: -480,
    };
    await conn().execute(sql`
      insert into hoko.push_subscriptions (id, user_id, endpoint, p256dh, auth, preferences)
      values (${WEB_DEVICE}, ${USER}, 'https://fcm.googleapis.com/fcm/send/test-2342', 'p', 'a',
              ${JSON.stringify(prefs)}::jsonb)`);
    await lib.upsertDevicePushToken(USER, { platform: 'ios', token: TOKEN });
    expect((await device())?.preferences).toEqual(prefs);
    // No environment stated: the server's default (production)
    expect((await device())?.environment).toBe('production');
  });

  test('a token that moves to another account changes owner, starts clean, and drops what was held for the previous owner', async () => {
    await lib.upsertDevicePushToken(USER, {
      platform: 'ios',
      token: TOKEN,
      preferences: {
        categories: {},
        quietHours: true,
        tzOffsetMinutes: offsetForLocalHour(3),
      },
    });
    await emitNotification(conn(), fill());
    const before = await device();
    const held = await rowsOf<{ n: number }>(
      sql`select count(*)::int as n from hoko.device_push_quiet_deferrals where device_token_id = ${before?.id}`,
    );
    expect(held[0]?.n).toBe(1);
    await conn().execute(
      sql`update hoko.device_push_tokens set failure_count = 3, last_error = 'x' where token = ${TOKEN}`,
    );

    await lib.upsertDevicePushToken(OTHER, { platform: 'ios', token: TOKEN });
    const after = await device();
    expect(after?.id).toBe(before?.id ?? '');
    expect(after).toMatchObject({
      user_id: OTHER,
      failure_count: 0,
      last_error: null,
      // OTHER has no preferences anywhere: not USER's quiet hours
      preferences: {},
    });
    const left = await rowsOf<{ n: number }>(
      sql`select count(*)::int as n from hoko.device_push_quiet_deferrals where device_token_id = ${after?.id}`,
    );
    expect(left[0]?.n).toBe(0);
  });

  test('unregister: someone else’s token is left alone; the owner’s is removed', async () => {
    await lib.upsertDevicePushToken(USER, { platform: 'ios', token: TOKEN });
    await lib.deleteDevicePushToken(OTHER, 'ios', TOKEN);
    expect(await device()).toBeDefined();
    await lib.deleteDevicePushToken(USER, 'ios', TOKEN);
    expect(await device()).toBeUndefined();
  });

  test('preference sync reaches devices too', async () => {
    await lib.upsertDevicePushToken(USER, { platform: 'ios', token: TOKEN });
    const prefs: NotificationPreferences = {
      categories: { copy: false },
      quietHours: false,
    };
    await lib.syncNotificationPreferences(USER, prefs);
    expect((await device())?.preferences).toEqual(prefs);
    expect(await lib.latestPreferences(USER)).toEqual(prefs);
  });

  // —— Delivery ——

  test('delivery: APNs gets the payload Web Push would, to the token’s environment', async () => {
    await lib.upsertDevicePushToken(USER, {
      platform: 'ios',
      token: TOKEN,
      environment: 'sandbox',
      preferences: { categories: {}, quietHours: false },
    });
    const event = fill();
    expect(await emitNotification(conn(), event)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.target).toEqual({
      platform: 'ios',
      token: TOKEN,
      environment: 'sandbox',
    });
    expect(sent[0]?.payload).toMatchObject({
      title: `T${seq}`,
      body: `fill-body-${seq}`,
      category: 'fill',
      url: '/perps?symbol=BTC-USDT-PERP',
      tag: pushTagOf(event),
    });
  });

  test('same gates as Web Push: the event’s push switch, in-app-only categories, a switched-off category', async () => {
    await lib.upsertDevicePushToken(USER, {
      platform: 'ios',
      token: TOKEN,
      preferences: { categories: { tpsl: false }, quietHours: false },
    });
    await emitNotification(conn(), { ...fill(), channels: { push: false } });
    await emitNotification(conn(), {
      ...fill(),
      category: 'market',
    });
    await emitNotification(conn(), fill('tpsl'));
    expect(sent).toHaveLength(0);
  });

  test('a dead token is deleted at once', async () => {
    await lib.upsertDevicePushToken(USER, {
      platform: 'ios',
      token: TOKEN,
      preferences: { categories: {}, quietHours: false },
    });
    nextOutcomes = [
      { ok: false, dead: true, status: 410, reason: 'Unregistered' },
    ];
    await emitNotification(conn(), fill());
    expect(sent).toHaveLength(1);
    expect(await device()).toBeUndefined();
  });

  test('429 / 5xx / timeout: recorded, kept, sent once; the next success clears the record', async () => {
    await lib.upsertDevicePushToken(USER, {
      platform: 'ios',
      token: TOKEN,
      preferences: { categories: {}, quietHours: false },
    });
    nextOutcomes = [
      { ok: false, dead: false, status: 503, reason: 'ServiceUnavailable' },
      { ok: false, dead: false, status: 429, reason: 'TooManyRequests' },
      {
        ok: false,
        dead: false,
        status: null,
        reason: 'timeout',
        timedOut: true,
      },
    ];
    await emitNotification(conn(), fill());
    await emitNotification(conn(), fill());
    await emitNotification(conn(), fill());
    // One attempt per notification, no retries
    expect(sent).toHaveLength(3);
    expect(await device()).toMatchObject({
      failure_count: 3,
      last_error: 'timeout',
    });
    await emitNotification(conn(), fill());
    expect(await device()).toMatchObject({
      failure_count: 0,
      last_error: null,
    });
  });

  test('no APNs key: nothing sent, nothing held', async () => {
    await lib.upsertDevicePushToken(USER, {
      platform: 'ios',
      token: TOKEN,
      preferences: {
        categories: {},
        quietHours: true,
        tzOffsetMinutes: offsetForLocalHour(3),
      },
    });
    configureApns(false);
    await emitNotification(conn(), fill());
    await conn().execute(sql`
      update hoko.device_push_tokens set preferences = '{}'::jsonb where token = ${TOKEN}`);
    await emitNotification(conn(), fill());
    expect(sent).toHaveLength(0);
    const held = await rowsOf<{ n: number }>(sql`
      select count(*)::int as n from hoko.device_push_quiet_deferrals d
        join hoko.device_push_tokens t on t.id = d.device_token_id
       where t.token = ${TOKEN}`);
    expect(held[0]?.n).toBe(0);
  });

  // —— Quiet hours ——

  test('quiet hours hold on the phone exactly what they hold for a Web Push device', async () => {
    const night = offsetForLocalHour(3);
    const cases: [string, NotificationPreferences, 'fill' | 'tpsl'][] = [
      [
        'quiet hours on',
        { categories: {}, quietHours: true, tzOffsetMinutes: night },
        'fill',
      ],
      [
        'category off',
        {
          categories: { fill: false },
          quietHours: true,
          tzOffsetMinutes: night,
        },
        'fill',
      ],
      [
        'another category off',
        {
          categories: { fill: false },
          quietHours: true,
          tzOffsetMinutes: night,
        },
        'tpsl',
      ],
    ];
    await conn().execute(sql`
      insert into hoko.push_subscriptions (id, user_id, endpoint, p256dh, auth)
      values (${WEB_DEVICE}, ${USER}, 'https://fcm.googleapis.com/fcm/send/test-2342', 'p', 'a')`);
    await lib.upsertDevicePushToken(USER, { platform: 'ios', token: TOKEN });
    const counts = async () => {
      const [web] = await rowsOf<{ n: number }>(sql`
        select count(*)::int as n from hoko.push_quiet_deferrals where subscription_id = ${WEB_DEVICE}`);
      const [app] = await rowsOf<{ n: number }>(sql`
        select count(*)::int as n from hoko.device_push_quiet_deferrals d
          join hoko.device_push_tokens t on t.id = d.device_token_id
         where t.token = ${TOKEN}`);
      return { web: web?.n ?? 0, app: app?.n ?? 0 };
    };
    for (const [name, prefs, category] of cases) {
      await lib.syncNotificationPreferences(USER, prefs);
      const before = await counts();
      await emitNotification(conn(), fill(category));
      const after = await counts();
      expect([name, after.app - before.app]).toEqual([
        name,
        after.web - before.web,
      ]);
    }
    // At least the first case actually held something (not a vacuous match)
    expect((await counts()).app).toBeGreaterThan(0);
    // Nothing reached the phone at night
    expect(sent).toHaveLength(0);
  });

  test('morning: one digest per phone, claimed once; a dead token found then is deleted', async () => {
    const night = {
      categories: {},
      quietHours: true,
      tzOffsetMinutes: offsetForLocalHour(3),
    };
    await lib.upsertDevicePushToken(USER, {
      platform: 'ios',
      token: TOKEN,
      preferences: night,
    });
    await lib.upsertDevicePushToken(USER, {
      platform: 'ios',
      token: TOKEN_B,
      preferences: night,
    });
    await emitNotification(conn(), fill());
    await emitNotification(conn(), fill('tpsl'));

    // Still night: nothing
    expect(
      await flushQuietDigests(conn(), Date.now(), { sendPush: noPush }),
    ).toBe(0);
    expect(sent).toHaveLength(0);

    await lib.syncNotificationPreferences(USER, {
      ...night,
      tzOffsetMinutes: offsetForLocalHour(9),
    });
    // The second phone turns out to be gone
    const digests: string[] = [];
    expect(
      await flushQuietDigests(conn(), Date.now(), {
        sendPush: noPush,
        sendNative: async (target, payload) => {
          digests.push(target.token);
          expect(payload.title).toBe('🌙 免打扰时段补发 · 2 条');
          expect(payload.body).toContain('不是新的委托或成交');
          expect(payload.tag).toMatch(/^quiet-digest:/);
          expect(payload.url).toBe('/notifications');
          return target.token === TOKEN_B
            ? { ok: false, dead: true, status: 410, reason: 'Unregistered' }
            : { ok: true };
        },
      }),
    ).toBe(1);
    expect(digests.sort()).toEqual([TOKEN, TOKEN_B].sort());
    expect(await device(TOKEN)).toBeDefined();
    expect(await device(TOKEN_B)).toBeUndefined();
    // The delete was the claim
    expect(
      await flushQuietDigests(conn(), Date.now(), { sendPush: noPush }),
    ).toBe(0);
  });
});
