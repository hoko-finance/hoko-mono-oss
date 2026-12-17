/**
 * Real-database regression for fill records correcting **already-terminal**
 * order rows + reviving wrongly canceled protection legs (#438).
 *
 * The prod incident: a Bitget order fully filled at 12:48:23, the user clicked
 * cancel at 12:48:26, the api wrote the row as canceled/0, and engine canceled
 * two SLs on `source_unfilled`. The fill sync then recorded that 2193.6 into
 * fills — the evidence was in the database all along, but no path used it to
 * correct the order row.
 *
 * Why a real database: correctness rests on three SQL statements, all of
 * which fail silently —
 * - the aggregation grouped by order_id, and the weighted average price's
 *   denominator;
 * - the CAS on the order writeback (status + filled size must both match);
 * - the revival condition accepts only `error = 'source_unfilled'`; without
 *   it, legs the user canceled by hand would be revived too.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'terminal-order-fill-repair',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '终态订单按成交流水校正的真库集成测试',
});

const USER = '00000000-0000-4000-8000-0000000f4381';
const ACC = '00000000-0000-4000-8000-0000000f4382';
/** An order fully filled but written as canceled/0 (the incident's shape) */
const FULL = '00000000-0000-4000-8000-0000000f4383';
/**
 * An order canceled after a partial fill, yet with filled size written as 0
 */
const PARTIAL = '00000000-0000-4000-8000-0000000f4384';
/** An order really canceled with zero fills: must not be touched */
const ZERO = '00000000-0000-4000-8000-0000000f4385';
const LEG_SL0 = '00000000-0000-4000-8000-0000000f4386';
const LEG_SL1 = '00000000-0000-4000-8000-0000000f4387';
/**
 * A leg on the same order canceled by the user by hand (error empty): must not
 * be revived
 */
const LEG_USER = '00000000-0000-4000-8000-0000000f4388';
const LEG_ZERO = '00000000-0000-4000-8000-0000000f4389';
const SYMBOL = 'FILLREPAIR-USDT-PERP';

type RepairLib =
  typeof import('../apps/api/src/lib/terminal-order-fill-repair');
/**
 * The module is loaded here rather than in beforeAll: the pure-function group
 * doesn't depend on database reachability, and returning along with `!DB_UP`
 * would turn into a false red of `undefined?.f()` (same as
 * perp-plan-orphan-legs)
 */
const repairLib = await import(
  '../apps/api/src/lib/terminal-order-fill-repair'
).catch((e) => {
  console.warn('[terminal-order-fill-repair] 模块加载失败，相关用例跳过：', e);
  return undefined;
});

function lib(): RepairLib {
  if (!repairLib) throw new Error('terminal-order-fill-repair unavailable');
  return repairLib as RepairLib;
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
  await db.execute(sql`delete from hoko.notifications where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.fills where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seedOrder(id: string, quantity: string): Promise<void> {
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       exchange_order_id, client_order_id, side, type, price, quantity,
       filled_quantity, status)
    values (${id}, ${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL},
            ${`ex-${id}`}, ${`cl-${id}`}, 'sell', 'limit', '0.4536',
            ${quantity}, '0', 'canceled'::hoko.order_status)
  `);
}

async function seedFill(
  orderId: string,
  n: number,
  price: string,
  quantity: string,
): Promise<void> {
  await conn().execute(sql`
    insert into hoko.fills
      (order_id, user_id, exchange_account_id, exchange, market_type, symbol,
       side, exchange_fill_id, exchange_order_id, price, quantity, fee,
       fee_currency, liquidity, source, ts)
    values (${orderId}, ${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'sell',
            ${`fill-${orderId}-${n}`}, ${`ex-${orderId}`}, ${price},
            ${quantity}, '0', 'USDT', 'maker', 'hoko', now())
  `);
}

