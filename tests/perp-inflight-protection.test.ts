import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import {
  type ConditionalOrder,
  getAdapter,
  InvalidOrderError,
  type PrivateTradingClient,
  registerAdapter,
} from '../packages/exchange-adapters/src';
import {
  type PerpInflightProtectionSetRequestInput,
  type PerpPlanOrder,
  perpInflightProtectionSetRequest,
} from '../packages/schemas/src';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * The in-flight protection set (#1666) end to end on a real DB + Redis with
 * fake exchange clients: a resting limit order's native legs edited in
 * place, split into platform tiers (stand-ins first, native off second), the
 * migration rolled back when the exchange refuses the removal, a Bitget plan
 * order given its first TP / SL (platform legs only), the full-coverage CAS,
 * the shared per-order lock (409), and the two read-side fixes that ride
 * along: a pending leg's PATCH judged against the order's anchor, and the
 * order / plan rows showing the legs as they are now.
 *
 * No module mocks (they leak across the bun run): the adapters' factories
 * are swapped with `registerAdapter` and restored in afterAll; contract
 * metadata is preloaded into the process cache under a contract only this
 * file uses.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-inflight-protection',
  probe: db
    ? async () => {
        await db.execute(sql`select 1`);
        await (await import('../apps/api/src/lib/redis')).redis.ping();
      }
    : undefined,
  what: 'DATABASE_URL / REDIS_URL',
  group: '在途委托保护集的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000166601';
const OKX_ACC = '00000000-0000-4000-8000-000000166602';
const BG_ACC = '00000000-0000-4000-8000-000000166603';
const ORDER = '00000000-0000-4000-8000-000000166604';
const LEDGER = '00000000-0000-4000-8000-000000166605';
const SYMBOL = 'INFLT-USDT-PERP';
const EX_ORDER = 'OKX1666';
const PLAN = 'BGPLAN1666';

type Lib = {
  set: typeof import('../apps/api/src/lib/perp-inflight-protection-set');
  legs: typeof import('../apps/api/src/lib/inflight-legs');
  amend: typeof import('../apps/api/src/lib/tpsl-amend');
  market: typeof import('../apps/api/src/lib/market');
  crypto: typeof import('../apps/api/src/lib/crypto');
  lock: typeof import('../apps/api/src/lib/lock');
  redis: typeof import('../apps/api/src/lib/redis');
};
let lib: Lib;

/** What the fake OKX order carries on the exchange right now */
let okxAttached: { takeProfit?: boolean; stopLoss?: boolean } = {};
let removeBehavior: 'ok' | 'reject' = 'ok';
const calls: { name: string; req?: unknown }[] = [];

/** OKX plan orders resting right now (attached legs mutate with amends) */
let okxPlanAttached: { takeProfit?: boolean; stopLoss?: boolean } = {};
let okxPlans: () => ConditionalOrder[] = () => [];
const okxClient = {
  getPositionTpsl: async () => [],
  getOpenConditionalOrders: async () => okxPlans(),
  amendConditionalAttachedTpsl: async (req: {
    takeProfit?: unknown;
    stopLoss?: unknown;
  }) => {
    calls.push({ name: 'amendConditionalAttachedTpsl', req });
    for (const k of ['takeProfit', 'stopLoss'] as const) {
      if (req[k] === 'remove') okxPlanAttached[k] = false;
      else if (req[k] !== undefined) okxPlanAttached[k] = true;
    }
  },
  amendAttachedTpsl: async (req: {
    takeProfit?: unknown;
    stopLoss?: unknown;
  }) => {
    calls.push({ name: 'amendAttachedTpsl', req });
    const removing = req.takeProfit === 'remove' || req.stopLoss === 'remove';
    if (removing && removeBehavior === 'reject') {
      throw new InvalidOrderError('okx', 'UNKNOWN', 'order_not_amendable');
    }
    for (const k of ['takeProfit', 'stopLoss'] as const) {
      if (req[k] === 'remove') okxAttached[k] = false;
      else if (req[k] !== undefined) okxAttached[k] = true;
    }
  },
  getAttachedTpslState: async () => ({ ...okxAttached }),
  close: async () => {},
} as unknown as PrivateTradingClient;

const livePlan = (): ConditionalOrder =>
  ({
    conditionalOrderId: PLAN,
    ref: { exchange: 'bitget', marketType: 'perp', symbol: SYMBOL },
    status: 'active',
    request: {
      ref: { exchange: 'bitget', marketType: 'perp', symbol: SYMBOL },
      side: 'buy',
      quantity: '1',
      trigger: { price: '1900', source: 'last' },
      execution: { type: 'market' },
    },
  }) as unknown as ConditionalOrder;
const bgClient = {
  getPositionTpsl: async () => [],
  getOpenConditionalOrders: async () => [livePlan()],
  close: async () => {},
} as unknown as PrivateTradingClient;

const realOkx = getAdapter('okx');
const realBitget = getAdapter('bitget');

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function seedMarket(): Promise<void> {
  for (const ex of ['okx', 'bitget'] as const) {
    const tag = lib.market.marketEnvTag(ex, true);
    await lib.market.cached(
      `perp:inst:${ex}${tag}:${SYMBOL}`,
      600_000,
      async () => ({
        lotSize: 0.01,
        minTradeSize: 0.01,
        tickSize: 0.1,
        maxLeverage: 50,
        inverse: false,
      }),
    );
  }
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.perp_tpsl_amendments where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.perp_plan_orders where user_id = ${USER}`,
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

/** A resting OKX buy limit at 2000 for 1 ETH-like unit, native TP 2200 / SL 1800 */
async function seedOrder(): Promise<void> {
  await conn().execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await conn().execute(sql`delete from hoko.orders where user_id = ${USER}`);
  okxAttached = { takeProfit: true, stopLoss: true };
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, simulated, market_type,
       symbol, exchange_order_id, client_order_id, side, type, price,
       quantity, status, margin_mode, raw)
    values (${ORDER}, ${USER}, ${OKX_ACC}, 'okx', true, 'perp', ${SYMBOL},
            ${EX_ORDER}, 'ho1666order', 'buy', 'limit', '2000', '1', 'open',
            'cross', ${JSON.stringify({
              marginMode: 'cross',
              tpsl: [
                {
                  leg: 'takeProfit',
                  triggerPrice: '2200',
                  source: 'last',
                  carrier: 'native',
                  registered: true,
                },
                {
                  leg: 'stopLoss',
                  triggerPrice: '1800',
                  source: 'mark',
                  carrier: 'native',
                  registered: true,
                },
              ],
            })}::jsonb)
  `);
}

