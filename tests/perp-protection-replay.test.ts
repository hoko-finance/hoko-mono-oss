import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import {
  getAdapter,
  type PrivateTradingClient,
  registerAdapter,
} from '../packages/exchange-adapters/src';
import type { PerpProtectionSetRequest } from '../packages/schemas/src';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * A protection-set replay whose receipt was lost (#1526): the first attempt
 * wrote its platform legs, then the process died / timed out before storing
 * the receipt in Redis. The client resends the same request with the same
 * idempotency key; the write recognizes the stored legs by `client_ref` and
 * keeps them — but the same-price check ran first and read those very legs
 * as "another leg on this side at this price", answering 422
 * `duplicate_leg_price` for a request that had in fact succeeded.
 *
 * Real DB + Redis with a fake Bitget client that holds no native legs;
 * `breakeven: true` makes the target carrier the platform. No module mocks
 * (same approach as perp-protection-row-amend.test.ts).
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-protection-replay',
  probe: db
    ? async () => {
        await db.execute(sql`select 1`);
        await (await import('../apps/api/src/lib/redis')).redis.ping();
      }
    : undefined,
  what: 'DATABASE_URL / REDIS_URL',
  group: '永续保护集丢回执重放的真库集成测试',
});

const USER = '00000000-0000-4000-8000-00000015260a';
const ACC = '00000000-0000-4000-8000-00000015260b';
const SYMBOL = 'REPLAY1526-USDT-PERP';
const MARK = '0.08';
const QTY = '1000';

type Lib = {
  set: typeof import('../apps/api/src/lib/perp-protection-set');
  market: typeof import('../apps/api/src/lib/market');
  crypto: typeof import('../apps/api/src/lib/crypto');
  redis: typeof import('../apps/api/src/lib/redis');
};
let lib: Lib;

const writes: string[] = [];
const refuse =
  (name: string) =>
  async (..._args: unknown[]) => {
    writes.push(name);
    throw new Error(`${name} must not be called: the legs are platform legs`);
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
  getPositionTpsl: async () => [],
  getOpenConditionalOrders: async () => [],
  getAttachedTpslState: async () => ({}),
  amendPositionTpsl: refuse('amendPositionTpsl'),
  amendConditional: refuse('amendConditional'),
  cancelConditional: refuse('cancelConditional'),
  placeConditional: refuse('placeConditional'),
  cancelPositionTpsl: refuse('cancelPositionTpsl'),
  close: async () => {},
} as unknown as PrivateTradingClient;

/** Taken once at module top level and restored in afterAll */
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
      privyDid: 'test:perp-protection-replay',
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
            '[]'::jsonb, now())
  `);
}

const idempotencyKey = `ps-replay-${Date.now().toString(36)}`;
const request: PerpProtectionSetRequest = {
  exchange: 'bitget',
  accountId: ACC,
  symbol: SYMBOL,
  positionSide: 'long',
  marginMode: 'cross',
  legs: [
    {
      ref: 'leg:tp',
      side: 'tp',
      kind: 'fixed',
      trigger: '0.09',
      // Half: breakeven needs a TP that leaves a remainder to protect
      qty: '500',
      exec: { type: 'market' },
      src: 'last',
      origin: { type: 'new' },
    },
    {
      ref: 'leg:sl',
      side: 'sl',
      kind: 'fixed',
      trigger: '0.07',
      qty: QTY,
      exec: { type: 'market' },
      src: 'last',
      origin: { type: 'new' },
    },
  ],
  remove: [],
  // Breakeven puts every leg on the platform carrier
  breakeven: true,
  idempotencyKey,
};

async function liveLegIds(): Promise<string[]> {
  const rows = (await conn().execute(sql`
    select id from hoko.conditional_orders
    where user_id = ${USER} and status in ('pending', 'active')
    order by id
  `)) as unknown as { id: string }[];
  return rows.map((r) => r.id);
}

describe.skipIf(!DB_UP)(
  'protection set replay after a lost receipt (#1526)',
  () => {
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
      await lib.redis.redis.del(
        `perp:protection:receipt:${USER}:${idempotencyKey}`,
      );
    });

    test('the replay answers the first receipt and writes no second copy', async () => {
      writes.length = 0;
      await seedMarket();
      const first = await lib.set.setPerpPositionProtection(USER, request);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.receipt.ok).toBe(true);
      expect(first.receipt.targetCarrier).toBe('platform');
      const afterFirst = await liveLegIds();
      expect(afterFirst.length).toBeGreaterThanOrEqual(2);

      // The receipt never made it to Redis
      await lib.redis.redis.del(
        `perp:protection:receipt:${USER}:${idempotencyKey}`,
      );

      await seedMarket();
      const replay = await lib.set.setPerpPositionProtection(USER, request);
      expect(replay).toEqual(first);
      expect(await liveLegIds()).toEqual(afterFirst);
      expect(writes).toEqual([]);
    });

    test('a different request at the same price is still refused', async () => {
      // Another idempotency key: none of the stored legs are its own, so a
      // second TP at 0.09 next to the first is the duplicate the check exists
      // for
      const otherKey = `${idempotencyKey}-other`;
      const before = await liveLegIds();
      await seedMarket();
      const r = await lib.set.setPerpPositionProtection(USER, {
        ...request,
        breakeven: false,
        legs: [request.legs[0] as PerpProtectionSetRequest['legs'][number]],
        idempotencyKey: otherKey,
      });
      expect(r).toEqual({
        ok: false,
        status: 422,
        error: 'duplicate_leg_price',
      });
      expect(await liveLegIds()).toEqual(before);
      await lib.redis.redis.del(`perp:protection:receipt:${USER}:${otherKey}`);
    });
  },
);
