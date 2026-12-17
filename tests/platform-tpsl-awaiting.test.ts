/**
 * #440: real-database regression for grouping platform legs into "on duty /
 * awaiting duty".
 *
 * The prod instance: 3 unfilled limit orders resting on the exchange, each
 * with 2 SL tiers, were treated by platformTpslByPosition as protection for
 * the position with the same account, contract and side — the panel drew 6
 * SL tiers while that position actually had none; "一键撤销保护" (cancel all
 * protection) cancels by the same list and would cancel those 6 too, leaving
 * the positions naked once those orders filled.
 *
 * Why a real database: grouping depends on a join across three tables
 * (conditional orders → source order fill size / plan order ledger), and
 * missing any one silently puts legs on the wrong side.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'platform-tpsl-awaiting',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '平台腿上岗/等上岗分组的真库集成测试',
});

const USER = '00000000-0000-4000-8000-0000000f4401';
const ACC = '00000000-0000-4000-8000-0000000f4402';
/** A filled open order (its legs are on duty) */
const FILLED = '00000000-0000-4000-8000-0000000f4403';
/** A resting limit order with zero fills (the incident's shape) */
const RESTING = '00000000-0000-4000-8000-0000000f4404';
/** An order with fills that engine hasn't activated yet */
const JUST_FILLED = '00000000-0000-4000-8000-0000000f4405';
const PLAN = '00000000-0000-4000-8000-0000000f4406';
const LEG_ACTIVE = '00000000-0000-4000-8000-0000000f4411';
const LEG_RESTING_0 = '00000000-0000-4000-8000-0000000f4412';
const LEG_RESTING_1 = '00000000-0000-4000-8000-0000000f4413';
const LEG_JUST = '00000000-0000-4000-8000-0000000f4414';
const LEG_PLAN = '00000000-0000-4000-8000-0000000f4415';
const SYMBOL = 'AWAITLEG-USDT-PERP';

type ActivityLib = typeof import('../apps/api/src/lib/perp-activity');
/**
 * The pure-function group doesn't follow DB_UP (same reason as
 * perp-plan-orphan-legs)
 */
const activityLib = await import('../apps/api/src/lib/perp-activity').catch(
  (e) => {
    console.warn('[platform-tpsl-awaiting] 模块加载失败，相关用例跳过：', e);
    return undefined;
  },
);

function lib(): ActivityLib {
  if (!activityLib) throw new Error('perp-activity unavailable');
  return activityLib as ActivityLib;
}

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.perp_plan_order_requests where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seedOrder(
  id: string,
  opts: { price: string; quantity: string; filled: string; status: string },
): Promise<void> {
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       exchange_order_id, client_order_id, side, type, price, quantity,
       filled_quantity, status)
    values (${id}, ${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL},
            ${`ex-${id}`}, ${`cl-${id}`}, 'sell', 'limit', ${opts.price},
            ${opts.quantity}, ${opts.filled},
            ${sql.raw(`'${opts.status}'::hoko.order_status`)})
  `);
}

async function seedLeg(
  id: string,
  opts: {
    status: 'pending' | 'active';
    price: string;
    sourceOrderId?: string;
    planRequestId?: string;
  },
): Promise<void> {
  const spec = {
    kind: 'sl',
    marketType: 'perp',
    anchorPremium: '0.4536',
    positionSide: 'short',
    ratioPct: '25',
    execution: { type: 'market' },
    trigger: { source: 'mark', price: opts.price, direction: 'risesTo' },
  };
  await conn().execute(sql`
    insert into hoko.conditional_orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
       status, client_order_id, spec, group_id, source_order_id,
       plan_request_id)
    values (${id}, ${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'sl',
            ${sql.raw(`'${opts.status}'::hoko.conditional_status`)},
            ${`co-${id}`}, ${JSON.stringify(spec)}::jsonb,
            ${opts.sourceOrderId ?? opts.planRequestId ?? null},
            ${opts.sourceOrderId ?? null}, ${opts.planRequestId ?? null})
  `);
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:platform-tpsl-awaiting',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC}, ${USER}, 'bitget', 'active', 'x', 'x', 'test')
  `);
  await seedOrder(FILLED, {
    price: '0.4536',
    quantity: '2193.6',
    filled: '2193.6',
    status: 'filled',
  });
  await seedOrder(RESTING, {
    price: '0.4656',
    quantity: '1068.5',
    filled: '0',
    status: 'open',
  });
  await seedOrder(JUST_FILLED, {
    price: '0.4600',
    quantity: '100',
    filled: '100',
    status: 'filled',
  });
  await conn().execute(sql`
    insert into hoko.perp_plan_order_requests
      (id, user_id, exchange_account_id, exchange, symbol, client_order_id,
       request_digest, status, plan_order_id, request)
    values (${PLAN}, ${USER}, ${ACC}, 'bitget', ${SYMBOL}, 'cl-plan-440',
            'digest', 'placed', 'plan-440',
            ${JSON.stringify({
              side: 'sell',
              quantity: '50',
              triggerPrice: '0.49',
              triggerDirection: 'risesTo',
            })}::jsonb)
  `);
  await seedLeg(LEG_ACTIVE, {
    status: 'active',
    price: '0.4573',
    sourceOrderId: FILLED,
  });
  await seedLeg(LEG_RESTING_0, {
    status: 'pending',
    price: '0.4694',
    sourceOrderId: RESTING,
  });
  await seedLeg(LEG_RESTING_1, {
    status: 'pending',
    price: '0.4726',
    sourceOrderId: RESTING,
  });
  await seedLeg(LEG_JUST, {
    status: 'pending',
    price: '0.4650',
    sourceOrderId: JUST_FILLED,
  });
  await seedLeg(LEG_PLAN, {
    status: 'pending',
    price: '0.5',
    planRequestId: PLAN,
  });
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;
const pure = activityLib ? test : test.skip;