async function seedLeg(
  id: string,
  sourceOrderId: string,
  error: string | null,
): Promise<void> {
  const spec = {
    kind: 'sl',
    marketType: 'perp',
    anchorPremium: '0.4536',
    positionSide: 'short',
    ratioPct: '25',
    execution: { type: 'market' },
    trigger: { source: 'mark', price: '0.4573', direction: 'risesTo' },
  };
  await conn().execute(sql`
    insert into hoko.conditional_orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
       status, client_order_id, spec, group_id, source_order_id, error)
    values (${id}, ${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'sl',
            'canceled'::hoko.conditional_status, ${`co-${id}`},
            ${JSON.stringify(spec)}::jsonb, ${sourceOrderId}, ${sourceOrderId},
            ${error})
  `);
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:terminal-fill-repair',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC}, ${USER}, 'bitget', 'active', 'x', 'x', 'test')
  `);
  await seedOrder(FULL, '2193.6');
  await seedOrder(PARTIAL, '1000');
  await seedOrder(ZERO, '500');
  // The full fill comes in two fills at different prices: checks the
  // weighted average price
  await seedFill(FULL, 1, '0.4536', '1235.8');
  await seedFill(FULL, 2, '0.4540', '957.8');
  await seedFill(PARTIAL, 1, '0.45', '400');
  await seedLeg(LEG_SL0, FULL, 'source_unfilled');
  await seedLeg(LEG_SL1, FULL, 'source_unfilled');
  await seedLeg(LEG_USER, FULL, null);
  await seedLeg(LEG_ZERO, ZERO, 'source_unfilled');
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;
const pure = repairLib ? test : test.skip;

describe('planTerminalFillRepair (pure function)', () => {
  pure('canceled/0 而流水满额 → filled + 流水的量与均价', () => {
    expect(
      lib().planTerminalFillRepair(
        { status: 'canceled', quantity: '2193.6', filledQuantity: '0' },
        { fillQty: '2193.6', fillAvgPx: '0.4536' },
      ),
    ).toEqual({
      filledQuantity: '2193.6',
      avgFillPrice: '0.4536',
      status: 'filled',
    });
  });

  pure(
    '部分成交：量改回来，终态仍是 canceled（部分成交后撤销本来就是它）',
    () => {
      expect(
        lib().planTerminalFillRepair(
          { status: 'canceled', quantity: '1000', filledQuantity: '0' },
          { fillQty: '400', fillAvgPx: '0.45' },
        )?.status,
      ).toBe('canceled');
      expect(
        lib().planTerminalFillRepair(
          { status: 'expired', quantity: '1000', filledQuantity: '0' },
          { fillQty: '400', fillAvgPx: '0.45' },
        )?.status,
      ).toBe('expired');
    },
  );

  pure('流水不比订单行多、或行不是 canceled/expired → 不动', () => {
    expect(
      lib().planTerminalFillRepair(
        { status: 'canceled', quantity: '1000', filledQuantity: '400' },
        { fillQty: '400', fillAvgPx: '0.45' },
      ),
    ).toBeNull();
    for (const status of [
      'open',
      'partiallyFilled',
      'filled',
      'rejected',
    ] as const) {
      expect(
        lib().planTerminalFillRepair(
          { status, quantity: '1000', filledQuantity: '0' },
          { fillQty: '400', fillAvgPx: '0.45' },
        ),
      ).toBeNull();
    }
  });
});

describe('repairTerminalOrdersFromFills (real DB)', () => {
  t(
    '事故形态：订单改回 filled、加权均价，source_unfilled 腿复活，手撤的腿不动',
    async () => {
      await lib().repairTerminalOrdersFromFills([FULL, PARTIAL, ZERO, FULL]);

      const ord = await conn().execute<{
        id: string;
        status: string;
        filled_quantity: string;
        avg_fill_price: string | null;
      }>(sql`
      select id, status, filled_quantity::text, avg_fill_price::text
      from hoko.orders where user_id = ${USER}
    `);
      const byId = new Map([...ord].map((r) => [r.id, r]));
      expect(byId.get(FULL)?.status).toBe('filled');
      expect(Number(byId.get(FULL)?.filled_quantity)).toBe(2193.6);
      // (0.4536×1235.8 + 0.4540×957.8) / 2193.6
      expect(Number(byId.get(FULL)?.avg_fill_price)).toBeCloseTo(
        (0.4536 * 1235.8 + 0.454 * 957.8) / 2193.6,
        10,
      );
      expect(byId.get(PARTIAL)?.status).toBe('canceled');
      expect(Number(byId.get(PARTIAL)?.filled_quantity)).toBe(400);
      expect(byId.get(ZERO)?.status).toBe('canceled');
      expect(Number(byId.get(ZERO)?.filled_quantity)).toBe(0);

      const legs = await conn().execute<{
        id: string;
        status: string;
        error: string | null;
      }>(sql`
      select id, status, error from hoko.conditional_orders
      where user_id = ${USER}
    `);
      const leg = new Map([...legs].map((r) => [r.id, r]));
      expect(leg.get(LEG_SL0)).toMatchObject({
        status: 'pending',
        error: null,
      });
      expect(leg.get(LEG_SL1)).toMatchObject({
        status: 'pending',
        error: null,
      });
      // Neither the user-canceled leg nor the legs of the truly zero-fill
      // order may be revived
      expect(leg.get(LEG_USER)?.status).toBe('canceled');
      expect(leg.get(LEG_ZERO)).toMatchObject({
        status: 'canceled',
        error: 'source_unfilled',
      });
    },
  );

  t(
    '幂等：再跑一轮什么都不变（成交游标有重叠窗，同一批成交会反复到来）',
    async () => {
      await conn().execute(sql`
      update hoko.conditional_orders set status = 'active'
      where id = ${LEG_SL0}
    `);
      await lib().repairTerminalOrdersFromFills([FULL, PARTIAL]);
      const rows = await conn().execute<{ status: string }>(sql`
      select status from hoko.conditional_orders where id = ${LEG_SL0}
    `);
      expect([...rows][0]?.status).toBe('active');
    },
  );
});

/**
 * Wiring: both fill syncs call it after writing. Missing one causes no compile
 * error, and that product line's terminal rows go back to "nobody looks back
 * at them".
 */
describe('wiring: correction runs after fill sync persists', () => {
  test.each([
    'apps/api/src/lib/perp-activity.ts',
    'apps/api/src/lib/option-activity.ts',
  ])('%s', async (rel) => {
    const src = await Bun.file(
      fileURLToPath(new URL(`../${rel}`, import.meta.url)),
    ).text();
    expect(src).toMatch(
      /insert\(fills\)\.values\(rows\)\.onConflictDoNothing\(\);[\s\S]{0,400}?await repairTerminalOrdersFromFills\(/,
    );
  });
});
