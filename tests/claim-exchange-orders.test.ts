/**
 * **Real-DB integration regression** for "claiming child orders the exchange
 * places on our behalf"; the whole group skips when the DB is unreachable.
 *
 * ## What this path fixes
 * The user places an order with attached TP/SL, or a plan order, on Hoko. On
 * trigger **the exchange itself** generates an execution order to close the
 * position, and that order:
 * - is not in our `orders` table (we never sent it);
 * - has an empty `clOrdId`, so its fills match no local order row →
 *   they're marked `source='external'` (fill from another client);
 * - while fill history shows only `source='hoko'` by default.
 *
 * Stack the three: **the stop-loss the user set in Hoko closed their
 * position, and nothing shows in the app**. This is the one real gap behind
 * the "order history / fill history not synced" feedback.
 *
 * ## Why it must hit a real DB
 * All of the claim's correctness is in SQL and constraints: the lookup by the
 * two keys, `client_order_id` NOT NULL + UNIQUE (child orders have no
 * clOrdId of their own, so a deterministic value is derived), duplicate
 * claims converging on the unique key, and the UPDATE...FROM that **restores
 * ownership in place for fills previously stored as external**. A fake db
 * only copies the predicate I wrote and then tells me it matches what I
 * thought.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { closeGroupKeySql } from '../apps/api/src/lib/close-group-key';
import { createDb } from '../packages/db/src/client';
import type { Order } from '../packages/schemas/src';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'claim-exchange-orders',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '认领链路的真库集成测试',
});

const USER = '00000000-0000-4000-8000-0000000000d1';
const ACC = '00000000-0000-4000-8000-0000000000d2';
/** Parent order: its clOrdId is the value sent as OKX's attachAlgoClOrdId */
const PARENT = '00000000-0000-4000-8000-0000000000d3';
const PARENT_CLID = 'hkparent001';
/** Plan-order ledger row: the claim's second key */
const PLAN = '00000000-0000-4000-8000-0000000000d4';
const PLAN_CLID = 'hkplan001';

/**
 * The module under test loads **here**, not squeezed into beforeAll with the
 * real-DB tests.
 *
 * The "claim key" check below is a pure-function check with nothing to do
 * with DB reachability. It used to share the single import in beforeAll, and
 * beforeAll returns early when `!DB_UP` — if postgres was a beat slow
 * (dbReachable waits only 3 seconds; a cold connection can exceed it) it
 * became `undefined?.f()`, reported as "Expected ['a','b'], Received
 * undefined". A false red unrelated to the logic under test that had to be
 * investigated from scratch every time, and it **only appeared when the
 * machine was slow**, the easiest kind to dismiss as "flaky, just rerun".
 *
 * The module itself loads as long as the `DATABASE_URL` env var is present
 * (lib/env validates at load time without connecting). Actually being unable
 * to connect is handled separately by DB_UP; the two concerns stay apart.
 */
type Claim = typeof import('../apps/api/src/lib/claim-orders');
const claimLib = await (async (): Promise<Claim | undefined> => {
  try {
    return await import('../apps/api/src/lib/claim-orders');
  } catch (e) {
    console.warn(
      '[claim-exchange-orders] claim-orders 加载失败（多半是没配 DATABASE_URL），相关用例跳过：',
      e,
    );
    return undefined;
  }
})();

/**
 * An assertion function rather than `claimLib?.` everywhere: optional
 * chaining **silently** turns "module not loaded" into an undefined return
 * value that the assertion then compares to the expected value — and the
 * real cause is lost. Same reason as conn().
 */
function lib(): Claim {
  if (!claimLib) throw new Error('claim-orders unavailable');
  return claimLib;
}

type AccountRow = Parameters<Claim['claimFromHistory']>[0];
let account: AccountRow;

function exchangeOrder(over: Partial<Order> & { orderId: string }): Order {
  return {
    ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
    clientOrderId: '',
    side: 'sell',
    type: 'market',
    quantity: '0.1',
    filledQuantity: '0.1',
    avgFillPrice: '100',
    status: 'filled',
    reduceOnly: true,
    createdTs: 1_800_000_000_000,
    updatedTs: 1_800_000_000_000,
    ...over,
  };
}

