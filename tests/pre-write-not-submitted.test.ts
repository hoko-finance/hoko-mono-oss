import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import {
  getAdapter,
  NetworkError,
  PreWriteTimeoutError,
  type PrivateTradingClient,
  RequestTimeoutError,
  registerAdapter,
} from '../packages/exchange-adapters/src';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * Closing the loop on "pre-write read timeout = definitely not placed" in the
 * api order path (Issue #560).
 *
 * An adapter's write methods share one deadline for the reads before the POST
 * (#555), throwing PreWriteTimeoutError when cut off — at that moment the
 * exchange has received not a single byte. The api used to lump it with POST
 * timeouts under "everything else is an unknown result": the plan order
 * ledger recorded ack_unknown (a terminal state for replay; reconciliation
 * would only settle it as placed), so the same request could never be placed
 * again (replay always 502). The per-lot attach cases (its round-advancing
 * idempotency key) left with the attach itself in #1489.
 *
 * Guards three things:
 * 1. Pre-read timeout → ledger / order row records `rejected` +
 *    `pre_write_timeout`, returns 409, and replay returns 409 too.
 * 2. **Red line**: failures after the POST (NetworkError, a non-pre-read
 *    RequestTimeoutError, withTimeout's bare Error) remain unknown results —
 *    ack_unknown / 502.
 * 3. engine's delegated close orders follow the same definition: a pre-read
 *    timeout settles as `rejected` without keepGeneration (new generation,
 *    the same conclusion as attempt_id_burnt after reconciliation finds
 *    not_placed, saving a round); failures after the POST are still
 *    ack_unknown + keepGeneration.
 *
 * Real database + real Redis; the Bitget private client is swapped for a fake
 * via `registerAdapter` (the real factory is captured once at module top
 * level and restored in afterAll), and market data and contract metadata are
 * preseeded in the process cache (a contract unique to this test).
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'pre-write-not-submitted',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '写前预读超时按确定没下收口的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000056001';
const ACC = '00000000-0000-4000-8000-000000056002';
const SYMBOL = 'PREWRITE560-USDT-PERP';
const MARK = '100';

type Lib = {
  executor: typeof import('../apps/engine/src/conditional-orders/executor');
  plan: typeof import('../apps/api/src/lib/perp-plan');
  perpOrder: typeof import('../apps/api/src/lib/perp-order');
  optionOrder: typeof import('../apps/api/src/lib/option-order');
  market: typeof import('../apps/api/src/lib/market');
  crypto: typeof import('../apps/api/src/lib/crypto');
  lock: typeof import('../apps/api/src/lib/lock');
  redis: typeof import('../apps/api/src/lib/redis');
};
let lib: Lib;

const realBitget = getAdapter('bitget');

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

// —— Fake client ——

/**
 * The error the adapter really throws when the pre-read deadline cuts it off
 * (preWriteTimeoutError in core/pre-write.ts)
 */
const preWriteTimeout = () =>
  new PreWriteTimeoutError(
    'bitget',
    'bitget pre-write read timed out after 6000ms: /api/v3/market/instruments',
    6_000,
  );

/**
 * What the next write call throws (cleared after use). Succeeds by default —
 * so "fail first, succeed on retry" within one test needs only one setting.
 */
let nextWriteError: (() => unknown) | undefined;
let placedPlans = 0;
let placedOrders = 0;

function takeWriteError(): unknown {
  const make = nextWriteError;
  nextWriteError = undefined;
  return make?.();
}

const fakeClient = {
  getPositionTpsl: async () => [],
  getOpenConditionalOrders: async () => [],
  getPositions: async () => {
    return [
      {
        ref: { exchange: 'bitget', marketType: 'perp', symbol: SYMBOL },
        side: 'long',
        quantity: '10',
        marginMode: 'cross',
      },
    ];
  },
  placeConditionalOrder: async () => {
    const err = takeWriteError();
    if (err) throw err;
    placedPlans += 1;
    return { conditionalOrderId: `PLAN560-${placedPlans}`, status: 'active' };
  },
  placeOrder: async () => {
    const err = takeWriteError();
    if (err) throw err;
    placedOrders += 1;
    return {
      orderId: `ORD560-${placedOrders}`,
      status: 'open',
      filledQuantity: '0',
    };
  },
  cancelConditionalOrder: async () => {},
  close: async () => {},
} as unknown as PrivateTradingClient;

// —— Fixtures ——

async function seedMarket(): Promise<void> {
  const tag = lib.market.marketEnvTag('bitget', true);
  await lib.market.cached(
    `perp:mark:bitget${tag}:${SYMBOL}`,
    3_600_000,
    async () => ({ last: MARK, markPrice: MARK, indexPrice: MARK }),
  );
  await lib.market.cached(
    `perp:inst:bitget${tag}:${SYMBOL}`,
    3_600_000,
    async () => ({
      lotSize: 1,
      minTradeSize: 1,
      tickSize: 0.01,
      maxLeverage: 50,
      inverse: false,
    }),
  );
}

const TABLES = [
  'conditional_orders',
  'perp_plan_orders',
  'perp_plan_order_requests',
  'position_lots',
  'perp_positions',
  'orders',
];

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const table of [...TABLES, 'tpsl_templates', 'exchange_accounts']) {
    await db.execute(
      sql`delete from ${sql.raw(`hoko.${table}`)} where user_id = ${USER}`,
    );
  }
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seed(): Promise<void> {
  const enc = lib.crypto.encryptCredentials(
    { apiKey: 'test', apiSecret: 'test', passphrase: 'test' },
    { userId: USER, exchange: 'bitget', accountId: ACC },
  );
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:pre-write-not-submitted',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, simulated, credentials_ciphertext,
       dek_ciphertext, kms_key_id, perps_synced_at)
    values (${ACC}, ${USER}, 'bitget', 'active', true,
            ${enc.credentialsCiphertext}, ${enc.dekCiphertext},
            ${enc.kmsKeyId}, now())
  `);
}

async function reset(): Promise<void> {
  for (const table of TABLES) {
    await conn().execute(
      sql`delete from ${sql.raw(`hoko.${table}`)} where user_id = ${USER}`,
    );
  }
  nextWriteError = undefined;
  placedPlans = 0;
  placedOrders = 0;
  await lib.redis.redis.del(lib.lock.closeLockKey(ACC, SYMBOL));
}

async function ledger(): Promise<{ status: string; error: string | null }[]> {
  return (await conn().execute(
    sql`select status, error from hoko.perp_plan_order_requests
        where user_id = ${USER} order by created_at`,
  )) as unknown as { status: string; error: string | null }[];
}

const planReq = {
  exchange: 'bitget',
  symbol: SYMBOL,
  side: 'sell',
  quantity: '10',
  triggerPrice: '95',
  triggerSource: 'mark',
  execution: 'market',
  marginMode: 'cross',
  reduceOnly: true,
} as const;

describe.skipIf(!DB_UP)(
  'pre-write read timeout = definitely not placed (#560)',
  () => {
    beforeAll(async () => {
      lib = {
        executor: await import(
          '../apps/engine/src/conditional-orders/executor'
        ),
        plan: await import('../apps/api/src/lib/perp-plan'),
        perpOrder: await import('../apps/api/src/lib/perp-order'),
        optionOrder: await import('../apps/api/src/lib/option-order'),
        market: await import('../apps/api/src/lib/market'),
        crypto: await import('../apps/api/src/lib/crypto'),
        lock: await import('../apps/api/src/lib/lock'),
        redis: await import('../apps/api/src/lib/redis'),
      };
      registerAdapter({ ...realBitget, createPrivateClient: () => fakeClient });
      await cleanup();
      await seed();
    });
    afterAll(async () => {
      registerAdapter(realBitget);
      if (lib) await lib.redis.redis.del(lib.lock.closeLockKey(ACC, SYMBOL));
      await cleanup();
    });

    describe('plan order placement (placePerpPlanOrder)', () => {
      test('pre-read timeout → ledger rejected/pre_write_timeout, 409; replay with the same key is also 409', async () => {
        await reset();
        await seedMarket();
        nextWriteError = preWriteTimeout;
        const r = await lib.plan.placePerpPlanOrder(USER, planReq, {
          idempotencyKey: 't560-plan-prewrite',
        });
        expect(r).toEqual({
          ok: false,
          status: 409,
          error: 'pre_write_timeout',
        });
        expect(await ledger()).toEqual([
          { status: 'rejected', error: 'pre_write_timeout' },
        ]);
        const again = await lib.plan.placePerpPlanOrder(USER, planReq, {
          idempotencyKey: 't560-plan-prewrite',
        });
        expect(again).toEqual({
          ok: false,
          status: 409,
          error: 'pre_write_timeout',
        });
        // Replay doesn't touch the exchange
        expect(placedPlans).toBe(0);
      });

      /**
       * Red line: any failure after the POST has left is an unknown result. All
       * three shapes are covered — a network error on the POST itself, a
       * RequestTimeoutError from elsewhere (public REST), and the withTimeout
       * race's bare Error.
       */
      test.each([
        [
          'POST 的 NetworkError',
          () => new NetworkError('bitget', 'socket hang up'),
        ],
        [
          '非预读的 RequestTimeoutError',
          () =>
            new RequestTimeoutError('bitget', 'public rest timed out', 8_000),
        ],
        ['withTimeout 的 race 超时', () => new Error('timeout after 10000ms')],
      ])('red line: %s → still ack_unknown / 502', async (_name, make) => {
        await reset();
        await seedMarket();
        nextWriteError = make;
        const r = await lib.plan.placePerpPlanOrder(USER, planReq, {
          idempotencyKey: `t560-plan-unknown-${_name}`,
        });
        expect(r).toMatchObject({ ok: false, status: 502, ackUnknown: true });
        expect(await ledger()).toEqual([
          { status: 'ack_unknown', error: expect.any(String) },
        ]);
      });
    });

    /**
     * engine's delegated close orders (placePerpCloseOrder, the real store →
     * place → catch). The client is passed in directly, bypassing the adapter
     * registry.
     */
    describe('engine-placed close (placePerpCloseOrder)', () => {
      const COND_ID = '00000000-0000-4000-8000-000000056010';

      async function closeOnce(err: () => unknown) {
        const ex = new lib.executor.ConditionalExecutor();
        const client = {
          placeOrder: async () => {
            throw err();
          },
        } as unknown as PrivateTradingClient;
        const [account] = (await conn().execute(
          sql`select * from hoko.exchange_accounts where id = ${ACC}`,
        )) as unknown as Record<string, unknown>[];
        const row = {
          id: COND_ID,
          userId: USER,
          exchange: 'bitget',
          symbol: SYMBOL,
          kind: 'sl',
          clientOrderId: 'cond560',
          sourceOrderId: null,
        };
        return (ex as any).placePerpCloseOrder(
          client,
          {
            row,
            account: { ...account, id: ACC, userId: USER, simulated: true },
            attempt: 0,
            reason: 'sl',
          },
          { exchange: 'bitget', marketType: 'perp', symbol: SYMBOL },
          10,
          { side: 'sell', type: 'market', tif: 'ioc', marginMode: 'cross' },
        );
      }

      async function childRows() {
        return (await conn().execute(
          sql`select status, reject_reason from hoko.orders
            where user_id = ${USER} and conditional_order_id = ${COND_ID}`,
        )) as unknown as { status: string; reject_reason: string | null }[];
      }

      test('pre-read timeout → child order row rejected/pre_write_timeout (no longer holding closable size), retries with a new generation', async () => {
        await reset();
        const r = await closeOnce(preWriteTimeout);
        expect(r).toEqual({
          ok: false,
          retriable: true,
          error: 'pre_write_timeout',
        });
        expect(await childRows()).toEqual([
          { status: 'rejected', reject_reason: 'pre_write_timeout' },
        ]);
      });

      test('red line: NetworkError on POST → child order row stays pending/ack_unknown, keepGeneration', async () => {
        await reset();
        const r = await closeOnce(
          () => new NetworkError('bitget', 'socket hang up'),
        );
        expect(r).toMatchObject({
          ok: false,
          retriable: true,
          keepGeneration: true,
        });
        expect(r.error).toStartWith('ack_unknown');
        expect(await childRows()).toEqual([
          { status: 'pending', reject_reason: 'ack_unknown' },
        ]);
      });
    });

    describe('regular order placement (placePerpOrder)', () => {
      const orderReq = {
        exchange: 'bitget',
        symbol: SYMBOL,
        side: 'buy',
        type: 'limit',
        price: '90',
        quantity: '1',
        marginMode: 'cross',
      } as const;

      async function orderRow() {
        return (await conn().execute(
          sql`select status, reject_reason from hoko.orders where user_id = ${USER}`,
        )) as unknown as { status: string; reject_reason: string | null }[];
      }

      test('pre-read timeout → order row rejected/pre_write_timeout, 409 (not ackUnknown); replay likewise 409', async () => {
        await reset();
        await seedMarket();
        nextWriteError = preWriteTimeout;
        const r = await lib.perpOrder.placePerpOrder(USER, orderReq, {
          idempotencyKey: 't560-order-prewrite',
        });
        expect(r).toEqual({
          ok: false,
          status: 409,
          error: 'pre_write_timeout',
        });
        expect(await orderRow()).toEqual([
          { status: 'rejected', reject_reason: 'pre_write_timeout' },
        ]);
        const again = await lib.perpOrder.placePerpOrder(USER, orderReq, {
          idempotencyKey: 't560-order-prewrite',
        });
        expect(again).toEqual({
          ok: false,
          status: 409,
          error: 'pre_write_timeout',
        });
        expect(placedOrders).toBe(0);
      });

      test('red line: NetworkError on POST → order row stays pending/ack_unknown, 502 ackUnknown', async () => {
        await reset();
        await seedMarket();
        nextWriteError = () => new NetworkError('bitget', 'socket hang up');
        const r = await lib.perpOrder.placePerpOrder(USER, orderReq, {
          idempotencyKey: 't560-order-unknown',
        });
        expect(r).toMatchObject({ ok: false, status: 502, ackUnknown: true });
        expect(await orderRow()).toEqual([
          { status: 'pending', reject_reason: 'ack_unknown' },
        ]);
      });
    });
  },
);
