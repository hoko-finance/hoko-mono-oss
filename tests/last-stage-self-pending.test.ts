/**
 * **Real-DB integration regression** for same-generation retry after the
 * **last stage** of a staged leg has an unknown result (Issue #544); the
 * whole group skips when the DB is unreachable, and goes red outright under
 * `REQUIRE_TEST_INFRA=1`.
 *
 * ## What it fixes
 * The last stage's target is cumulative: base × Σratios − closed per stage −
 * unfilled in flight on sibling stages (#518, batch 5 item 2). "Sibling
 * stages in flight" comes from `childOrdersForLegs`, which previously **did
 * not exclude the leg itself**: after the last stage's placement went
 * ack_unknown leaving a `pending / filled=0` child row, a same-generation
 * retry deducted it as a sibling in flight → target outside the lock ≤ 0 →
 * `already_done` → monitor settled the leg as done, and recoverAttempt,
 * which reconciles by the original clientOrderId inside the lock, was never
 * reached.
 *
 * ## Why it must hit a real DB
 * The check spans three real queries: sibling stages (groupId + kind),
 * closed (closedSoFarForLegs), in flight (childOrdersForLegs' lineage
 * predicate), plus the real path of early return outside the lock → acquire
 * the lock → recheck the leg inside the lock → recoverAttempt looking up the
 * local row by clientOrderId. Only the exchange client is stubbed
 * (`closeClientFor`, like cancelClientFor in executor.cancel-local.test.ts).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from 'bun:test';
import { OrderGoneError } from '@hoko/exchange-adapters';
import { eq, sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { schema } from '../packages/db/src/index';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'last-stage-self-pending',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '分批末档结果未知重试的真库集成测试',
});

const USER = '00000000-0000-4000-8000-00000000f544';
const ACC = '00000000-0000-4000-8000-00000000f545';
const SYMBOL = 'ETH-USDT-PERP';

type Exec = typeof import('../apps/engine/src/conditional-orders/executor');
type Executor = InstanceType<Exec['ConditionalExecutor']>;
let Executor: Exec['ConditionalExecutor'];

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

let seq = 0;
function uid(): string {
  seq += 1;
  return `00000000-0000-4000-9544-${seq.toString(16).padStart(12, '0')}`;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

/** One staged TP leg (frozen base 1, source order ignored) */
async function seedLeg(args: {
  groupId: string;
  stageIndex: number;
  ratioPct: number;
  status: 'active' | 'triggered';
}): Promise<{ id: string; clientOrderId: string }> {
  const id = uid();
  const clientOrderId = `hk544${id.slice(-6)}`;
  await conn().execute(sql`
    insert into hoko.conditional_orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
       status, group_id, client_order_id, spec)
    values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL}, 'tp',
            ${args.status}, ${args.groupId}, ${clientOrderId},
            ${JSON.stringify({
              kind: 'tp',
              ratioPct: String(args.ratioPct),
              stageIndex: args.stageIndex,
              baseQty: '1',
              positionSide: 'long',
              marginMode: 'cross',
              execution: { type: 'market' },
              trigger: { source: 'perp_mark', price: '5000' },
            })}::jsonb)`);
  return { id, clientOrderId };
}