async function cleanup(): Promise<void> {
  if (!db) return;
  // Delete the lot ledger first: lot and close rows point at fills by fill id
  // (the #562 cases write these two columns), so they go before fills,
  // otherwise the fills delete is blocked by 23503
  await db.execute(
    sql`delete from hoko.position_lot_closes where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.position_lots where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.fills where user_id = ${USER}`);
  // Claiming **sends notifications** (see notifyClaimed): that row has an FK
  // to users, and unless deleted first the `delete from users` below is
  // blocked by 23503
  await db.execute(sql`delete from hoko.notifications where user_id = ${USER}`);
  // Delete conditional-order legs first: they have FKs to users /
  // exchange_accounts / perp_plan_order_requests, and left in place they
  // block all three deletes below
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.perp_plan_order_requests where user_id = ${USER}`,
  );
  // Position snapshots: the claim's second fingerprint source (repriced
  // protection legs are recovered through it); FKs to users /
  // exchange_accounts, so also before the two deletes below
  await db.execute(
    sql`delete from hoko.perp_positions where user_id = ${USER}`,
  );
  // Amendment audit and lot ledger: the claim's third fingerprint source and
  // the "old parent already closed" check (#397); both have FKs to orders /
  // exchange_accounts, so before orders
  await db.execute(
    sql`delete from hoko.perp_tpsl_amendments where user_id = ${USER}`,
  );
  // Protection-leg sightings (#422): the fourth fingerprint source, FK to
  // exchange_accounts
  await db.execute(
    sql`delete from hoko.perp_tpsl_leg_sightings where exchange_account_id = ${ACC}`,
  );
  await db.execute(sql`delete from hoko.position_lots where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  // Strategy templates: orders.template_id points at them, so only after
  // orders and before users
  await db.execute(
    sql`delete from hoko.tpsl_templates where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seed(): Promise<void> {
  if (!db) return;
  await db.execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:claim-orders',
      termsVersion: '2026-08-10',
    }),
  );
  await db.execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, perps_synced_at)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test', now())
  `);
  // Parent order (with strategy attribution: claimed child orders inherit it
  // so the review credits that template)
  await db.execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       exchange_order_id, client_order_id, side, type, quantity,
       filled_quantity, status, margin_mode, leverage)
    values (${PARENT}, ${USER}, ${ACC}, 'okx', 'perp', 'BTC-USDT-PERP',
            'ex-parent', ${PARENT_CLID}, 'buy', 'market', '0.1', '0.1',
            'filled'::hoko.order_status, 'cross', 5)
  `);
  await db.execute(sql`
    insert into hoko.perp_plan_order_requests
      (id, user_id, exchange_account_id, exchange, symbol, client_order_id,
       request_digest, status)
    values (${PLAN}, ${USER}, ${ACC}, 'okx', 'BTC-USDT-PERP', ${PLAN_CLID},
            'digest', 'placed')
  `);
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await seed();
  /**
   * The account row is built by hand rather than `select *`: a raw
   * `db.execute` returns **snake_case raw rows**, while the function under
   * test reads drizzle's camelCase mapping — passed straight in,
   * `account.userId` is undefined and the insert blows up on NOT NULL.
   * Claiming uses only these four fields; the rest can stay empty.
   */
  account = {
    id: ACC,
    userId: USER,
    exchange: 'okx',
    simulated: false,
  } as AccountRow;
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;
/** Pure-function checks: run whenever the module loads, regardless of DB */
const pure = claimLib ? test : test.skip;

/**
 * `db` is typed `Db | undefined` (the whole group skips when DATABASE_URL is
 * missing), but inside `t(...)` it is always there. Wrapped in an assertion
 * function so we don't write `db?.` everywhere and then optional-chain the
 * destructuring — exactly the "short-circuits to undefined and throws a
 * TypeError on the spot" that lint blocks.
 */
function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

describe('claim keys', () => {
  pure('algoClientOrderId 优先，clientOrderId 兜底', () => {
    expect(
      lib().claimKeysOf(
        exchangeOrder({
          orderId: 'x',
          algoClientOrderId: 'a',
          clientOrderId: 'b',
        }),
      ),
    ).toEqual(['a', 'b']);
    expect(
      lib().claimKeysOf(exchangeOrder({ orderId: 'x', clientOrderId: 'b' })),
    ).toEqual(['b']);
  });
});

describe('claimFromHistory', () => {
  t(
    '附带止盈止损触发的子单：按 algoClOrdId 认到主单，落 origin=exchange',
    async () => {
      const r = await lib().claimFromHistory(account, 'perp', [
        exchangeOrder({
          orderId: 'ex-child-1',
          algoClientOrderId: PARENT_CLID,
          kind: 'trigger',
        }),
      ]);
      expect(r.claimed).toBe(1);
      const [row] = (await conn().execute(sql`
      select origin, exec_kind, parent_order_id, plan_request_id,
             template_id, margin_mode, exchange_order_id, client_order_id,
             market_type, status
        from hoko.orders where exchange_order_id = 'ex-child-1'
    `)) as unknown as Record<string, unknown>[];
      expect(row?.origin).toBe('exchange');
      expect(row?.exec_kind).toBe('trigger');
      expect(row?.parent_order_id).toBe(PARENT);
      expect(row?.plan_request_id).toBeNull();
      // Margin mode is inherited from the parent (the child doesn't know it,
      // and the panel badge needs it)
      expect(row?.margin_mode).toBe('cross');
      // The child has no clOrdId of its own on the exchange, and this local
      // column is NOT NULL + UNIQUE, so a deterministic value is derived; the
      // `x:` prefix keeps it apart from business ids we generate ourselves
      expect(String(row?.client_order_id)).toStartWith('x:');
    },
  );

  t('重复认领幂等：同一张子单只落一行', async () => {
    const r = await lib().claimFromHistory(account, 'perp', [
      exchangeOrder({ orderId: 'ex-child-1', algoClientOrderId: PARENT_CLID }),
    ]);
    expect(r.claimed).toBe(0);
    const rows = (await conn().execute(sql`
      select count(*)::int as n from hoko.orders
       where exchange_order_id = 'ex-child-1'
    `)) as unknown as { n: number }[];
    expect(rows[0]?.n).toBe(1);
  });

  t(
    '计划委托触发：按台账 clientOid 认领，并把台账推进到 triggered',
    async () => {
      const r = await lib().claimFromHistory(account, 'perp', [
        exchangeOrder({ orderId: 'ex-child-2', clientOrderId: PLAN_CLID }),
      ]);
      expect(r.claimed).toBe(1);
      const [row] = (await conn().execute(sql`
      select plan_request_id, origin from hoko.orders
       where exchange_order_id = 'ex-child-2'
    `)) as unknown as Record<string, unknown>[];
      expect(row?.plan_request_id).toBe(PLAN);
      expect(row?.origin).toBe('exchange');
      const [plan] = (await conn().execute(
        sql`select status from hoko.perp_plan_order_requests where id = ${PLAN}`,
      )) as unknown as { status: string }[];
      expect(plan?.status).toBe('triggered');
    },
  );

  /**
   * The ownership basis **has not changed**: only orders triggered by
   * strategies Hoko itself placed are claimed. Orders the user places in the
   * exchange app are still not backfilled — that product decision stands.
   */
  t('两把钥匙都对不上 = 真·他端单，不补插', async () => {
    const r = await lib().claimFromHistory(account, 'perp', [
      exchangeOrder({ orderId: 'ex-foreign', clientOrderId: 'someone-else' }),
    ]);
    expect(r.claimed).toBe(0);
    const rows = (await conn().execute(sql`
      select count(*)::int as n from hoko.orders
       where exchange_order_id = 'ex-foreign'
    `)) as unknown as { n: number }[];
    expect(rows[0]?.n).toBe(0);
  });

  /**
   * The key **reverse** check: if the exchange row's `clientOrderId` equals
   * some local order's clOrdId, it **is that order itself** (locally,
   * exchange_order_id just hasn't been backfilled yet), not its child.
   * Without this distinction, every ordinary order would get another row
   * inserted as "its own child".
   */
  t('clientOrderId 等于本地单的 clOrdId ≠ 子单，不许重复插一行', async () => {
    const r = await lib().claimFromHistory(account, 'perp', [
      exchangeOrder({ orderId: 'ex-parent-late', clientOrderId: PARENT_CLID }),
    ]);
    expect(r.claimed).toBe(0);
  });
});

/**
 * **The third key: matching triggered child orders by order intent** (the
 * only way out for Bitget).
 *
 * Measured on Bitget demo trading 2026-09-12: after a Hoko plan order
 * triggers, the execution order the exchange places has a `clientOid` that is
 * **a numeric id the exchange made up** (`1482620457224388609`), not the
 * `hk…` we sent; Bitget has no `algoClOrdId` field at all. Both id keys fail
 * together — that close stays forever an unexplained fill from another client
 * in the app, while it is precisely the stop-loss the user set in Hoko.
 *
 * Convergence discipline matches `planIntentMatches`: claim only when the
 * candidate is unique; with more than one row, rather not claim (wrong
 * attribution is worse than none — the latter is just one row short, the
 * former books a close under another strategy).
 */
describe('third key: intent match (Bitget triggered child orders do not carry our clientOid)', () => {
  const PLAN_A = '00000000-0000-4000-8000-0000000000d5';
  const PLAN_B = '00000000-0000-4000-8000-0000000000d6';
  const INTENT = {
    symbol: 'BTC-USDT-PERP',
    side: 'sell',
    quantity: '0.001',
    triggerPrice: '90000',
    triggerSource: 'last',
    execution: 'market',
    reduceOnly: true,
    marginMode: 'cross',
  };

  async function seedPlan(
    id: string,
    clid: string,
    planOrderId: string,
    intent: Record<string, unknown> = INTENT,
  ): Promise<void> {
    await conn().execute(sql`
      insert into hoko.perp_plan_order_requests
        (id, user_id, exchange_account_id, exchange, symbol, client_order_id,
         request_digest, status, plan_order_id, request, created_at)
      values (${id}, ${USER}, ${ACC}, 'okx', 'BTC-USDT-PERP', ${clid},
              'digest', 'placed', ${planOrderId},
              ${JSON.stringify(intent)}::jsonb,
              '2026-09-01T00:00:00.000Z'::timestamptz)
    `);
  }

  /**
   * Child order placed by the exchange: clientOid made up by the exchange,
   * no algoClOrdId
   */
  const child = (orderId: string) =>
    exchangeOrder({
      orderId,
      clientOrderId: '1482620457224388609',
      kind: 'trigger',
      quantity: '0.001',
      filledQuantity: '0.001',
      side: 'sell',
      createdTs: Date.UTC(2026, 8, 12, 0),
    });

  t('候选唯一 + 那张计划委托已不在途 → 认领', async () => {
    await seedPlan(PLAN_A, 'hkplanA', 'ex-plan-a');
    const r = await lib().claimFromHistory(
      account,
      'perp',
      [child('ex-kid-a')],
      {
        livePlanOrderIds: new Set<string>(),
        spentPlanOrderIds: new Set(['ex-plan-a']),
      },
    );
    expect(r.claimed).toBe(1);
    const [row] = (await conn().execute(sql`
      select plan_request_id, origin, exec_kind from hoko.orders
       where exchange_order_id = 'ex-kid-a'
    `)) as unknown as Record<string, unknown>[];
    expect(row?.plan_request_id).toBe(PLAN_A);
    expect(row?.origin).toBe('exchange');
    expect(row?.exec_kind).toBe('trigger');
    const [plan] = (await conn().execute(
      sql`select status from hoko.perp_plan_order_requests where id = ${PLAN_A}`,
    )) as unknown as { status: string }[];
    expect(plan?.status).toBe('triggered');
  });

  /**
   * An entry plan order's child opens the position round before its notice
   * is sent (claimedChildPositionThread). That round write used to share the
   * notice's try/catch, so a DB hiccup on it dropped the only record the user
   * gets of an exchange-executed entry. It now degrades to an ungrouped
   * notice, like engine's fast path. The failure is a real one — a trigger
   * refusing writes to this account's rounds — not a mocked module (bun's
   * mock.module would leak into every later test file of the run).
   */
  t('开仓轮次写失败 → 认领照常、通知照发（不分组）', async () => {
    const PLAN_ENTRY = '00000000-0000-4000-8000-0000000000c1';
    await seedPlan(PLAN_ENTRY, 'hkplanEntry', 'ex-plan-entry', {
      ...INTENT,
      side: 'buy',
      quantity: '0.013',
      reduceOnly: false,
    });
    await conn().execute(
      sql.raw(`
      create or replace function hoko.test_refuse_round_c1() returns trigger
        language plpgsql as $$
        begin raise exception 'test: round write refused'; end $$;
      create trigger test_refuse_round_c1
        before insert or update on hoko.perp_position_epochs
        for each row when (new.position_key like '${ACC}:%')
        execute function hoko.test_refuse_round_c1();
    `),
    );
    try {
      const r = await lib().claimFromHistory(
        account,
        'perp',
        [
          {
            ...child('ex-kid-entry'),
            side: 'buy',
            reduceOnly: false,
            quantity: '0.013',
            filledQuantity: '0.013',
          },
        ],
        {
          livePlanOrderIds: new Set<string>(),
          spentPlanOrderIds: new Set(['ex-plan-entry']),
        },
      );
      expect(r.claimed).toBe(1);
    } finally {
      await conn().execute(
        sql.raw(`
        drop trigger if exists test_refuse_round_c1 on hoko.perp_position_epochs;
        drop function if exists hoko.test_refuse_round_c1();
      `),
      );
    }
    const notes = (await conn().execute(sql`
      select thread_key from hoko.notifications
       where user_id = ${USER}
         and dedupe_key = ${`tpsl:exchange-exec:${ACC}:ex-kid-entry`}
    `)) as unknown as { thread_key: string | null }[];
    expect(notes).toHaveLength(1);
    expect(notes[0]?.thread_key).toBeNull();
  });

  /**
   * The round of a claimed entry is not behind the two-hour notice gate.
   * After an outage longer than that, the snapshot has already recorded the
   * position this plan order opened as external, and the claim is the only
   * thing that would ever upgrade it — gated together with the notice, the
   * position's alerts stayed muted for life.
   */
  t('3 小时前成交的开仓子单：轮次照样升级为 hoko，但不推通知', async () => {
    const PLAN_OLD_ENTRY = '00000000-0000-4000-8000-0000000000c2';
    const slotKey = `${ACC}:BTC-USDT-PERP:long:cross`;
    const filledAt = Date.now() - 3 * 3_600_000;
    await seedPlan(PLAN_OLD_ENTRY, 'hkplanOldEntry', 'ex-plan-old-entry', {
      ...INTENT,
      side: 'buy',
      quantity: '0.017',
      reduceOnly: false,
    });
    // What the snapshot wrote when it saw the position first
    await conn().execute(sql`
      insert into hoko.perp_position_epochs (position_key, epoch, held, origin)
      values (${slotKey}, now() - interval '1 minute', true, 'external')
      on conflict (position_key) do update
        set epoch = excluded.epoch, held = true, origin = 'external',
            anchor_thread_key = null
    `);
    try {
      const r = await lib().claimFromHistory(
        account,
        'perp',
        [
          {
            ...child('ex-kid-old-entry'),
            side: 'buy',
            reduceOnly: false,
            quantity: '0.017',
            filledQuantity: '0.017',
            createdTs: filledAt,
            updatedTs: filledAt,
          },
        ],
        {
          livePlanOrderIds: new Set<string>(),
          spentPlanOrderIds: new Set(['ex-plan-old-entry']),
        },
      );
      expect(r.claimed).toBe(1);
      const [claimed] = (await conn().execute(sql`
        select id from hoko.orders where exchange_order_id = 'ex-kid-old-entry'
      `)) as unknown as { id: string }[];
      const [round] = (await conn().execute(sql`
        select origin, anchor_thread_key from hoko.perp_position_epochs
         where position_key = ${slotKey}
      `)) as unknown as { origin: string; anchor_thread_key: string }[];
      expect(round?.origin).toBe('hoko');
      expect(round?.anchor_thread_key).toBe(`order:${claimed?.id}`);
      const notes = (await conn().execute(sql`
        select 1 from hoko.notifications
         where user_id = ${USER}
           and dedupe_key = ${`tpsl:exchange-exec:${ACC}:ex-kid-old-entry`}
      `)) as unknown as unknown[];
      expect(notes).toHaveLength(0);
    } finally {
      await conn().execute(
        sql`delete from hoko.perp_position_epochs where position_key = ${slotKey}`,
      );
    }
  });

  /**
   * In the idempotency ledger, `placed` **still holds after a cancel and
   * there is no canceled state to land in** (by the ledger's design; see the
   * comment on dropPlanSnapshot), so historical plan orders with the same
   * params keep piling up. After three smoke-test rounds on Bitget demo
   * trading on 2026-09-12, `BTC-USDT-PERP|sell|0.0002` already had 3
   * candidates — under the loose criterion intent matching is then always
   * "not unique → don't claim".
   *
   * These two pin exactly that fix: **fail-closed when the loose criterion
   * isn't unique**, while "the batch that just vanished from the in-flight
   * list this round" can narrow the candidates back to one.
   */
  t('同参数的历史计划委托堆着 → 宽判据不唯一，fail-closed 不认', async () => {
    await seedPlan(PLAN_B, 'hkplanB', 'ex-plan-b');
    await seedPlan(
      '00000000-0000-4000-8000-0000000000d7',
      'hkplanC',
      'ex-plan-c',
    );
    const r = await lib().claimFromHistory(
      account,
      'perp',
      [child('ex-kid-b')],
      {
        livePlanOrderIds: new Set<string>(),
      },
    );
    expect(r.claimed).toBe(0);
  });

  t('给出「本轮刚消失的那批」→ 候选收敛回唯一，认领成功', async () => {
    const r = await lib().claimFromHistory(
      account,
      'perp',
      [child('ex-kid-c')],
      {
        livePlanOrderIds: new Set<string>(),
        spentPlanOrderIds: new Set(['ex-plan-c']),
      },
    );
    expect(r.claimed).toBe(1);
    const [row] = (await conn().execute(sql`
      select plan_request_id from hoko.orders
       where exchange_order_id = 'ex-kid-c'
    `)) as unknown as Record<string, unknown>[];
    expect(row?.plan_request_id).toBe('00000000-0000-4000-8000-0000000000d7');
  });

  t('那张计划委托还挂在交易所上 → 它显然没产生子单，不认', async () => {
    // Use a different quantity to separate this one from the same-param
    // candidates above — otherwise the premise "it's the unique candidate"
    // doesn't hold and this isn't testing this check
    await seedPlan(
      '00000000-0000-4000-8000-0000000000d8',
      'hkplanD',
      'ex-plan-d',
      { ...INTENT, quantity: '0.007' },
    );
    const r = await lib().claimFromHistory(
      account,
      'perp',
      [{ ...child('ex-kid-d'), quantity: '0.007', filledQuantity: '0.007' }],
      { livePlanOrderIds: new Set(['ex-plan-d']) },
    );
    expect(r.claimed).toBe(0);
  });

  /**
   * Omitted `livePlanOrderIds` = the full in-flight set **failed to read**.
   * Inferring "which one triggered" from an incomplete set would treat
   * still-resting orders as triggered (same basis as reapSpentOcoGroups:
   * never reap on a failed read). The whole section is skipped.
   */
  t('读不到在途全集 → 第三把钥匙整段跳过', async () => {
    await seedPlan(
      '00000000-0000-4000-8000-0000000000d9',
      'hkplanE',
      'ex-plan-e',
      { ...INTENT, quantity: '0.009' },
    );
    const r = await lib().claimFromHistory(account, 'perp', [
      { ...child('ex-kid-e'), quantity: '0.009', filledQuantity: '0.009' },
    ]);
    expect(r.claimed).toBe(0);
  });

  /**
   * An `ack_unknown` row has no planOrderId: it's "not in the in-flight list"
   * only because it can't be looked up; the order itself may well still be
   * resting. Making it a candidate would pin a same-param trigger order the
   * user placed in the exchange app on it; once the row is pushed to
   * triggered, the real ack can never settle it and the real child order can
   * never be claimed.
   */
  t('台账行还是 ack_unknown（没有 planOrderId）→ 不参与意图匹配', async () => {
    await conn().execute(sql`
      insert into hoko.perp_plan_order_requests
        (id, user_id, exchange_account_id, exchange, symbol, client_order_id,
         request_digest, status, request, created_at)
      values ('00000000-0000-4000-8000-0000000000da', ${USER}, ${ACC}, 'okx',
              'BTC-USDT-PERP', 'hkplanF', 'digest', 'ack_unknown',
              ${JSON.stringify({ ...INTENT, quantity: '0.011' })}::jsonb,
              '2026-09-01T00:00:00.000Z'::timestamptz)
    `);
    const r = await lib().claimFromHistory(
      account,
      'perp',
      [{ ...child('ex-kid-g'), quantity: '0.011', filledQuantity: '0.011' }],
      { livePlanOrderIds: new Set<string>() },
    );
    expect(r.claimed).toBe(0);
    const [plan] = (await conn().execute(sql`
      select status from hoko.perp_plan_order_requests
       where id = '00000000-0000-4000-8000-0000000000da'
    `)) as unknown as { status: string }[];
    expect(plan?.status).toBe('ack_unknown');
  });

  t('子单不是条件单触发出来的（kind≠trigger）→ 不走这把钥匙', async () => {
    const r = await lib().claimFromHistory(
      account,
      'perp',
      [{ ...child('ex-kid-f'), kind: 'normal' as const }],
      { livePlanOrderIds: new Set<string>() },
    );
    expect(r.claimed).toBe(0);
  });

  /**
   * **Ties from per-lot attach** (Issue #347).
   *
   * Attach (`POST /perps/positions/tpsl`) places plan orders **one per
   * opening lot**. If two lots have the same cost price and quantity, the two
   * orders are identical on (contract, side, quantity) with the same trigger
   * price, so **they get hit in the same round**: each child matches both
   * ledger rows, "unique candidate" never holds, and `spentPlanOrderIds`
   * can't narrow it (both vanish from the in-flight list together). As a
   * result neither close is claimed — no order row, no fill attribution, no
   * notification — a real form of "nothing shows in the app after attached
   * protection triggers".
   *
   * It's allowed when **the counts reconcile**: the number of child orders
   * under that signature this round = the number of still-claimable ledger
   * rows. The two cases below are a pair: first pin "counts don't reconcile →
   * still fail-closed", then "counts reconcile → one-to-one" — only the
   * latter could be turned green by "loosening the criterion wholesale".
   */
  const PAIR_QTY = '0.0042';
  const pairChild = (orderId: string) =>
    exchangeOrder({
      orderId,
      clientOrderId: `${orderId}-exchange-side`,
      kind: 'trigger',
      quantity: PAIR_QTY,
      filledQuantity: PAIR_QTY,
      side: 'sell',
      createdTs: Date.UTC(2026, 8, 12, 0),
    });

  t('两行意图全等的台账、只来了一张子单 → 数不过来，仍旧不认', async () => {
    await seedPlan(
      '00000000-0000-4000-8000-0000000000ea',
      'hkplanE1',
      'ex-plan-e1',
      { ...INTENT, quantity: PAIR_QTY },
    );
    await seedPlan(
      '00000000-0000-4000-8000-0000000000eb',
      'hkplanE2',
      'ex-plan-e2',
      { ...INTENT, quantity: PAIR_QTY },
    );
    const r = await lib().claimFromHistory(
      account,
      'perp',
      [pairChild('ex-kid-pair-solo')],
      {
        livePlanOrderIds: new Set<string>(),
        // Both vanish from the in-flight list together: a canceled one looks
        // the same, indistinguishable
        spentPlanOrderIds: new Set(['ex-plan-e1', 'ex-plan-e2']),
      },
    );
    expect(r.claimed).toBe(0);
  });

  t('两张子单 ↔ 两行意图全等的台账 → 一一对应，两张都认回来', async () => {
    const r = await lib().claimFromHistory(
      account,
      'perp',
      [pairChild('ex-kid-pair-1'), pairChild('ex-kid-pair-2')],
      {
        livePlanOrderIds: new Set<string>(),
        spentPlanOrderIds: new Set(['ex-plan-e1', 'ex-plan-e2']),
      },
    );
    expect(r.claimed).toBe(2);
    /**
     * Each ledger row claimed by one row (not one row claimed twice — that
     * would be blocked by `orders_plan_request_uq` to a single insert and
     * `claimed` would be 1), and both advanced to triggered.
     */
    const rows = (await conn().execute(sql`
      select plan_request_id from hoko.orders
       where exchange_order_id in ('ex-kid-pair-1', 'ex-kid-pair-2')
    `)) as unknown as { plan_request_id: string | null }[];
    expect(new Set(rows.map((r2) => r2.plan_request_id)).size).toBe(2);
    const plans = (await conn().execute(sql`
      select status from hoko.perp_plan_order_requests
       where id in ('00000000-0000-4000-8000-0000000000ea',
                    '00000000-0000-4000-8000-0000000000eb')
    `)) as unknown as { status: string }[];
    expect(plans.map((r2) => r2.status)).toEqual(['triggered', 'triggered']);
  });
});

/**
 * Restoring attribution in place: the fills endpoint is often faster than the
 * order-history endpoint, so the child's fills were first stored as
 * `source='external'`; by the time the next claim round inserts the child,
 * those fills are already in the DB and `onConflictDoNothing` won't touch
 * them. Without this step, "the stop-loss the user set in Hoko closed the
 * position" still doesn't show in fill history — the claim only restored the
 * order row, and the fill half stays under another client.
 */
describe('in-place backfill of fill attribution', () => {
  t('此前落成 external 的成交，认领后补回 hoko 并挂上订单行', async () => {
    if (!db) return;
    await db.execute(sql`
      insert into hoko.fills
        (user_id, exchange_account_id, exchange, market_type, symbol, side,
         exchange_fill_id, exchange_order_id, price, quantity, fee,
         fee_currency, liquidity, source, ts)
      values (${USER}, ${ACC}, 'okx', 'perp', 'BTC-USDT-PERP', 'sell',
              'fill-late', 'ex-child-3', '100', '0.1', '0.01', 'USDT',
              'taker', 'external', now())
    `);
    const r = await lib().claimFromHistory(account, 'perp', [
      exchangeOrder({
        orderId: 'ex-child-3',
        algoClientOrderId: PARENT_CLID,
        kind: 'liquidation',
      }),
    ]);
    expect(r.claimed).toBe(1);
    expect(r.repaired).toBe(1);
    const [f] = (await db.execute(sql`
      select f.source, f.order_id, f.exec_kind, f.reduce_only, f.margin_mode,
             o.reduce_only as order_reduce_only,
             o.margin_mode as order_margin_mode
        from hoko.fills f
        join hoko.orders o on o.id = f.order_id
       where f.exchange_fill_id = 'fill-late'
    `)) as unknown as Record<string, unknown>[];
    expect(f?.source).toBe('hoko');
    expect(f?.order_id).not.toBeNull();
    // The nature lands too: Bitget fill rows carry no liquidation flag
    // themselves; it's on the order
    expect(f?.exec_kind).toBe('liquidation');
    /**
     * Reduce-only and margin mode follow the order row (#768): both are what
     * the lot ledger uses to determine direction and bucket; missing the
     * mode, with cross/isolated coexisting this fill is still ambiguous and
     * PnL gets marked unknown
     */
    expect(f?.order_margin_mode).not.toBeNull();
    expect(f?.margin_mode).toBe(f?.order_margin_mode);
    expect(f?.reduce_only).toBe(f?.order_reduce_only);
  });
});

/**
 * **Binding plan-order platform legs to the source order** (internal plan
 * "Perp Plan Order Platform Tpsl Plan" §6 item 1).
 *
 * These legs are pre-created as `pending` at plan-order placement, carrying
 * only `plan_request_id` — before the exchange-side trigger there is no
 * local `orders` row to attach to. The moment the claim inserts the child,
 * "who is the source order" has an answer for the first time, and the core
 * backfills it in place: once bound, activation, re-anchoring on the fill
 * average price and base freezing all go through the existing path, word for
 * word the same as order-attached platform legs. Unbound, the leg stays
 * pending forever: the user's position is open on the exchange, but the
 * stop-loss was never placed.
 *
 * The reason for hitting a real DB is the same as the rest of this file: all
 * of this step's correctness is in the predicates of that UPDATE…FROM (write
 * only when `source_order_id is null`, `revision + 1` always included, join
 * key via `orders.plan_request_id`).
 */
describe('plan order platform legs: source_order_id is filled in on claim', () => {
  const PLAN_LEG = '00000000-0000-4000-8000-0000000000e1';
  const LEG = '00000000-0000-4000-8000-0000000000e2';
  const LEG_BOUND = '00000000-0000-4000-8000-0000000000e3';
  const OTHER_ORDER = '00000000-0000-4000-8000-0000000000e4';

  async function seedLeg(
    id: string,
    clid: string,
    sourceOrderId: string | null,
  ): Promise<void> {
    await conn().execute(sql`
      insert into hoko.conditional_orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         kind, status, client_order_id, spec, plan_request_id, group_id,
         source_order_id, revision)
      values (${id}, ${USER}, ${ACC}, 'okx', 'perp', 'BTC-USDT-PERP',
              'sl', 'pending', ${clid},
              ${JSON.stringify({ kind: 'sl', ratioPct: '100' })}::jsonb,
              ${PLAN_LEG}, ${PLAN_LEG}, ${sourceOrderId}, 0)
    `);
  }

  t('pending 腿绑上认领回来的子单，revision +1', async () => {
    await conn().execute(sql`
      insert into hoko.perp_plan_order_requests
        (id, user_id, exchange_account_id, exchange, symbol, client_order_id,
         request_digest, status)
      values (${PLAN_LEG}, ${USER}, ${ACC}, 'okx', 'BTC-USDT-PERP',
              'hkplanLeg', 'digest', 'placed')
    `);
    await seedLeg(LEG, 'hkleg1', null);
    // A leg already bound to another source order: must not be rebound this
    // round (rebinding bumps revision and makes a concurrent amend CAS miss
    // for no reason)
    await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, quantity,
         filled_quantity, status)
      values (${OTHER_ORDER}, ${USER}, ${ACC}, 'okx', 'perp', 'BTC-USDT-PERP',
              'ex-other-src', 'hkother1', 'buy', 'market', '0.1', '0.1',
              'filled'::hoko.order_status)
    `);
    await seedLeg(LEG_BOUND, 'hkleg2', OTHER_ORDER);

    const r = await lib().claimFromHistory(account, 'perp', [
      exchangeOrder({ orderId: 'ex-kid-leg', clientOrderId: 'hkplanLeg' }),
    ]);
    expect(r.claimed).toBe(1);

    const [child] = (await conn().execute(sql`
      select id from hoko.orders where exchange_order_id = 'ex-kid-leg'
    `)) as unknown as { id: string }[];
    expect(child?.id).toBeDefined();

    const [leg] = (await conn().execute(sql`
      select source_order_id, revision, status from hoko.conditional_orders
       where id = ${LEG}
    `)) as unknown as Record<string, unknown>[];
    expect(leg?.source_order_id).toBe(child?.id);
    expect(leg?.revision).toBe(1);
    // Binding the source order does **not** advance status: activation is
    // still decided by engine from the source's filled quantity
    // (checkActivation)
    expect(leg?.status).toBe('pending');

    const [bound] = (await conn().execute(sql`
      select source_order_id, revision from hoko.conditional_orders
       where id = ${LEG_BOUND}
    `)) as unknown as Record<string, unknown>[];
    expect(bound?.source_order_id).toBe(OTHER_ORDER);
    expect(bound?.revision).toBe(0);
  });

  /**
   * Duplicate claim (two instances concurrently, or a sync round rerun): the
   * child hits the unique key and isn't inserted again, and the leg must not
   * get a second `revision + 1` — that would make an amend CAS being
   * committed right now miss for no reason.
   */
  t('重复认领：腿不再被第二次 revision +1', async () => {
    const r = await lib().claimFromHistory(account, 'perp', [
      exchangeOrder({ orderId: 'ex-kid-leg', clientOrderId: 'hkplanLeg' }),
    ]);
    expect(r.claimed).toBe(0);
    const [leg] = (await conn().execute(
      sql`select revision from hoko.conditional_orders where id = ${LEG}`,
    )) as unknown as { revision: number }[];
    expect(leg?.revision).toBe(1);
  });
});

