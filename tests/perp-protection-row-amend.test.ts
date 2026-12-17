import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import {
  getAdapter,
  type PrivateTradingClient,
  registerAdapter,
} from '../packages/exchange-adapters/src';
import type {
  PerpProtectionSetRequest,
  PositionTpsl,
} from '../packages/schemas/src';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * The order tab's row amend through the protection set (#1489), end to end
 * on a real DB + Redis with a fake exchange client: a request naming **only
 * one native leg** of a position amends that leg in place and leaves every
 * sibling alone — the other leg of the same attached order, and a reduce-only
 * plan order on the same side. Nothing is placed, cancelled or migrated.
 *
 * And the outcome-unknown half: an amend that times out at the exchange comes
 * back as a receipt item with `ackUnknown` (the row dialog's "may already be
 * applied, check it" line), sent once, never retried.
 *
 * No module mocks (they leak across the whole bun run): the Bitget factory is
 * swapped with `registerAdapter` and restored in afterAll, and market data is
 * preloaded into the process cache under a contract that exists only here
 * (same approach as perp-tpsl-amendments.test.ts).
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-protection-row-amend',
  probe: db
    ? async () => {
        await db.execute(sql`select 1`);
        await (await import('../apps/api/src/lib/redis')).redis.ping();
      }
    : undefined,
  what: 'DATABASE_URL / REDIS_URL',
  group: '订单页止盈止损行改单走保护集的真库集成测试',
});

const USER = '00000000-0000-4000-8000-00000014890a';
const ACC = '00000000-0000-4000-8000-00000014890b';
const SYMBOL = 'ROWAMEND-USDT-PERP';
const OCO = 'OCO1489';
const SIBLING_PLAN = 'PLAN1489';
const MARK = '0.08';
const QTY = '1000';

type Lib = {
  set: typeof import('../apps/api/src/lib/perp-protection-set');
  market: typeof import('../apps/api/src/lib/market');
  crypto: typeof import('../apps/api/src/lib/crypto');
  redis: typeof import('../apps/api/src/lib/redis');
};
let lib: Lib;

/** The attached order: TP and SL legs share one id */
const exchangeLegs = (): PositionTpsl[] => [
  {
    symbol: SYMBOL,
    positionSide: 'long',
    legs: [
      {
        leg: 'takeProfit',
        orderId: OCO,
        triggerPrice: '0.09',
        source: 'last',
        execution: 'market',
        quantity: QTY,
      },
      {
        leg: 'stopLoss',
        orderId: OCO,
        triggerPrice: '0.07',
        source: 'last',
        execution: 'market',
        quantity: QTY,
      },
    ],
  },
];

/** Every write the fake client was asked for, in order */
const writes: string[] = [];
let lastAmend: Record<string, unknown> | undefined;
let amendBehavior: 'ok' | 'timeout' = 'ok';
const record =
  (name: string) =>
  async (..._args: unknown[]) => {
    writes.push(name);
    throw new Error(`${name} must not be called by a row amend`);
  };
const fakeClient = {
  getPositions: async () => [
    {
      ref: { exchange: 'bitget', marketType: 'perp', symbol: SYMBOL },
      side: 'long',
      quantity: QTY,
      entryPrice: '0.08',
      markPrice: MARK,
      marginMode: 'cross',
      unrealizedPnl: '0',
    },
  ],
  getPositionTpsl: async () => exchangeLegs(),
  // A reduce-only plan order on the same side (a second stop): a sibling the
  // request doesn't name
  getOpenConditionalOrders: async () => [
    {
      conditionalOrderId: SIBLING_PLAN,
      ref: { exchange: 'bitget', marketType: 'perp', symbol: SYMBOL },
      status: 'active',
      request: {
        ref: { exchange: 'bitget', marketType: 'perp', symbol: SYMBOL },
        side: 'sell',
        quantity: '500',
        reduceOnly: true,
        trigger: { price: '0.072', source: 'last' },
        execution: { type: 'market' },
      },
    },
  ],
  amendPositionTpsl: async (req: Record<string, unknown>) => {
    writes.push('amendPositionTpsl');
    lastAmend = req;
    if (amendBehavior === 'timeout') throw new Error('timeout after 10000ms');
  },
  getAttachedTpslState: async () => ({ stopLoss: true }),
  amendConditional: record('amendConditional'),
  cancelConditional: record('cancelConditional'),
  placeConditional: record('placeConditional'),
  cancelPositionTpsl: record('cancelPositionTpsl'),
  close: async () => {},
} as unknown as PrivateTradingClient;

/**
 * Taken once at module top level and restored in afterAll (why: see
 * perp-tpsl-amendments.test.ts)
 */
