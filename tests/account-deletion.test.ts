/**
 * Account deletion (#2333, App Store 5.1.1(v)): deactivate + anonymize.
 * Real-DB cases; the whole group skips when the DB is unreachable. Logic in
 * apps/api/src/lib/account-deletion.ts, decisions of 2026-12-16 at its top.
 *
 * Pinned here:
 * 1. Secrets and personal content are gone, the exchange key is destroyed
 *    the way unbind destroys it, waiting conditional orders are canceled
 *    (revision + 1, `triggered` left alone), the row's identity is scrubbed;
 * 2. trading records stay under the (now anonymous) user id;
 * 3. the old Privy identity is refused with 401 `account_deleted` and no
 *    new row is created behind its back; a new DID (what the same email gets
 *    once the Privy user is gone) registers normally;
 * 4. the follow-up sweep catches content written after the commit;
 * 5. the Privy user is deleted after the commit (#2399): a failure leaves
 *    the local deletion done with `privy_deleted_at` empty, the identity
 *    showing up again retries once (rate-gated), 404 counts as deleted.
 *    Privy itself is always faked — never the real API from a test.
 * The hosted ledger side is in tests/cloud/account-deletion.test.ts.
 */
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  type Mock,
  spyOn,
  test,
} from 'bun:test';
import { ACCOUNT_DELETED_ERROR } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'account-deletion',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '删除账号（停用 + 匿名化）的真库用例',
});

/** Id range owned by this file: ...-0000023330xx */
const ME = '00000000-0000-4000-8000-000002333001';
const ACC = '00000000-0000-4000-8000-000002333011';
const ORDER_OPEN = '00000000-0000-4000-8000-000002333021';
const ORDER_TTL = '00000000-0000-4000-8000-000002333022';
const DID = 'did:privy:test-account-deletion-2333';
/** The DID the same email gets after the Privy user is deleted */
const NEW_DID = 'did:privy:test-account-deletion-2399-new';

let lib: typeof import('../apps/api/src/lib/account-deletion');
let users: typeof import('../apps/api/src/lib/users');
let privy: typeof import('../apps/api/src/lib/privy-user-deletion');
type PrivyOutcome = 'deleted' | 'gone' | 'failed';
let privyDelete: Mock<(did: string) => Promise<PrivyOutcome>>;
let savedPrivyAppId = '';

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

/** Polls a fire-and-forget side effect (the request doesn't await it) */
async function until(ok: () => boolean, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await Bun.sleep(10);
  }
}

async function one<T>(q: ReturnType<typeof sql>): Promise<T | undefined> {
  return ((await conn().execute(q)) as unknown as T[])[0];
}

async function n(table: string, col = 'user_id'): Promise<number> {
  const r = await one<{ n: number }>(
    sql`select count(*)::int as n from ${sql.raw(`hoko.${table}`)} where ${sql.raw(col)} = ${ME}::uuid`,
  );
  return r?.n ?? 0;
}

/** Every users row this file may have created (live, tombstones) */
async function myUserIds(): Promise<string[]> {
  if (!lib && !users) return [ME];
  const tomb = users.deletedIdentityTombstone(DID);
  const rows = (await conn().execute(sql`
    select id::text from hoko.users
     where id = ${ME}::uuid or privy_did in (${DID}, ${NEW_DID})
        or privy_did like ${`${tomb}%`}`)) as unknown as { id: string }[];
  return rows.map((r) => r.id);
}

async function cleanup(): Promise<void> {
  if (!db) return;
  const ids = await myUserIds();
  for (const id of ids) {
    for (const t of [
      'conditional_orders',
      'fills',
      'orders',
      'price_alerts',
      'price_alert_firings',
      'notifications',
      'telegram_bindings',
      'push_subscriptions',
      'device_push_tokens',
      'api_keys',
      'chart_states',
      'watchlist_items',
      'trade_playbooks',
      'market_data_settings',
      'exchange_accounts',
    ]) {
      await db.execute(
        sql`delete from ${sql.raw(`hoko.${t}`)} where user_id = ${id}::uuid`,
      );
    }
    await db.execute(sql`delete from hoko.users where id = ${id}::uuid`);
  }
}