/**
 * **The fourth key: child orders triggered from order-attached TP/SL**.
 *
 * Measured on Bitget demo trading 2026-09-15: after the stop-loss the user
 * attached at placement was hit, the child order in order history was:
 * `delegateType="pos_loss_market"`, `clientOid` a numeric id the exchange
 * made up, no field pointing back to the parent. All three earlier keys fail
 * — order-attached protection does **not** go into the plan-order ledger
 * (it's `presetStopLossPrice`, sent with the parent in one request), so the
 * intent-matching path has no candidate set to search either.
 *
 * So the close vanished from the app entirely: absent from order history,
 * the fill marked as another client's, and no notification at all. This is
 * exactly the user's two pieces of feedback — "止损触发但没有推送止损消息"
 * (stop-loss triggered but no stop-loss push) and "历史委托里没有止盈止损后
 * 平仓的数据" (order history has no close data after TP/SL).
 */
describe('fourth key: child orders triggered by attached protection', () => {
  const P1 = '00000000-0000-4000-8000-0000000000f1';
  const P2 = '00000000-0000-4000-8000-0000000000f2';
  const SYM = 'ETH-USDT-PERP';

  /**
   * A parent order that declared native attached legs (`orders.raw.tpsl` is
   * the copy frozen from the ack). The order time is "one day before now"
   * rather than a pinned date: claims only look at parents within 30 days
   * (ATTACHED_PARENT_MAX_AGE_MS in claim-orders.ts); it used to be pinned to
   * 2026-09-14, and by 10-14 this whole group turned red — a calendar bomb
   * unrelated to the logic under test. Same for the other spots in this
   * section
   */
  async function seedParent(
    id: string,
    clid: string,
    legs: Record<string, unknown>[],
  ): Promise<void> {
    await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, quantity,
         filled_quantity, status, margin_mode, raw, created_at)
      values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYM},
              ${`ex-${clid}`}, ${clid}, 'buy', 'market', '0.1', '0.1',
              'filled'::hoko.order_status, 'isolated',
              ${JSON.stringify({ tpsl: legs })}::jsonb,
              now() - interval '1 day')
    `);
  }

  const SL_LEG = {
    leg: 'stopLoss',
    triggerPrice: '3000',
    source: 'last',
    carrier: 'native',
  };

  /**
   * A protection child placed by the exchange: neither id key matches; only
   * its nature and side. `createdTs` is **now**: notifications only go out
   * for recent ones (see NOTIFY_MAX_AGE_MS); pinning a past instant would
   * make the "was a notification sent" check slowly turn into a no-op as the
   * calendar moves.
   */
  const protectionChild = (orderId: string, over: Partial<Order> = {}) =>
    exchangeOrder({
      orderId,
      ref: { exchange: 'okx', marketType: 'perp', symbol: SYM },
      clientOrderId: '1483189022470062080',
      kind: 'trigger',
      side: 'sell',
      reduceOnly: true,
      quantity: '0.1',
      filledQuantity: '0.1',
      avgFillPrice: '3000',
      createdTs: Date.now(),
      ...over,
    });

  t('唯一一张申报过附带腿的主单 → 认到它，并推一条「止损已触发」', async () => {
    await seedParent(P1, 'hkattach1', [SL_LEG]);
    const r = await lib().claimFromHistory(account, 'perp', [
      protectionChild('ex-attach-1'),
    ]);
    expect(r.claimed).toBe(1);
    const [row] = (await conn().execute(sql`
      select origin, parent_order_id, plan_request_id, margin_mode
        from hoko.orders where exchange_order_id = 'ex-attach-1'
    `)) as unknown as Record<string, unknown>[];
    expect(row?.origin).toBe('exchange');
    expect(row?.parent_order_id).toBe(P1);
    expect(row?.plan_request_id).toBeNull();
    // Margin mode is inherited from the parent (the child doesn't know it)
    expect(row?.margin_mode).toBe('isolated');
    /**
     * The notification is this path's **output**, not a side effect: claimed
     * rows are inserted already terminal, never pass through engine and are
     * never seen by reconcile as "filled quantity went up"; if it's not sent
     * here, nothing sends it (see notifyClaimed).
     */
    const [note] = (await conn().execute(sql`
      select title, body, category, url from hoko.notifications
       where user_id = ${USER} and dedupe_key like 'tpsl:exchange-exec:%'
       order by created_at desc limit 1
    `)) as unknown as Record<string, unknown>[];
    expect(note?.category).toBe('tpsl');
    // Only the SL leg was declared → the leg type is certain, so the copy
    // must say "止损" (stop-loss), not something vague
    expect(String(note?.title)).toContain('止损已触发');
    expect(String(note?.title)).toContain('ETHUSDT');
    expect(String(note?.body)).toContain('平仓');
    expect(note?.url).toBe('/perps');
  });

  /**
   * Claiming backfills an entire history window (90 days on the first
   * round). An account running this version for the first time would claim
   * dozens of old children in one go — each pushing a "止损已触发" (stop-loss
   * triggered), bombarding the user's phone with events from months ago.
   * Order history is still backfilled (those are facts); notifications only
   * serve "now".
   */
  t('陈年子单：照样认领补历史，但不推通知', async () => {
    const OLD = '00000000-0000-4000-8000-0000000000f9';
    await seedParent(OLD, 'hkattachOld', [{ ...SL_LEG, triggerPrice: '111' }]);
    const before = (await conn().execute(sql`
      select count(*)::int as n from hoko.notifications
       where user_id = ${USER} and dedupe_key like 'tpsl:exchange-exec:%'
    `)) as unknown as { n: number }[];
    const r = await lib().claimFromHistory(account, 'perp', [
      protectionChild('ex-attach-old', {
        avgFillPrice: '111',
        createdTs: Date.now() - 3 * 3_600_000,
        updatedTs: Date.now() - 3 * 3_600_000,
      }),
    ]);
    expect(r.claimed).toBe(1);
    const after = (await conn().execute(sql`
      select count(*)::int as n from hoko.notifications
       where user_id = ${USER} and dedupe_key like 'tpsl:exchange-exec:%'
    `)) as unknown as { n: number }[];
    expect(after[0]?.n).toBe(before[0]?.n ?? 0);
  });

  /**
   * "Just happened" is measured by **fill/settle time** (updatedTs), not
   * placement time (#428). A limit-executed SL child can rest on the book
   * for hours before filling: judged by createdTs, a stop-loss that just
   * closed the position would be treated as old news, with no notification
   * at all.
   */
  t('挂了 3 小时、刚刚成交的子单：照样推', async () => {
    const LATE = '00000000-0000-4000-8000-0000000000fa';
    await seedParent(LATE, 'hkattachLate', [
      { ...SL_LEG, triggerPrice: '222' },
    ]);
    const r = await lib().claimFromHistory(account, 'perp', [
      protectionChild('ex-attach-late', {
        avgFillPrice: '222',
        createdTs: Date.now() - 3 * 3_600_000,
        updatedTs: Date.now(),
      }),
    ]);
    expect(r.claimed).toBe(1);
    const notes = (await conn().execute(sql`
      select count(*)::int as n from hoko.notifications
       where user_id = ${USER}
         and dedupe_key like 'tpsl:exchange-exec:%:ex-attach-late'
    `)) as unknown as { n: number }[];
    expect(notes[0]?.n).toBe(1);
    // Remove this parent and child: later cases in the same describe assert
    // on "how many candidate parents there are"
    await conn().execute(sql`
      delete from hoko.orders
       where id = ${LATE} or exchange_order_id = 'ex-attach-late'
    `);
  });

  t('同一张主单不会被第二张子单再认一次（原生附带是 OCO）', async () => {
    const r = await lib().claimFromHistory(account, 'perp', [
      protectionChild('ex-attach-1b'),
    ]);
    expect(r.claimed).toBe(0);
  });

  t('两张主单都申报过附带腿 → 认不出算谁的，fail-closed 不认', async () => {
    await seedParent(P2, 'hkattach2', [SL_LEG]);
    await seedParent('00000000-0000-4000-8000-0000000000f3', 'hkattach3', [
      SL_LEG,
    ]);
    const r = await lib().claimFromHistory(account, 'perp', [
      protectionChild('ex-attach-2'),
    ]);
    expect(r.claimed).toBe(0);
  });

  /**
   * **The one that keeps "unique candidate" true on real accounts**: the
   * trigger price must match the fill price.
   *
   * With only contract + side, an actively traded account accumulates dozens
   * of protected long orders within 30 days (measured on Bitget demo trading
   * 2026-09-15: 12 on one account), so the candidate is never unique and the
   * key might as well not exist. A protection leg's trigger price is a
   * natural fingerprint: this one is at 3000, so its fill lands near 3000;
   * last week's at 2000 is miles away.
   */
  t('触发价离成交价远的主单不算候选 → 近的那张仍然认得回来', async () => {
    const NEAR = '00000000-0000-4000-8000-0000000000fa';
    const FAR = '00000000-0000-4000-8000-0000000000fb';
    const SYM2 = 'DOGE-USDT-PERP';
    const seed = async (id: string, clid: string, price: string) => {
      await conn().execute(sql`
        insert into hoko.orders
          (id, user_id, exchange_account_id, exchange, market_type, symbol,
           exchange_order_id, client_order_id, side, type, quantity,
           filled_quantity, status, raw, created_at)
        values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYM2},
                ${`ex-${clid}`}, ${clid}, 'buy', 'market', '0.1', '0.1',
                'filled'::hoko.order_status,
                ${JSON.stringify({ tpsl: [{ ...SL_LEG, triggerPrice: price }] })}::jsonb,
                now() - interval '1 day')
      `);
    };
    await seed(NEAR, 'hkattachNear', '3000');
    await seed(FAR, 'hkattachFar', '2000');
    const r = await lib().claimFromHistory(account, 'perp', [
      protectionChild('ex-attach-near', {
        ref: { exchange: 'okx', marketType: 'perp', symbol: SYM2 },
        avgFillPrice: '2998',
      }),
    ]);
    expect(r.claimed).toBe(1);
    const [row] = (await conn().execute(sql`
      select parent_order_id from hoko.orders
       where exchange_order_id = 'ex-attach-near'
    `)) as unknown as Record<string, unknown>[];
    expect(row?.parent_order_id).toBe(NEAR);
  });

  /**
   * **When both candidates are within tolerance, only a clearly closer one
   * counts** (the scene actually hit on 2026-09-15: two test positions of the
   * same size within two minutes, stop-losses at 75,689 and 75,621, filled at
   * 75,572 — strict "claim only if unique" claims neither here, while the
   * answer is actually certain).
   *
   * If the difference isn't clear, still don't claim. (The rationale
   * previously written here, "Bitget order presets are position-level and a
   * later one overrides the earlier", was disproven by #1012 measurements:
   * presets apply per order and can be live at the same time; that case is
   * pinned by the next test, #1014.)
   */
  t('两个候选都落在容差里 → 明显更近的那个胜出；并列则仍然不认', async () => {
    const SYM3 = 'ADA-USDT-PERP';
    const near = '00000000-0000-4000-8000-0000000000fc';
    const far = '00000000-0000-4000-8000-0000000000fd';
    const seed = async (id: string, clid: string, price: string) => {
      await conn().execute(sql`
        insert into hoko.orders
          (id, user_id, exchange_account_id, exchange, market_type, symbol,
           exchange_order_id, client_order_id, side, type, quantity,
           filled_quantity, status, raw, created_at)
        values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYM3},
                ${`ex-${clid}`}, ${clid}, 'buy', 'market', '0.1', '0.1',
                'filled'::hoko.order_status,
                ${JSON.stringify({ tpsl: [{ ...SL_LEG, triggerPrice: price }] })}::jsonb,
                now() - interval '1 day')
      `);
    };
    // 3000 and 3006, filled at 2998: 2 from 3000, 8 from 3006 (4x) → claim
    // the 3000 one
    await seed(near, 'hkattachNear2', '3000');
    await seed(far, 'hkattachFar2', '3006');
    const child = (orderId: string, px: string) =>
      protectionChild(orderId, {
        ref: { exchange: 'okx', marketType: 'perp', symbol: SYM3 },
        avgFillPrice: px,
      });
    const r = await lib().claimFromHistory(account, 'perp', [
      child('ex-attach-near2', '2998'),
    ]);
    expect(r.claimed).toBe(1);
    const [row] = (await conn().execute(sql`
      select parent_order_id from hoko.orders
       where exchange_order_id = 'ex-attach-near2'
    `)) as unknown as Record<string, unknown>[];
    expect(row?.parent_order_id).toBe(near);

    /**
     * Test the tie side with a fresh pair of parents: the one above already
     * used up `near`, and another shot on the same contract would leave only
     * one candidate — that's the existing "unique candidate" check, not a
     * tie.
     */
    const SYM4 = 'XRP-USDT-PERP';
    const a = '00000000-0000-4000-8000-0000000000fe';
    const b = '00000000-0000-4000-8000-0000000000ff';
    for (const [id, clid] of [
      [a, 'hkattachTieA'],
      [b, 'hkattachTieB'],
    ] as const) {
      await conn().execute(sql`
        insert into hoko.orders
          (id, user_id, exchange_account_id, exchange, market_type, symbol,
           exchange_order_id, client_order_id, side, type, quantity,
           filled_quantity, status, raw, created_at)
        values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYM4},
                ${`ex-${clid}`}, ${clid}, 'buy', 'market', '0.1', '0.1',
                'filled'::hoko.order_status,
                ${JSON.stringify({ tpsl: [{ ...SL_LEG, triggerPrice: clid.endsWith('A') ? '3000' : '3006' }] })}::jsonb,
                now() - interval '1 day')
      `);
    }
    // The fill lands exactly midway (3003): equally far from both → not a
    // clear difference → fail-closed
    const tie = await lib().claimFromHistory(account, 'perp', [
      protectionChild('ex-attach-tie', {
        ref: { exchange: 'okx', marketType: 'perp', symbol: SYM4 },
        avgFillPrice: '3003',
      }),
    ]);
    expect(tie.claimed).toBe(0);
  });

  /**
   * **Presets of two same-size parents live at once** (#1014): #1012
   * measured that Bitget order presets apply per order; each add-to-position
   * creates its own tpsl and earlier ones stay as is. A at 3000, B at 3006; B
   * is hit and the market order slips to fill at 2999 — looking only at the
   * frozen declarations, the "closest" is A (1 vs 7), while A's preset is
   * still live.
   *
   * The snapshot mirror attaches per **position** to every candidate: the
   * previous round's long position had both 3000 and 3006, so A and B both
   * get 3000, both at distance 1 → tie → don't claim. Better one row short
   * than booking this close under A.
   */
  t(
    '两张同量主单的预设同时活着、快照里两条都在 → 平局不认（#1014）',
    async () => {
      const SYM = 'DOT-USDT-PERP';
      const A = '00000000-0000-4000-8000-00000010140a';
      const B = '00000000-0000-4000-8000-00000010140b';
      for (const [id, clid, price] of [
        [A, 'hkattachLiveA', '3000'],
        [B, 'hkattachLiveB', '3006'],
      ] as const) {
        await conn().execute(sql`
        insert into hoko.orders
          (id, user_id, exchange_account_id, exchange, market_type, symbol,
           exchange_order_id, client_order_id, side, type, quantity,
           filled_quantity, status, raw, created_at)
        values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYM},
                ${`ex-${clid}`}, ${clid}, 'buy', 'market', '0.1', '0.1',
                'filled'::hoko.order_status,
                ${JSON.stringify({ tpsl: [{ ...SL_LEG, triggerPrice: price }] })}::jsonb,
                now() - interval '1 day')
      `);
      }
      await conn().execute(sql`
      insert into hoko.perp_positions
        (user_id, exchange_account_id, exchange, symbol, side, margin_mode,
         data, tpsl, synced_at)
      values (${USER}, ${ACC}, 'okx', ${SYM}, 'long', 'cross',
              ${JSON.stringify({ symbol: SYM, side: 'long' })}::jsonb,
              ${JSON.stringify([
                {
                  leg: 'stopLoss',
                  orderId: 'ex-preset-a',
                  triggerPrice: '3000',
                  source: 'last',
                },
                {
                  leg: 'stopLoss',
                  orderId: 'ex-preset-b',
                  triggerPrice: '3006',
                  source: 'last',
                },
              ])}::jsonb,
              now())
    `);
      const r = await lib().claimFromHistory(account, 'perp', [
        protectionChild('ex-attach-live-b', {
          ref: { exchange: 'okx', marketType: 'perp', symbol: SYM },
          avgFillPrice: '2999',
        }),
      ]);
      expect(r.claimed).toBe(0);
    },
  );

  /**
   * Each of the three veto conditions holds on its own. Test on a different
   * contract: the cases above have left the ETH candidates "not unique +
   * already used", and testing vetoes there would be a no-op — nothing
   * claims no matter what.
   */
  t('不是只减仓 / 不是触发单 / 一张都没成交 → 三条都不认', async () => {
    const SOLO = '00000000-0000-4000-8000-0000000000f4';
    await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, quantity,
         filled_quantity, status, raw, created_at)
      values (${SOLO}, ${USER}, ${ACC}, 'okx', 'perp', 'SOL-USDT-PERP',
              'ex-solo', 'hkattach4', 'buy', 'market', '1', '1',
              'filled'::hoko.order_status,
              ${JSON.stringify({ tpsl: [SL_LEG] })}::jsonb,
              now() - interval '1 day')
    `);
    const onSol = (orderId: string, over: Partial<Order>) =>
      protectionChild(orderId, {
        ref: { exchange: 'okx', marketType: 'perp', symbol: 'SOL-USDT-PERP' },
        quantity: '1',
        filledQuantity: '1',
        ...over,
      });
    for (const [tag, over] of [
      ['ro', { reduceOnly: false }],
      ['kind', { kind: 'normal' as const }],
      ['unfilled', { filledQuantity: '0', status: 'canceled' as const }],
    ] as const) {
      const r = await lib().claimFromHistory(account, 'perp', [
        onSol(`ex-attach-no-${tag}`, over),
      ]);
      expect(r.claimed).toBe(0);
    }
    // Same contract, same parent, claimable once conditions are met — the
    // three above weren't rejected for some other reason
    const ok = await lib().claimFromHistory(account, 'perp', [
      onSol('ex-attach-sol-ok', {}),
    ]);
    expect(ok.claimed).toBe(1);
  });

  /**
   * **Root-cause regression for Issue #344: repriced protection legs**.
   *
   * Live instance: a short opened at 127.75, the user kept raising the
   * stop-loss, and it finally triggered at 127.436. But `orders.raw.tpsl`
   * still held the 128.39 declared at placement — position-level amend
   * (`amendPerpPositionTpsl`) **writes nothing locally**. |127.436 − 128.39|
   * / 128.39 = 0.74%, beyond the 0.5% fingerprint tolerance → candidate
   * rejected → not claimed → order row, fill attribution and notification
   * vanish together. **A fingerprint that breaks after one reprice is no
   * fingerprint.**
   *
   * The fix adds a second fingerprint source: the legs that position "has
   * attached right now" in the previous round's position snapshot
   * (`perp_positions.tpsl`; claiming runs before the snapshot rebuild, so it
   * necessarily reads the previous round's copy).
   */
  t('止损改过价：冻结值对不上，靠上一轮快照里挂着的那条腿认回来', async () => {
    const SHORT_PARENT = '00000000-0000-4000-8000-000000000155';
    const SYM6 = 'SOXL-USDT-PERP';
    // Parents here and below are dated relative to now: claiming only looks
    // back 30 days (claim-orders.ts), and a fixed 2026-09-20 fell out of the
    // window on 2026-10-20, turning these red with no code change
    await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, quantity,
         filled_quantity, status, raw, created_at)
      values (${SHORT_PARENT}, ${USER}, ${ACC}, 'okx', 'perp', ${SYM6},
              'ex-soxl-parent', 'hkattachSoxl', 'sell', 'limit', '26', '26',
              'filled'::hoko.order_status,
              ${JSON.stringify({
                tpsl: [
                  { leg: 'takeProfit', source: 'mark', triggerPrice: '126.47' },
                  { leg: 'stopLoss', source: 'mark', triggerPrice: '128.39' },
                ],
              })}::jsonb,
              now() - interval '1 day')
    `);
    /**
     * Child: SL leg triggered, filled at 127.436 — 0.74% from the frozen
     * 128.39, outside tolerance
     */
    const child = exchangeOrder({
      orderId: 'ex-soxl-stop',
      ref: { exchange: 'okx', marketType: 'perp', symbol: SYM6 },
      clientOrderId: '1485749533875355700',
      kind: 'trigger',
      triggerLeg: 'sl',
      side: 'buy',
      reduceOnly: true,
      quantity: '26',
      filledQuantity: '26',
      avgFillPrice: '127.436',
      createdTs: Date.now(),
      updatedTs: Date.now(),
    });

    // ① With no position snapshot (or no protection legs in it), still **not
    //    claimed** — the frozen value really doesn't match. This also proves
    //    the claim below is the second source's doing, not a wholesale
    //    loosening of the criterion
    const before = await lib().claimFromHistory(account, 'perp', [child]);
    expect(before.claimed).toBe(0);

    // ② In the previous round's snapshot, that short position has a stop-loss
    //    at 127.44 (the value after the user raised it)
    await conn().execute(sql`
      insert into hoko.perp_positions
        (user_id, exchange_account_id, exchange, symbol, side, margin_mode,
         data, tpsl, synced_at)
      values (${USER}, ${ACC}, 'okx', ${SYM6}, 'short', 'cross',
              ${JSON.stringify({ symbol: SYM6, side: 'short' })}::jsonb,
              ${JSON.stringify([
                {
                  leg: 'stopLoss',
                  orderId: 'ex-leg-1',
                  triggerPrice: '127.44',
                  source: 'mark',
                  execution: 'limit',
                },
              ])}::jsonb,
              now())
    `);
    const after = await lib().claimFromHistory(account, 'perp', [child]);
    expect(after.claimed).toBe(1);
    const [row] = (await conn().execute(sql`
      select parent_order_id from hoko.orders
       where exchange_order_id = 'ex-soxl-stop'
    `)) as unknown as Record<string, unknown>[];
    expect(row?.parent_order_id).toBe(SHORT_PARENT);
    const [note] = (await conn().execute(sql`
      select title from hoko.notifications
       where user_id = ${USER} and dedupe_key like '%:ex-soxl-stop'
    `)) as unknown as Record<string, unknown>[];
    expect(String(note?.title)).toContain('止损已触发');
  });

  /**
   * **Regression for Issue #344**: the exchange returned an order type we've
   * never seen, so `kind` lands as `undefined`.
   *
   * The first check used to hard-code `kind === 'trigger'`, treating "can't
   * tell" and "not a trigger order" as the same thing, so the whole key
   * silently failed — order row, fill attribution and notification **vanish
   * together**, and the user can't even see the close (instance: a TP child
   * on Bitget live; the `delegateType` enum has nearly a hundred values and
   * keeps growing, and "symmetrically inferring" the other side from
   * measured values is bound to miss some).
   *
   * Now "unknown" is treated the same as "is a trigger order"; only **known**
   * non-trigger kinds are kept out (the `kind: 'normal'` in the previous case
   * is that gate; the two cases together form the whole picture).
   */
  t('没见过的委托类型（kind 未知）→ 照样认得回来，且说得出是止盈', async () => {
    const TP_PARENT = '00000000-0000-4000-8000-000000000144';
    const SYM5 = 'LINK-USDT-PERP';
    await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, quantity,
         filled_quantity, status, raw, created_at)
      values (${TP_PARENT}, ${USER}, ${ACC}, 'okx', 'perp', ${SYM5},
              'ex-link-parent', 'hkattachTp', 'buy', 'market', '5', '5',
              'filled'::hoko.order_status,
              ${JSON.stringify({
                tpsl: [
                  {
                    leg: 'takeProfit',
                    triggerPrice: '30',
                    source: 'last',
                    carrier: 'native',
                  },
                ],
              })}::jsonb,
              now() - interval '1 day')
    `);
    const r = await lib().claimFromHistory(account, 'perp', [
      exchangeOrder({
        orderId: 'ex-attach-tp-unknown-kind',
        ref: { exchange: 'okx', marketType: 'perp', symbol: SYM5 },
        // Numeric id made up by the exchange: neither id key matches
        clientOrderId: '1483189022470062081',
        // ⚠️ This is the regression point: **no kind**
        side: 'sell',
        reduceOnly: true,
        quantity: '5',
        filledQuantity: '5',
        avgFillPrice: '30',
        createdTs: Date.now(),
        updatedTs: Date.now(),
      }),
    ]);
    expect(r.claimed).toBe(1);
    const [row] = (await conn().execute(sql`
      select parent_order_id from hoko.orders
       where exchange_order_id = 'ex-attach-tp-unknown-kind'
    `)) as unknown as Record<string, unknown>[];
    expect(row?.parent_order_id).toBe(TP_PARENT);
    /**
     * The leg type is recovered by **price inference** (the child can't say
     * itself): the parent declared only the TP leg, so the answer is
     * certain. Copy saying the opposite would error nowhere; the user would
     * just think they're losing money.
     */
    const [note] = (await conn().execute(sql`
      select title from hoko.notifications
       where user_id = ${USER}
         and dedupe_key like '%:ex-attach-tp-unknown-kind'
    `)) as unknown as Record<string, unknown>[];
    expect(String(note?.title)).toContain('止盈已触发');
  });

  /**
   * **Attached-later protection** (Issue #347): no leg was declared at
   * placement; protection was attached afterwards — via the position panel's
   * attach, or by the user directly in the exchange app. Such a parent's
   * `orders.raw.tpsl` is empty, so it **never even enters the candidate
   * set**: it's not that the fingerprint doesn't match (the half #346 fixed),
   * there's no candidate at all.
   *
   * #346 wired "the legs this position has attached right now in the previous
   * round's snapshot" in as a second **fingerprint source**, but still used
   * the first source as the **candidate gate** — the two ends disagreed, and
   * the second source never got a turn at the very orders it was meant to
   * rescue. This case pins that the candidate gate also honors the second
   * source.
   *
   * ⚠️ It also pins a new exception to the ownership basis: the mirror is
   * read back from the exchange, and `positionTpslLeg` can't tell "who placed
   * this leg" (`clientOrderId` exists only on OKX), so what's claimed here
   * may be protection the user placed in the exchange app. The reason to
   * claim it is that the position is visible in the app — otherwise the
   * position vanishes into thin air with not one row in order history to
   * explain it.
   */
  t(
    '补挂的保护：主单一条腿都没申报过，靠快照里挂着的那条腿认回来（#347）',
    async () => {
      const LATE = '00000000-0000-4000-8000-000000000156';
      const TPL = '00000000-0000-4000-8000-000000000158';
      const SYM7 = 'ARB-USDT-PERP';
      await conn().execute(sql`
      insert into hoko.tpsl_templates (id, user_id, name, scope, version)
      values (${TPL}, ${USER}, '补挂用例', 'perp'::hoko.template_scope, 1)
    `);
      /**
       * Parent: **no protection attached** at placement (no tpsl entry in
       * raw), but it does carry strategy attribution itself — what's pinned
       * below is precisely "this later-attached protection doesn't count
       * toward its template".
       */
      await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, quantity,
         filled_quantity, status, margin_mode, template_id, template_version,
         raw, created_at)
      values (${LATE}, ${USER}, ${ACC}, 'okx', 'perp', ${SYM7},
              'ex-arb-parent', 'hkattachArb', 'buy', 'market', '30', '30',
              'filled'::hoko.order_status, 'isolated', ${TPL}, 1,
              '{}'::jsonb, now() - interval '1 day')
    `);
      /** Child: SL leg triggered, filled at 0.7412 */
      const child2 = exchangeOrder({
        orderId: 'ex-arb-stop',
        ref: { exchange: 'okx', marketType: 'perp', symbol: SYM7 },
        clientOrderId: '1485749533875355701',
        kind: 'trigger',
        triggerLeg: 'sl',
        side: 'sell',
        reduceOnly: true,
        quantity: '30',
        filledQuantity: '30',
        avgFillPrice: '0.7412',
        createdTs: Date.now(),
        updatedTs: Date.now(),
      });

      // ① No snapshot = both sources empty → this parent is not a candidate;
      //    correctly not claimed
      const before = await lib().claimFromHistory(account, 'perp', [child2]);
      expect(before.claimed).toBe(0);

      // ② In the previous round's snapshot this long position has a stop-loss
      //    at 0.7415 (the attached one)
      await conn().execute(sql`
      insert into hoko.perp_positions
        (user_id, exchange_account_id, exchange, symbol, side, margin_mode,
         data, tpsl, synced_at)
      values (${USER}, ${ACC}, 'okx', ${SYM7}, 'long', 'cross',
              ${JSON.stringify({ symbol: SYM7, side: 'long' })}::jsonb,
              ${JSON.stringify([
                {
                  leg: 'stopLoss',
                  orderId: 'ex-leg-arb',
                  triggerPrice: '0.7415',
                  source: 'mark',
                  execution: 'market',
                },
              ])}::jsonb,
              now())
    `);
      const after = await lib().claimFromHistory(account, 'perp', [child2]);
      expect(after.claimed).toBe(1);
      const [row] = (await conn().execute(sql`
      select parent_order_id, template_id, origin, margin_mode
        from hoko.orders where exchange_order_id = 'ex-arb-stop'
    `)) as unknown as Record<string, unknown>[];
      expect(row?.parent_order_id).toBe(LATE);
      expect(row?.origin).toBe('exchange');
      /**
       * **Strategy attribution stays empty**: this protection leg was attached
       * later (possibly even by the user in the exchange app) and has nothing
       * to do with the template this parent originally used. Copying it over
       * would make a review grouped by strategy count a close unrelated to
       * that strategy toward that template's record — and nothing anywhere
       * would report the error.
       */
      expect(row?.template_id).toBeNull();
      // Environment and margin mode are inherited as usual: they're facts
      // about "what this position is", not strategy attribution
      expect(row?.margin_mode).toBe('isolated');
      const [note] = (await conn().execute(sql`
      select title from hoko.notifications
       where user_id = ${USER} and dedupe_key like '%:ex-arb-stop'
    `)) as unknown as Record<string, unknown>[];
      expect(String(note?.title)).toContain('止损已触发');
    },
  );

  /**
   * Loosening the candidate gate **does not mean** loosening the
   * fingerprint: a leg in the mirror whose trigger price is far from the
   * fill price is still not claimed. Without this case, the one above could
   * be turned green by "raising the 0.5% tolerance / removing the section"
   * unnoticed — which would make every historical parent on the same
   * contract a candidate.
   */
  t('镜像里有腿但触发价对不上 → 仍旧不认', async () => {
    const FAR = '00000000-0000-4000-8000-000000000157';
    const SYM8 = 'OP-USDT-PERP';
    await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, quantity,
         filled_quantity, status, raw, created_at)
      values (${FAR}, ${USER}, ${ACC}, 'okx', 'perp', ${SYM8},
              'ex-op-parent', 'hkattachOp', 'buy', 'market', '40', '40',
              'filled'::hoko.order_status, '{}'::jsonb,
              now() - interval '1 day')
    `);
    await conn().execute(sql`
      insert into hoko.perp_positions
        (user_id, exchange_account_id, exchange, symbol, side, margin_mode,
         data, tpsl, synced_at)
      values (${USER}, ${ACC}, 'okx', ${SYM8}, 'long', 'cross',
              ${JSON.stringify({ symbol: SYM8, side: 'long' })}::jsonb,
              ${JSON.stringify([
                {
                  leg: 'stopLoss',
                  orderId: 'ex-leg-op',
                  triggerPrice: '1.80',
                  source: 'mark',
                  execution: 'market',
                },
              ])}::jsonb,
              now())
    `);
    // Filled at 1.55: 14% from that 1.80 stop-loss, far outside the 0.5%
    // tolerance
    const r = await lib().claimFromHistory(account, 'perp', [
      exchangeOrder({
        orderId: 'ex-op-stop',
        ref: { exchange: 'okx', marketType: 'perp', symbol: SYM8 },
        clientOrderId: '1485749533875355702',
        kind: 'trigger',
        triggerLeg: 'sl',
        side: 'sell',
        reduceOnly: true,
        quantity: '40',
        filledQuantity: '40',
        avgFillPrice: '1.55',
        createdTs: Date.now(),
        updatedTs: Date.now(),
      }),
    ]);
    expect(r.claimed).toBe(0);
  });
  /**
   * **#397 path A: repriced, but the snapshot isn't built yet**.
   *
   * "Open → amend SL → trigger" all within one sync interval: the frozen
   * declaration is the old price (1.5% off, beyond tolerance), the mirror
   * patch has no row to patch, and the amended price exists only in
   * perp_tpsl_amendments. Numbers from Bitget demo trading measurements on
   * 2026-09-23.
   */
  t(
    '改后的价只在改单审计里 → 靠第三个指纹源认回来；时刻与方向对不上的改单不算',
    async () => {
      const PA = '00000000-0000-4000-8000-000000000397';
      const SYMA = 'AMDCLM-USDT-PERP';
      await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, quantity,
         filled_quantity, status, raw, created_at)
      values (${PA}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMA},
              'ex-amdclm-parent', 'hkamdclm', 'buy', 'market', '0.01', '0.01',
              'filled'::hoko.order_status,
              ${JSON.stringify({
                tpsl: [
                  { leg: 'stopLoss', source: 'mark', triggerPrice: '2681.54' },
                ],
              })}::jsonb,
              now() - interval '10 minutes')
    `);
      const child = exchangeOrder({
        orderId: 'ex-amdclm-stop',
        ref: { exchange: 'okx', marketType: 'perp', symbol: SYMA },
        clientOrderId: '1486650086700511232',
        kind: 'trigger',
        triggerLeg: 'sl',
        side: 'sell',
        reduceOnly: true,
        quantity: '0.01',
        filledQuantity: '0.01',
        avgFillPrice: '2721.99',
        createdTs: Date.now(),
        updatedTs: Date.now(),
      });
      const amend = async (over: {
        side: 'long' | 'short' | null;
        at: string;
      }) => {
        await conn().execute(sql`
        insert into hoko.perp_tpsl_amendments
          (user_id, exchange_account_id, exchange, symbol, position_side,
           target, exchange_order_id, leg, before, after, outcome, created_at)
        values (${USER}, ${ACC}, 'okx', ${SYMA}, ${over.side},
                'position_leg', 'prot-amdclm', 'stopLoss',
                ${JSON.stringify({ triggerPrice: '2681.54', source: 'mark', execution: 'market' })}::jsonb,
                ${JSON.stringify({ triggerPrice: '2722.37', source: 'mark', execution: 'market' })}::jsonb,
                'accepted', ${over.at}::timestamptz)
      `);
      };

      // ① No amendment row: frozen value off, no snapshot → not claimed
      //    (proves what follows is the third source's doing)
      expect(
        (await lib().claimFromHistory(account, 'perp', [child])).claimed,
      ).toBe(0);
      // ② Wrong side (an amend on the short position), ③ amend later than the
      //    trigger → neither counts
      await amend({
        side: 'short',
        at: new Date(Date.now() - 60_000).toISOString(),
      });
      await amend({
        side: 'long',
        at: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
      expect(
        (await lib().claimFromHistory(account, 'perp', [child])).claimed,
      ).toBe(0);
      // ④ The amend before the trigger with undeterminable side → claimed
      await amend({
        side: null,
        at: new Date(Date.now() - 60_000).toISOString(),
      });
      expect(
        (await lib().claimFromHistory(account, 'perp', [child])).claimed,
      ).toBe(1);
      const [row] = (await conn().execute(sql`
      select parent_order_id from hoko.orders
       where exchange_order_id = 'ex-amdclm-stop'
    `)) as unknown as Record<string, unknown>[];
      expect(row?.parent_order_id).toBe(PA);
    },
  );

  /**
   * **#397 path B: an already-closed old parent collides as a candidate**.
   *
   * The mirror and the amendment audit are both position-level, so parents
   * within 30 days on the same (contract, side) get the same fingerprint; two
   * same-size parents → equidistant tie → claim refused. The old parent's
   * lots were fully closed before the trigger; it can't be the position this
   * child hit.
   */
  t(
    '旧父单的批次在触发前已平完 → 不再是候选；平在触发之后的不排除',
    async () => {
      const POLD = '00000000-0000-4000-8000-0000000003a1';
      const PNEW = '00000000-0000-4000-8000-0000000003a2';
      const SYMB = 'LOTCLM-USDT-PERP';
      for (const [id, clid, ago] of [
        [POLD, 'hklotold', '20 minutes'],
        [PNEW, 'hklotnew', '10 minutes'],
      ] as const) {
        await conn().execute(sql`
        insert into hoko.orders
          (id, user_id, exchange_account_id, exchange, market_type, symbol,
           exchange_order_id, client_order_id, side, type, quantity,
           filled_quantity, status, raw, created_at)
        values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMB},
                ${`ex-${clid}`}, ${clid}, 'buy', 'market', '0.01', '0.01',
                'filled'::hoko.order_status,
                ${JSON.stringify({
                  tpsl: [
                    {
                      leg: 'stopLoss',
                      source: 'mark',
                      triggerPrice: '2681.54',
                    },
                  ],
                })}::jsonb,
                now() - ${ago}::interval)
      `);
      }
      // An amend on the current position: both parents opened before it, so
      // both get this fingerprint
      await conn().execute(sql`
      insert into hoko.perp_tpsl_amendments
        (user_id, exchange_account_id, exchange, symbol, position_side,
         target, exchange_order_id, leg, before, after, outcome, created_at)
      values (${USER}, ${ACC}, 'okx', ${SYMB}, 'long', 'position_leg',
              'prot-lotclm', 'stopLoss', null,
              ${JSON.stringify({ triggerPrice: '2722.37', source: 'mark', execution: 'market' })}::jsonb,
              'accepted', now() - interval '1 minute')
    `);
      const child = exchangeOrder({
        orderId: 'ex-lotclm-stop',
        ref: { exchange: 'okx', marketType: 'perp', symbol: SYMB },
        clientOrderId: '1486651242436784129',
        kind: 'trigger',
        triggerLeg: 'sl',
        side: 'sell',
        reduceOnly: true,
        quantity: '0.01',
        filledQuantity: '0.01',
        avgFillPrice: '2721.99',
        createdTs: Date.now(),
        updatedTs: Date.now(),
      });
      // ① Two equidistant same-size parents → claim refused (exactly the scene
      //    hit in the smoke test before the fix)
      expect(
        (await lib().claimFromHistory(account, 'perp', [child])).claimed,
      ).toBe(0);

      const lot = async (closedAt: string) => {
        await conn().execute(
          sql`delete from hoko.position_lots where order_id = ${POLD}`,
        );
        await conn().execute(sql`
        insert into hoko.position_lots
          (user_id, exchange_account_id, exchange, market_type, symbol, side,
           source, open_qty, remaining_qty, order_id, opened_at, closed_at)
        values (${USER}, ${ACC}, 'okx', 'perp', ${SYMB}, 'long', 'hoko',
                '0.01', '0', ${POLD}, now() - interval '20 minutes',
                ${closedAt}::timestamptz)
      `);
      };
      // ② The old parent's lot closed **after** the trigger (= closed by this
      //    very child) → not excluded, still a tie
      await lot(new Date(Date.now() + 60_000).toISOString());
      expect(
        (await lib().claimFromHistory(account, 'perp', [child])).claimed,
      ).toBe(0);
      // ③ Closed before the trigger → old parent out, new parent unique
      await lot(new Date(Date.now() - 5 * 60_000).toISOString());
      expect(
        (await lib().claimFromHistory(account, 'perp', [child])).claimed,
      ).toBe(1);
      const [row] = (await conn().execute(sql`
      select parent_order_id from hoko.orders
       where exchange_order_id = 'ex-lotclm-stop'
    `)) as unknown as Record<string, unknown>[];
      expect(row?.parent_order_id).toBe(PNEW);
    },
  );

  /**
   * **#422: a limit TP repriced in the app, resting several rounds after
   * trigger before filling**.
   *
   * The leg vanishes from the mirror the moment it triggers, so by the time
   * the exchange-placed child fills and reaches the claim, the mirror is
   * empty; changes in the app don't go into the amendment audit; the frozen
   * declaration is the pre-amend price. Only the sightings can testify.
   * Numbers from a 2026-09-24 production instance (Bitget WLD: declared
   * 0.4085, changed in the app to 0.411x, filled at 0.4114).
   */
  t(
    '改后的价只在目击记录里 → 靠第四个指纹源认回来并发止盈通知；时刻与方向对不上的目击不算',
    async () => {
      const PW = '00000000-0000-4000-8000-000000000422';
      const SYMW = 'SIGHTCLM-USDT-PERP';
      await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, quantity,
         filled_quantity, status, raw, created_at)
      values (${PW}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMW},
              'ex-sightclm-parent', 'hksightclm', 'buy', 'limit', '7455',
              '7455', 'filled'::hoko.order_status,
              ${JSON.stringify({
                tpsl: [
                  {
                    leg: 'takeProfit',
                    source: 'last',
                    triggerPrice: '0.4085',
                    orderPrice: '0.4085',
                  },
                ],
              })}::jsonb,
              now() - interval '40 minutes')
    `);
      const child = exchangeOrder({
        orderId: 'ex-sightclm-tp',
        ref: { exchange: 'okx', marketType: 'perp', symbol: SYMW },
        clientOrderId: '1486846402047528960',
        kind: 'trigger',
        triggerLeg: 'tp',
        side: 'sell',
        type: 'limit',
        reduceOnly: true,
        quantity: '7455',
        filledQuantity: '7455',
        price: '0.4114',
        avgFillPrice: '0.4114',
        // Trigger (child creation) 6 minutes ago, filled just now — the
        // mirror has been rebuilt several rounds in between
        createdTs: Date.now() - 6 * 60_000,
        updatedTs: Date.now(),
      });
      const { recordTpslLegSightings } = await import(
        '../apps/api/src/lib/tpsl-leg-sightings'
      );
      const sight = async (
        side: 'long' | 'short',
        trigger: string,
        at: number,
      ) => {
        await conn().transaction(async (tx) => {
          await recordTpslLegSightings(
            tx as never,
            ACC,
            new Map([
              [
                `${SYMW}|${side}`,
                [
                  {
                    leg: 'takeProfit' as const,
                    orderId: 'prot-sightclm',
                    triggerPrice: trigger,
                    source: 'last' as const,
                    execution: 'limit' as const,
                    orderPrice: trigger,
                  },
                ],
              ],
            ]),
            new Date(at),
          );
        });
      };

      // ① No sightings: frozen value 0.71% off, mirror empty → not claimed
      //    (proves what follows is the fourth source's doing)
      expect(
        (await lib().claimFromHistory(account, 'perp', [child])).claimed,
      ).toBe(0);
      // ② A sighting on the short side, ③ one that stopped appearing before
      //    the parent opened, ④ one first seen only after the trigger → none
      //    count
      await sight('short', '0.4112', Date.now() - 20 * 60_000);
      await sight('long', '0.4113', Date.now() - 60 * 60_000);
      await sight('long', '0.4115', Date.now() - 60_000);
      expect(
        (await lib().claimFromHistory(account, 'perp', [child])).claimed,
      ).toBe(0);
      // ⑤ Seen after open and before trigger (the pre-reprice 0.4085 version
      //    too) → claimed
      await sight('long', '0.4085', Date.now() - 35 * 60_000);
      await sight('long', '0.4112', Date.now() - 20 * 60_000);
      await sight('long', '0.4112', Date.now() - 7 * 60_000);
      expect(
        (await lib().claimFromHistory(account, 'perp', [child])).claimed,
      ).toBe(1);

      const [row] = (await conn().execute(sql`
      select parent_order_id from hoko.orders
       where exchange_order_id = 'ex-sightclm-tp'
    `)) as unknown as Record<string, unknown>[];
      expect(row?.parent_order_id).toBe(PW);
      // Seeing the same leg again only advances last_seen_at; no new row
      const [s] = (await conn().execute(sql`
      select count(*)::int as n,
             min(first_seen_at) < max(last_seen_at) as spans
        from hoko.perp_tpsl_leg_sightings
       where exchange_account_id = ${ACC} and symbol = ${SYMW}
         and position_side = 'long' and trigger_price = '0.4112'
    `)) as unknown as Record<string, unknown>[];
      expect(s?.n).toBe(1);
      expect(s?.spans).toBe(true);
      const [n] = (await conn().execute(sql`
      select count(*)::int as n from hoko.notifications
       where user_id = ${USER} and category = 'tpsl'
         and title like ${'%SIGHTCLM%'}
    `)) as unknown as Record<string, unknown>[];
      expect(n?.n).toBe(1);
    },
  );

  /**
   * **#423: a limit leg rests on the book and fills at its order price**.
   * Measured on Bitget demo trading (2026-09-24): after a limit TP triggers,
   * the exchange places a limit order at tpLimitPrice as is
   * (pos_profit_limit); if it doesn't cross it rests and finally fills at
   * the order price — how far from the trigger price depends on how far the
   * user set it.
   */
  t(
    '限价腿按委托价成交 → 委托价也是指纹；市价腿没有委托价可比，仍不认',
    async () => {
      const PL = '00000000-0000-4000-8000-000000000423';
      const SYML = 'LIMITCLM-USDT-PERP';
      const seedParent = async (legs: unknown[]) => {
        await conn().execute(sql`delete from hoko.orders where id = ${PL}`);
        await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, quantity,
         filled_quantity, status, raw, created_at)
      values (${PL}, ${USER}, ${ACC}, 'okx', 'perp', ${SYML},
              'ex-limitclm-parent', 'hklimitclm', 'buy', 'limit', '100',
              '100', 'filled'::hoko.order_status,
              ${JSON.stringify({ tpsl: legs })}::jsonb,
              now() - interval '10 minutes')
    `);
      };
      const child = exchangeOrder({
        orderId: 'ex-limitclm-tp',
        ref: { exchange: 'okx', marketType: 'perp', symbol: SYML },
        clientOrderId: '1486871203373543424',
        kind: 'trigger',
        triggerLeg: 'tp',
        side: 'sell',
        type: 'limit',
        reduceOnly: true,
        quantity: '100',
        filledQuantity: '100',
        price: '0.4120',
        // Trigger 0.4085, order 0.4120: 0.86% apart, beyond the 0.5% tolerance
        avgFillPrice: '0.4120',
        createdTs: Date.now() - 60_000,
        updatedTs: Date.now(),
      });
      // ① Market leg (no order price): only the trigger price to compare →
      //    not claimed
      await seedParent([
        {
          leg: 'takeProfit',
          source: 'last',
          execution: 'market',
          triggerPrice: '0.4085',
        },
      ]);
      expect(
        (await lib().claimFromHistory(account, 'perp', [child])).claimed,
      ).toBe(0);
      // ② The same leg as a limit with order price 0.4120 → claimed
      await seedParent([
        {
          leg: 'takeProfit',
          source: 'last',
          execution: 'limit',
          triggerPrice: '0.4085',
          orderPrice: '0.4120',
        },
      ]);
      expect(
        (await lib().claimFromHistory(account, 'perp', [child])).claimed,
      ).toBe(1);
      const [row] = (await conn().execute(sql`
      select parent_order_id from hoko.orders
       where exchange_order_id = 'ex-limitclm-tp'
    `)) as unknown as Record<string, unknown>[];
      expect(row?.parent_order_id).toBe(PL);
    },
  );

  /**
   * **Lots fully closed ≠ position at zero** (release #401 review). The
   * ledger closes FIFO: with an old and a new parent both holding, the user
   * manually closes one share and the old parent's lot is what gets closed,
   * yet the position isn't zero and the attached protection may well still
   * be the old parent's. Excluding the old parent by lots at this point is
   * guessing — guess wrong and a close is booked under another order's
   * strategy. Exclude only when the whole (contract, side) went to zero at
   * the moment the old parent finished closing.
   */
  t(
    '旧父单批次按 FIFO 平完、但同向仓位没归零 → 不排除；归零之后才开的新仓 → 排除',
    async () => {
      const POLD = '00000000-0000-4000-8000-0000000003b1';
      const PNEW = '00000000-0000-4000-8000-0000000003b2';
      const SYMF = 'LOTFIFO-USDT-PERP';
      const parent = async (id: string, clid: string, ago: string) => {
        await conn().execute(sql`
        insert into hoko.orders
          (id, user_id, exchange_account_id, exchange, market_type, symbol,
           exchange_order_id, client_order_id, side, type, quantity,
           filled_quantity, status, raw, created_at)
        values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMF},
                ${`ex-${clid}`}, ${clid}, 'buy', 'market', '0.01', '0.01',
                'filled'::hoko.order_status,
                ${JSON.stringify({
                  tpsl: [
                    {
                      leg: 'stopLoss',
                      source: 'mark',
                      triggerPrice: '2722.37',
                    },
                  ],
                })}::jsonb,
                now() - ${ago}::interval)
      `);
      };
      const lot = async (
        orderId: string,
        openedAgo: string,
        closedAgo: string | null,
      ) => {
        await conn().execute(sql`
        insert into hoko.position_lots
          (user_id, exchange_account_id, exchange, market_type, symbol, side,
           source, open_qty, remaining_qty, order_id, opened_at, closed_at)
        values (${USER}, ${ACC}, 'okx', 'perp', ${SYMF}, 'long', 'hoko',
                '0.01', ${closedAgo === null ? '0.01' : '0'}, ${orderId},
                now() - ${openedAgo}::interval,
                ${closedAgo === null ? null : sql`now() - ${closedAgo}::interval`})
      `);
      };
      const child = (orderId: string, clientOrderId: string) =>
        exchangeOrder({
          orderId,
          ref: { exchange: 'okx', marketType: 'perp', symbol: SYMF },
          clientOrderId,
          kind: 'trigger',
          triggerLeg: 'sl',
          side: 'sell',
          reduceOnly: true,
          quantity: '0.01',
          filledQuantity: '0.01',
          avgFillPrice: '2721.99',
          createdTs: Date.now(),
          updatedTs: Date.now(),
        });

      // ① Both holding (opened at -20 / -10), one share closed manually at
      //   -5, FIFO closes POLD's lot; PNEW's lot is still open → position not
      //   zero → POLD not excluded → equidistant tie, claim refused
      await parent(POLD, 'hkfifoold', '20 minutes');
      await parent(PNEW, 'hkfifonew', '10 minutes');
      await lot(POLD, '20 minutes', '5 minutes');
      await lot(PNEW, '10 minutes', null);
      expect(
        (
          await lib().claimFromHistory(account, 'perp', [
            child('ex-lotfifo-stop1', '1486651242436785001'),
          ])
        ).claimed,
      ).toBe(0);

      // ② POLD fully closed before PNEW opened (position zero at that moment)
      //   → excluded → PNEW unique
      await conn().execute(
        sql`delete from hoko.position_lots where order_id = ${POLD}`,
      );
      await lot(POLD, '20 minutes', '15 minutes');
      expect(
        (
          await lib().claimFromHistory(account, 'perp', [
            child('ex-lotfifo-stop2', '1486651242436785002'),
          ])
        ).claimed,
      ).toBe(1);
      const [row] = (await conn().execute(sql`
      select parent_order_id from hoko.orders
       where exchange_order_id = 'ex-lotfifo-stop2'
    `)) as unknown as Record<string, unknown>[];
      expect(row?.parent_order_id).toBe(PNEW);
    },
  );

  /**
   * **#524: "fully closed" means an interval, not the instant of the close**.
   *
   * The shape measured on Bitget demo trading 2026-09-26: at the moment old
   * parent POLD closed, another lot (OVL's) happened to be open overlapping
   * it; seconds later OVL closed too and the position went to zero. Looking
   * only at "was the position zero at the instant POLD closed" says no, and
   * POLD stays in the candidate pool forever; it also inherits the amendment
   * audit on the later new position PNEW, equidistant with PNEW → after a
   * repriced stop-loss triggers, the claim can't recover it.
   *
   * The counterexample (①) is the same set of parents, except OVL stays open
   * until after PNEW opens — the position never broke from POLD's open to
   * the trigger, POLD really could own that protection, and it must still
   * fail-closed.
   */
  t(
    '老主单平仓瞬间有重叠批次、之后归零过 → 排除只认新单；一直没归零 → 仍拒认',
    async () => {
      const POLD = '00000000-0000-4000-8000-000000000524';
      const POVL = '00000000-0000-4000-8000-000000000525';
      const PNEW = '00000000-0000-4000-8000-000000000526';
      const SYMI = 'FLATGAP-USDT-PERP';
      const parent = async (id: string, clid: string, ago: string) => {
        await conn().execute(sql`
        insert into hoko.orders
          (id, user_id, exchange_account_id, exchange, market_type, symbol,
           exchange_order_id, client_order_id, side, type, quantity,
           filled_quantity, status, raw, created_at)
        values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMI},
                ${`ex-${clid}`}, ${clid}, 'buy', 'market', '0.01', '0.01',
                'filled'::hoko.order_status,
                ${JSON.stringify({
                  tpsl: [
                    { leg: 'stopLoss', source: 'mark', triggerPrice: '2600' },
                  ],
                })}::jsonb,
                now() - ${ago}::interval)
      `);
      };
      const lot = async (
        orderId: string,
        openedAgo: string,
        closedAgo: string | null,
      ) => {
        await conn().execute(
          sql`delete from hoko.position_lots where order_id = ${orderId}`,
        );
        await conn().execute(sql`
        insert into hoko.position_lots
          (user_id, exchange_account_id, exchange, market_type, symbol, side,
           source, open_qty, remaining_qty, order_id, opened_at, closed_at)
        values (${USER}, ${ACC}, 'okx', 'perp', ${SYMI}, 'long', 'hoko',
                '0.01', ${closedAgo === null ? '0.01' : '0'}, ${orderId},
                now() - ${openedAgo}::interval,
                ${closedAgo === null ? null : sql`now() - ${closedAgo}::interval`})
      `);
      };
      const child = (orderId: string, clientOrderId: string) =>
        exchangeOrder({
          orderId,
          ref: { exchange: 'okx', marketType: 'perp', symbol: SYMI },
          clientOrderId,
          kind: 'trigger',
          triggerLeg: 'sl',
          side: 'sell',
          reduceOnly: true,
          quantity: '0.01',
          filledQuantity: '0.01',
          avgFillPrice: '2689.71',
          createdTs: Date.now(),
          updatedTs: Date.now(),
        });

      await parent(POLD, 'hkflatold', '60 minutes');
      await parent(POVL, 'hkflatovl', '51 minutes');
      await parent(PNEW, 'hkflatnew', '10 minutes');
      // The stop-loss amended repeatedly on the new position (position-level):
      // all three parents opened before it and all inherit it
      await conn().execute(sql`
      insert into hoko.perp_tpsl_amendments
        (user_id, exchange_account_id, exchange, symbol, position_side,
         target, exchange_order_id, leg, before, after, outcome, created_at)
      values (${USER}, ${ACC}, 'okx', ${SYMI}, 'long', 'position_leg',
              'prot-flatgap', 'stopLoss', null,
              ${JSON.stringify({ triggerPrice: '2690.30', source: 'mark', execution: 'market' })}::jsonb,
              'accepted', now() - interval '1 minute')
    `);
      // POLD opened at -60, closed at -50; at that moment OVL (opened -51) is
      // still open
      await lot(POLD, '60 minutes', '50 minutes');
      await lot(PNEW, '10 minutes', null);

      // ① OVL stays open until after PNEW opens (closed only at -5): position
      //    never zero → POLD not excluded → claim refused
      await lot(POVL, '51 minutes', '5 minutes');
      expect(
        (
          await lib().claimFromHistory(account, 'perp', [
            child('ex-flatgap-stop1', '1487548005035167001'),
          ])
        ).claimed,
      ).toBe(0);

      // ② OVL closed at -48 (position zero), PNEW is a new position opened
      //   after zero → POLD and OVL both excluded → only PNEW claimed. Before
      //   the fix this was 0: OVL was open at the instant POLD closed, judged
      //   "not zero"
      await lot(POVL, '51 minutes', '48 minutes');
      expect(
        (
          await lib().claimFromHistory(account, 'perp', [
            child('ex-flatgap-stop2', '1487548005035167002'),
          ])
        ).claimed,
      ).toBe(1);
      const [row] = (await conn().execute(sql`
      select parent_order_id from hoko.orders
       where exchange_order_id = 'ex-flatgap-stop2'
    `)) as unknown as Record<string, unknown>[];
      expect(row?.parent_order_id).toBe(PNEW);
    },
  );
});

/**
 * **Parent candidates go by filled quantity, not status** (Issue #556).
 *
 * An opening order whose remainder was canceled after a partial fill (IOC
 * remainder canceled on the spot, GTC canceled manually) or that expired
 * lands locally as `canceled` / `expired` with `filled_quantity` > 0.
 * Measured on both exchanges' demo trading 2026-09-26: its order-attached
 * stop-loss **survives** the remainder cancel, size = filled quantity (OKX
 * `orders-algo-pending` `state=live sz=186.41`; Bitget
 * `unfilled-strategy-orders` `status=pending qty=360`, probe
 * `apps/api/scripts/probe-556-partial-cancel-attached.ts`). Parent candidates
 * used to accept only `filled` / `partiallyFilled`, so once such a parent's
 * stop-loss triggered, the child couldn't be claimed.
 *
 * The other end must be pinned too: orders with **zero fills** are not
 * candidates — whether canceled or a same-side order still resting. The
 * latter is the counterexample to "why not just reuse protectableOrderSql":
 * it would let in resting unfilled orders, which collide with the real
 * parent as two equidistant candidates and are refused by design.
 */
describe('fourth key: parent orders enter candidates by filled size (remainder canceled / expired after a partial fill)', () => {
  const SL = {
    leg: 'stopLoss',
    triggerPrice: '120',
    source: 'mark',
    carrier: 'native',
  };
  async function seedParent(
    id: string,
    sym: string,
    status: string,
    filled: string,
  ): Promise<void> {
    await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, price, quantity,
         filled_quantity, status, time_in_force, raw, created_at)
      values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${sym},
              ${`ex-${id}`}, ${`cl-${id}`}, 'buy', 'limit', '121', '1',
              ${filled}, ${status}::hoko.order_status, 'ioc',
              ${JSON.stringify({ tpsl: [SL] })}::jsonb,
              ${new Date(Date.now() - 10 * 60_000).toISOString()}::timestamptz)
    `);
  }
  /**
   * The closing child produced by the stop-loss: Bitget shape, neither id key
   * matches
   */
  const stopChild = (orderId: string, sym: string, qty = '0.4') =>
    exchangeOrder({
      orderId,
      ref: { exchange: 'okx', marketType: 'perp', symbol: sym },
      clientOrderId: '1487730899785510999',
      kind: 'trigger',
      triggerLeg: 'sl',
      side: 'sell',
      reduceOnly: true,
      quantity: qty,
      filledQuantity: qty,
      avgFillPrice: '119.98',
      createdTs: Date.now(),
      updatedTs: Date.now(),
    });
  const parentOf = async (exId: string) =>
    (
      (await conn().execute(sql`
        select parent_order_id from hoko.orders where exchange_order_id = ${exId}
      `)) as unknown as { parent_order_id: string | null }[]
    )[0]?.parent_order_id;

  t('canceled + 有成交（IOC 余量被撤）→ 认到它', async () => {
    const P = '00000000-0000-4000-8000-000000556001';
    await seedParent(P, 'PC556A-USDT-PERP', 'canceled', '0.4');
    const r = await lib().claimFromHistory(account, 'perp', [
      stopChild('ex-556-a', 'PC556A-USDT-PERP'),
    ]);
    expect(r.claimed).toBe(1);
    expect(await parentOf('ex-556-a')).toBe(P);
  });

  t('expired + 有成交（TTL 到期撤余量）→ 认到它', async () => {
    const P = '00000000-0000-4000-8000-000000556002';
    await seedParent(P, 'PC556B-USDT-PERP', 'expired', '0.4');
    const r = await lib().claimFromHistory(account, 'perp', [
      stopChild('ex-556-b', 'PC556B-USDT-PERP'),
    ]);
    expect(r.claimed).toBe(1);
    expect(await parentOf('ex-556-b')).toBe(P);
  });

  t('canceled + 零成交 → 不是候选（它没建过仓，止损护的不是它）', async () => {
    await seedParent(
      '00000000-0000-4000-8000-000000556003',
      'PC556C-USDT-PERP',
      'canceled',
      '0',
    );
    const r = await lib().claimFromHistory(account, 'perp', [
      stopChild('ex-556-c', 'PC556C-USDT-PERP'),
    ]);
    expect(r.claimed).toBe(0);
  });

  t('挂着没成交的同向单不和真主单抢候选', async () => {
    const P = '00000000-0000-4000-8000-000000556004';
    await seedParent(P, 'PC556D-USDT-PERP', 'canceled', '0.4');
    // Same contract, same side, same declared stop-loss, zero fills: the
    // status basis (protectableOrderSql) would let it in, equidistant with P
    // → refused
    await seedParent(
      '00000000-0000-4000-8000-000000556005',
      'PC556D-USDT-PERP',
      'open',
      '0',
    );
    /**
     * The child size **must differ from** P's filled quantity (#559): the
     * user first manually closes 0.1, and the stop-loss hits the remaining
     * 0.3. With equal sizes, `sameQty` is already down to P alone and the
     * zero-fill order never reaches the distance comparison — if someone
     * reverted the candidate basis to protectableOrderSql this would still
     * be green, pinning nothing.
     */
    const r = await lib().claimFromHistory(account, 'perp', [
      stopChild('ex-556-d', 'PC556D-USDT-PERP', '0.3'),
    ]);
    expect(r.claimed).toBe(1);
    expect(await parentOf('ex-556-d')).toBe(P);
  });
});

