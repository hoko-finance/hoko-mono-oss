/**
 * Real-DB regression for the account auth-fault period (Issue #416); the whole
 * group skips when the DB is unreachable.
 *
 * The state machine lives in @hoko/notifications' account-fault.ts, shared by
 * api sync and engine conditional orders. Every rule pinned here fails
 * silently:
 * 1. **One notification per period** — failures recur every 60s; get it wrong
 *    and it's one push per minute;
 * 2. **No notification on user-present paths** (background=false) — the
 *    binding page / panel already shows the error in place;
 * 3. **Breaking again after recovery starts a new period**, and so does a
 *    changed fault code (what the user has to do has changed);
 * 4. **Many accounts hitting ip_rejected at once = our egress changed**;
 *    suppress user notifications;
 * 5. **With a platform-managed stop-loss attached, the notification says
 *    "止损无法执行" (stop-loss cannot execute)** (and bypasses do-not-disturb).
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
  clearAccountFault,
  faultBackoffMs,
  inFaultBackoff,
  recordAccountFault,
} from '@hoko/notifications';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'account-fault',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '账户鉴权故障期的真库回归',
});

/** Id range owned by this file: ...-0000000416xx */
const id = (n: number) =>
  `00000000-0000-4000-8000-0000000416${String(n).padStart(2, '0')}`;
const USER = id(1);
const ACC = id(2);
/**
 * The "batch of other accounts" the egress-change check needs, each under its
 * own user (single-key mode: one row per exchange)
 */
const STORM_USERS = [11, 12, 13, 14].map(id);
const STORM_ACCS = [21, 22, 23, 24].map(id);

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  const users = [USER, ...STORM_USERS];
  await db.execute(
    sql`delete from hoko.notifications where user_id in ${users}`,
  );
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id in ${users}`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id in ${users}`,
  );
  await db.execute(sql`delete from hoko.users where id in ${users}`);
}

