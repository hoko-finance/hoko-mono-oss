/**
 * **Real-DB integration regression** for "a generation carried across
 * triggers must not treat a recovered old order as success" (Issue #547
 * item 5); the whole group skips when the DB is unreachable, and goes red
 * outright under `REQUIRE_TEST_INFRA=1`.
 *
 * ## What it fixes
 * A whole-leg (ratio 100) stop-loss triggers when the source order has
 * filled 0.5 → the IOC close's result is unknown → reconcile exhausts
 * consecutive unknowns → back to active **without a new generation** (#530,
 * so the original clientOrderId can still be looked up next time) → the
 * source order fills to 1.0 → triggers again → inside the lock
 * recoverAttempt recovers the old 0.5 order, and closeFromReconciled judges
 * it fully filled by **its own stored quantity** → the leg settles done and
 * even reaps the OCO sibling legs, leaving the later 0.5 fill unprotected.
 * Before #536, reactivate always started a new generation and the window was
 * only seconds.
 *
 * Fix: the monitor marks this generation `carried`; after recovery the
 * executor recomputes the target quantity on **this** trigger's base, and if
 * anything remains it returns a retryable failure (without keepGeneration →
 * new generation to close the rest).
 *
 * ## Why it must hit a real DB
 * The check relies on reconcile writing the recovered fills into the local
 * row, and closeTarget then reading closed quantity (closedByGroup) and the
 * source order's filled quantity (the base) from the same table. Only the
 * exchange client is stubbed (closeClientFor, same as
 * tests/last-stage-self-pending.test.ts).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { schema } from '../packages/db/src/index';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'carried-attempt-recover',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '跨触发世代认回旧单的真库集成测试',
});

const USER = '00000000-0000-4000-8000-00000000f547';
const ACC = '00000000-0000-4000-8000-00000000f548';
const SRC = '00000000-0000-4000-9547-000000000001';
const SL = '00000000-0000-4000-9547-000000000002';
const TP = '00000000-0000-4000-9547-000000000003';
const CHILD = '00000000-0000-4000-9547-000000000004';
const GROUP = '00000000-0000-4000-9547-000000000005';
const SYMBOL = 'ETH-USDT-PERP';
/** Generation 0's clientOrderId = the leg's own clientOrderId */
const SL_CLORD = `hk547${SL.slice(-6)}`;

type Exec = typeof import('../apps/engine/src/conditional-orders/executor');
let Executor: Exec['ConditionalExecutor'];
let shouldReapOcoSiblings: typeof import('../apps/engine/src/conditional-orders/monitor')['shouldReapOcoSiblings'];

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function clearRows(): Promise<void> {
  if (!db) return;
  // Child orders hang off legs, legs off the source order: break the child
  // orders' FK first
  await db.execute(
    sql`update hoko.orders set conditional_order_id = null where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await clearRows();
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  // The recovered fill sends its own fill notification (not awaited); that
  // row may land after this point and block the user delete via FK: if the
  // delete fails, delete notifications again
  for (let i = 0; ; i++) {
    await db.execute(
      sql`delete from hoko.notifications where user_id = ${USER}`,
    );
    try {
      await db.execute(sql`delete from hoko.users where id = ${USER}`);
      return;
    } catch (e) {
      if (i >= 20) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/**
 * Number of notifications this user received (fill notifications aren't
 * awaited: poll until the expected count or timeout)
 */
async function notificationCount(atLeast: number): Promise<number> {
  let n = 0;
  for (let i = 0; i < 30; i++) {
    const rows = (await conn().execute(
      sql`select count(*)::int as n from hoko.notifications where user_id = ${USER}`,
    )) as unknown as { n: number }[];
    n = rows[0]?.n ?? 0;
    if (n >= atLeast) return n;
    await new Promise((r) => setTimeout(r, 100));
  }
  return n;
}

async function seedLeg(id: string, kind: 'sl' | 'tp', status: string) {
  await conn().execute(sql`
    insert into hoko.conditional_orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
       status, group_id, client_order_id, source_order_id, spec)
    values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL}, ${kind},
            ${status}, ${GROUP}, ${`hk547${id.slice(-6)}`}, ${SRC},
            ${JSON.stringify({
              kind,
              ratioPct: '100',
              positionSide: 'long',
              marginMode: 'cross',
              execution: { type: 'market' },
              trigger: {
                source: 'perp_mark',
                price: kind === 'sl' ? '4000' : '6000',
              },
            })}::jsonb)`);
}

/**
 * The source order has now filled `srcFilled` (terminal); SL leg triggered,
 * TP sibling leg active; the IOC close sent on the first trigger at the then
 * filled quantity 0.5 has an unknown result: locally pending / 0
 */
async function seed(
  srcFilled: string,
  child: { type: 'market' | 'limit'; tif: 'ioc' | 'gtc' } = {
    type: 'market',
    tif: 'ioc',
  },
): Promise<void> {
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, quantity, filled_quantity, status)
    values (${SRC}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL}, 'src547', 'buy',
            'limit', ${srcFilled}, ${srcFilled}, 'filled')`);
  await seedLeg(SL, 'sl', 'triggered');
  await seedLeg(TP, 'tp', 'active');
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, quantity, filled_quantity, status, origin,
       reduce_only, time_in_force, conditional_order_id)
    values (${CHILD}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL}, ${SL_CLORD},
            'sell', ${child.type}, '0.5', '0', 'pending', 'engine', true,
            ${child.tif}, ${SL})`);
}

/**
 * Exchange stub: the 0.5 order is found by its original clientOrderId, fully
 * filled; placing new orders is not allowed
 */
function fakeClient() {
  const placed: unknown[] = [];
  return {
    placed,
    client: {
      getOrder: async () => ({
        orderId: 'ex-547',
        ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
        clientOrderId: SL_CLORD,
        side: 'sell',
        type: 'market',
        quantity: '0.5',
        filledQuantity: '0.5',
        avgFillPrice: '3990',
        status: 'filled',
        reduceOnly: true,
        createdTs: 0,
        updatedTs: 0,
      }),
      placeOrder: async (o: unknown) => {
        placed.push(o);
        throw new Error('no new order expected in this call');
      },
      close: async () => {},
    },
  };
}

async function execute(carried: boolean) {
  const ex = new Executor();
  const fake = fakeClient();
  (ex as unknown as Record<string, unknown>).closeClientFor = () => fake.client;
  const [row] = await conn()
    .select()
    .from(schema.conditionalOrders)
    .where(eq(schema.conditionalOrders.id, SL));
  const [account] = await conn()
    .select()
    .from(schema.exchangeAccounts)
    .where(eq(schema.exchangeAccounts.id, ACC));
  if (!row || !account) throw new Error('fixture missing');
  const out = await ex.executeClose({
    row,
    account,
    ratioPct: 100,
    execution: { type: 'market' } as never,
    attempt: 0,
    carried,
    reason: 'sl',
  });
  return { out, row, placed: fake.placed };
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:carried-attempt-547',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, simulated)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test', true)`);
  ({ ConditionalExecutor: Executor } = await import(
    '../apps/engine/src/conditional-orders/executor'
  ));
  ({ shouldReapOcoSiblings } = await import(
    '../apps/engine/src/conditional-orders/monitor'
  ));
});