/**
 * **Reduce-only orders are not parent candidates** (Issue #559).
 *
 * A closing order can't open a position, so it can't be the parent of
 * "order-attached opening protection"; yet it used to enter the candidate
 * pool anyway: its fills don't carry `orderId` in the lot ledger (so the
 * "lots fully closed" gate never applies to it), and the fingerprint sources
 * map position side as `buy → long`, so a buy order **closing a short**
 * inherits the **long** position's snapshot mirror and passes the candidate
 * gate. If the size also matches, it's the only one in `sameQty`.
 *
 * Scenario: close-short IOC order C for 5 fills 3, remainder canceled → open
 * long B=10 with an attached stop-loss → manually close 7 → the stop-loss
 * triggers on the remaining 3. Candidates: B filled 10, C filled 3, child 3
 * → before the fix it was claimed under C.
 */
describe('fourth key: reduce-only close orders are not parent candidates', () => {
  const SL = {
    leg: 'stopLoss',
    triggerPrice: '120',
    source: 'mark',
    carrier: 'native',
  };
  async function seedOrder(o: {
    id: string;
    sym: string;
    reduceOnly: boolean;
    status: string;
    quantity: string;
    filled: string;
    minutesAgo: number;
    tpsl?: unknown[];
  }): Promise<void> {
    await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, quantity,
         filled_quantity, status, reduce_only, time_in_force, raw, created_at)
      values (${o.id}, ${USER}, ${ACC}, 'okx', 'perp', ${o.sym},
              ${`ex-${o.id}`}, ${`cl-${o.id}`}, 'buy', 'market', ${o.quantity},
              ${o.filled}, ${o.status}::hoko.order_status, ${o.reduceOnly},
              'ioc', ${JSON.stringify(o.tpsl ? { tpsl: o.tpsl } : {})}::jsonb,
              ${new Date(Date.now() - o.minutesAgo * 60_000).toISOString()}::timestamptz)
    `);
  }
  /**
   * Previous round's snapshot: the long position (3 left) has that
   * stop-loss — exactly how the close-short order passed the candidate gate
   */
  async function seedLongMirror(sym: string): Promise<void> {
    await conn().execute(sql`
      insert into hoko.perp_positions
        (user_id, exchange_account_id, exchange, symbol, side, margin_mode,
         data, tpsl, synced_at)
      values (${USER}, ${ACC}, 'okx', ${sym}, 'long', 'cross',
              ${JSON.stringify({ symbol: sym, side: 'long' })}::jsonb,
              ${JSON.stringify([
                {
                  leg: 'stopLoss',
                  orderId: `ex-leg-${sym}`,
                  triggerPrice: '120',
                  source: 'mark',
                  execution: 'market',
                },
              ])}::jsonb,
              now())
    `);
  }
  /**
   * Bitget-shaped SL child: neither id key matches, only the fourth key
   * applies
   */
  const stopChild = (orderId: string, sym: string) =>
    exchangeOrder({
      orderId,
      ref: { exchange: 'okx', marketType: 'perp', symbol: sym },
      clientOrderId: '1487730899785515590',
      kind: 'trigger',
      triggerLeg: 'sl',
      side: 'sell',
      reduceOnly: true,
      quantity: '3',
      filledQuantity: '3',
      avgFillPrice: '119.98',
      createdTs: Date.now(),
      updatedTs: Date.now(),
    });
  const parentOf = async (exId: string) =>
    (
      (await conn().execute(sql`
        select parent_order_id from hoko.orders where exchange_order_id = ${exId}
      `)) as unknown as { parent_order_id: string | null }[]
    )[0]?.parent_order_id;

  t('部分成交后余量被撤的平空 IOC 不抢走开多主单', async () => {
    const SYM = 'RO559A-USDT-PERP';
    const C = '00000000-0000-4000-8000-000000559001';
    const B = '00000000-0000-4000-8000-000000559002';
    await seedOrder({
      id: C,
      sym: SYM,
      reduceOnly: true,
      status: 'canceled',
      quantity: '5',
      filled: '3',
      minutesAgo: 60,
    });
    await seedOrder({
      id: B,
      sym: SYM,
      reduceOnly: false,
      status: 'filled',
      quantity: '10',
      filled: '10',
      minutesAgo: 30,
      tpsl: [SL],
    });
    await seedLongMirror(SYM);
    const r = await lib().claimFromHistory(account, 'perp', [
      stopChild('ex-559-a', SYM),
    ]);
    const parent = await parentOf('ex-559-a');
    expect(parent).not.toBe(C);
    expect(r.claimed).toBe(1);
    expect(parent).toBe(B);
  });

  t('已完全成交的平仓单同样不进候选', async () => {
    const SYM = 'RO559B-USDT-PERP';
    const C = '00000000-0000-4000-8000-000000559003';
    const B = '00000000-0000-4000-8000-000000559004';
    await seedOrder({
      id: C,
      sym: SYM,
      reduceOnly: true,
      status: 'filled',
      quantity: '3',
      filled: '3',
      minutesAgo: 60,
    });
    await seedOrder({
      id: B,
      sym: SYM,
      reduceOnly: false,
      status: 'filled',
      quantity: '10',
      filled: '10',
      minutesAgo: 30,
      tpsl: [SL],
    });
    await seedLongMirror(SYM);
    const r = await lib().claimFromHistory(account, 'perp', [
      stopChild('ex-559-b', SYM),
    ]);
    const parent = await parentOf('ex-559-b');
    expect(parent).not.toBe(C);
    expect(r.claimed).toBe(1);
    expect(parent).toBe(B);
  });
});

/**
 * **Parents that only offset and never opened** (Issue #562, left over from
 * #559).
 *
 * In net mode, the user doesn't tick reduce-only and offsets an existing
 * position with an opposite order: the DB has `reduce_only = false`, so the
 * #559 exclusion doesn't catch it; it still has no lots and still inherits
 * the long position's fingerprint via `buy → long`. The check takes positive
 * evidence from the lot ledger — all fills landed as close rows, not a
 * single lot created — and trusts it only when the account is known to be
 * in net mode and the parent was placed after "this mode was first seen"
 * (in hedge mode the ledger infers side from position snapshots, and a
 * snapshot one beat late books an open-long as a close-short).
 */
describe('fourth key: hedge-only parent orders that opened nothing are not candidates (#562)', () => {
  const SL = {
    leg: 'stopLoss',
    triggerPrice: '120',
    source: 'mark',
    carrier: 'native',
  };
  const ONE_WAY_LONG_AGO = {
    mode: 'one_way' as const,
    since: new Date(Date.now() - 3 * 3_600_000),
  };
  const minutesAgo = (m: number) =>
    new Date(Date.now() - m * 60_000).toISOString();
  async function seedOrder(o: {
    id: string;
    sym: string;
    quantity: string;
    minutesAgo: number;
    tpsl?: unknown[];
    /**
     * Margin mode declared at placement (#580). Default cross: since
     * 2026-09-11 every perp order placed by Hoko fills this column (measured
     * zero nulls locally since then), and parent candidates only take orders
     * after since; `null` is only for fabricating "old orders from before
     * this column existed".
     */
    marginMode?: 'cross' | 'isolated' | null;
  }): Promise<void> {
    const marginMode = o.marginMode === undefined ? 'cross' : o.marginMode;
    await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, quantity,
         filled_quantity, status, reduce_only, raw, created_at, margin_mode)
      values (${o.id}, ${USER}, ${ACC}, 'okx', 'perp', ${o.sym},
              ${`ex-${o.id}`}, ${`cl-${o.id}`}, 'buy', 'market', ${o.quantity},
              ${o.quantity}, 'filled'::hoko.order_status, false,
              ${JSON.stringify(o.tpsl ? { tpsl: o.tpsl } : {})}::jsonb,
              ${minutesAgo(o.minutesAgo)}::timestamptz, ${marginMode})
    `);
  }
  /** One fill of this order (hoko-owned); returns the fill id */
  async function seedFill(
    orderId: string,
    sym: string,
    qty: string,
    agoMin: number,
  ): Promise<string> {
    const [row] = (await conn().execute(sql`
      insert into hoko.fills
        (user_id, exchange_account_id, exchange, market_type, symbol, side,
         exchange_fill_id, exchange_order_id, order_id, price, quantity, fee,
         fee_currency, liquidity, source, reduce_only, ts)
      values (${USER}, ${ACC}, 'okx', 'perp', ${sym}, 'buy',
              ${`fill-${orderId}`}, ${`ex-${orderId}`}, ${orderId}, '121',
              ${qty}, '0', 'USDT', 'taker', 'hoko', false,
              ${minutesAgo(agoMin)}::timestamptz)
      returning id
    `)) as unknown as { id: string }[];
    if (!row) throw new Error('fill insert failed');
    return row.id;
  }
  /**
   * Ledger lot; empty `openFillId` = genesis (a position that existed before
   * the ledger started)
   */
  async function seedLot(l: {
    sym: string;
    side: 'long' | 'short';
    openQty: string;
    remainingQty: string;
    agoMin: number;
    openFillId?: string;
    orderId?: string;
    /**
     * Snapshot value frozen on the lot row (column NOT NULL, default 'cross'
     * as in production)
     */
    marginMode?: 'cross' | 'isolated';
  }): Promise<string> {
    const [row] = (await conn().execute(sql`
      insert into hoko.position_lots
        (user_id, exchange_account_id, exchange, market_type, symbol, side,
         source, open_qty, remaining_qty, open_fill_id, order_id, opened_at,
         closed_at, margin_mode)
      values (${USER}, ${ACC}, 'okx', 'perp', ${l.sym}, ${l.side},
              ${l.openFillId ? 'hoko' : 'genesis'}, ${l.openQty},
              ${l.remainingQty}, ${l.openFillId ?? null}, ${l.orderId ?? null},
              ${minutesAgo(l.agoMin)}::timestamptz,
              ${Number(l.remainingQty) > 0 ? null : minutesAgo(l.agoMin - 1)}::timestamptz,
              ${l.marginMode ?? 'cross'})
      returning id
    `)) as unknown as { id: string }[];
    if (!row) throw new Error('lot insert failed');
    return row.id;
  }
  /** A fill that closes part of some lot */
  async function seedClose(c: {
    lotId: string;
    sym: string;
    side: 'long' | 'short';
    closeFillId: string;
    qty: string;
    agoMin: number;
  }): Promise<void> {
    await conn().execute(sql`
      insert into hoko.position_lot_closes
        (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
         side, close_fill_id, qty, close_price, fee, pnl_basis, closed_at,
         close_group_key)
      values (${c.lotId}, ${USER}, ${ACC}, 'okx', 'perp', ${c.sym}, ${c.side},
              ${c.closeFillId}, ${c.qty}, '121', '0', 'attributed',
              ${minutesAgo(c.agoMin)}::timestamptz,
              ${closeGroupKeySql({
                closeOrderId: null,
                exchangeAccountId: ACC,
                settlementId: null,
                closeFillId: c.closeFillId,
                symbol: c.sym,
                side: c.side,
                closedAtMs: Date.parse(minutesAgo(c.agoMin)),
              })})
    `);
  }
  async function seedLongMirror(sym: string): Promise<void> {
    await conn().execute(sql`
      insert into hoko.perp_positions
        (user_id, exchange_account_id, exchange, symbol, side, margin_mode,
         data, tpsl, synced_at)
      values (${USER}, ${ACC}, 'okx', ${sym}, 'long', 'cross',
              ${JSON.stringify({ symbol: sym, side: 'long' })}::jsonb,
              ${JSON.stringify([
                {
                  leg: 'stopLoss',
                  orderId: `ex-leg-${sym}`,
                  triggerPrice: '120',
                  source: 'mark',
                  execution: 'market',
                },
              ])}::jsonb,
              now())
    `);
  }
  const stopChild = (orderId: string, sym: string, qty: string) =>
    exchangeOrder({
      orderId,
      ref: { exchange: 'okx', marketType: 'perp', symbol: sym },
      clientOrderId: '1487730899785515620',
      kind: 'trigger',
      triggerLeg: 'sl',
      side: 'sell',
      reduceOnly: true,
      quantity: qty,
      filledQuantity: qty,
      avgFillPrice: '119.98',
      createdTs: Date.now(),
      updatedTs: Date.now(),
    });
  const parentOf = async (exId: string) =>
    (
      (await conn().execute(sql`
        select parent_order_id from hoko.orders where exchange_order_id = ${exId}
      `)) as unknown as { parent_order_id: string | null }[]
    )[0]?.parent_order_id;

  /**
   * The Issue's original scenario: short 3 (existing before the ledger,
   * genesis) → X buys 3 without reduce-only, offsetting it → open long B=10
   * with stop-loss → manually close 7 → the stop-loss hits the remaining 3.
   */
  async function seedOffsetScenario(sym: string, X: string, B: string) {
    const shortLot = await seedLot({
      sym,
      side: 'short',
      openQty: '3',
      remainingQty: '0',
      agoMin: 120,
    });
    await seedOrder({ id: X, sym, quantity: '3', minutesAgo: 60 });
    const fX = await seedFill(X, sym, '3', 60);
    await seedClose({
      lotId: shortLot,
      sym,
      side: 'short',
      closeFillId: fX,
      qty: '3',
      agoMin: 60,
    });
    await seedOrder({ id: B, sym, quantity: '10', minutesAgo: 30, tpsl: [SL] });
    const fB = await seedFill(B, sym, '10', 30);
    await seedLot({
      sym,
      side: 'long',
      openQty: '10',
      remainingQty: '3',
      agoMin: 30,
      openFillId: fB,
      orderId: B,
    });
    await seedLongMirror(sym);
  }

  t('单向持仓：对冲单不抢走开多主单', async () => {
    const SYM = 'OF562A-USDT-PERP';
    const X = '00000000-0000-4000-8000-000000562001';
    const B = '00000000-0000-4000-8000-000000562002';
    await seedOffsetScenario(SYM, X, B);
    const r = await lib().claimFromHistory(
      account,
      'perp',
      [stopChild('ex-562-a', SYM, '3')],
      { perpPositionMode: ONE_WAY_LONG_AGO },
    );
    const parent = await parentOf('ex-562-a');
    expect(parent).not.toBe(X);
    expect(r.claimed).toBe(1);
    expect(parent).toBe(B);
  });

  /**
   * #580: in net mode, cross and isolated on the same contract are **two
   * independent positions** (measured on OKX demo trading: with an isolated
   * short 3 existing, a cross buy 3 makes the exchange open a separate cross
   * long rather than offset). The ledger does FIFO by (contract, side)
   * regardless of margin mode, and in the round where the snapshot lags it
   * books cross buy P as closing the isolated short lot — excluding by ledger
   * would exclude the real parent. When the closed lot's margin mode differs
   * from the parent's, that close doesn't count.
   */
  async function seedCrossOverIsolated(
    sym: string,
    P: string,
    S: string,
    opts: {
      lotMarginMode: 'cross' | 'isolated';
      sOrderMode: 'cross' | 'isolated' | null;
    },
  ) {
    await seedOrder({
      id: S,
      sym,
      quantity: '3',
      minutesAgo: 90,
      marginMode: opts.sOrderMode,
    });
    const fS = await seedFill(S, sym, '3', 90);
    const shortLot = await seedLot({
      sym,
      side: 'short',
      openQty: '3',
      remainingQty: '0',
      agoMin: 90,
      openFillId: fS,
      orderId: S,
      marginMode: opts.lotMarginMode,
    });
    await seedOrder({
      id: P,
      sym,
      quantity: '3',
      minutesAgo: 30,
      tpsl: [SL],
      marginMode: 'cross',
    });
    const fP = await seedFill(P, sym, '3', 30);
    await seedClose({
      lotId: shortLot,
      sym,
      side: 'short',
      closeFillId: fP,
      qty: '3',
      agoMin: 30,
    });
    await seedLongMirror(sym);
  }

  t(
    '#580 全仓买入被记成核销逐仓空批次：不同保证金模式，不据此排除',
    async () => {
      const SYM = 'OF580A-USDT-PERP';
      const P = '00000000-0000-4000-8000-000000580001';
      const S = '00000000-0000-4000-8000-000000580002';
      await seedCrossOverIsolated(SYM, P, S, {
        lotMarginMode: 'isolated',
        sOrderMode: 'isolated',
      });
      const r = await lib().claimFromHistory(
        account,
        'perp',
        [stopChild('ex-580-a', SYM, '3')],
        { perpPositionMode: ONE_WAY_LONG_AGO },
      );
      expect(r.claimed).toBe(1);
      expect(await parentOf('ex-580-a')).toBe(P);
    },
  );

  t(
    '#580 批次的模式以开出它的那张单为准（批次行上的快照值可能抄错）',
    async () => {
      const SYM = 'OF580B-USDT-PERP';
      const P = '00000000-0000-4000-8000-000000580003';
      const S = '00000000-0000-4000-8000-000000580004';
      // With cross + isolated coexisting on the same contract, marginModeOf
      // takes the snapshot's first entry, so the lot row may be recorded as
      // cross
      await seedCrossOverIsolated(SYM, P, S, {
        lotMarginMode: 'cross',
        sOrderMode: 'isolated',
      });
      const r = await lib().claimFromHistory(
        account,
        'perp',
        [stopChild('ex-580-b', SYM, '3')],
        { perpPositionMode: ONE_WAY_LONG_AGO },
      );
      expect(r.claimed).toBe(1);
      expect(await parentOf('ex-580-b')).toBe(P);
    },
  );

  t('#580 反面：同一保证金模式的核销照旧排除（#562 的对冲单）', async () => {
    const { offsetOnlyParentIds } = await import(
      '../apps/api/src/lib/claim-orders'
    );
    const SYM = 'OF580C-USDT-PERP';
    const P = '00000000-0000-4000-8000-000000580005';
    const S = '00000000-0000-4000-8000-000000580006';
    await seedCrossOverIsolated(SYM, P, S, {
      lotMarginMode: 'cross',
      sOrderMode: 'cross',
    });
    const rows = await conn().execute(sql`
      select id, created_at as "createdAt", filled_quantity as "filledQuantity",
             margin_mode as "marginMode"
        from hoko.orders where id = ${P}
    `);
    const parents = (
      rows as unknown as {
        id: string;
        createdAt: string;
        filledQuantity: string;
        marginMode: 'cross' | 'isolated' | null;
      }[]
    ).map((r) => ({ ...r, createdAt: new Date(r.createdAt) }));
    const set = await offsetOnlyParentIds({
      account: { id: ACC },
      marketType: 'perp',
      positionMode: ONE_WAY_LONG_AGO,
      parents,
    });
    expect([...set]).toEqual([P]);
    // Parent with no margin mode (old order from before the column): unknown
    // means don't exclude on that basis
    const unknown = await offsetOnlyParentIds({
      account: { id: ACC },
      marketType: 'perp',
      positionMode: ONE_WAY_LONG_AGO,
      parents: parents.map((p) => ({ ...p, marginMode: null })),
    });
    expect(unknown.size).toBe(0);
  });

  /**
   * The flip side: in hedge mode the ledger's "close" can't be trusted. This
   * fabricates the misprojection from a snapshot one beat late — the real
   * parent P's fill (open long 3 with stop-loss) was booked by the ledger as
   * a close-short with no lot created. Excluding by ledger would exclude P;
   * in hedge mode it must not be excluded.
   */
  async function seedMisprojectedParent(sym: string, P: string) {
    const shortLot = await seedLot({
      sym,
      side: 'short',
      openQty: '3',
      remainingQty: '0',
      agoMin: 120,
    });
    await seedOrder({ id: P, sym, quantity: '3', minutesAgo: 30, tpsl: [SL] });
    const fP = await seedFill(P, sym, '3', 30);
    await seedClose({
      lotId: shortLot,
      sym,
      side: 'short',
      closeFillId: fP,
      qty: '3',
      agoMin: 30,
    });
    await seedLongMirror(sym);
  }

  t('双向持仓：不信台账，真主单照样认得到', async () => {
    const SYM = 'OF562B-USDT-PERP';
    const P = '00000000-0000-4000-8000-000000562003';
    await seedMisprojectedParent(SYM, P);
    const r = await lib().claimFromHistory(
      account,
      'perp',
      [stopChild('ex-562-b', SYM, '3')],
      { perpPositionMode: { mode: 'hedge', since: ONE_WAY_LONG_AGO.since } },
    );
    expect(r.claimed).toBe(1);
    expect(await parentOf('ex-562-b')).toBe(P);
  });

  t('单向持仓但父单早于 since：不据此排除', async () => {
    const SYM = 'OF562C-USDT-PERP';
    const P = '00000000-0000-4000-8000-000000562004';
    await seedMisprojectedParent(SYM, P);
    const r = await lib().claimFromHistory(
      account,
      'perp',
      [stopChild('ex-562-c', SYM, '3')],
      // "Net mode" was first seen locally only after P was placed
      { perpPositionMode: { mode: 'one_way', since: new Date() } },
    );
    expect(r.claimed).toBe(1);
    expect(await parentOf('ex-562-c')).toBe(P);
  });

  t('没传持仓模式（读不到）：不据此排除', async () => {
    const SYM = 'OF562D-USDT-PERP';
    const P = '00000000-0000-4000-8000-000000562005';
    await seedMisprojectedParent(SYM, P);
    const r = await lib().claimFromHistory(account, 'perp', [
      stopChild('ex-562-d', SYM, '3'),
    ]);
    expect(r.claimed).toBe(1);
    expect(await parentOf('ex-562-d')).toBe(P);
  });

  t('台账还没投影到这张单：不据此排除（不因台账滞后多丢一张）', async () => {
    const SYM = 'OF562E-USDT-PERP';
    const P = '00000000-0000-4000-8000-000000562006';
    // Has fills, but neither close rows nor lots
    await seedOrder({
      id: P,
      sym: SYM,
      quantity: '3',
      minutesAgo: 30,
      tpsl: [SL],
    });
    await seedFill(P, SYM, '3', 30);
    await seedLongMirror(SYM);
    const r = await lib().claimFromHistory(
      account,
      'perp',
      [stopChild('ex-562-e', SYM, '3')],
      { perpPositionMode: ONE_WAY_LONG_AGO },
    );
    expect(r.claimed).toBe(1);
    expect(await parentOf('ex-562-e')).toBe(P);
  });

  t('一半对冲一半开仓：建过批次，照旧是候选', async () => {
    const SYM = 'OF562F-USDT-PERP';
    const Y = '00000000-0000-4000-8000-000000562007';
    const shortLot = await seedLot({
      sym: SYM,
      side: 'short',
      openQty: '2',
      remainingQty: '0',
      agoMin: 120,
    });
    // buy 3: offsets short 2, the remaining 1 opens long
    await seedOrder({
      id: Y,
      sym: SYM,
      quantity: '3',
      minutesAgo: 30,
      tpsl: [SL],
    });
    const fY = await seedFill(Y, SYM, '3', 30);
    await seedClose({
      lotId: shortLot,
      sym: SYM,
      side: 'short',
      closeFillId: fY,
      qty: '2',
      agoMin: 30,
    });
    await seedLot({
      sym: SYM,
      side: 'long',
      openQty: '1',
      remainingQty: '1',
      agoMin: 30,
      openFillId: fY,
      orderId: Y,
    });
    await seedLongMirror(SYM);
    const r = await lib().claimFromHistory(
      account,
      'perp',
      [stopChild('ex-562-f', SYM, '1')],
      { perpPositionMode: ONE_WAY_LONG_AGO },
    );
    expect(r.claimed).toBe(1);
    expect(await parentOf('ex-562-f')).toBe(Y);
  });

  /**
   * Close rows are matched by **fill id**, not close_order_id: if the fill
   * was still another client's at projection time (attribution restored
   * later by repairFillAttribution), close_order_id was frozen empty.
   * seedClose never writes that column, so the "net mode: an offsetting
   * order doesn't steal the open-long parent" case already pins this —
   * switch to matching by close_order_id and it goes red. This one also pins
   * "sum over the whole order": the offsetting order fills in two fills
   * closing 1 and 2; taking only one fill's close quantity (overwrite instead
   * of sum) falls short of 3 and lets it back into the pool.
   */
  t('对冲单分两笔成交：合起来凑够才排除', async () => {
    const SYM = 'OF562G-USDT-PERP';
    const X = '00000000-0000-4000-8000-000000562008';
    const B = '00000000-0000-4000-8000-000000562009';
    const shortLot = await seedLot({
      sym: SYM,
      side: 'short',
      openQty: '3',
      remainingQty: '0',
      agoMin: 120,
    });
    await seedOrder({ id: X, sym: SYM, quantity: '3', minutesAgo: 60 });
    for (const [n, qty] of [
      ['1', '1'],
      ['2', '2'],
    ] as const) {
      const [row] = (await conn().execute(sql`
        insert into hoko.fills
          (user_id, exchange_account_id, exchange, market_type, symbol, side,
           exchange_fill_id, exchange_order_id, order_id, price, quantity, fee,
           fee_currency, liquidity, source, reduce_only, ts)
        values (${USER}, ${ACC}, 'okx', 'perp', ${SYM}, 'buy',
                ${`fill-${X}-${n}`}, ${`ex-${X}`}, ${X}, '121', ${qty}, '0',
                'USDT', 'taker', 'hoko', false, ${minutesAgo(60)}::timestamptz)
        returning id
      `)) as unknown as { id: string }[];
      if (!row) throw new Error('fill insert failed');
      await seedClose({
        lotId: shortLot,
        sym: SYM,
        side: 'short',
        closeFillId: row.id,
        qty,
        agoMin: 60,
      });
    }
    await seedOrder({
      id: B,
      sym: SYM,
      quantity: '10',
      minutesAgo: 30,
      tpsl: [SL],
    });
    const fB = await seedFill(B, SYM, '10', 30);
    await seedLot({
      sym: SYM,
      side: 'long',
      openQty: '10',
      remainingQty: '3',
      agoMin: 30,
      openFillId: fB,
      orderId: B,
    });
    await seedLongMirror(SYM);
    const r = await lib().claimFromHistory(
      account,
      'perp',
      [stopChild('ex-562-g', SYM, '3')],
      { perpPositionMode: ONE_WAY_LONG_AGO },
    );
    const parent = await parentOf('ex-562-g');
    expect(parent).not.toBe(X);
    expect(r.claimed).toBe(1);
    expect(parent).toBe(B);
  });
});