async function seedAccount(user: string, acc: string, n: number) {
  await conn().execute(
    testUsersInsert({
      id: user,
      privyDid: `test:account-fault-${n}`,
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, api_key_masked)
    values (${acc}, ${user}, 'deribit', 'active', 'x', 'x', 'test', 'abcde*****')
  `);
}

async function faultRow(acc = ACC) {
  const rows = await conn().execute(sql`
    select auth_fault_code as code, auth_fault_since as since,
           auth_fault_count as count, auth_fault_notice as notice,
           auth_fault_last_at as last_at
    from hoko.exchange_accounts where id = ${acc}
  `);
  return rows[0] as {
    code: string | null;
    since: string | null;
    count: number;
    notice: string | null;
    last_at: string | null;
  };
}

async function notices(user = USER) {
  const rows = await conn().execute(sql`
    select category, title, body, dedupe_key as "dedupeKey"
    from hoko.notifications where user_id = ${user} order by created_at
  `);
  return rows as unknown as {
    category: string;
    title: string;
    body: string | null;
    dedupeKey: string;
  }[];
}

describe.skipIf(!DB_UP)('account auth fault episodes (#416)', () => {
  beforeAll(cleanup);
  afterAll(async () => {
    await cleanup();
  });
  beforeEach(async () => {
    await cleanup();
    await seedAccount(USER, ACC, 0);
  });

  test('paths where the user is present (background=false) record without notifying, and the count accumulates', async () => {
    await recordAccountFault(conn(), {
      accountId: ACC,
      code: 'ip_rejected',
      background: false,
    });
    await recordAccountFault(conn(), {
      accountId: ACC,
      code: 'ip_rejected',
      background: false,
    });
    const row = await faultRow();
    expect(row).toMatchObject({ code: 'ip_rejected', count: 2, notice: null });
    expect(await notices()).toEqual([]);
  });

  test('background paths: notify only once per episode; later failures only advance the backoff', async () => {
    for (let i = 0; i < 5; i++) {
      await recordAccountFault(conn(), {
        accountId: ACC,
        code: 'ip_rejected',
        background: true,
      });
    }
    const row = await faultRow();
    expect(row).toMatchObject({
      code: 'ip_rejected',
      count: 5,
      notice: 'sent',
    });
    const sent = await notices();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.category).toBe('account');
    expect(sent[0]?.title).toContain('IP 不在白名单');
    // The dedupe key carries this period's start: breaking again after
    // recovery is a new period and isn't swallowed by dedupe
    expect(sent[0]?.dedupeKey).toBe(
      // Raw execute returns timestamptz as a string; align to ms before
      // comparing
      `account:${ACC}:ip_rejected:${new Date(row.since ?? 0).getTime()}`,
    );
  });

  test('seen while the user is present, then hit in the background: this episode still notifies once', async () => {
    await recordAccountFault(conn(), {
      accountId: ACC,
      code: 'invalid_key',
      background: false,
    });
    await recordAccountFault(conn(), {
      accountId: ACC,
      code: 'invalid_key',
      background: true,
    });
    const sent = await notices();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.title).toContain('API Key 已失效');
  });

  test('breaking again after recovery is a new episode and notifies again; recovery itself sends no notification', async () => {
    await recordAccountFault(conn(), {
      accountId: ACC,
      code: 'ip_rejected',
      background: true,
    });
    await clearAccountFault(conn(), ACC);
    expect(await faultRow()).toMatchObject({
      code: null,
      since: null,
      count: 0,
      notice: null,
      last_at: null,
    });
    expect(await notices()).toHaveLength(1);

    await recordAccountFault(conn(), {
      accountId: ACC,
      code: 'ip_rejected',
      background: true,
    });
    expect(await notices()).toHaveLength(2);
  });

  test('a different fault code is a new episode (what the user must do has changed)', async () => {
    await recordAccountFault(conn(), {
      accountId: ACC,
      code: 'ip_rejected',
      background: true,
    });
    await recordAccountFault(conn(), {
      accountId: ACC,
      code: 'invalid_key',
      background: true,
    });
    const row = await faultRow();
    expect(row).toMatchObject({
      code: 'invalid_key',
      count: 1,
      notice: 'sent',
    });
    expect((await notices()).map((n) => n.title)).toEqual([
      expect.stringContaining('IP 不在白名单'),
      expect.stringContaining('API Key 已失效'),
    ]);
  });

  test('unbound accounts are not recorded', async () => {
    await conn().execute(
      sql`update hoko.exchange_accounts set status = 'unbound' where id = ${ACC}`,
    );
    await recordAccountFault(conn(), {
      accountId: ACC,
      code: 'ip_rejected',
      background: true,
    });
    expect((await faultRow()).code).toBeNull();
    expect(await notices()).toEqual([]);
  });

  test('with platform-managed TP/SL in place: the notification says "they cannot execute until this is handled"', async () => {
    await conn().execute(sql`
      insert into hoko.conditional_orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
         status, client_order_id, spec)
      values (${id(31)}, ${USER}, ${ACC}, 'deribit', 'option',
              'BTC-27MAR26-100000-C', 'sl', 'active', 'af-cond-1',
              ${JSON.stringify({
                kind: 'sl',
                ratioPct: '100',
                trigger: { price: '100', source: 'premium' },
              })}::jsonb)
    `);
    await recordAccountFault(conn(), {
      accountId: ACC,
      code: 'invalid_key',
      background: true,
    });
    expect((await notices())[0]?.body).toContain('无法执行');
  });

  test('no platform-managed legs: the body does not mention stop-loss', async () => {
    await recordAccountFault(conn(), {
      accountId: ACC,
      code: 'invalid_key',
      background: true,
    });
    expect((await notices())[0]?.body).not.toContain('无法执行');
  });

  test('≥5 accounts newly entering ip_rejected within 10 minutes: treated as our egress changing, user notifications suppressed', async () => {
    for (const [i, user] of STORM_USERS.entries()) {
      const acc = STORM_ACCS[i] as string;
      await seedAccount(user, acc, i + 1);
      // The first few accounts are recorded but not user-present: no
      // notification, they only pad the "turned red at once" count
      await recordAccountFault(conn(), {
        accountId: acc,
        code: 'ip_rejected',
        background: false,
      });
    }
    await recordAccountFault(conn(), {
      accountId: ACC,
      code: 'ip_rejected',
      background: true,
    });
    expect((await faultRow()).notice).toBe('suppressed');
    expect(await notices()).toEqual([]);
    // Suppression covers this period: later failures don't send a catch-up
    await recordAccountFault(conn(), {
      accountId: ACC,
      code: 'ip_rejected',
      background: true,
    });
    expect(await notices()).toEqual([]);
  });

  test('invalid_key does not count toward the egress-change check: changing egress does not invalidate a Key', async () => {
    for (const [i, user] of STORM_USERS.entries()) {
      const acc = STORM_ACCS[i] as string;
      await seedAccount(user, acc, i + 1);
      await recordAccountFault(conn(), {
        accountId: acc,
        code: 'ip_rejected',
        background: false,
      });
    }
    await recordAccountFault(conn(), {
      accountId: ACC,
      code: 'invalid_key',
      background: true,
    });
    expect(await notices()).toHaveLength(1);
  });
});

describe('auto-sync backoff cadence', () => {
  test('after n consecutive failures wait 1m × 2^(n-1), capped at 1 hour', () => {
    expect(
      [1, 2, 3, 4, 5, 6, 7, 8].map((n) => faultBackoffMs(n) / 60_000),
    ).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
    expect(faultBackoffMs(0)).toBe(0);
  });

  test('healthy accounts never back off; during a fault episode decide by last failure + backoff', () => {
    const t = Date.UTC(2026, 8, 24, 12);
    expect(
      inFaultBackoff(
        { authFaultCode: null, authFaultLastAt: null, authFaultCount: 0 },
        t,
      ),
    ).toBe(false);
    const row = {
      authFaultCode: 'ip_rejected',
      authFaultLastAt: new Date(t),
      authFaultCount: 3, // 4 minutes
    };
    expect(inFaultBackoff(row, t + 3 * 60_000)).toBe(true);
    expect(inFaultBackoff(row, t + 4 * 60_000)).toBe(false);
  });
});