afterEach(clearRows);
afterAll(cleanup);

const t = DB_UP ? test : test.skip;

describe('a generation carried across triggers recovers the old order (#547 item 5)', () => {
  t(
    '源单期间又成交了一截 → 不收成功、换代补平（修复前：closeComplete，腿收 done 并收割兄弟腿）',
    async () => {
      await seed('1');
      const { out, placed } = await execute(true);
      // No keepGeneration: the recovered order is settled; only a new
      // generation can close the remainder
      expect(out).toEqual({
        ok: false,
        retriable: true,
        error: 'carried_short:0.5/0.5',
      });
      expect(placed).toHaveLength(0);
      // The recovered fill is stored, so the next generation's target is
      // exactly the remaining 0.5
      const [child] = (await conn().execute(
        sql`select status, filled_quantity from hoko.orders where id = ${CHILD}`,
      )) as unknown as { status: string; filled_quantity: string }[];
      expect(child).toEqual({ status: 'filled', filled_quantity: '0.5' });
      // This fill doesn't get settle's "已执行" (executed) notification (this
      // round doesn't settle success), so it broadcasts one separately
      expect(await notificationCount(1)).toBeGreaterThanOrEqual(1);
    },
  );

  t(
    '对照：基数没变（源单仍是 0.5）→ 认回即吃满，照旧收成功并可收割兄弟腿',
    async () => {
      await seed('0.5');
      const { out, row } = await execute(true);
      expect(out).toMatchObject({
        ok: true,
        placed: true,
        filledBase: '0.5',
        closeComplete: true,
      });
      expect(shouldReapOcoSiblings(row as never, out as never)).toBe(true);
    },
  );

  t(
    '对照：同一次触发之内的认回（不是带过来的）→ 按下单量判吃满，#530 的口径不变',
    async () => {
      await seed('1');
      const { out } = await execute(false);
      expect(out).toMatchObject({
        ok: true,
        placed: true,
        closeComplete: true,
      });
    },
  );
});

/**
 * The three paths when the recovered order is **still resting** (GTC limit
 * close, zero fills) (#579).
 *
 * Before the fix, closeTarget only subtracted filled quantity: the resting
 * 0.5 was treated as "not closed at all" → carried_short → a new generation
 * placed another full-size order without canceling the old one. Measured on
 * OKX / Bitget demo trading: with two batches on the same contract, the leg
 * had 2x in flight (apps/api/scripts/probe-579-carried-gtc-pending.ts).
 */