/**
 * Reading and storing the position mode (#562). `since` is the lower bound
 * of "orders placed from when on are judged by the ledger": it must not be
 * rewritten while the mode is unchanged (rewriting keeps pushing the window
 * later, so nothing is ever judged), and on a failed read it must not fall
 * back to the old DB value (a "net mode" of unknown validity would exclude
 * opening orders on hedge-mode accounts).
 */
describe('refreshPerpPositionMode', () => {
  const clientOf = (
    read: () => Promise<'one_way' | 'hedge' | undefined>,
  ): Parameters<Claim['refreshPerpPositionMode']>[1] =>
    ({ getPerpPositionMode: read }) as unknown as Parameters<
      Claim['refreshPerpPositionMode']
    >[1];
  /**
   * Raw execute returns timestamps as strings (no drizzle column mapping);
   * convert back to Date here
   */
  const stored = async () => {
    const [row] = (await conn().execute(sql`
      select perp_position_mode, perp_position_mode_since
        from hoko.exchange_accounts where id = ${ACC}
    `)) as unknown as {
      perp_position_mode: string | null;
      perp_position_mode_since: string | null;
    }[];
    return {
      perp_position_mode: row?.perp_position_mode ?? null,
      perp_position_mode_since: row?.perp_position_mode_since
        ? new Date(row.perp_position_mode_since)
        : null,
    };
  };

  t('第一次读到落库；模式不变 since 不动；模式变了 since 前移', async () => {
    await conn().execute(sql`
      update hoko.exchange_accounts
         set perp_position_mode = null, perp_position_mode_since = null
       where id = ${ACC}
    `);
    const first = await lib().refreshPerpPositionMode(
      account,
      clientOf(async () => 'one_way'),
    );
    expect(first?.mode).toBe('one_way');
    const s1 = await stored();
    expect(s1?.perp_position_mode).toBe('one_way');
    expect(s1?.perp_position_mode_since).toBeTruthy();

    await Bun.sleep(20);
    // The account row in hand is stale (field empty): that's no reason to
    // write since again
    const again = await lib().refreshPerpPositionMode(
      account,
      clientOf(async () => 'one_way'),
    );
    expect(again?.since.getTime()).toBe(first?.since.getTime());
    expect((await stored())?.perp_position_mode_since?.getTime()).toBe(
      first?.since.getTime(),
    );

    await Bun.sleep(20);
    const switched = await lib().refreshPerpPositionMode(
      account,
      clientOf(async () => 'hedge'),
    );
    expect(switched?.mode).toBe('hedge');
    expect(switched?.since.getTime()).toBeGreaterThan(
      first?.since.getTime() ?? Number.POSITIVE_INFINITY,
    );
  });

  t('读不到 / 读失败：返回 undefined，不退回库里的旧值、不改库', async () => {
    await conn().execute(sql`
      update hoko.exchange_accounts
         set perp_position_mode = 'one_way',
             perp_position_mode_since = now() - interval '1 day'
       where id = ${ACC}
    `);
    const before = await stored();
    expect(
      await lib().refreshPerpPositionMode(
        account,
        clientOf(async () => undefined),
      ),
    ).toBeUndefined();
    expect(
      await lib().refreshPerpPositionMode(
        account,
        clientOf(async () => {
          throw new Error('boom');
        }),
      ),
    ).toBeUndefined();
    const after = await stored();
    expect(after?.perp_position_mode).toBe('one_way');
    expect(after?.perp_position_mode_since?.getTime()).toBe(
      before?.perp_position_mode_since?.getTime(),
    );
  });
});

