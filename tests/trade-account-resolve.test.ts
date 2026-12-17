import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * The real-database side of the trading path resolving accounts by accountId
 * (#829):
 *
 * - Own accountId → hits that row, with that row's credentials;
 * - Someone else's / a nonexistent accountId → `no_exchange_account`, and
 *   **no** fallback to creating a new dev-provisioned row (that would route
 *   the operation to an unrelated account, #683);
 * - No accountId → a single account still passes as before.
 *
 * "Two active rows on the same exchange, no accountId → account_required" is
 * in tests/multi-account-binding.test.ts (only reproducible after #831
 * replaced the unique index).
 *
 * Real database, no module mocks; cleanup is by user id.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'trade-account-resolve',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '交易链路账户解析的真库集成测试',
});

const USER_U = '00000000-0000-4000-8000-0000000829a1';
const USER_V = '00000000-0000-4000-8000-0000000829b1';
const ACC_U = '00000000-0000-4000-8000-0000000829a2';
const ACC_V = '00000000-0000-4000-8000-0000000829b2';
const ACC_NONE = '00000000-0000-4000-8000-0000000829ff';

type Lib = {
  order: typeof import('../apps/api/src/lib/option-order');
  amendQuery: typeof import('../apps/api/src/lib/perp-tpsl-amendments-query');
  crypto: typeof import('../apps/api/src/lib/crypto');
};
let lib: Lib;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const u of [USER_U, USER_V]) {
    await db.execute(
      sql`delete from hoko.exchange_accounts where user_id = ${u}`,
    );
    await db.execute(sql`delete from hoko.users where id = ${u}`);
  }
}

async function seedAccount(user: string, id: string, apiKey: string) {
  const enc = lib.crypto.encryptCredentials(
    {
      exchange: 'okx',
      apiKey,
      apiSecret: 'test-829',
      passphrase: 'Test-829!',
      simulated: true,
    },
    { userId: user, exchange: 'okx', accountId: id },
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, simulated, credentials_ciphertext,
       dek_ciphertext, kms_key_id)
    values (${id}, ${user}, 'okx', 'active', true,
            ${enc.credentialsCiphertext}, ${enc.dekCiphertext}, ${enc.kmsKeyId})
  `);
}

async function accountCount(user: string): Promise<number> {
  const rows = await conn().execute(
    sql`select id from hoko.exchange_accounts where user_id = ${user}`,
  );
  return rows.length;
}

describe.skipIf(!DB_UP)(
  'the trading path resolves accounts by accountId (#829)',
  () => {
    beforeAll(async () => {
      lib = {
        order: await import('../apps/api/src/lib/option-order'),
        amendQuery: await import(
          '../apps/api/src/lib/perp-tpsl-amendments-query'
        ),
        crypto: await import('../apps/api/src/lib/crypto'),
      };
      await cleanup();
      for (const [u, did] of [
        [USER_U, 'test:trade-account-resolve-u'],
        [USER_V, 'test:trade-account-resolve-v'],
      ] as const) {
        await conn().execute(
          testUsersInsert({ id: u, privyDid: did, termsVersion: '2026-08-10' }),
        );
      }
      await seedAccount(USER_U, ACC_U, 'key-829-u');
      await seedAccount(USER_V, ACC_V, 'key-829-v');
    });
    afterAll(cleanup);

    test('with its own accountId: hits that row, with the credentials of that row', async () => {
      const r = await lib.order.resolveOptionAccount(USER_U, 'okx', ACC_U);
      if ('ok' in r) throw new Error(`unexpected fail: ${r.error}`);
      expect(r.row.id).toBe(ACC_U);
      expect(r.credentials).toMatchObject({ apiKey: 'key-829-u' });
    });

    test('without accountId and exactly one row for the exchange: allowed as before', async () => {
      const r = await lib.order.resolveOptionAccount(USER_U, 'okx', undefined);
      if ('ok' in r) throw new Error(`unexpected fail: ${r.error}`);
      expect(r.row.id).toBe(ACC_U);
    });

    test('with an accountId of someone else / nonexistent: no_exchange_account, and no escrow creates a new row', async () => {
      const before = await accountCount(USER_U);
      for (const id of [ACC_V, ACC_NONE]) {
        const r = await lib.order.resolveOptionAccount(USER_U, 'okx', id);
        expect(r).toMatchObject({
          ok: false,
          status: 422,
          error: 'no_exchange_account',
        });
      }
      expect(await accountCount(USER_U)).toBe(before);
    });

    test('an accountId whose exchange does not match is rejected too (ownership filtering is not loosened by specifying an id)', async () => {
      const r = await lib.order.resolveOptionAccount(USER_U, 'bitget', ACC_U);
      expect(r).toMatchObject({ ok: false, error: 'no_exchange_account' });
    });

    test('TP/SL amend audit query: an accountId of someone else finds nothing', async () => {
      const r = await lib.amendQuery.listPerpTpslAmendments(USER_U, {
        exchange: 'okx',
        accountId: ACC_V,
      });
      expect(r).toEqual({ amendments: [], error: 'no_exchange_account' });
      const own = await lib.amendQuery.listPerpTpslAmendments(USER_U, {
        exchange: 'okx',
        accountId: ACC_U,
      });
      expect(own.error).toBeUndefined();
    });
  },
);