function restingClient() {
  const placed: unknown[] = [];
  return {
    placed,
    client: {
      getOrder: async () => ({
        orderId: 'ex-579',
        ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
        clientOrderId: SL_CLORD,
        side: 'sell',
        type: 'limit',
        price: '3990',
        quantity: '0.5',
        filledQuantity: '0',
        status: 'open',
        reduceOnly: true,
        createdTs: 0,
        updatedTs: 0,
      }),
      placeOrder: async (o: unknown) => {
        placed.push(o);
        throw new Error('no new order expected in this call');
      },
      close: async () => {},
    },
  };
}

async function executeResting(
  cancelResult: 'canceled' | 'canceled_unverified' | 'none',
) {
  const ex = new Executor();
  const fake = restingClient();
  const canceled: string[] = [];
  const bag = ex as unknown as Record<string, unknown>;
  bag.closeClientFor = () => fake.client;
  // The five outcomes of cancel itself have their own tests
  // (executor.cancel-local.test.ts); here we only check what the caller does
  // with each result. 'canceled' mirrors cancelLocalOrder's real effect: the
  // row goes terminal
  bag.cancelLocalOrder = async (_a: unknown, row: { id: string }) => {
    canceled.push(row.id);
    if (cancelResult === 'canceled') {
      await conn().execute(
        sql`update hoko.orders set status = 'canceled' where id = ${row.id}`,
      );
    }
    return cancelResult === 'none' ? 'failed' : cancelResult;
  };
  const [row] = await conn()
    .select()
    .from(schema.conditionalOrders)
    .where(eq(schema.conditionalOrders.id, SL));
  const [account] = await conn()
    .select()
    .from(schema.exchangeAccounts)
    .where(eq(schema.exchangeAccounts.id, ACC));
  if (!row || !account) throw new Error('fixture missing');
  const out = await ex.executeClose({
    row,
    account,
    ratioPct: 100,
    execution: { type: 'limit' } as never,
    attempt: 0,
    carried: true,
    reason: 'sl',
  });
  return { out, placed: fake.placed, canceled };
}

describe('an order recovered across triggers is still resting (#579)', () => {
  t(
    '基数没变、挂着的余量盖得住 → 收成 placed，不撤不换代（修复前：carried_short:?/0.5）',
    async () => {
      await seed('0.5', { type: 'limit', tif: 'gtc' });
      const { out, placed, canceled } = await executeResting('none');
      expect(out).toMatchObject({ ok: true, placed: true });
      expect(canceled).toHaveLength(0);
      expect(placed).toHaveLength(0);
    },
  );

  t(
    '源单期间又成交了一截、挂着的盖不住 → 先撤旧单再 carried_short（下一代才不会叠在它上面）',
    async () => {
      await seed('1', { type: 'limit', tif: 'gtc' });
      const { out, placed, canceled } = await executeResting('canceled');
      expect(canceled).toEqual([CHILD]);
      // Old order canceled with zero fills: the next generation's target is
      // the full 1.0, not "1.0 + the resting 0.5"
      expect(out).toEqual({
        ok: false,
        retriable: true,
        error: 'carried_short:?/1',
      });
      expect(placed).toHaveLength(0);
    },
  );

  t(
    '红线：撤旧单结果未核实 → 不换代（keepGeneration），下一轮再认回再撤',
    async () => {
      await seed('1', { type: 'limit', tif: 'gtc' });
      const { out, placed } = await executeResting('canceled_unverified');
      expect(out).toEqual({
        ok: false,
        retriable: true,
        error: 'carried_resting_unverified:canceled_unverified',
        keepGeneration: true,
      });
      expect(placed).toHaveLength(0);
    },
  );
});

describe("a generation's lookup only claims its own leg's order (#1572)", () => {
  t(
    '同一个 clientOrderId 挂在另一条腿上（撞号）→ 不认领；挂在本腿 / 旧行无关联 → 照旧认领',
    async () => {
      await seed('0.5');
      const ex = new Executor();
      const fake = fakeClient();
      const [row] = await conn()
        .select()
        .from(schema.conditionalOrders)
        .where(eq(schema.conditionalOrders.id, SL));
      const [account] = await conn()
        .select()
        .from(schema.exchangeAccounts)
        .where(eq(schema.exchangeAccounts.id, ACC));
      if (!row || !account) throw new Error('fixture missing');
      const recover = () =>
        (
          ex as unknown as {
            recoverAttempt: (
              c: unknown,
              ref: unknown,
              args: unknown,
              base: number,
            ) => Promise<unknown>;
          }
        ).recoverAttempt(
          fake.client,
          { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
          { row, account, attempt: 0, ratioPct: 100 },
          0.5,
        );
      // The order with this generation's id belongs to the TP leg
      await conn().execute(sql`
        update hoko.orders set conditional_order_id = ${TP}
         where id = ${CHILD}`);
      expect(await recover()).toBeUndefined();
      // A row from before conditional_order_id existed: matched by id
      await conn().execute(sql`
        update hoko.orders set conditional_order_id = null
         where id = ${CHILD}`);
      expect(await recover()).toMatchObject({ ok: true, placed: true });
    },
  );
});