async function seed(): Promise<void> {
  const c = conn();
  await c.execute(
    testUsersInsert({
      id: ME,
      privyDid: DID,
      termsVersion: '2026-08-10',
      email: 'me-2333@example.com',
    }),
  );
  await c.execute(sql`update hoko.users set lang = 'en' where id = ${ME}`);
  await c.execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, api_key_masked, label)
    values (${ACC}, ${ME}, 'okx', 'active', 'secret', 'dek', 'test',
            'abcde*****', 'my main')`);
  for (const [k, status] of [
    ['p', 'pending'],
    ['a', 'active'],
    ['t', 'triggered'],
  ] as const) {
    await c.execute(sql`
      insert into hoko.conditional_orders
        (user_id, exchange_account_id, exchange, market_type, symbol, kind,
         status, client_order_id, spec)
      values (${ME}, ${ACC}, 'okx', 'perp', 'BTC-USDT-SWAP', 'sl',
              ${sql.raw(`'${status}'::hoko.conditional_status`)},
              ${`del2333-${k}`}, '{}'::jsonb)`);
  }
  for (const [id, ttl] of [
    [ORDER_OPEN, null],
    [ORDER_TTL, 60],
  ] as const) {
    await c.execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         client_order_id, side, type, quantity, status, ttl_minutes)
      values (${id}, ${ME}, ${ACC}, 'okx', 'perp', 'BTC-USDT-SWAP',
              ${`del2333-${id.slice(-2)}`}, 'buy', 'limit', '1',
              'open'::hoko.order_status, ${ttl})`);
  }
  await c.execute(sql`
    insert into hoko.fills
      (user_id, exchange_account_id, exchange, exchange_fill_id, market_type,
       symbol, side, price, quantity, fee, fee_currency, liquidity, ts)
    values (${ME}, ${ACC}, 'okx', 'del2333-fill', 'perp', 'BTC-USDT-SWAP',
            'buy', '100', '1', '0', 'USDT', 'taker', now())`);
  await c.execute(sql`
    insert into hoko.price_alerts (id, user_id, exchange, env, symbol, status, doc)
    values (gen_random_uuid(), ${ME}, 'okx', 'live', 'BTC-USDT-SWAP', 'active', '{}'::jsonb)`);
  await c.execute(sql`
    insert into hoko.notifications (user_id, category, title, dedupe_key)
    values (${ME}, 'fill', 'filled', 'del2333-n1')`);
  await c.execute(sql`
    insert into hoko.telegram_bindings (user_id, chat_id)
    values (${ME}, 'del2333-chat')`);
  await c.execute(sql`
    insert into hoko.push_subscriptions (user_id, endpoint, p256dh, auth)
    values (${ME}, 'https://push.example/del2333', 'k', 'a')`);
  await c.execute(sql`
    insert into hoko.device_push_tokens (user_id, platform, token, environment)
    values (${ME}, 'ios', 'de12333de12333de12333de12333de12333', 'production')`);
  await c.execute(sql`
    insert into hoko.api_keys (user_id, name, prefix, key_hash, scopes)
    values (${ME}, 'bot', 'hk_del2333', 'hash-del2333', array['read'])`);
  await c.execute(sql`
    insert into hoko.chart_states (user_id, key, value)
    values (${ME}, 'indicators:v1', '{}'::jsonb)`);
  await c.execute(sql`
    insert into hoko.watchlist_items (user_id, scope, symbol)
    values (${ME}, 'perp', 'BTC-USDT-SWAP')`);
  await c.execute(sql`
    insert into hoko.trade_playbooks (user_id, title, body, plain)
    values (${ME}, 'rules', '{}'::jsonb, 'rules')`);
  await c.execute(
    sql`insert into hoko.market_data_settings (user_id) values (${ME})`,
  );
}

