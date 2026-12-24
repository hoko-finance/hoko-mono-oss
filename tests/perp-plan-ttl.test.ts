/**
 * Plan order TTL against a real DB (trade settings › presets, 计划订单有效期):
 * which ledger rows the expiry scan picks up, that a handled row leaves the
 * set, and that the panel row's `expiresTs` comes off the same clock.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;
const DB_UP = await infraUp({
  tag: 'perp-plan-ttl',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '计划委托有效期的真库用例',
});

const USER = '00000000-0000-4000-8000-00000000ad01';
const ACC = '00000000-0000-4000-8000-00000000ad02';
const OFF = '00000000-0000-4000-8000-00000000ad03';

type TtlLib = typeof import('../apps/api/src/lib/perp-plan-ttl');
type PlanLib = typeof import('../apps/api/src/lib/perp-plan');
const ttlLib = DB_UP
  ? ((await import('../apps/api/src/lib/perp-plan-ttl')) as TtlLib)
  : undefined;
const planLib = DB_UP
  ? ((await import('../apps/api/src/lib/perp-plan')) as PlanLib)
  : undefined;

async function cleanup() {
  if (!db) return;
  for (const t of ['perp_plan_orders', 'perp_plan_order_requests']) {
    await db.execute(
      sql`delete from hoko.${sql.identifier(t)} where user_id = ${USER}`,
    );
  }
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function ledger(row: {
  key: string;
  ageMin: number;
  ttl: number | null;
  status?: string;
  planOrderId?: string | null;
  acc?: string;
}) {
  await db?.execute(sql`
    insert into hoko.perp_plan_order_requests
      (user_id, exchange_account_id, exchange, symbol, client_order_id,
       request_digest, plan_order_id, status, ttl_minutes, created_at)
    values (${USER}, ${row.acc ?? ACC}, 'okx', 'BTC-USDT-PERP', ${`ttl-${row.key}`},
       'd', ${row.planOrderId === undefined ? `px-${row.key}` : row.planOrderId},
       ${row.status ?? 'placed'}, ${row.ttl},
       now() - (${row.ageMin} * interval '1 minute'))`);
}

const mine = async () =>
  ((await ttlLib?.expiredPlanOrders()) ?? [])
    .filter((r) => r.userId === USER)
    .map((r) => r.planOrderId);

describe.skipIf(!DB_UP)('expiredPlanOrders (real DB)', () => {
  beforeEach(async () => {
    await cleanup();
    await db?.execute(
      testUsersInsert({
        id: USER,
        privyDid: 'test:plan-ttl',
        termsVersion: '2026-08-10',
      }),
    );
    await db?.execute(sql`
      insert into hoko.exchange_accounts
        (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
         kms_key_id)
      values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test'),
             (${OFF}, ${USER}, 'bitget', 'disabled', 'x', 'x', 'test')`);
  });
  afterAll(cleanup);

  test('only rows past their own TTL, resting or triggered, oldest first', async () => {
    await ledger({ key: 'due', ageMin: 16, ttl: 15 });
    await ledger({ key: 'fired', ageMin: 40, ttl: 30, status: 'triggered' });
    await ledger({ key: 'early', ageMin: 14, ttl: 15 });
    await ledger({ key: 'none', ageMin: 9_000, ttl: null });
    await ledger({ key: 'rejected', ageMin: 60, ttl: 15, status: 'rejected' });
    // Outcome unknown, no exchange id: nothing to cancel by yet
    await ledger({
      key: 'unknown',
      ageMin: 60,
      ttl: 15,
      status: 'ack_unknown',
      planOrderId: null,
    });
    await ledger({ key: 'off', ageMin: 60, ttl: 15, acc: OFF });
    expect(await mine()).toEqual(['px-fired', 'px-due']);
  });

  test('settled by the exchange id (a cancel) or by row: it leaves the set', async () => {
    await ledger({ key: 'a', ageMin: 20, ttl: 15 });
    await ledger({ key: 'b', ageMin: 19, ttl: 15 });
    await planLib?.settlePlanTtl({
      exchangeAccountId: ACC,
      planOrderId: 'px-a',
    });
    expect(await mine()).toEqual(['px-b']);
    const [b] = ((await ttlLib?.expiredPlanOrders()) ?? []).filter(
      (r) => r.userId === USER,
    );
    await planLib?.settlePlanTtl({ id: b?.id ?? '' });
    expect(await mine()).toEqual([]);
  });

  test('the panel row expires at ledger created_at + TTL, not the exchange clock', () => {
    const createdAt = new Date(1_700_000_000_000);
    const l = planLib?.indexPlanLedger([
      {
        clientOrderId: 'c',
        planOrderId: 'px',
        status: 'placed',
        result: null,
        ttlMinutes: 15,
        createdAt,
      },
    ]);
    const open = {
      conditionalOrderId: 'px',
      ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
      createdTs: createdAt.getTime() + 5_000,
      request: {
        quantity: '1',
        side: 'buy',
        trigger: { source: 'last', price: '1', direction: 'risesTo' },
        execution: { type: 'market' },
      },
    } as unknown as Parameters<NonNullable<typeof l>['claim']>[0];
    const row = planLib?.toPerpPlanOrder('okx', open, l?.claim(open));
    expect(row?.ttlMinutes).toBe(15);
    expect(row?.expiresTs).toBe(createdAt.getTime() + 15 * 60_000);
  });
});
