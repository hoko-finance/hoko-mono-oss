import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * Real-DB cases for the binding side of multiple accounts on one exchange
 * (#831):
 *
 * 1. **Concurrent binding**: with the unique index deduping on (user,
 *    exchange, simulated, account uid), one user binding two different uids
 *    concurrently → two rows; the same uid concurrently → one row (the later
 *    one DO UPDATEs).
 * 2. **Trading-path resolution** (the half #829 couldn't fabricate at the
 *    time): two active rows on the same exchange without accountId →
 *    `account_required`; with it, that row is hit and its credentials are
 *    that row's.
 * 3. **Row count**: counts only non-unbound rows, and can exclude the row
 *    this request is about to overwrite.
 *
 * Real DB, no module mocks; cleanup by user id.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'multi-account-binding',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '同交易所多账户绑定的真库集成测试',
});

const USER = '00000000-0000-4000-8000-0000000831a1';

type Lib = {
  write: typeof import('../apps/api/src/lib/account-row-write');
  guard: typeof import('../apps/api/src/lib/account-bind-guard');
  order: typeof import('../apps/api/src/lib/option-order');
  db: typeof import('../apps/api/src/lib/db');
};
let lib: Lib;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function clearAccounts(): Promise<void> {
  await conn().execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
}

const creds = (apiKey: string) => ({
  exchange: 'okx' as const,
  apiKey,
  apiSecret: 'test-831',
  passphrase: 'Test-831!',
  simulated: true,
});

/**
 * The storing step of binding (new insert; an index collision lands on the
 * existing row), one transaction per request
 */
function bind(ref: string, apiKey: string) {
  return lib.db.db.transaction((tx) =>
    lib.write.writeBoundAccount(tx, {
      target: undefined,
      userId: USER,
      exchange: 'okx',
      credentials: creds(apiKey),
      values: {
        label: null,
        simulated: true,
        apiKeyMasked: `${apiKey.slice(0, 5)}*****`,
        status: 'active',
        exchangeAccountRef: ref,
        lastCheck: {
          valid: true,
          permissions: { read: true, trade: true, withdraw: false },
          ipWhitelisted: 'unknown',
        },
      },
    }),
  );
}

async function activeRows(): Promise<{ id: string; ref: string }[]> {
  return (await conn().execute(
    sql`select id, exchange_account_ref as ref from hoko.exchange_accounts
         where user_id = ${USER} and status <> 'unbound' order by created_at`,
  )) as unknown as { id: string; ref: string }[];
}

