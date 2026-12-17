/**
 * The desktop app's copy of a delivered notification (#2336), real DB.
 *
 * Electron has no Web Push, so `deliverToUser` also publishes a
 * `notification` event on the user's `acct:{did}:events` channel (through
 * the publisher api / engine install at startup). What must hold:
 *
 * 1. **Same payload as Web Push**: title / body / url / category straight
 *    from the in-app row, tag = `pushTagOf` — no second formatter.
 * 2. **Once per row**: a repeat with the same dedupe key (another process,
 *    a retry) inserts nothing and publishes nothing.
 * 3. **Same gates as Web Push before publishing**: in-app-only categories
 *    and an event whose push channel is off (a price alert's own choice)
 *    are not published; quiet hours are NOT judged here (the desktop has no
 *    preference row), the switches ride along for the page to judge.
 * 4. The "send test notification" path is published with
 *    `ignorePreferences` and a one-off id.
 *
 * The page side (filtering, dedupe, click) is
 * apps/web/src/lib/desktop-notifications.test.ts.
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
  deliverToUser,
  emitNotification,
  installLiveNotificationPublisher,
  pushTagOf,
} from '@hoko/notifications';
import { accountEvent, type NotificationDeliveredEvent } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'desktop-notification-event',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '桌面通知事件（#2336）的真库回归',
});

/** Id range owned by this file: ...-0000002336xx */
const USER = '00000000-0000-4000-8000-000000233601';

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(sql`delete from hoko.notifications where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

const published: { userId: string; event: NotificationDeliveredEvent }[] = [];

let seq = 0;
function key(): string {
  seq += 1;
  return `test-2336:${seq}:${Date.now()}`;
}

describe.skipIf(!DB_UP)('live notification event (real DB)', () => {
  beforeAll(async () => {
    await cleanup();
    await conn().execute(
      testUsersInsert({
        id: USER,
        privyDid: 'test:desktop-notify-2336',
        termsVersion: '2026-08-10',
      }),
    );
    installLiveNotificationPublisher(async (userId, event) => {
      published.push({ userId, event });
    });
  });

  afterAll(async () => {
    installLiveNotificationPublisher(null);
    await cleanup();
  });

  beforeEach(() => {
    published.length = 0;
  });

  test('carries the in-app row as Web Push would send it, keyed by the row id', async () => {
    const dedupeKey = key();
    expect(
      await emitNotification(conn(), {
        userId: USER,
        category: 'fill',
        render: () => ({ title: 'Filled · BTC-USDT-PERP', body: 'Buy 1' }),
        url: '/perps?symbol=BTC-USDT-PERP',
        dedupeKey,
      }),
    ).toBe(true);
    const rows = await conn().execute(sql`
      select id, title, body, url, category from hoko.notifications
       where user_id = ${USER} and dedupe_key = ${dedupeKey}
    `);
    const row = rows[0] as {
      id: string;
      title: string;
      body: string;
      url: string;
      category: string;
    };
    expect(published).toHaveLength(1);
    const got = published[0];
    expect(got?.userId).toBe(USER);
    // What crosses Redis must pass the shared contract the page parses
    expect(accountEvent.safeParse(got?.event).success).toBe(true);
    expect(got?.event.id).toBe(row.id);
    expect(got?.event.payload).toMatchObject({
      title: row.title,
      body: row.body,
      url: row.url,
      category: row.category,
      tag: pushTagOf({ dedupeKey }),
    });
    expect(got?.event.bypassQuietHours).toBe(false);
    expect(got?.event.ignorePreferences).toBe(false);
  });

  test('a repeat of the same event publishes nothing', async () => {
    const dedupeKey = key();
    const e = {
      userId: USER,
      category: 'tpsl' as const,
      render: () => ({ title: 'TP' }),
      dedupeKey,
    };
    expect(await emitNotification(conn(), e)).toBe(true);
    expect(await emitNotification(conn(), e)).toBe(false);
    expect(published).toHaveLength(1);
  });

  test('urgent rides along as bypassQuietHours; quiet hours are not judged here', async () => {
    await emitNotification(conn(), {
      userId: USER,
      category: 'account',
      render: () => ({ title: 'Key rejected' }),
      dedupeKey: key(),
      urgent: true,
    });
    expect(published[0]?.event.bypassQuietHours).toBe(true);
  });

  test('not published: an in-app-only category, a push channel switched off', async () => {
    await emitNotification(conn(), {
      userId: USER,
      category: 'market',
      render: () => ({ title: 'Market' }),
      dedupeKey: key(),
    });
    await emitNotification(conn(), {
      userId: USER,
      category: 'price',
      render: () => ({ title: 'BTC crossed 80,000' }),
      dedupeKey: key(),
      channels: { push: false },
    });
    expect(published).toHaveLength(0);
  });

  test('a price alert with push on is published (only Telegram off)', async () => {
    await emitNotification(conn(), {
      userId: USER,
      category: 'price',
      render: () => ({ title: 'BTC crossed 80,000' }),
      dedupeKey: key(),
      channels: { telegram: false },
    });
    expect(published).toHaveLength(1);
  });

  test('the test notification: ignorePreferences, a one-off id, no row', async () => {
    await deliverToUser(
      conn(),
      USER,
      { title: 'Test', url: '/notifications', tag: 'hoko-test' },
      { ignorePreferences: true, lang: 'en' },
    );
    expect(published).toHaveLength(1);
    expect(published[0]?.event.ignorePreferences).toBe(true);
    expect(published[0]?.event.id.startsWith('oneoff:')).toBe(true);
  });
});