describe('platformLegProtectsNow (pure function)', () => {
  pure('active / triggered 恒算上岗', () => {
    for (const status of ['active', 'triggered']) {
      expect(
        lib().platformLegProtectsNow({
          status,
          hasSource: false,
          sourceFilled: undefined,
        }),
      ).toBe(true);
    }
  });
  pure('pending：源单零成交 / 计划委托未触发 / 源单读不到 → 等上岗', () => {
    expect(
      lib().platformLegProtectsNow({
        status: 'pending',
        hasSource: true,
        sourceFilled: 0,
      }),
    ).toBe(false);
    expect(
      lib().platformLegProtectsNow({
        status: 'pending',
        hasSource: false,
        sourceFilled: undefined,
      }),
    ).toBe(false);
    expect(
      lib().platformLegProtectsNow({
        status: 'pending',
        hasSource: true,
        sourceFilled: undefined,
      }),
    ).toBe(false);
  });
  pure('pending 但源单已有成交（engine 还没巡到）→ 算上岗', () => {
    expect(
      lib().platformLegProtectsNow({
        status: 'pending',
        hasSource: true,
        sourceFilled: 100,
      }),
    ).toBe(true);
  });
});

describe('platformTpslLegsByPosition (real DB)', () => {
  t(
    '事故形态：挂着的限价单的腿进 awaiting，带上源单价量；仓位保护只剩上岗的',
    async () => {
      const { protecting, awaiting } = await lib().platformTpslLegsByPosition(
        USER,
        [ACC],
      );
      const key = lib().platformTpslKey(ACC, SYMBOL, 'short');
      const prot = (protecting.get(key) ?? []).map((l) => l.conditionalId);
      const wait = awaiting.get(key) ?? [];
      expect(prot.sort()).toEqual([LEG_ACTIVE, LEG_JUST].sort());
      expect(wait.map((l) => l.conditionalId).sort()).toEqual(
        [LEG_RESTING_0, LEG_RESTING_1, LEG_PLAN].sort(),
      );
      const resting = wait.find((l) => l.conditionalId === LEG_RESTING_0);
      expect(resting?.awaiting).toEqual({
        kind: 'order',
        side: 'sell',
        price: '0.4656',
        quantity: '1068.5',
      });
      const plan = wait.find((l) => l.conditionalId === LEG_PLAN);
      expect(plan?.awaiting).toEqual({
        kind: 'plan',
        side: 'sell',
        triggerPrice: '0.49',
        triggerDirection: 'risesTo',
        quantity: '50',
      });
      // Four-part keys (callers that know the margin mode) group the same way
      expect(
        (awaiting.get(`${key}:isolated`) ?? []).map((l) => l.conditionalId)
          .length,
      ).toBe(3);
    },
  );

  t(
    'platformTpslByPosition（一键撤销与仓位管理页读它）只含上岗的腿',
    async () => {
      const m = await lib().platformTpslByPosition(USER, [ACC]);
      const ids = (
        m.get(lib().platformTpslKey(ACC, SYMBOL, 'short')) ?? []
      ).map((l) => l.conditionalId);
      expect(ids).not.toContain(LEG_RESTING_0);
      expect(ids).not.toContain(LEG_RESTING_1);
      expect(ids).not.toContain(LEG_PLAN);
    },
  );
});

/**
 * Wiring: cancel-all may only cancel by the "on duty" list. Switching to read
 * platformTpslLegsByPosition but forgetting `.protecting` (or concatenating
 * both lists) would also cancel legs attached to other unfilled orders —
 * leaving those positions naked once they fill, with no compile error at all.
 */
describe('wiring: one-click cancel only cancels legs on duty', () => {
  test('cancelAllPerpPositionTpsl enumerates platform legs via platformTpslByPosition', async () => {
    const src = await Bun.file(
      new URL('../apps/api/src/lib/perp-position-tpsl.ts', import.meta.url)
        .pathname,
    ).text();
    const fn = src.slice(
      src.indexOf('export async function cancelAllPerpPositionTpsl'),
    );
    expect(fn).toContain('await platformTpslByPosition(userId, [account.id])');
    expect(fn.slice(0, 20_000)).not.toContain('platformTpslAwaiting');
    expect(fn.slice(0, 20_000)).not.toContain('.awaiting');
  });
});