async function seedPlan(): Promise<void> {
  await conn().execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await conn().execute(
    sql`delete from hoko.perp_plan_orders where user_id = ${USER}`,
  );
  await conn().execute(
    sql`delete from hoko.perp_plan_order_requests where user_id = ${USER}`,
  );
  await conn().execute(sql`
    insert into hoko.perp_plan_order_requests
      (id, user_id, exchange_account_id, exchange, symbol, client_order_id,
       request_digest, request, plan_order_id, status, result)
    values (${LEDGER}, ${USER}, ${BG_ACC}, 'bitget', ${SYMBOL}, 'ho1666plan',
            'digest', ${JSON.stringify({
              symbol: SYMBOL,
              side: 'buy',
              quantity: '1',
              triggerPrice: '1900',
              triggerSource: 'last',
              execution: 'market',
              reduceOnly: false,
              marginMode: 'cross',
            })}::jsonb, ${PLAN}, 'placed', ${JSON.stringify({
              planOrderId: PLAN,
              clientOrderId: 'ho1666plan',
              exchange: 'bitget',
              symbol: SYMBOL,
              side: 'buy',
              quantity: '1',
              triggerPrice: '1900',
              triggerSource: 'last',
              execution: 'market',
              reduceOnly: false,
            })}::jsonb)
  `);
  const data: PerpPlanOrder = {
    planOrderId: PLAN,
    clientOrderId: 'ho1666plan',
    exchange: 'bitget',
    symbol: SYMBOL,
    side: 'buy',
    quantity: '1',
    triggerPrice: '1900',
    triggerSource: 'last',
    execution: 'market',
    reduceOnly: false,
  };
  await conn().execute(sql`
    insert into hoko.perp_plan_orders
      (user_id, exchange_account_id, exchange, symbol, plan_order_id,
       client_order_id, simulated, data)
    values (${USER}, ${BG_ACC}, 'bitget', ${SYMBOL}, ${PLAN}, 'ho1666plan',
            true, ${JSON.stringify(data)}::jsonb)
  `);
}

async function seedAccounts(): Promise<void> {
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:perp-inflight-protection',
      termsVersion: '2026-08-10',
    }),
  );
  for (const [id, ex] of [
    [OKX_ACC, 'okx'],
    [BG_ACC, 'bitget'],
  ] as const) {
    const enc = lib.crypto.encryptCredentials(
      { apiKey: 'test', apiSecret: 'test', passphrase: 'test' },
      { userId: USER, exchange: ex, accountId: id },
    );
    await conn().execute(sql`
      insert into hoko.exchange_accounts
        (id, user_id, exchange, status, simulated, credentials_ciphertext,
         dek_ciphertext, kms_key_id, perp_position_mode, perps_synced_at)
      values (${id}, ${USER}, ${ex}, 'active', true,
              ${enc.credentialsCiphertext}, ${enc.dekCiphertext},
              ${enc.kmsKeyId}, 'one_way', now())
    `);
  }
}

