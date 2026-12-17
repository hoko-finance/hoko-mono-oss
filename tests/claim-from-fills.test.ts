/**
 * **Real-DB regression**: claim an order from its first fills when the fills
 * arrive before order history shows the order (#2168; the whole group skips
 * when the DB is unreachable).
 *
 * ## What it fixes
 * Production 2026-12-10, Bitget SKHY-USDT-PERP: a Hoko plan order fired at
 * 04:06:59, its fills were in the fills endpoint 12s before the child order
 * was in order history. Claim reads history, so the fills were stored as
 * other-client with no margin mode and the lot ledger guessed `cross` for an
 * isolated position (repaired downstream by #2167). The fill already names
 * its order: one `getOrder` lets the normal claim run before the fills are
 * stored.
 *
 * The exchange is a stub here: what is pinned is the DB side — which fills
 * prompt a lookup, that the claimed row carries the plan and the mode, that
 * re-matching then makes the fills hoko, and that an unclaimable order still
 * lends its fills the mode it read back.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import type { Fill, Order } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'claim-from-fills',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '成交先到时按成交认领订单的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000002168001';
const ACC = '00000000-0000-4000-8000-000002168002';
const PLAN = '00000000-0000-4000-8000-000002168003';
const SYMBOL = 'SKHY-USDT-PERP';
const CHILD = 'ex-2168-child';

type Activity = typeof import('../apps/api/src/lib/perp-activity');
let lib: Activity;
type AccountRow = Parameters<Activity['claimOrdersSeenFirstInFills']>[0];
type Client = Parameters<Activity['claimOrdersSeenFirstInFills']>[1];

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

let account: AccountRow;

async function wipe(): Promise<void> {
  if (!db) return;
  await db.execute(sql`delete from hoko.notifications where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.fills where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.perp_plan_order_requests where user_id = ${USER}`,
  );
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await wipe();
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

/** The plan order behind SKHY: isolated sell 25.64, resting until 04:06:59 */
async function seedPlan(): Promise<void> {
  await conn().execute(sql`
    insert into hoko.perp_plan_order_requests
      (id, user_id, exchange_account_id, exchange, symbol, client_order_id,
       request_digest, status, plan_order_id, request, created_at)
    values (${PLAN}, ${USER}, ${ACC}, 'bitget', ${SYMBOL}, 'hk2168plan',
            'digest', 'placed', 'ex-2168-plan',
            ${JSON.stringify({
              symbol: SYMBOL,
              side: 'sell',
              quantity: '25.64',
              triggerPrice: '132.5',
              triggerSource: 'last',
              execution: 'market',
              reduceOnly: false,
              marginMode: 'isolated',
            })}::jsonb,
            '2026-12-10T03:00:00.000Z'::timestamptz)
  `);
}

const FILL_TS = Date.UTC(2026, 11, 10, 4, 6, 59, 458);

function fill(id: string, qty: string, price: string): Fill {
  return {
    ref: { exchange: 'bitget', marketType: 'perp', symbol: SYMBOL },
    fillId: id,
    orderId: CHILD,
    side: 'sell',
    price,
    quantity: qty,
    fee: '0.01',
    feeCurrency: 'USDT',
    liquidity: 'taker',
    ts: FILL_TS,
  };
}

const FILLS = [
  fill('f-2168-1', '10', '132.47'),
  fill('f-2168-2', '15.64', '132.46'),
];

/** The child as `order-info` reads it back (kind from delegateType=trigger) */
const childOrder: Order = {
  ref: { exchange: 'bitget', marketType: 'perp', symbol: SYMBOL },
  orderId: CHILD,
  clientOrderId: '1514771626187669999',
  side: 'sell',
  type: 'market',
  quantity: '25.64',
  filledQuantity: '25.64',
  avgFillPrice: '132.46',
  status: 'filled',
  reduceOnly: false,
  marginMode: 'isolated',
  kind: 'trigger',
  createdTs: FILL_TS - 2,
  updatedTs: FILL_TS,
};

function stubClient(getOrder: () => Promise<Order>): {
  client: Client;
  calls: () => number;
} {
  let n = 0;
  return {
    client: {
      getOrder: async () => {
        n += 1;
        return getOrder();
      },
    } as unknown as Client,
    calls: () => n,
  };
}