describe.skipIf(!DB_UP)(
  'multiple accounts on one exchange: binding and resolution (#831)',
  () => {
    beforeAll(async () => {
      lib = {
        write: await import('../apps/api/src/lib/account-row-write'),
        guard: await import('../apps/api/src/lib/account-bind-guard'),
        order: await import('../apps/api/src/lib/option-order'),
        db: await import('../apps/api/src/lib/db'),
      };
      await cleanup();
      await conn().execute(
        testUsersInsert({
          id: USER,
          privyDid: 'test:multi-account-binding',
          termsVersion: '2026-08-10',
        }),
      );
    });
    afterAll(cleanup);

    test('binding two different uids concurrently → two rows', async () => {
      await clearAccounts();
      await Promise.all([
        bind('uid-A', 'key-A-831'),
        bind('uid-B', 'key-B-831'),
      ]);
      expect((await activeRows()).map((r) => r.ref).sort()).toEqual([
        'uid-A',
        'uid-B',
      ]);
    });

    test('binding the same uid concurrently → one row (the later one overwrites with its Key, and it decrypts)', async () => {
      await clearAccounts();
      await Promise.all([
        bind('uid-A', 'key-A1-831'),
        bind('uid-A', 'key-A2-831'),
      ]);
      const rows = await activeRows();
      expect(rows).toHaveLength(1);
      const r = await lib.order.resolveOptionAccount(USER, 'okx', rows[0]?.id);
      if ('ok' in r) throw new Error(`unexpected fail: ${r.error}`);
      expect(['key-A1-831', 'key-A2-831']).toContain(
        (r.credentials as { apiKey: string }).apiKey,
      );
    });

    test('two active rows: without accountId → account_required; with it, hits that row and the credentials match', async () => {
      await clearAccounts();
      await bind('uid-A', 'key-A-831');
      await bind('uid-B', 'key-B-831');
      const rows = await activeRows();
      const b = rows.find((r) => r.ref === 'uid-B');
      if (!b) throw new Error('row B missing');

      expect(
        await lib.order.resolveOptionAccount(USER, 'okx', undefined),
      ).toMatchObject({ ok: false, status: 422, error: 'account_required' });

      const r = await lib.order.resolveOptionAccount(USER, 'okx', b.id);
      if ('ok' in r) throw new Error(`unexpected fail: ${r.error}`);
      expect(r.row.id).toBe(b.id);
      expect(r.credentials).toMatchObject({ apiKey: 'key-B-831' });
    });

    test('count: only non-unbound rows, can exclude the row being overwritten', async () => {
      await clearAccounts();
      await bind('uid-A', 'key-A-831');
      await bind('uid-B', 'key-B-831');
      const [a] = await activeRows();
      await conn().execute(
        sql`update hoko.exchange_accounts set status = 'unbound'
           where user_id = ${USER} and exchange_account_ref = 'uid-B'`,
      );
      expect(
        await lib.guard.countBoundAccounts(lib.db.db, {
          userId: USER,
          exchange: 'okx',
        }),
      ).toEqual({ sameExchange: 1, total: 1 });
      expect(
        await lib.guard.countBoundAccounts(lib.db.db, {
          userId: USER,
          exchange: 'okx',
          excludeIds: [a?.id],
        }),
      ).toEqual({ sameExchange: 0, total: 0 });
    });

    test('a per-user advisory lock serializes binding transactions of the same user', async () => {
      const order: string[] = [];
      let releaseFirst = () => {};
      const gate = new Promise<void>((r) => {
        releaseFirst = r;
      });
      const first = lib.db.db.transaction(async (tx) => {
        await lib.guard.lockUserBinding(tx, USER);
        order.push('first:locked');
        await gate;
        order.push('first:done');
      });
      // Wait until the first transaction has really taken the lock
      while (!order.includes('first:locked')) await Bun.sleep(5);
      const second = lib.db.db.transaction(async (tx) => {
        await lib.guard.lockUserBinding(tx, USER);
        order.push('second:locked');
      });
      await Bun.sleep(100);
      expect(order).toEqual(['first:locked']);
      releaseFirst();
      await Promise.all([first, second]);
      expect(order).toEqual(['first:locked', 'first:done', 'second:locked']);
    });
  },
);

/**
 * In the binding transaction, "reject" must come before "write" (#831
 * review): account_limit / concurrent_bind inside the lock are normal
 * returns and the transaction still commits — if they came after clearing the
 * ledger and the cutover setting unbound, a rejected request would already
 * have touched the old account's data. This used to be backstopped by the
 * (user_id, exchange) unique index throwing and rolling back; after the index
 * change that backstop is gone, so it can only be pinned by source order.
 */
describe('binding transaction: rejection precedes any write', () => {
  test('lock → recheck → clear / cutover / persist', async () => {
    const src = await Bun.file(
      new URL('../apps/api/src/routes/exchange-accounts.ts', import.meta.url),
    ).text();
    const tx = src.slice(src.indexOf('const written = await db.transaction('));
    const at = (needle: string) => {
      const i = tx.indexOf(needle);
      expect(i).toBeGreaterThan(-1);
      return i;
    };
    const lastReject = Math.max(
      tx.lastIndexOf("return 'concurrent_bind' as const"),
      at('return { limit: lockedLimit } as const'),
    );
    expect(at('await lockUserBinding(tx, user.id)')).toBeLessThan(lastReject);
    // The landing-row recheck comes before the count recheck: when the same
    // account is clicked twice, the later one counting the limit with a
    // stale plan that has "one extra row" would falsely report account_limit
    // (#849 review)
    expect(
      at('await lockUserBinding(tx, user.id)') <
        at('await findRebindTarget(') &&
        at('await findRebindTarget(') <
          at('const lockedLimit = await limitOf(tx)'),
    ).toBe(true);
    // Account deletion holds the same lock (#2333): the deleted check sits
    // right after it, before the plan is re-decided and before any write
    expect(at('await lockUserBinding(tx, user.id)')).toBeLessThan(
      at("return 'account_deleted' as const"),
    );
    expect(at("return 'account_deleted' as const")).toBeLessThan(
      at('await findRebindTarget('),
    );
    for (const write of [
      'clearExchangeOrderData(tx,',
      // the cutover's unbind write (shared with unbind / deletion, #2333)
      'unboundCredentialValues(',
      'writeBoundAccount(tx,',
    ]) {
      expect(lastReject).toBeLessThan(at(write));
    }
  });
});
