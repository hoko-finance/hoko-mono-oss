/**
 * **Real-database** test for Web Push subscriptions no longer storing the UA
 * in plaintext (#878) (the whole group skips when the DB is unreachable).
 *
 * The privacy policy states device info is stored only as hashes; if this
 * column ever gets plaintext written back, that public statement becomes
 * false, and since the column has no readers, no feature breaks because of it
 * — only a test can see it.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import {
  clearPushSubscriptionUserAgents,
  upsertPushSubscription,
} from '../apps/api/src/lib/notifications';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'push-subscription-no-ua',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: 'Web Push 订阅不存 UA 的真库测试',
});
const t = DB_UP ? test : test.skip;

const USER = '00000000-0000-4000-8000-000000878001';
const ENDPOINT = 'https://push.example.test/t878';
const sub = {
  endpoint: ENDPOINT,
  keys: { p256dh: 'p256dh-t878', auth: 'auth-t878' },
};

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.push_subscriptions where endpoint = ${ENDPOINT}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}::uuid`);
}

async function storedUa(): Promise<string | null | undefined> {
  const r = (await conn().execute(sql`
    select user_agent from hoko.push_subscriptions where endpoint = ${ENDPOINT}`)) as unknown as {
    user_agent: string | null;
  }[];
  return r[0]?.user_agent;
}

beforeEach(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:push-no-ua',
      termsVersion: '2026-10-13',
    }),
  );
});

afterAll(async () => {
  await cleanup();
});

describe('Web Push subscriptions do not store the UA in plain text (#878)', () => {
  t('新订阅：user_agent 为 null', async () => {
    await upsertPushSubscription(USER, sub, undefined);
    expect(await storedUa()).toBeNull();
  });

  t('旧 api 写进来的明文：下一次重订阅时清掉', async () => {
    await upsertPushSubscription(USER, sub, undefined);
    await conn().execute(sql`
      update hoko.push_subscriptions set user_agent = 'Mozilla/5.0 (Macintosh)'
       where endpoint = ${ENDPOINT}`);
    await upsertPushSubscription(USER, sub, undefined);
    expect(await storedUa()).toBeNull();
  });

  t(
    '部署窗口里旧 api 写进来的新订阅（不会再有重订阅冲突）：每日清理清掉（#883）',
    async () => {
      await upsertPushSubscription(USER, sub, undefined);
      await conn().execute(sql`
      update hoko.push_subscriptions set user_agent = 'Mozilla/5.0 (Macintosh)'
       where endpoint = ${ENDPOINT}`);
      // Database-wide cleanup: other people's leftovers in the dev database
      // get cleared too (there shouldn't be any), so only assert the lower
      // bound and this test's row
      expect(await clearPushSubscriptionUserAgents()).toBeGreaterThanOrEqual(1);
      expect(await storedUa()).toBeNull();
    },
  );
});