type Rows = {
  id: string;
  kind: string;
  status: string;
  spec: Record<string, unknown>;
  source_order_id: string | null;
  plan_request_id: string | null;
  revision: number;
}[];
async function legs(): Promise<Rows> {
  return (await conn().execute(sql`
    select id, kind, status, spec, source_order_id, plan_request_id, revision
      from hoko.conditional_orders where user_id = ${USER}
     order by kind desc, (spec->'trigger'->>'price')::numeric, id`)) as unknown as Rows;
}

const orderReq = (
  body: Omit<
    PerpInflightProtectionSetRequestInput,
    'exchange' | 'accountId' | 'symbol' | 'source'
  >,
) =>
  perpInflightProtectionSetRequest.parse({
    exchange: 'okx',
    accountId: OKX_ACC,
    symbol: SYMBOL,
    source: { type: 'order', orderId: EX_ORDER },
    ...body,
  });

const nativeTp = {
  type: 'existing' as const,
  carrier: 'native' as const,
  seen: { triggerPrice: '2200', source: 'last' as const },
};
const nativeSl = {
  type: 'existing' as const,
  carrier: 'native' as const,
  seen: { triggerPrice: '1800', source: 'mark' as const },
};

describe.skipIf(!DB_UP)('in-flight protection set (#1666)', () => {
  beforeAll(async () => {
    lib = {
      set: await import('../apps/api/src/lib/perp-inflight-protection-set'),
      legs: await import('../apps/api/src/lib/inflight-legs'),
      amend: await import('../apps/api/src/lib/tpsl-amend'),
      market: await import('../apps/api/src/lib/market'),
      crypto: await import('../apps/api/src/lib/crypto'),
      lock: await import('../apps/api/src/lib/lock'),
      redis: await import('../apps/api/src/lib/redis'),
    };
    registerAdapter({ ...realOkx, createPrivateClient: () => okxClient });
    registerAdapter({ ...realBitget, createPrivateClient: () => bgClient });
    await cleanup();
    await seedAccounts();
  });
  afterAll(async () => {
    registerAdapter(realOkx);
    registerAdapter(realBitget);
    await cleanup();
  });
  beforeEach(async () => {
    calls.length = 0;
    removeBehavior = 'ok';
    await seedMarket();
  });

  test('single-tier change stays native: one amend on the order, no platform rows', async () => {
    await seedOrder();
    const r = await lib.set.setPerpInflightProtection(
      USER,
      orderReq({
        legs: [
          {
            ref: 'tp',
            side: 'tp',
            kind: 'fixed',
            trigger: '2300',
            ratioPct: '100',
            exec: { type: 'market' },
            src: 'last',
            origin: nativeTp,
          },
          {
            ref: 'sl',
            side: 'sl',
            kind: 'fixed',
            trigger: '1800',
            ratioPct: '100',
            exec: { type: 'market' },
            src: 'mark',
            origin: nativeSl,
          },
        ],
        breakeven: false,
      }),
    );
    expect(r).toMatchObject({
      ok: true,
      receipt: {
        ok: true,
        targetCarrier: 'native',
        items: [
          { ref: 'tp', action: 'amended', ok: true, carrier: 'exchange' },
          { ref: 'sl', action: 'kept', ok: true, carrier: 'exchange' },
        ],
      },
    });
    expect(calls.map((c) => c.name)).toEqual(['amendAttachedTpsl']);
    expect(calls[0]?.req).toMatchObject({
      takeProfit: { triggerPrice: '2300' },
    });
    expect(
      (calls[0]?.req as { stopLoss?: unknown } | undefined)?.stopLoss,
    ).toBeUndefined();
    expect(await legs()).toHaveLength(0);
  });

  test('splitting the TP migrates the set: stand-ins first, then the native legs come off', async () => {
    await seedOrder();
    const r = await lib.set.setPerpInflightProtection(
      USER,
      orderReq({
        legs: [
          {
            ref: 'tp1',
            side: 'tp',
            kind: 'fixed',
            trigger: '2200',
            ratioPct: '50',
            exec: { type: 'market' },
            src: 'last',
            origin: nativeTp,
          },
          {
            ref: 'tp2',
            side: 'tp',
            kind: 'fixed',
            trigger: '2400',
            ratioPct: '50',
            exec: { type: 'market' },
            src: 'last',
            origin: { type: 'new' },
          },
          {
            ref: 'sl',
            side: 'sl',
            kind: 'fixed',
            trigger: '1800',
            ratioPct: '100',
            exec: { type: 'market' },
            src: 'mark',
            origin: nativeSl,
          },
        ],
        breakeven: false,
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.receipt).toMatchObject({
      ok: true,
      targetCarrier: 'platform',
      groupId: ORDER,
    });
    expect(r.receipt.items.map((i) => [i.ref, i.action, i.carrier])).toEqual([
      ['tp1', 'migrated', 'platform'],
      ['tp2', 'placed', 'platform'],
      ['sl', 'migrated', 'platform'],
    ]);
    // The native legs came off in one call, after the rows were committed
    expect(calls.map((c) => c.name)).toEqual(['amendAttachedTpsl']);
    expect(calls[0]?.req).toMatchObject({
      takeProfit: 'remove',
      stopLoss: 'remove',
    });
    const rows = await legs();
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toMatchObject({
        status: 'pending',
        source_order_id: ORDER,
        plan_request_id: null,
      });
      // Order-attached encoding: base = the order's fill, no baseQty
      expect(row.spec.baseQty).toBeUndefined();
    }
    const tps = rows.filter((x) => x.kind === 'tp').map((x) => x.spec);
    expect(tps.map((s) => [s.ratioPct, s.stageIndex])).toEqual([
      ['50', 0],
      ['50', 1],
    ]);
    expect(tps[0]?.trigger).toMatchObject({
      price: '2200',
      absolute: true,
      direction: 'risesTo',
    });
    // The order row follows: platform carrier, legs carry their ids
    const live = await lib.legs.livePlatformLegsByOrder([
      { id: ORDER, marketType: 'perp', raw: { tpslCarrier: 'platform' } },
    ]);
    expect(live.get(ORDER)?.map((l) => [l.leg, l.triggerPrice])).toEqual([
      ['takeProfit', '2200'],
      ['takeProfit', '2400'],
      ['stopLoss', '1800'],
    ]);
    const [o] = (await conn().execute(
      sql`select raw from hoko.orders where id = ${ORDER}`,
    )) as unknown as {
      raw: { tpslCarrier?: string; tpsl?: { conditionalId?: string }[] };
    }[];
    expect(o?.raw.tpslCarrier).toBe('platform');
    expect(o?.raw.tpsl?.every((l) => l.conditionalId)).toBe(true);

    // Merge back: one TP tier removed, the other back to 100 %
    const [t1, t2] = rows.filter((x) => x.kind === 'tp');
    const sl = rows.find((x) => x.kind === 'sl');
    calls.length = 0;
    const m = await lib.set.setPerpInflightProtection(
      USER,
      orderReq({
        legs: [
          {
            ref: 'tp',
            side: 'tp',
            kind: 'fixed',
            trigger: '2200',
            ratioPct: '100',
            exec: { type: 'market' },
            src: 'last',
            origin: {
              type: 'existing',
              carrier: 'platform',
              conditionalId: t1?.id as string,
              seen: { revision: t1?.revision as number },
            },
          },
          {
            ref: 'sl',
            side: 'sl',
            kind: 'fixed',
            trigger: '1800',
            ratioPct: '100',
            exec: { type: 'market' },
            src: 'mark',
            origin: {
              type: 'existing',
              carrier: 'platform',
              conditionalId: sl?.id as string,
              seen: { revision: sl?.revision as number },
            },
          },
        ],
        remove: [
          {
            ref: 'tp2',
            side: 'tp',
            origin: {
              type: 'existing',
              carrier: 'platform',
              conditionalId: t2?.id as string,
              seen: { revision: t2?.revision as number },
            },
          },
        ],
        breakeven: false,
      }),
    );
    // Only native → platform: a single tier stays on the platform
    expect(m).toMatchObject({
      ok: true,
      receipt: {
        ok: true,
        targetCarrier: 'platform',
        items: [
          { ref: 'tp', action: 'amended' },
          { ref: 'sl', action: 'kept' },
          { ref: 'tp2', action: 'canceled' },
        ],
      },
    });
    expect(calls).toHaveLength(0);
    const after = await legs();
    const merged = after.find((x) => x.id === t1?.id);
    expect(merged?.spec).toMatchObject({ ratioPct: '100' });
    expect(merged?.spec.stageIndex).toBeUndefined();
    expect(after.find((x) => x.id === t2?.id)?.status).toBe('canceled');
  });

  test('the exchange refusing the removal rolls the stand-ins back; native stays', async () => {
    await seedOrder();
    removeBehavior = 'reject';
    const r = await lib.set.setPerpInflightProtection(
      USER,
      orderReq({
        legs: [
          {
            ref: 'tp1',
            side: 'tp',
            kind: 'fixed',
            trigger: '2200',
            ratioPct: '50',
            exec: { type: 'market' },
            src: 'last',
            origin: nativeTp,
          },
          {
            ref: 'tp2',
            side: 'tp',
            kind: 'fixed',
            trigger: '2400',
            ratioPct: '50',
            exec: { type: 'market' },
            src: 'last',
            origin: { type: 'new' },
          },
          {
            ref: 'sl',
            side: 'sl',
            kind: 'fixed',
            trigger: '1800',
            ratioPct: '100',
            exec: { type: 'market' },
            src: 'mark',
            origin: nativeSl,
          },
        ],
        breakeven: false,
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.receipt.ok).toBe(false);
    expect(
      r.receipt.items.every((i) => !i.ok && i.error === 'migrate_failed'),
    ).toBe(true);
    const rows = await legs();
    expect(rows).toHaveLength(3);
    expect(rows.every((x) => x.status === 'canceled')).toBe(true);
    expect(okxAttached).toEqual({ takeProfit: true, stopLoss: true });
    const [o] = (await conn().execute(
      sql`select raw from hoko.orders where id = ${ORDER}`,
    )) as unknown as { raw: { tpslCarrier?: string } }[];
    expect(o?.raw.tpslCarrier).toBeUndefined();
  });

  test('a current leg the request names nowhere is protection_stale; nothing is written', async () => {
    await seedOrder();
    const r = await lib.set.setPerpInflightProtection(
      USER,
      orderReq({
        legs: [
          {
            ref: 'tp',
            side: 'tp',
            kind: 'fixed',
            trigger: '2300',
            ratioPct: '100',
            exec: { type: 'market' },
            src: 'last',
            origin: nativeTp,
          },
        ],
        breakeven: false,
      }),
    );
    expect(r).toMatchObject({
      ok: false,
      status: 409,
      error: 'protection_stale',
      stale: ['native:sl'],
    });
    expect(calls).toHaveLength(0);
  });

  test('the per-order lock is shared with /orders/tpsl: held → 409 amend_in_progress', async () => {
    await seedOrder();
    const key = lib.lock.tpslOrderLockKey(ORDER);
    await lib.redis.redis.set(key, 'someone-else', 'PX', 10_000);
    try {
      const r = await lib.set.setPerpInflightProtection(
        USER,
        orderReq({
          legs: [
            {
              ref: 'tp',
              side: 'tp',
              kind: 'fixed',
              trigger: '2300',
              ratioPct: '100',
              exec: { type: 'market' },
              src: 'last',
              origin: nativeTp,
            },
            {
              ref: 'sl',
              side: 'sl',
              kind: 'fixed',
              trigger: '1800',
              ratioPct: '100',
              exec: { type: 'market' },
              src: 'mark',
              origin: nativeSl,
            },
          ],
          breakeven: false,
        }),
      );
      expect(r).toMatchObject({
        ok: false,
        status: 409,
        error: 'amend_in_progress',
      });
      expect(calls).toHaveLength(0);
    } finally {
      await lib.redis.redis.del(key);
    }
  });

  test('a TP on the wrong side of the order price is refused before anything is written', async () => {
    await seedOrder();
    const r = await lib.set.setPerpInflightProtection(
      USER,
      orderReq({
        legs: [
          {
            ref: 'tp1',
            side: 'tp',
            kind: 'fixed',
            trigger: '1990',
            ratioPct: '50',
            exec: { type: 'market' },
            src: 'last',
            origin: nativeTp,
          },
          {
            ref: 'tp2',
            side: 'tp',
            kind: 'fixed',
            trigger: '2400',
            ratioPct: '50',
            exec: { type: 'market' },
            src: 'last',
            origin: { type: 'new' },
          },
          {
            ref: 'sl',
            side: 'sl',
            kind: 'fixed',
            trigger: '1800',
            ratioPct: '100',
            exec: { type: 'market' },
            src: 'mark',
            origin: nativeSl,
          },
        ],
        breakeven: false,
      }),
    );
    expect(r).toMatchObject({
      ok: false,
      status: 422,
      error: 'tp_trigger_side_invalid',
    });
    expect(await legs()).toHaveLength(0);
  });

  test('Bitget plan order: TP / SL added as platform legs on its ledger row; the row shows them', async () => {
    await seedPlan();
    const req = perpInflightProtectionSetRequest.parse({
      exchange: 'bitget',
      accountId: BG_ACC,
      symbol: SYMBOL,
      source: { type: 'plan', planOrderId: PLAN },
      legs: [
        {
          ref: 'tp',
          side: 'tp',
          kind: 'fixed',
          trigger: '1995',
          ratioPct: '100',
          exec: { type: 'market' },
          src: 'last',
          origin: { type: 'new' },
        },
        {
          ref: 'sl',
          side: 'sl',
          kind: 'fixed',
          trigger: '1805',
          ratioPct: '100',
          exec: { type: 'market' },
          src: 'mark',
          origin: { type: 'new' },
        },
      ],
      breakeven: false,
    });
    const r = await lib.set.setPerpInflightProtection(USER, req);
    expect(r).toMatchObject({
      ok: true,
      receipt: {
        ok: true,
        targetCarrier: 'platform',
        groupId: LEDGER,
        items: [
          { ref: 'tp', action: 'placed', carrier: 'platform' },
          { ref: 'sl', action: 'placed', carrier: 'platform' },
        ],
      },
    });
    const rows = await legs();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        status: 'pending',
        plan_request_id: LEDGER,
        source_order_id: null,
      });
    }
    // The plan row (snapshot) shows the live legs with their ids
    const [snap] = (await conn().execute(sql`
      select exchange_account_id as "exchangeAccountId", plan_order_id as "planOrderId",
             client_order_id as "clientOrderId", data
        from hoko.perp_plan_orders where user_id = ${USER}`)) as unknown as {
      exchangeAccountId: string;
      planOrderId: string;
      clientOrderId: string;
      data: PerpPlanOrder;
    }[];
    expect(snap?.data.tpsl?.carrier).toBe('platform');
    const sl = rows.find((x) => x.kind === 'sl');
    // Drag the SL on the chart: 1805 → 1850 — below the 1900 trigger, valid.
    // Judged against the plan's anchor, not the current price (#1665 report)
    const ok = await lib.amend.amendConditionalOrder(USER, sl?.id as string, {
      expectedRevision: sl?.revision as number,
      triggerPrice: '1850',
    });
    expect(ok).toMatchObject({ ok: true });
    const tp = rows.find((x) => x.kind === 'tp');
    // A TP below the trigger would close the moment the plan fills: refused
    const bad = await lib.amend.amendConditionalOrder(USER, tp?.id as string, {
      expectedRevision: tp?.revision as number,
      triggerPrice: '1800',
    });
    expect(bad).toMatchObject({ ok: false, error: 'trigger_price_crossed' });
    // The overlay reads the moved SL back onto the row
    const [view] = await lib.legs.overlayPlanPlatformLegs(snap ? [snap] : []);
    expect(
      view?.data.tpsl?.attached.map((l) => [
        l.leg,
        l.triggerPrice,
        Boolean(l.conditionalId),
      ]),
    ).toEqual([
      ['takeProfit', '1995', true],
      ['stopLoss', '1850', true],
    ]);
  });

  test('OKX plan order: splitting its attached TP migrates via amend-algos removal', async () => {
    const OKX_PLAN = 'OKXPLAN1666';
    const OKX_LEDGER = '00000000-0000-4000-8000-000000166606';
    await conn().execute(
      sql`delete from hoko.conditional_orders where user_id = ${USER}`,
    );
    await conn().execute(
      sql`delete from hoko.perp_plan_order_requests where id = ${OKX_LEDGER}`,
    );
    okxPlanAttached = { takeProfit: true, stopLoss: true };
    okxPlans = () => [
      {
        conditionalOrderId: OKX_PLAN,
        ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
        status: 'active',
        request: {
          ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
          side: 'buy',
          quantity: '1',
          trigger: { price: '1900', source: 'last' },
          execution: { type: 'market' },
        },
        attached: {
          ...(okxPlanAttached.takeProfit
            ? {
                takeProfit: {
                  triggerPrice: '2100',
                  source: 'last',
                  execution: 'market',
                },
              }
            : {}),
          ...(okxPlanAttached.stopLoss
            ? {
                stopLoss: {
                  triggerPrice: '1800',
                  source: 'last',
                  execution: 'market',
                },
              }
            : {}),
        },
      } as unknown as ConditionalOrder,
    ];
    await conn().execute(sql`
      insert into hoko.perp_plan_order_requests
        (id, user_id, exchange_account_id, exchange, symbol, client_order_id,
         request_digest, request, plan_order_id, status, result)
      values (${OKX_LEDGER}, ${USER}, ${OKX_ACC}, 'okx', ${SYMBOL}, 'ho1666okxplan',
              'digest', ${JSON.stringify({
                symbol: SYMBOL,
                side: 'buy',
                quantity: '1',
                triggerPrice: '1900',
                triggerSource: 'last',
                execution: 'market',
                reduceOnly: false,
                marginMode: 'cross',
              })}::jsonb, ${OKX_PLAN}, 'placed', ${JSON.stringify({
                planOrderId: OKX_PLAN,
                clientOrderId: 'ho1666okxplan',
                exchange: 'okx',
                symbol: SYMBOL,
                side: 'buy',
                quantity: '1',
                triggerPrice: '1900',
                triggerSource: 'last',
                execution: 'market',
                reduceOnly: false,
                tpsl: {
                  carrier: 'native',
                  attached: [
                    { leg: 'takeProfit', triggerPrice: '2100', source: 'last' },
                    { leg: 'stopLoss', triggerPrice: '1800', source: 'last' },
                  ],
                },
              })}::jsonb)
    `);
    try {
      const seen = (p: string) => ({
        type: 'existing' as const,
        carrier: 'native' as const,
        seen: { triggerPrice: p, source: 'last' as const },
      });
      const r = await lib.set.setPerpInflightProtection(
        USER,
        perpInflightProtectionSetRequest.parse({
          exchange: 'okx',
          accountId: OKX_ACC,
          symbol: SYMBOL,
          source: { type: 'plan', planOrderId: OKX_PLAN },
          legs: [
            {
              ref: 'tp1',
              side: 'tp',
              kind: 'fixed',
              trigger: '2100',
              ratioPct: '50',
              exec: { type: 'market' },
              src: 'last',
              origin: seen('2100'),
            },
            {
              ref: 'tp2',
              side: 'tp',
              kind: 'fixed',
              trigger: '2300',
              ratioPct: '50',
              exec: { type: 'market' },
              src: 'last',
              origin: { type: 'new' },
            },
            {
              ref: 'sl',
              side: 'sl',
              kind: 'fixed',
              trigger: '1800',
              ratioPct: '100',
              exec: { type: 'market' },
              src: 'last',
              origin: seen('1800'),
            },
          ],
          breakeven: false,
        }),
      );
      expect(r).toMatchObject({
        ok: true,
        receipt: { ok: true, targetCarrier: 'platform', groupId: OKX_LEDGER },
      });
      expect(calls.map((c) => c.name)).toEqual([
        'amendConditionalAttachedTpsl',
      ]);
      expect(calls[0]?.req).toMatchObject({
        takeProfit: 'remove',
        stopLoss: 'remove',
      });
      const rows = await legs();
      expect(rows).toHaveLength(3);
      expect(
        rows.every(
          (x) => x.plan_request_id === OKX_LEDGER && x.status === 'pending',
        ),
      ).toBe(true);
      // The ledger's declaration follows: no "declared but dropped" alarm on
      // the next sync, the platform legs listed with their ids
      const [l] = (await conn().execute(
        sql`select result from hoko.perp_plan_order_requests where id = ${OKX_LEDGER}`,
      )) as unknown as {
        result: {
          tpsl?: { carrier?: string; attached: { conditionalId?: string }[] };
        };
      }[];
      expect(l?.result.tpsl?.carrier).toBe('platform');
      expect(l?.result.tpsl?.attached).toHaveLength(3);
      expect(l?.result.tpsl?.attached.every((x) => x.conditionalId)).toBe(true);
    } finally {
      okxPlans = () => [];
      await conn().execute(
        sql`delete from hoko.conditional_orders where user_id = ${USER}`,
      );
      await conn().execute(
        sql`delete from hoko.perp_plan_order_requests where id = ${OKX_LEDGER}`,
      );
    }
  });

  // — Idempotency key (#1674) —

  const splitBody = (idempotencyKey?: string, tp2 = '2400') => ({
    legs: [
      {
        ref: 'tp1',
        side: 'tp' as const,
        kind: 'fixed' as const,
        trigger: '2200',
        ratioPct: '50',
        exec: { type: 'market' as const },
        src: 'last' as const,
        origin: nativeTp,
      },
      {
        ref: 'tp2',
        side: 'tp' as const,
        kind: 'fixed' as const,
        trigger: tp2,
        ratioPct: '50',
        exec: { type: 'market' as const },
        src: 'last' as const,
        origin: { type: 'new' as const },
      },
      {
        ref: 'sl',
        side: 'sl' as const,
        kind: 'fixed' as const,
        trigger: '1800',
        ratioPct: '100',
        exec: { type: 'market' as const },
        src: 'mark' as const,
        origin: nativeSl,
      },
    ],
    breakeven: false,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });
  const usedKeys: string[] = [];
  const newKey = (tag: string) => {
    const k = `t1674-${tag}-${Date.now().toString(36)}`;
    usedKeys.push(k);
    return k;
  };
  afterAll(async () => {
    for (const k of usedKeys) {
      await lib.redis.redis.del(lib.set.inflightReceiptKey(USER, k));
    }
  });

  test('same key, same content: the stored receipt comes back; nothing re-runs, no new legs', async () => {
    await seedOrder();
    const key = newKey('replay');
    const first = await lib.set.setPerpInflightProtection(
      USER,
      orderReq(splitBody(key)),
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.receipt.ok).toBe(true);
    const callsAfterFirst = calls.length;
    const rowsAfterFirst = await legs();
    expect(rowsAfterFirst).toHaveLength(3);
    // New platform legs carry the derived client_ref (key, leg ref)
    const refs = (await conn().execute(sql`
      select client_ref from hoko.conditional_orders
       where user_id = ${USER} and status = 'pending'
       order by client_ref`)) as unknown as { client_ref: string | null }[];
    expect(refs.map((r) => r.client_ref).sort()).toEqual(
      ['tp1', 'tp2', 'sl']
        .map((ref) => lib.set.inflightClientRef(USER, key, ref))
        .sort(),
    );

    const replay = await lib.set.setPerpInflightProtection(
      USER,
      orderReq(splitBody(key)),
    );
    expect(replay).toEqual(first);
    expect(calls.length).toBe(callsAfterFirst);
    expect(await legs()).toEqual(rowsAfterFirst);
  });

  test('same key, other content: 409 idempotency_conflict, nothing touched', async () => {
    await seedOrder();
    const key = newKey('conflict');
    const first = await lib.set.setPerpInflightProtection(
      USER,
      orderReq(splitBody(key)),
    );
    expect(first.ok).toBe(true);
    const callsAfterFirst = calls.length;
    const rowsAfterFirst = await legs();
    const r = await lib.set.setPerpInflightProtection(
      USER,
      orderReq(splitBody(key, '2500')),
    );
    expect(r).toEqual({
      ok: false,
      status: 409,
      error: 'idempotency_conflict',
    });
    expect(calls.length).toBe(callsAfterFirst);
    expect(await legs()).toEqual(rowsAfterFirst);
  });

  test('a new key on what is now old data is still protection_stale (the CAS stays)', async () => {
    await seedOrder();
    const first = await lib.set.setPerpInflightProtection(
      USER,
      orderReq(splitBody(newKey('first'))),
    );
    expect(first.ok).toBe(true);
    const callsAfterFirst = calls.length;
    const r = await lib.set.setPerpInflightProtection(
      USER,
      orderReq(splitBody(newKey('second'))),
    );
    expect(r).toMatchObject({
      ok: false,
      status: 409,
      error: 'protection_stale',
    });
    expect(calls.length).toBe(callsAfterFirst);
    expect(await legs()).toHaveLength(3);
  });

  test('a partial receipt (migrate_failed) replays as is; with the receipt lost the derived client_ref still refuses a second set', async () => {
    await seedOrder();
    removeBehavior = 'reject';
    const key = newKey('partial');
    const first = await lib.set.setPerpInflightProtection(
      USER,
      orderReq(splitBody(key)),
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.receipt.ok).toBe(false);
    expect(first.receipt.items.every((i) => i.error === 'migrate_failed')).toBe(
      true,
    );
    const callsAfterFirst = calls.length;
    const replay = await lib.set.setPerpInflightProtection(
      USER,
      orderReq(splitBody(key)),
    );
    expect(replay).toEqual(first);
    expect(calls.length).toBe(callsAfterFirst);

    // Receipt write lost (Redis hiccup): the reverted legs are no longer
    // "current", so the CAS passes — the client_ref doesn't
    removeBehavior = 'ok';
    await lib.redis.redis.del(lib.set.inflightReceiptKey(USER, key));
    const lost = await lib.set.setPerpInflightProtection(
      USER,
      orderReq(splitBody(key)),
    );
    expect(lost).toEqual({
      ok: false,
      status: 409,
      error: 'idempotency_conflict',
    });
    expect(calls.length).toBe(callsAfterFirst);
    const rows = await legs();
    expect(rows).toHaveLength(3);
    expect(rows.every((x) => x.status === 'canceled')).toBe(true);
    expect(okxAttached).toEqual({ takeProfit: true, stopLoss: true });
  });

  test('a stored receipt is answered before any account, exchange or DB read', async () => {
    await seedOrder();
    const key = newKey('waiting');
    // The first run's answer, stored
    const receipt = {
      ok: true,
      targetCarrier: 'native' as const,
      groupId: ORDER,
      items: [],
    };
    const req = orderReq(splitBody(key));
    await lib.redis.redis.set(
      lib.set.inflightReceiptKey(USER, key),
      lib.set.storedInflightReceiptOf(req, receipt),
      'EX',
      60,
    );
    const r = await lib.set.setPerpInflightProtection(USER, req);
    expect(r).toEqual({ ok: true, receipt });
    expect(calls).toHaveLength(0);
    expect(await legs()).toHaveLength(0);
  });

  test('no key (pre-#1674 web): runs as before and stores nothing', async () => {
    await seedOrder();
    const r = await lib.set.setPerpInflightProtection(
      USER,
      orderReq(splitBody()),
    );
    expect(r.ok).toBe(true);
    const rows = (await conn().execute(sql`
      select client_ref from hoko.conditional_orders
       where user_id = ${USER}`)) as unknown as { client_ref: string | null }[];
    expect(rows).toHaveLength(3);
    expect(rows.every((x) => x.client_ref === null)).toBe(true);
    // A blind retry without a key is the pre-#1674 stale answer
    const again = await lib.set.setPerpInflightProtection(
      USER,
      orderReq(splitBody()),
    );
    expect(again).toMatchObject({ status: 409, error: 'protection_stale' });
  });
});