describe('account deletion: confirmation and availability (pure)', () => {
  beforeAll(async () => {
    lib = await import('../apps/api/src/lib/account-deletion');
  });

  test('email: any of the login emails, letter case and spaces ignored; no email: only the phrase', () => {
    const emails = ['Me@Example.com', 'g@gmail.com'];
    expect(lib.confirmModeOf(emails)).toBe('email');
    expect(lib.deletionConfirmed('  me@example.COM ', emails)).toBe(true);
    expect(lib.deletionConfirmed('g@gmail.com', emails)).toBe(true);
    expect(lib.deletionConfirmed('DELETE', emails)).toBe(false);
    expect(lib.confirmModeOf([])).toBe('phrase');
    expect(lib.deletionConfirmed('DELETE', [])).toBe(true);
    expect(lib.deletionConfirmed('delete', [])).toBe(false);
  });

  test('offered only on the hosted live terminal with Privy login', () => {
    const live = {
      offered: true,
      paper: false,
      localAuth: false,
      privyConfigured: true,
    };
    expect(lib.accountDeletionAvailability(live)).toBe(true);
    expect(lib.accountDeletionAvailability({ ...live, offered: false })).toBe(
      false,
    );
    expect(lib.accountDeletionAvailability({ ...live, paper: true })).toBe(
      false,
    );
    expect(lib.accountDeletionAvailability({ ...live, localAuth: true })).toBe(
      false,
    );
    // dev auth bypass = no Privy app configured
    expect(
      lib.accountDeletionAvailability({ ...live, privyConfigured: false }),
    ).toBe(false);
  });
});