const roundOpts = {
  livePlanOrderIds: new Set<string>(),
  spentPlanOrderIds: new Set(['ex-2168-plan']),
};

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:claim-from-fills-2168',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, perp_position_mode)
    values (${ACC}, ${USER}, 'bitget', 'active', 'x', 'x', 'test', 'one_way')
  `);
  lib = await import('../apps/api/src/lib/perp-activity');
  account = {
    id: ACC,
    userId: USER,
    exchange: 'bitget',
    simulated: false,
    perpPositionMode: 'one_way',
    perpPositionModeSince: new Date('2026-09-01T00:00:00Z'),
  } as AccountRow;
});

beforeEach(async () => {
  if (DB_UP) await wipe();
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('成交先于订单历史到达：按成交认领（#2168）', () => {
  t('计划委托的子单：认领进本地，成交重新匹配后是 hoko / 逐仓', async () => {
    await seedPlan();
    const before = await lib.matchFillsToOrders(account, FILLS);
    expect(before.map((r) => [r.source, r.marginMode])).toEqual([
      ['external', null],
      ['external', null],
    ]);

    const stub = stubClient(async () => childOrder);
    const out = await lib.claimOrdersSeenFirstInFills(
      account,
      stub.client,
      before,
      roundOpts,
    );
    // One lookup per order, not per fill
    expect(stub.calls()).toBe(1);
    expect(out.claimed).toBe(1);
    expect(out.modes.get(CHILD)).toBe('isolated');

    const [order] = (await conn().execute(sql`
      select plan_request_id, origin, margin_mode, exec_kind
        from hoko.orders where exchange_order_id = ${CHILD}
    `)) as unknown as Record<string, unknown>[];
    expect(order).toEqual({
      plan_request_id: PLAN,
      origin: 'exchange',
      margin_mode: 'isolated',
      exec_kind: 'trigger',
    });

    const after = await lib.matchFillsToOrders(account, FILLS);
    expect(after.map((r) => [r.source, r.marginMode])).toEqual([
      ['hoko', 'isolated'],
      ['hoko', 'isolated'],
    ]);
  });

  t('认领不了的（交易所 App 里下的）：不插订单行，但模式照样带回', async () => {
    // No plan order on file: nothing to claim it by
    const rows = await lib.matchFillsToOrders(account, FILLS);
    const stub = stubClient(async () => childOrder);
    const out = await lib.claimOrdersSeenFirstInFills(
      account,
      stub.client,
      rows,
      roundOpts,
    );
    expect(out.claimed).toBe(0);
    expect(out.modes.get(CHILD)).toBe('isolated');
    const n = (await conn().execute(sql`
      select count(*)::int as n from hoko.orders where user_id = ${USER}
    `)) as unknown as { n: number }[];
    expect(n[0]?.n).toBe(0);
  });

  t('已入库的成交（窗口重叠又拉到一次）：不再回查', async () => {
    const rows = await lib.matchFillsToOrders(account, FILLS);
    await conn().execute(sql`
      insert into hoko.fills
        (user_id, exchange_account_id, exchange, market_type, symbol, side,
         exchange_fill_id, exchange_order_id, price, quantity, fee,
         fee_currency, liquidity, source, ts)
      select ${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'sell', id,
             ${CHILD}, '132.46', '1', '0.01', 'USDT', 'taker', 'external',
             now()
        from unnest(array['f-2168-1', 'f-2168-2']) as id
    `);
    const stub = stubClient(async () => childOrder);
    const out = await lib.claimOrdersSeenFirstInFills(
      account,
      stub.client,
      rows,
      roundOpts,
    );
    expect(stub.calls()).toBe(0);
    expect(out.claimed).toBe(0);
  });

  t('回查失败：不抛，成交照常按外部入库', async () => {
    await seedPlan();
    const rows = await lib.matchFillsToOrders(account, FILLS);
    const stub = stubClient(async () => {
      throw new Error('order not found');
    });
    const out = await lib.claimOrdersSeenFirstInFills(
      account,
      stub.client,
      rows,
      roundOpts,
    );
    expect(out.claimed).toBe(0);
    expect(out.modes.size).toBe(0);
  });
});

/**
 * #2173: an order the round's claim already read in order history is someone
 * else's (claim judged that very row) — asking for it again by id only cost a
 * request per new order placed in the exchange app
 */
describe('本轮订单历史里已有的订单：不再按 id 回查（#2173）', () => {
  t('历史里有且带模式：零回查，模式取历史里的', async () => {
    const rows = await lib.matchFillsToOrders(account, FILLS);
    const stub = stubClient(async () => childOrder);
    const out = await lib.claimOrdersSeenFirstInFills(
      account,
      stub.client,
      rows,
      roundOpts,
      [childOrder],
    );
    expect(stub.calls()).toBe(0);
    expect(out.claimed).toBe(0);
    expect(out.modes.get(CHILD)).toBe('isolated');
  });

  t('历史里的那行没有保证金模式：照样回查，把模式带回来', async () => {
    const rows = await lib.matchFillsToOrders(account, FILLS);
    const { marginMode: _, ...noMode } = childOrder;
    const stub = stubClient(async () => childOrder);
    const out = await lib.claimOrdersSeenFirstInFills(
      account,
      stub.client,
      rows,
      roundOpts,
      [noMode],
    );
    expect(stub.calls()).toBe(1);
    expect(out.modes.get(CHILD)).toBe('isolated');
  });

  t('历史里只有别的订单（子单成交先到）：照旧回查并认领', async () => {
    await seedPlan();
    const rows = await lib.matchFillsToOrders(account, FILLS);
    const stub = stubClient(async () => childOrder);
    const out = await lib.claimOrdersSeenFirstInFills(
      account,
      stub.client,
      rows,
      roundOpts,
      [{ ...childOrder, orderId: 'ex-2173-other' }],
    );
    expect(stub.calls()).toBe(1);
    expect(out.claimed).toBe(1);
  });
});