/**
 * **The lookup basis of `usedParentIds`** (medium severity in the
 * pre-release review of 2026-09-17).
 *
 * This set's only use is to filter out part of the candidate parents above
 * (`usedParentIds.has(p.id)` in `base`); **parents outside the candidates are
 * useless when looked up**. Yet it used to query "all of this account's rows
 * with `origin='exchange'` and a parentOrderId" — no marketType filter, no
 * time window, growing linearly with the account's lifetime; and every sync
 * round runs it as soon as the exchange's list has one "trigger + reduceOnly
 * + has fills" candidate child (see symbolsForAttachedClaim).
 *
 * The check can only be static: **behavior** before and after is identical
 * (the extra ids returned were never in `attachedParents` and filtered
 * nothing); only the SQL's shape shows the difference. The behavior side is
 * guarded by the real-DB case above, "the same parent isn't claimed again by
 * a second child"; both are required.
 */
describe('usedParentIds: looked up by candidate parent orders, not a full scan of the account', () => {
  test('the predicate carries inArray(candidate ids) and no longer falls back to a full-table isNotNull', async () => {
    const src = await Bun.file(
      new URL('../apps/api/src/lib/claim-orders.ts', import.meta.url),
    ).text();
    const from = src.indexOf('const usedParentIds');
    const to = src.indexOf('const matchAttachedParent');
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const block = src.slice(from, to);
    // The result set is bounded by the candidate count: the candidates are
    // already in hand, no need to fetch them from the DB again
    expect(block).toContain('inArray(');
    expect(block).toContain('orders.parentOrderId');
    expect(block).toContain('attachedParents.map((p) => p.id)');
    // The unbounded version verbatim: "has a parent" as the only narrowing
    // condition
    expect(block).not.toContain('isNotNull(orders.parentOrderId)');
  });
});