describe.skipIf(!DB_UP)('account deletion (real DB, #2333)', () => {
  beforeAll(async () => {
    lib = await import('../apps/api/src/lib/account-deletion');
    users = await import('../apps/api/src/lib/users');
    privy = await import('../apps/api/src/lib/privy-user-deletion');
    // No real Privy call from this file, whatever the root .env holds: the
    // deletion goes through the spy below, and with the app id blanked the
    // signup email lookup (ensureUser creating NEW_DID) returns at once
    const { env } = await import('../apps/api/src/lib/env');
    savedPrivyAppId = env.PRIVY_APP_ID;
    env.PRIVY_APP_ID = '';
    // Privy is down at deletion time; the cases below switch it on
    privyDelete = spyOn(
      privy.privyUserDeletion,
      'deleteUser',
    ).mockResolvedValue('failed');
    await cleanup();
    await seed();
  });
  afterAll(async () => {
    privyDelete.mockRestore();
    const { env } = await import('../apps/api/src/lib/env');
    env.PRIVY_APP_ID = savedPrivyAppId;
    await cleanup();
  });

  async function privyDeletedAt(id = ME): Promise<unknown> {
    return (
      await one<{ at: unknown }>(
        sql`select privy_deleted_at as at from hoko.users where id = ${id}::uuid`,
      )
    )?.at;
  }

  test('the preview counts what will stop and what stays on the exchange', async () => {
    const p = await lib.accountDeletionPreview(ME, 'email');
    expect(p.conditionalOrders).toBe(2); // pending + active, not triggered
    expect(p.priceAlerts).toBe(1);
    expect(p.exchangeAccounts).toBe(1);
    expect(p.exchangeOpenOrders).toBe(2);
    expect(p.exchangeOrdersWithLifetime).toBe(1);
    expect(p.agentAccess).toBe(1);
    // Telegram chat + Web Push endpoint + iOS device (#2342)
    expect(p.notificationChannels).toBe(3);
  });

  test('deletes secrets and personal content, stops managed orders, keeps trading records', async () => {
    const r = await lib.deleteAccount(
      { id: ME, privyDid: DID },
      { reconcileBudgetMs: 0, sweepAfterMs: null },
    );
    // Privy failed: the local deletion stands, the response says so
    expect(r).toEqual({ ok: true, alreadyDeleted: false, privyDeleted: false });
    expect(privyDelete).toHaveBeenCalledTimes(1);
    expect(privyDelete).toHaveBeenCalledWith(DID);
    expect(await privyDeletedAt()).toBeNull();

    const acc = await one<Record<string, unknown>>(sql`
      select status, credentials_ciphertext, dek_ciphertext, api_key_masked,
             label, unbound_at
        from hoko.exchange_accounts where id = ${ACC}`);
    expect(acc).toMatchObject({
      status: 'unbound',
      credentials_ciphertext: '',
      dek_ciphertext: '',
      api_key_masked: null,
      label: null,
    });
    expect(acc?.unbound_at).not.toBeNull();

    const co = (await conn().execute(sql`
      select client_order_id, status::text, error, revision
        from hoko.conditional_orders where user_id = ${ME}
       order by client_order_id`)) as unknown as {
      client_order_id: string;
      status: string;
      error: string | null;
      revision: number;
    }[];
    expect(co.map((c) => [c.client_order_id, c.status, c.error])).toEqual([
      ['del2333-a', 'canceled', 'account_deleted'],
      ['del2333-p', 'canceled', 'account_deleted'],
      ['del2333-t', 'triggered', null],
    ]);
    expect(co.find((c) => c.client_order_id === 'del2333-p')?.revision).toBe(1);

    for (const t of [
      'price_alerts',
      'notifications',
      'telegram_bindings',
      'push_subscriptions',
      'device_push_tokens',
      'api_keys',
      'chart_states',
      'watchlist_items',
      'trade_playbooks',
      'market_data_settings',
    ]) {
      expect([t, await n(t)]).toEqual([t, 0]);
    }
    // Trading records stay, local open orders untouched (they rest on the
    // exchange; only the dialog's count mentions them)
    expect(await n('orders')).toBe(2);
    expect(await n('fills')).toBe(1);
    const open = await one<{ n: number }>(
      sql`select count(*)::int as n from hoko.orders where user_id = ${ME} and status = 'open'`,
    );
    expect(open?.n).toBe(2);

    const u = await one<Record<string, unknown>>(sql`
      select privy_did, email, lang, deleted_at, terms_version
        from hoko.users where id = ${ME}`);
    expect(u?.privy_did).toBe(users.deletedIdentityTombstone(DID));
    expect(u?.privy_did).not.toContain(DID);
    expect(u?.email).toBeNull();
    expect(u?.lang).toBeNull();
    expect(u?.deleted_at).not.toBeNull();
    // The terms consent record stays (when the account agreed to what)
    expect(u?.terms_version).toBe('2026-08-10');
  });

  test('a second delete is a no-op', async () => {
    expect(
      await lib.deleteAccount(
        { id: ME, privyDid: DID },
        { reconcileBudgetMs: 0, sweepAfterMs: null },
      ),
    ).toEqual({ ok: true, alreadyDeleted: true, privyDeleted: false });
    // No second Privy call from a repeated delete
    expect(privyDelete).toHaveBeenCalledTimes(1);
  });

  test('the same identity gets 401 account_deleted and no new row; it retries the Privy deletion once', async () => {
    privyDelete.mockClear();
    let caught: unknown;
    try {
      await users.ensureUser(DID);
    } catch (e) {
      caught = e;
    }
    const res = (caught as { getResponse?: () => Response }).getResponse?.();
    expect(res?.status).toBe(401);
    expect(await res?.json()).toEqual({ error: ACCOUNT_DELETED_ERROR });
    const live = await one<{ n: number }>(
      sql`select count(*)::int as n from hoko.users where privy_did = ${DID}`,
    );
    expect(live?.n).toBe(0);
    // The tombstone hit fired one retry, not awaited by the request (Privy
    // still failing: stays null)…
    await until(() => privyDelete.mock.calls.length > 0);
    expect(privyDelete).toHaveBeenCalledTimes(1);
    expect(privyDelete).toHaveBeenCalledWith(DID);
    // …and a second request right after is gated, not another Privy call
    await expect(users.ensureUser(DID)).rejects.toBeDefined();
    await Bun.sleep(50);
    expect(privyDelete).toHaveBeenCalledTimes(1);
    expect(await privyDeletedAt()).toBeNull();
  });

  test('the follow-up sweep removes what a request in flight wrote after the commit', async () => {
    await conn().execute(sql`
      insert into hoko.chart_states (user_id, key, value)
      values (${ME}, 'indicators:v1', '{}'::jsonb)`);
    await conn().execute(sql`
      insert into hoko.conditional_orders
        (user_id, exchange_account_id, exchange, market_type, symbol, kind,
         status, client_order_id, spec)
      values (${ME}, ${ACC}, 'okx', 'perp', 'BTC-USDT-SWAP', 'tp',
              'pending'::hoko.conditional_status, 'del2333-late', '{}'::jsonb)`);
    expect(await lib.sweepDeletedAccount(ME)).toBe(true);
    expect(await n('chart_states')).toBe(0);
    const late = await one<{ status: string }>(
      sql`select status::text from hoko.conditional_orders where client_order_id = 'del2333-late'`,
    );
    expect(late?.status).toBe('canceled');
  });

  test('a later retry that succeeds records privy_deleted_at; a 404 counts as deleted', async () => {
    privyDelete.mockResolvedValueOnce('gone');
    // Past the cooldown the previous case started
    const later = Date.now() + privy.PRIVY_RETRY_COOLDOWN_MS + 1;
    expect(await privy.retryPrivyUserDeletion(ME, DID, later)).toBe(true);
    expect(await privyDeletedAt()).not.toBeNull();
    // Confirmed gone: further hits from an old token don't ask Privy again
    privyDelete.mockClear();
    await expect(users.ensureUser(DID)).rejects.toBeDefined();
    await Bun.sleep(50);
    expect(privyDelete).not.toHaveBeenCalled();
  });

  test('the same email after the Privy user is gone is a new DID and registers normally', async () => {
    const fresh = await users.ensureUser(NEW_DID);
    expect(fresh.id).not.toBe(ME);
    expect(fresh.deletedAt).toBeNull();
    expect(fresh.privyDeletedAt).toBeNull();
    // Nothing carried over: the new account has no exchange accounts
    const carried = await one<{ n: number }>(
      sql`select count(*)::int as n from hoko.exchange_accounts where user_id = ${fresh.id}`,
    );
    expect(carried?.n).toBe(0);
    // A sweep never touches a live account
    expect(await lib.sweepDeletedAccount(fresh.id)).toBe(false);
    // A live account's login is never sent to Privy for deletion
    privyDelete.mockClear();
    expect(await privy.deletePrivyUserOf(fresh.id, NEW_DID)).toBe(false);
    expect(privyDelete).not.toHaveBeenCalled();
    expect(await privyDeletedAt(fresh.id)).toBeNull();
  });

  test('an identity deleted twice (re-registered before #2399) keeps one tombstone', async () => {
    // The old flow let the same DID get a new row; simulate one
    const again = '00000000-0000-4000-8000-000002333002';
    await conn().execute(
      testUsersInsert({ id: again, privyDid: DID, termsVersion: '2026-08-10' }),
    );
    privyDelete.mockResolvedValueOnce('deleted');
    expect(
      await lib.deleteAccount(
        { id: again, privyDid: DID },
        { reconcileBudgetMs: 0, sweepAfterMs: null },
      ),
    ).toEqual({ ok: true, alreadyDeleted: false, privyDeleted: true });
    expect(await privyDeletedAt(again)).not.toBeNull();
    const tomb = users.deletedIdentityTombstone(DID);
    const rows = (await conn().execute(sql`
      select id::text, privy_did from hoko.users
       where privy_did like ${`${tomb}%`} order by privy_did`)) as unknown as {
      id: string;
      privy_did: string;
    }[];
    expect(rows).toEqual([
      { id: again, privy_did: tomb },
      { id: ME, privy_did: `${tomb}:${ME}` },
    ]);
    expect(await users.identityWasDeleted(DID)).toBe(true);
    await expect(users.ensureUser(DID)).rejects.toBeDefined();
  });
});

