import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Order } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import {
  getAdapter,
  InvalidOrderError,
  NetworkError,
  OrderGoneError,
  type PrivateTradingClient,
  registerAdapter,
} from '../packages/exchange-adapters/src';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * After a perp open hits `DUPLICATE_CLIENT_ORDER_ID` and the lookup recovers
 * the order, the platform-carrier TP/SL legs must be stored just as on normal
 * acceptance (Issue #578).
 *
 * Recovery used to go straight to idempotent replay: replay only reads back
 * the legs frozen in the placeholder, creating not a single
 * `conditional_orders` row, while the ack lists the legs with registered
 * absent — the panel doesn't warn, engine has no row to activate, and the
 * position runs naked. Reproduced on both OKX / Bitget demo trading
 * (apps/api/scripts/probe-578-*.ts).
 *
 * Guards three things:
 * 1. Recovered (placed) → legs stored, ack has registered:true per leg;
 * 2. Red line: lookup says gone (definitely not placed) → no legs at all;
 * 3. Red line: lookup unclear (unknown) → stays result-unknown, no legs at
 *    all (must not create legs engine would activate for an order that may
 *    not exist).
 *
 * Real DB + real Redis; the Bitget private client is swapped for a fake via
 * `registerAdapter`, with market data and instrument metadata preloaded into
 * the process cache (a contract unique to this test).
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-dup-clordid-platform-legs',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '撞重复 clOrdId 认回后平台腿落库的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000057801';
const ACC = '00000000-0000-4000-8000-000000057802';
const TPL = '00000000-0000-4000-8000-000000057803';
const SYMBOL = 'DUP578-USDT-PERP';
const MARK = '100';

type Lib = {
  perpOrder: typeof import('../apps/api/src/lib/perp-order');
  market: typeof import('../apps/api/src/lib/market');
  crypto: typeof import('../apps/api/src/lib/crypto');
};
let lib: Lib;

const realBitget = getAdapter('bitget');

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

/**
 * The lookup's (getOrder) answer: placed returns this order, gone / unknown
 * throw the matching error
 */
let lookup: 'placed' | 'gone' | 'unknown' = 'placed';
let placeCalls = 0;

const fakeClient = {
  getOpenConditionalOrders: async () => [],
  getPositionTpsl: async () => [],
  placeOrder: async () => {
    placeCalls += 1;
    // The first send was accepted but its ack was lost; the second (a
    // network-layer replay) hits the key
    throw new InvalidOrderError(
      'bitget',
      'DUPLICATE_CLIENT_ORDER_ID',
      '25212 Duplicate clientOid',
    );
  },
  getOrder: async (): Promise<Order> => {
    if (lookup === 'gone') throw new OrderGoneError('bitget', 'order gone');
    if (lookup === 'unknown') {
      throw new NetworkError('bitget', 'socket hang up');
    }
    return {
      ref: { exchange: 'bitget', marketType: 'perp', symbol: SYMBOL },
      orderId: 'DUP578-EX-1',
      side: 'buy',
      type: 'limit',
      price: '90',
      quantity: '1',
      filledQuantity: '0',
      status: 'open',
    } as Order;
  },
  close: async () => {},
} as unknown as PrivateTradingClient;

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

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const table of [
    'conditional_orders',
    'orders',
    'tpsl_templates',
    'exchange_accounts',
  ]) {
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
      privyDid: 'test:perp-dup-clordid-platform-legs',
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
  // Staged TP → the whole rule set goes on the platform carrier
  // (perpTpslCarrier). A rule list: the only stored format (#1491)
  const fixed = (side: 'tp' | 'sl', value: string, ratio: string) => ({
    kind: 'fixed',
    side,
    basis: 'change',
    value,
    ratio,
    exec: 'market',
  });
  await conn().execute(sql`
    insert into hoko.tpsl_templates
      (id, user_id, name, scope, version, rules, trigger_price_type, laddered)
    values (${TPL}, ${USER}, '#578 用例', 'perp'::hoko.template_scope, 1,
            ${JSON.stringify([
              fixed('tp', '5', '40'),
              fixed('tp', '10', '60'),
              fixed('sl', '5', '100'),
            ])}::jsonb,
            'mark', true)
  `);
}

async function reset(): Promise<void> {
  for (const table of ['conditional_orders', 'orders']) {
    await conn().execute(
      sql`delete from ${sql.raw(`hoko.${table}`)} where user_id = ${USER}`,
    );
  }
  lookup = 'placed';
  placeCalls = 0;
}

async function legCount(): Promise<number> {
  const [row] = (await conn().execute(
    sql`select count(*)::int as n from hoko.conditional_orders where user_id = ${USER}`,
  )) as unknown as { n: number }[];
  return row?.n ?? 0;
}

const orderReq = {
  exchange: 'bitget',
  symbol: SYMBOL,
  side: 'buy',
  type: 'limit',
  price: '90',
  quantity: '1',
  marginMode: 'cross',
  templateId: TPL,
} as const;

describe.skipIf(!DB_UP)(
  'platform legs persisted after recovering from a duplicate clOrdId (#578)',
  () => {
    beforeAll(async () => {
      lib = {
        perpOrder: await import('../apps/api/src/lib/perp-order'),
        market: await import('../apps/api/src/lib/market'),
        crypto: await import('../apps/api/src/lib/crypto'),
      };
      registerAdapter({ ...realBitget, createPrivateClient: () => fakeClient });
      await cleanup();
      await seed();
    });
    afterAll(async () => {
      registerAdapter(realBitget);
      await cleanup();
    });

    test('recovered → platform legs persisted, ack has registered:true per leg, replay reads the same result', async () => {
      await reset();
      await seedMarket();
      const r = await lib.perpOrder.placePerpOrder(USER, orderReq, {
        idempotencyKey: 't578-placed',
      });
      expect(placeCalls).toBe(1);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.result.exchangeOrderId).toBe('DUP578-EX-1');
      const attached = r.result.tpsl?.attached ?? [];
      expect(attached.length).toBe(3);
      expect(attached.every((l) => l.registered === true)).toBe(true);
      expect(await legCount()).toBe(3);

      // Same key again: idempotent replay from the placeholder row, no new legs,
      // no new order
      const again = await lib.perpOrder.placePerpOrder(USER, orderReq, {
        idempotencyKey: 't578-placed',
      });
      expect(placeCalls).toBe(1);
      expect(again.ok).toBe(true);
      if (again.ok) {
        expect(
          again.result.tpsl?.attached.every((l) => l.registered === true),
        ).toBe(true);
      }
      expect(await legCount()).toBe(3);
    });

    test('red line: lookup says gone (definitely not placed) → 422, no legs created', async () => {
      await reset();
      await seedMarket();
      lookup = 'gone';
      const r = await lib.perpOrder.placePerpOrder(USER, orderReq, {
        idempotencyKey: 't578-gone',
      });
      expect(r).toMatchObject({ ok: false, status: 422 });
      expect(await legCount()).toBe(0);
    });

    test('red line: lookup inconclusive (unknown) → 502 ackUnknown, no legs created', async () => {
      await reset();
      await seedMarket();
      lookup = 'unknown';
      const r = await lib.perpOrder.placePerpOrder(USER, orderReq, {
        idempotencyKey: 't578-unknown',
      });
      expect(r).toMatchObject({ ok: false, status: 502, ackUnknown: true });
      expect(await legCount()).toBe(0);
    });
  },
);