const realBitget = getAdapter('bitget');

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function seedMarket(): Promise<void> {
  const tag = lib.market.marketEnvTag('bitget', true);
  await lib.market.cached(
    `perp:mark:bitget${tag}:${SYMBOL}`,
    60_000,
    async () => ({ last: MARK, markPrice: MARK, indexPrice: MARK }),
  );
  await lib.market.cached(
    `perp:inst:bitget${tag}:${SYMBOL}`,
    60_000,
    async () => ({
      lotSize: 1,
      minTradeSize: 1,
      tickSize: 0.0001,
      maxLeverage: 50,
      inverse: false,
    }),
  );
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
    sql`delete from hoko.perp_positions where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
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
      privyDid: 'test:perp-protection-row-amend',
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
  await conn().execute(sql`
    insert into hoko.perp_positions
      (user_id, exchange_account_id, exchange, symbol, side, margin_mode,
       data, tpsl, synced_at)
    values (${USER}, ${ACC}, 'bitget', ${SYMBOL}, 'long', 'cross',
            ${JSON.stringify({
              ref: { exchange: 'bitget', marketType: 'perp', symbol: SYMBOL },
              side: 'long',
              quantity: QTY,
              entryPrice: '0.08',
              markPrice: MARK,
              unrealizedPnl: '0',
              unrealizedPnlUsd: '0',
              notionalUsd: '80',
              marginMode: 'cross',
              ts: 1,
            })}::jsonb,
            ${JSON.stringify(exchangeLegs()[0]?.legs)}::jsonb, now())
  `);
}

const keys: string[] = [];
/** The request the row dialog sends: the SL leg of the attached order only */
function rowRequest(trigger: string): PerpProtectionSetRequest {
  const idempotencyKey = `ps-row-${Date.now().toString(36)}-${keys.length}`;
  keys.push(idempotencyKey);
  return {
    exchange: 'bitget',
    accountId: ACC,
    symbol: SYMBOL,
    positionSide: 'long',
    marginMode: 'cross',
    legs: [
      {
        ref: 'leg:1',
        side: 'sl',
        kind: 'fixed',
        trigger,
        qty: QTY,
        exec: { type: 'market' },
        src: 'last',
        origin: {
          type: 'existing',
          carrier: 'exchange',
          orderId: OCO,
          seen: { triggerPrice: '0.07', quantity: QTY, source: 'last' },
        },
      },
    ],
    remove: [],
    breakeven: false,
    idempotencyKey,
  };
}

describe.skipIf(!DB_UP)('row amend through the protection set (#1489)', () => {
  beforeAll(async () => {
    lib = {
      set: await import('../apps/api/src/lib/perp-protection-set'),
      market: await import('../apps/api/src/lib/market'),
      crypto: await import('../apps/api/src/lib/crypto'),
      redis: await import('../apps/api/src/lib/redis'),
    };
    registerAdapter({ ...realBitget, createPrivateClient: () => fakeClient });
    await cleanup();
    await seed();
  });
  afterAll(async () => {
    registerAdapter(realBitget);
    await cleanup();
    for (const k of keys) {
      await lib.redis.redis.del(`perp:protection:receipt:${USER}:${k}`);
    }
  });

  test('only the named leg is amended, in place; no sibling is touched', async () => {
    amendBehavior = 'ok';
    writes.length = 0;
    lastAmend = undefined;
    await seedMarket();
    const r = await lib.set.setPerpPositionProtection(
      USER,
      rowRequest('0.071'),
    );
    expect(r).toEqual({
      ok: true,
      receipt: {
        ok: true,
        targetCarrier: 'plan',
        items: [
          { ref: 'leg:1', action: 'amended', ok: true, carrier: 'exchange' },
        ],
      },
    });
    // One write, the amend of that order — no place / cancel / plan amend
    expect(writes).toEqual(['amendPositionTpsl']);
    expect(lastAmend).toMatchObject({
      orderId: OCO,
      stopLoss: { triggerPrice: '0.071' },
    });
    // No platform stand-in was written either
    const rows = (await conn().execute(
      sql`select id from hoko.conditional_orders where user_id = ${USER}`,
    )) as unknown as unknown[];
    expect(rows).toHaveLength(0);
  });

  test('an amend that times out comes back ackUnknown, sent once', async () => {
    amendBehavior = 'timeout';
    writes.length = 0;
    await seedMarket();
    const r = await lib.set.setPerpPositionProtection(
      USER,
      rowRequest('0.0705'),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.receipt.ok).toBe(false);
    expect(r.receipt.items).toEqual([
      expect.objectContaining({
        ref: 'leg:1',
        action: 'amended',
        ok: false,
        ackUnknown: true,
      }),
    ]);
    expect(writes).toEqual(['amendPositionTpsl']);
  });
});
