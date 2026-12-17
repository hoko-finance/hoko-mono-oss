import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * The position-watch private WS opens per selected account (#837). Each of
 * the three parts pins one rule:
 *
 * 1. **hub ownership check**: a per-account demand key makes engine connect to
 *    the exchange with that account's credentials, so another user's
 *    accountId or an unbound account must not be subscribable;
 * 2. **hub forwarding**: engine/api publish only once to
 *    `acct:{did}:positions`; per-account subscriptions receive it too, and
 *    the alias is answered under the name it subscribed with; other users'
 *    frames are not forwarded;
 * 3. **engine account selection**: per-account demand opens only that
 *    account; the legacy per-user demand still opens all of the user's
 *    streamable accounts; the two are unioned, and unbound / non-streamable
 *    ones are not opened.
 *
 * Real DB, no module mocks; cleanup by user id.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'account-stream-per-account',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '盯盘私有 WS 按账户开的真库集成测试',
});

const USER_A = '00000000-0000-4000-8000-0000000837a1';
const USER_B = '00000000-0000-4000-8000-0000000837b1';
const DID_A = 'did:privy:test-837-a';
const DID_B = 'did:privy:test-837-b';
const OKX_1 = '00000000-0000-4000-8000-0000000837a2';
const OKX_2 = '00000000-0000-4000-8000-0000000837a3';
const BITGET = '00000000-0000-4000-8000-0000000837a4';
const DERIBIT = '00000000-0000-4000-8000-0000000837a5';
const UNBOUND = '00000000-0000-4000-8000-0000000837a6';
const B_OKX = '00000000-0000-4000-8000-0000000837b2';

type Lib = {
  hub: typeof import('../apps/api/src/ws/hub');
  manager: typeof import('../apps/engine/src/account-stream/manager');
};
let lib: Lib;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const u of [USER_A, USER_B]) {
    await db.execute(
      sql`delete from hoko.exchange_accounts where user_id = ${u}`,
    );
    await db.execute(sql`delete from hoko.users where id = ${u}`);
  }
}

async function account(
  id: string,
  user: string,
  exchange: string,
  ref: string,
  status: 'active' | 'unbound' = 'active',
) {
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, simulated, credentials_ciphertext,
       dek_ciphertext, kms_key_id, exchange_account_ref, unbound_at)
    values (${id}, ${user}, ${exchange}, ${status}, true, '', '', 'local-dev',
            ${ref}, ${status === 'unbound' ? new Date().toISOString() : null})
  `);
}

describe.skipIf(!DB_UP)(
  'the watch-panel private WS opens per selected account (#837)',
  () => {
    beforeAll(async () => {
      lib = {
        hub: await import('../apps/api/src/ws/hub'),
        manager: await import('../apps/engine/src/account-stream/manager'),
      };
      await cleanup();
      for (const [u, did] of [
        [USER_A, DID_A],
        [USER_B, DID_B],
      ] as const) {
        await conn().execute(
          testUsersInsert({ id: u, privyDid: did, termsVersion: '2026-08-10' }),
        );
      }
      await account(OKX_1, USER_A, 'okx', 'uid-1');
      await account(OKX_2, USER_A, 'okx', 'uid-2');
      await account(BITGET, USER_A, 'bitget', 'uid-3');
      await account(DERIBIT, USER_A, 'deribit', 'uid-4');
      await account(UNBOUND, USER_A, 'okx', 'uid-5', 'unbound');
      await account(B_OKX, USER_B, 'okx', 'uid-6');
    });
    afterAll(cleanup);

    test('hub ownership: allows active accounts owned by the user; rejects those of others / unbound / nonexistent ones', async () => {
      expect(await lib.hub.accountOwnedBy(OKX_2, DID_A)).toBe(true);
      expect(await lib.hub.accountOwnedBy(B_OKX, DID_A)).toBe(false);
      expect(await lib.hub.accountOwnedBy(UNBOUND, DID_A)).toBe(false);
      expect(
        await lib.hub.accountOwnedBy(
          '00000000-0000-4000-8000-0000000837ff',
          DID_A,
        ),
      ).toBe(false);
    });

    test('hub channel format: accepts only the DID prefix of the user + uuid', () => {
      expect(
        lib.hub.perAccountPositionsId(
          `acct:${DID_A}:positions:${OKX_1}`,
          DID_A,
        ),
      ).toBe(OKX_1);
      expect(
        lib.hub.perAccountPositionsId(
          `acct:${DID_B}:positions:${OKX_1}`,
          DID_A,
        ),
      ).toBeUndefined();
      expect(
        lib.hub.perAccountPositionsId(`acct:${DID_A}:positions:nope`, DID_A),
      ).toBeUndefined();
      expect(
        lib.hub.perAccountPositionsId(`acct:${DID_A}:positions`, DID_A),
      ).toBeUndefined();
    });

    test('hub forwarding: position frames of the user go to per-account subscriptions (replying by subscription name); those of others are not sent', () => {
      const c = {
        userId: DID_A,
        channels: new Set([`acct:${DID_A}:positions:${OKX_2}`]),
      };
      expect(lib.hub.perAccountForwards(`acct:${DID_A}:positions`, c)).toEqual([
        `acct:me:positions:${OKX_2}`,
      ]);
      expect(lib.hub.perAccountForwards(`acct:${DID_B}:positions`, c)).toEqual(
        [],
      );
      expect(lib.hub.perAccountForwards(`acct:${DID_A}:orders`, c)).toEqual([]);
    });

    test('engine: a per-account demand opens only that one account', async () => {
      const wanted = await lib.manager.loadWantedAccounts({
        dids: [],
        accountIds: [OKX_2],
      });
      expect([...wanted.keys()]).toEqual([OKX_2]);
    });

    test('engine: the legacy per-user demand still opens all streamable accounts of that user (excluding Deribit and unbound)', async () => {
      const wanted = await lib.manager.loadWantedAccounts({
        dids: [DID_A],
        accountIds: [],
      });
      expect([...wanted.keys()].sort()).toEqual([OKX_1, OKX_2, BITGET].sort());
    });

    test('engine: the two demand kinds are unioned; a per-account demand naming an unbound / non-streamable exchange still opens nothing', async () => {
      const wanted = await lib.manager.loadWantedAccounts({
        dids: [DID_B],
        accountIds: [OKX_1, UNBOUND, DERIBIT],
      });
      expect([...wanted.keys()].sort()).toEqual([OKX_1, B_OKX].sort());
    });
  },
);
