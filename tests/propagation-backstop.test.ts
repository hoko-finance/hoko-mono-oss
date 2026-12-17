/**
 * Template-edit propagation keeps an order's breakeven backstop (#1488) in
 * step with its rules **on the amend path** (real DB; skips when the DB is
 * unreachable, red under `REQUIRE_TEST_INFRA=1`).
 *
 * The backstop is left out of the leg-shape match (`legsMatchSpecs`): an
 * order placed before the backstop existed must still amend leg by leg — a
 * rebind would start a fresh group and forget the TP fill breakeven waits
 * on. The backstop itself is reconciled apart (`reconcileBackstopInTx`):
 * inserted into the order's group when the new rules need it, cancelled when
 * they don't.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { isBreakevenBackstop, type TpslRule } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { planOptionLegs } from '../packages/schemas/src/planners/legs-testkit';
import { applyPropagationItem } from '../packages/tpsl-domain/src/propagation';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'propagation-backstop',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '传播里保本兜底的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000b14890';
const ACCOUNT = '00000000-0000-4000-8000-000000b14891';
const ORDER = '00000000-0000-4000-8000-000000b14892';
const RUN = '00000000-0000-4000-8000-000000b14893';
const SYMBOL = 'BTC-01JAN99-99999-C';

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}::uuid`,
  );
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}::uuid`);
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}::uuid`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}::uuid`);
}

const rule = (over: Partial<TpslRule>): TpslRule => ({
  triggerType: 'market_trigger',
  execution: 'market',
  ...over,
});
const rules = (slValue: string, breakevenAfterTp: boolean) => ({
  takeProfit: rule({
    execution: 'staged',
    stages: [
      { value: '10', ratio: '50' },
      { value: '20', ratio: '50' },
    ],
  }),
  stopLoss: rule({
    execution: 'staged',
    stages: [{ value: slValue, ratio: '25' }],
  }),
  breakevenAfterTp,
});
const plan = (r: ReturnType<typeof rules>) =>
  planOptionLegs({
    rules: r,
    deferred: [{ leg: 'takeProfit' }, { leg: 'stopLoss' }],
    anchorPremium: '0.02',
    optionType: 'call',
    refPrices: {},
  });

let seq = 0;
const nextClientId = () => {
  seq += 1;
  return `tpb1488${seq}`;
};

async function liveLegs() {
  return [
    ...(await conn().execute(sql`
      select id, kind, status, error, group_id as "groupId", spec
        from hoko.conditional_orders
       where source_order_id = ${ORDER}::uuid
       order by created_at, id`)),
  ] as unknown as {
    id: string;
    kind: string;
    status: string;
    error: string | null;
    groupId: string | null;
    spec: unknown;
  }[];
}

async function propagate(r: ReturnType<typeof rules>) {
  return applyPropagationItem(
    conn(),
    {
      withLocks: async (_a: unknown, fn: () => Promise<unknown>) => ({
        acquired: true,
        value: await fn(),
      }),
      planLegs: async () => plan(r),
      newClientOrderId: nextClientId,
    } as never,
    {
      runId: RUN,
      localOrderId: ORDER,
      toVersion: 2,
      targetRules: r,
      frozenMode: 'amend',
    },
  );
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({ id: USER, privyDid: 'test:propagation-backstop' }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, simulated, status,
       credentials_ciphertext, dek_ciphertext, kms_key_id)
    values (${ACCOUNT}::uuid, ${USER}::uuid, 'okx', true, 'active',
            'test-ciphertext', 'test-dek', 'test-kms')`);
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, simulated, market_type,
       symbol, client_order_id, side, type, price, quantity, filled_quantity,
       avg_fill_price, status)
    values (${ORDER}::uuid, ${USER}::uuid, ${ACCOUNT}::uuid, 'okx', true,
            'option', ${SYMBOL}, 'tpb1488src', 'buy', 'limit', '0.02', '1', '1',
            '0.02', 'filled')`);
  // Legs as an order placed **before** the backstop existed: the user legs
  // only (25% stop + breakeven), in the order's group
  const legacy = plan(rules('30', true)).specs.filter(
    (s) => !isBreakevenBackstop(s),
  );
  for (const spec of legacy) {
    await conn().execute(sql`
      insert into hoko.conditional_orders
        (user_id, exchange_account_id, exchange, market_type, symbol, kind,
         status, source_order_id, group_id, client_order_id, spec)
      values (${USER}::uuid, ${ACCOUNT}::uuid, 'okx', 'option', ${SYMBOL},
              ${spec.kind}, 'active'::hoko.conditional_status, ${ORDER}::uuid,
              ${ORDER}::uuid, ${nextClientId()}, ${JSON.stringify(spec)}::jsonb)`);
  }
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

describe.skipIf(!DB_UP)('propagation · breakeven backstop (#1488)', () => {
  test('a pre-backstop order amends in place and gains its backstop in the same group', async () => {
    const before = await liveLegs();
    const outcome = await propagate(rules('40', true));
    expect(outcome.status).toBe('succeeded');
    const after = await liveLegs();
    const live = after.filter((l) => l.status === 'active');
    // Amend, not rebind: the user legs are the same rows
    expect(
      live
        .filter((l) => !isBreakevenBackstop(l.spec))
        .map((l) => l.id)
        .sort(),
    ).toEqual(before.map((l) => l.id).sort());
    const backstops = live.filter((l) => isBreakevenBackstop(l.spec));
    expect(backstops).toHaveLength(1);
    expect(backstops[0]).toMatchObject({ kind: 'sl', groupId: ORDER });
    expect(
      (backstops[0]?.spec as { trigger?: { price?: string } } | undefined)
        ?.trigger?.price,
    ).toBeUndefined();
    // The user stop took the new −40%
    const userSl = live.find(
      (l) => l.kind === 'sl' && !isBreakevenBackstop(l.spec),
    );
    expect(
      Number(
        (userSl?.spec as { trigger?: { price?: string } } | undefined)?.trigger
          ?.price,
      ),
    ).toBeCloseTo(0.012, 12);
  });

  test('editing again keeps the one backstop (updated in place, not doubled)', async () => {
    const id = (await liveLegs()).find(
      (l) => l.status === 'active' && isBreakevenBackstop(l.spec),
    )?.id;
    await propagate(rules('35', true));
    const backstops = (await liveLegs()).filter(
      (l) => l.status === 'active' && isBreakevenBackstop(l.spec),
    );
    expect(backstops.map((l) => l.id)).toEqual([id as string]);
  });

  test('breakeven turned off in the template → the backstop is cancelled, user legs stay', async () => {
    const outcome = await propagate(rules('35', false));
    expect(outcome.status).toBe('succeeded');
    const legs = await liveLegs();
    const backstop = legs.find((l) => isBreakevenBackstop(l.spec));
    expect(backstop).toMatchObject({
      status: 'canceled',
      error: 'template_edited_sync',
    });
    expect(
      legs.filter((l) => l.status === 'active' && !isBreakevenBackstop(l.spec)),
    ).toHaveLength(3);
  });
});