/** A closing child order placed by the leg */
async function seedChild(args: {
  legId: string;
  clientOrderId: string;
  qty: string;
  filled: string;
  status: 'pending' | 'open' | 'filled';
  tif: 'ioc' | 'gtc';
}): Promise<string> {
  const id = uid();
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, quantity, filled_quantity, status, origin,
       reduce_only, time_in_force, conditional_order_id)
    values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL},
            ${args.clientOrderId}, 'sell',
            ${args.tif === 'ioc' ? 'market' : 'limit'}, ${args.qty},
            ${args.filled}, ${args.status}::hoko.order_status, 'engine', true,
            ${args.tif}, ${args.legId})`);
  return id;
}

async function legRow(id: string) {
  const [row] = await conn()
    .select()
    .from(schema.conditionalOrders)
    .where(eq(schema.conditionalOrders.id, id));
  if (!row) throw new Error(`leg ${id} missing`);
  return row;
}

async function accountRow() {
  const [row] = await conn()
    .select()
    .from(schema.exchangeAccounts)
    .where(eq(schema.exchangeAccounts.id, ACC));
  if (!row) throw new Error('account missing');
  return row;
}

async function orderStatus(id: string): Promise<string> {
  const rows = (await conn().execute(
    sql`select status from hoko.orders where id = ${id}`,
  )) as unknown as { status: string }[];
  return String([...rows][0]?.status);
}

/**
 * Exchange stub: records which clientOrderIds were looked up, replies per
 * script
 */
function fakeClient(getOrder: (q: { clientOrderId?: string }) => unknown) {
  const asked: (string | undefined)[] = [];
  return {
    asked,
    client: {
      getOrder: async (_ref: unknown, q: { clientOrderId?: string }) => {
        asked.push(q.clientOrderId);
        return getOrder(q);
      },
      getPositions: async () => {
        throw new Error('getPositions must not be reached in this scenario');
      },
      close: async () => {},
    },
  };
}

let executor: Executor;
let clientCalls = 0;
function useClient(client: unknown): void {
  clientCalls = 0;
  (executor as unknown as Record<string, unknown>).closeClientFor = () => {
    clientCalls += 1;
    return client;
  };
}

async function executeLast(legId: string, attempt: number) {
  return executor.executeClose({
    row: await legRow(legId),
    account: await accountRow(),
    ratioPct: 50,
    execution: { type: 'market' } as never,
    attempt,
    reason: 'tp',
  });
}

/** Two stages 50/50: stage 0 has closed 0.5, stage 1 (last) under test */
async function twoStages(): Promise<{
  first: { id: string; clientOrderId: string };
  last: { id: string; clientOrderId: string };
}> {
  const groupId = uid();
  const first = await seedLeg({
    groupId,
    stageIndex: 0,
    ratioPct: 50,
    status: 'active',
  });
  const last = await seedLeg({
    groupId,
    stageIndex: 1,
    ratioPct: 50,
    status: 'triggered',
  });
  await seedChild({
    legId: first.id,
    clientOrderId: first.clientOrderId,
    qty: '0.5',
    filled: '0.5',
    status: 'filled',
    tif: 'ioc',
  });
  return { first, last };
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:last-stage-544',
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
});

afterEach(async () => {
  if (!DB_UP) return;
  await conn().execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await conn().execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('same-generation retry after a last-stage ack_unknown (#544)', () => {
  t(
    '交易所查无此单 → 走锁内对账、收口换代（修复前：锁外 already_done，腿被收成 done）',
    async () => {
      executor = new Executor();
      const { last } = await twoStages();
      // The last stage's placement result was unknown last round: this
      // generation's pending / filled=0 remains locally
      const child = await seedChild({
        legId: last.id,
        clientOrderId: last.clientOrderId,
        qty: '0.5',
        filled: '0',
        status: 'pending',
        tif: 'ioc',
      });
      const ex = fakeClient(() => {
        throw new OrderGoneError('okx', 'order does not exist');
      });
      useClient(ex.client);

      const out = await executeLast(last.id, 0);

      expect(out).toEqual({
        ok: false,
        retriable: true,
        error: 'attempt_id_burnt',
      });
      // Reconciled by the original clientOrderId, no such order → the local
      // row settles as canceled (no longer occupying)
      expect(ex.asked).toEqual([last.clientOrderId]);
      expect(await orderStatus(child)).toBe('canceled');
    },
  );

  t('交易所其实成交了 → 认下成交量按 placed 收口', async () => {
    executor = new Executor();
    const { last } = await twoStages();
    await seedChild({
      legId: last.id,
      clientOrderId: last.clientOrderId,
      qty: '0.5',
      filled: '0',
      status: 'pending',
      tif: 'ioc',
    });
    const ex = fakeClient(() => ({
      orderId: 'ex-544',
      ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
      clientOrderId: last.clientOrderId,
      side: 'sell',
      type: 'market',
      quantity: '0.5',
      filledQuantity: '0.5',
      avgFillPrice: '5000',
      status: 'filled',
      reduceOnly: true,
      createdTs: 0,
      updatedTs: 0,
    }));
    useClient(ex.client);

    const out = await executeLast(last.id, 0);

    expect(out).toMatchObject({
      ok: true,
      placed: true,
      filledBase: '0.5',
      closeComplete: true,
    });
  });

  t(
    '换代后那张本腿上一代的 GTC 子单还挂着：仍按在途扣掉，不再叠一张（#518 的原意）',
    async () => {
      executor = new Executor();
      const { last } = await twoStages();
      // Generation 0 (the clientOrderId itself) rests as a GTC limit with a
      // partial fill of 0.2; this is generation 1
      await seedChild({
        legId: last.id,
        clientOrderId: last.clientOrderId,
        qty: '0.5',
        filled: '0.2',
        status: 'open',
        tif: 'gtc',
      });
      const ex = fakeClient(() => {
        throw new Error('must not reach the exchange');
      });
      useClient(ex.client);

      const out = await executeLast(last.id, 1);

      // 1 × 100% − closed (0.5 + 0.2) − resting remainder 0.3 = 0: no lock
      // acquired, no client fetched
      expect(out).toEqual({ ok: true, placed: false, reason: 'already_done' });
      expect(clientCalls).toBe(0);
    },
  );

  t(
    'closeTarget 直测：只排本腿这一代，兄弟档与本腿更早一代的在途照扣',
    async () => {
      executor = new Executor();
      const { first, last } = await twoStages();
      const target = (attempt: number) =>
        legRow(last.id).then((row) =>
          (
            executor as unknown as {
              closeTarget: (
                r: unknown,
                ratio: number,
                base: number,
                attempt: number,
              ) => Promise<number>;
            }
          ).closeTarget(row, 50, 1, attempt),
        );
      // This leg's generation 2 has an unknown result (r2)
      await seedChild({
        legId: last.id,
        clientOrderId: `${last.clientOrderId}r2`,
        qty: '0.5',
        filled: '0',
        status: 'pending',
        tif: 'ioc',
      });
      expect(await target(2)).toBeCloseTo(0.5, 9);
      // Seen from generation 3, the same order is "the previous generation
      // still in flight" → deducted as usual
      expect(await target(3)).toBeCloseTo(0, 9);

      // The sibling stage (stage 0) rests another 0.1 in flight: deducted
      // from generation 2's view too
      await seedChild({
        legId: first.id,
        clientOrderId: `${first.clientOrderId}r1`,
        qty: '0.1',
        filled: '0',
        status: 'open',
        tif: 'gtc',
      });
      expect(await target(2)).toBeCloseTo(0.4, 9);
    },
  );
});