describe('Privy user deletion (#2399, pure)', () => {
  test('deleted / 404 / other errors / timeout', async () => {
    const { deletePrivyUserVia } = await import(
      '../apps/api/src/middleware/auth'
    );
    const client = (deleteUser: (did: string) => Promise<void>) => ({
      deleteUser,
    });
    const apiError = (status: number) =>
      Object.assign(new Error(`status ${status}`), { status });
    expect(
      await deletePrivyUserVia(
        client(async () => {}),
        DID,
      ),
    ).toBe('deleted');
    expect(
      await deletePrivyUserVia(
        client(async () => {
          throw apiError(404);
        }),
        DID,
      ),
    ).toBe('gone');
    for (const status of [429, 500]) {
      expect(
        await deletePrivyUserVia(
          client(async () => {
            throw apiError(status);
          }),
          DID,
        ),
      ).toBe('failed');
    }
    expect(
      await deletePrivyUserVia(
        client(() => new Promise<void>(() => {})),
        DID,
        20,
      ),
    ).toBe('failed');
  });

  test('the retry gate: one attempt per account per cooldown', async () => {
    const { createRetryGate } = await import(
      '../apps/api/src/lib/privy-user-deletion'
    );
    const gate = createRetryGate(1_000);
    expect(gate.claim('a', 0)).toBe(true);
    expect(gate.claim('a', 999)).toBe(false);
    expect(gate.claim('b', 999)).toBe(true);
    expect(gate.claim('a', 1_000)).toBe(true);
  });
});