/**
 * Leg-type inference: getting it backwards errors nowhere; only those two
 * characters in the notification are flipped — and "止盈落袋" (take-profit
 * banked) and "止损被打掉" (stop-loss hit) mean completely opposite things to
 * the user.
 */
describe('inferClaimedLeg: whether the hit was the take-profit or the stop-loss', () => {
  const leg = (l: string, price: string) => ({
    leg: l,
    triggerPrice: price,
    source: 'last',
    carrier: 'native',
  });
  const child = (over: Partial<Order> = {}) =>
    exchangeOrder({ orderId: 'x', ...over });

  pure('交易所直说的优先（Bitget 的 delegateType）', () => {
    expect(
      lib().inferClaimedLeg(
        child({ triggerLeg: 'sl', avgFillPrice: '99999' }),
        {
          tpsl: [leg('takeProfit', '100000')],
        },
      ),
    ).toBe('sl');
  });

  pure('只申报了一条腿 → 它就是答案', () => {
    expect(
      lib().inferClaimedLeg(child({ avgFillPrice: '90' }), {
        tpsl: [leg('stopLoss', '95')],
      }),
    ).toBe('sl');
  });

  pure('两条腿 → 成交价离谁近算谁', () => {
    const raw = { tpsl: [leg('takeProfit', '120'), leg('stopLoss', '90')] };
    expect(lib().inferClaimedLeg(child({ avgFillPrice: '119' }), raw)).toBe(
      'tp',
    );
    expect(lib().inferClaimedLeg(child({ avgFillPrice: '91' }), raw)).toBe(
      'sl',
    );
  });

  pure('没有申报腿 / 没有成交价 / 一样近 → 留空（宁可不说也不说反）', () => {
    expect(
      lib().inferClaimedLeg(child({ avgFillPrice: '100' }), {}),
    ).toBeUndefined();
    const raw = { tpsl: [leg('takeProfit', '120'), leg('stopLoss', '90')] };
    expect(
      lib().inferClaimedLeg(
        { ...child(), avgFillPrice: undefined, price: undefined },
        raw,
      ),
    ).toBeUndefined();
    expect(
      lib().inferClaimedLeg(child({ avgFillPrice: '105' }), raw),
    ).toBeUndefined();
    // Platform legs don't count: that path is placed by engine and never goes
    // through the exchange
    expect(
      lib().inferClaimedLeg(child({ avgFillPrice: '90' }), {
        tpsl: [{ ...leg('stopLoss', '90'), carrier: 'platform' }],
      }),
    ).toBeUndefined();
  });
});
