import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import {
  getAdapter,
  type PrivateTradingClient,
  registerAdapter,
} from '../packages/exchange-adapters/src';
import {
  isBreakevenBackstop,
  type PerpProtectionSetRequest,
} from '../packages/schemas/src';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * A perp protection-set request that only removes legs (`legs: []`) ignores
 * `breakeven` (#1596), like the option endpoint always did. It writes the
 * flag onto nothing, so it can't be refused for "no stop in the set" — the
 * set it names is empty whatever stops the group kept — and it must never be
 * read as "switch breakeven off" for the stops left. The backstop follows
 * each remaining stop's own flag (#1548), so `true` and `false` end the same.
 *
 * Real DB + Redis with a fake Bitget client that holds no native legs (same
 * harness as perp-protection-replay.test.ts). No module mocks.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-protection-remove-only',
  probe: db
    ? async () => {
        await db.execute(sql`select 1`);
        await (await import('../apps/api/src/lib/redis')).redis.ping();
      }
    : undefined,
  what: 'DATABASE_URL / REDIS_URL',
  group: '永续保护集只删腿时 breakeven 被忽略的真库集成测试',
});

const USER = '00000000-0000-4000-8000-00000015960a';
const ACC = '00000000-0000-4000-8000-00000015960b';
const SYMBOL = 'RMONLY1596-USDT-PERP';
const MARK = '0.08';
const QTY = '1000';

type Lib = {
  set: typeof import('../apps/api/src/lib/perp-protection-set');
  market: typeof import('../apps/api/src/lib/market');
  crypto: typeof import('../apps/api/src/lib/crypto');
  redis: typeof import('../apps/api/src/lib/redis');
};
let lib: Lib;

const refuse =
  (name: string) =>
  async (..._args: unknown[]) => {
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

async function clearLegs(): Promise<void> {
  await conn().execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.perp_tpsl_amendments where user_id = ${USER}`,
  );
  await clearLegs();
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
      privyDid: 'test:perp-protection-remove-only',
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

const keys: string[] = [];
const keyOf = (tag: string) => {
  const k = `ps-rmonly-${tag}-${Date.now().toString(36)}`;
  keys.push(k);
  return k;
};

type Leg = PerpProtectionSetRequest['legs'][number];
const newLeg = (
  ref: string,
  side: 'tp' | 'sl',
  trigger: string,
  qty: string,
): Leg => ({
  ref,
  side,
  kind: 'fixed',
  trigger,
  qty,
  exec: { type: 'market' },
  src: 'last',
  origin: { type: 'new' },
});

const request = (
  tag: string,
  over: Partial<PerpProtectionSetRequest>,
): PerpProtectionSetRequest => ({
  exchange: 'bitget',
  accountId: ACC,
  symbol: SYMBOL,
  positionSide: 'long',
  marginMode: 'cross',
  legs: [],
  remove: [],
  breakeven: false,
  idempotencyKey: keyOf(tag),
  ...over,
});

type Row = {
  id: string;
  kind: string;
  status: string;
  error: string | null;
  group_id: string | null;
  revision: number;
  spec: Record<string, unknown>;
};
const rows = async () =>
  (await conn().execute(sql`
    select id, kind, status::text as status, error, group_id, revision, spec
      from hoko.conditional_orders
     where user_id = ${USER}
     order by created_at, id`)) as unknown as Row[];
const isLive = (r: Row) => r.status === 'active' || r.status === 'pending';
const triggerOf = (r: Row) =>
  Number((r.spec.trigger as { price?: string } | undefined)?.price ?? 0);

/**
 * TP 50/50 + two 50% stops, breakeven on: the stops cover 100%, so no
 * backstop yet. Then a removal-only request deletes the lower stop with the
 * given `breakeven`; returns what it left
 */
async function removeOneOfTwoStops(breakeven: boolean) {
  await clearLegs();
  await seedMarket();
  const placed = await lib.set.setPerpPositionProtection(
    USER,
    request('place', {
      legs: [
        newLeg('tp1', 'tp', '0.09', '500'),
        newLeg('tp2', 'tp', '0.1', '500'),
        newLeg('sl1', 'sl', '0.07', '500'),
        newLeg('sl2', 'sl', '0.065', '500'),
      ],
      breakeven: true,
    }),
  );
  expect(placed.ok && placed.receipt.ok).toBe(true);
  const before = await rows();
  expect(before.some((r) => isBreakevenBackstop(r.spec as never))).toBe(false);
  const stops = before
    .filter((r) => r.kind === 'sl')
    .sort((a, b) => triggerOf(b) - triggerOf(a));
  const [keep, gone] = stops as [Row, Row];
  expect(keep.spec.breakevenAfterTp).toBe(true);

  await seedMarket();
  const r = await lib.set.setPerpPositionProtection(
    USER,
    request(`rm-${breakeven}`, {
      remove: [
        {
          ref: 'sl2',
          side: 'sl',
          origin: {
            type: 'existing',
            carrier: 'platform',
            conditionalId: gone.id,
            seen: { revision: gone.revision },
          },
        },
      ],
      breakeven,
    }),
  );
  const after = await rows();
  const byId = new Map(after.map((x) => [x.id, x]));
  const backstops = after.filter(
    (x) => isLive(x) && isBreakevenBackstop(x.spec as never),
  );
  return {
    r,
    keep: byId.get(keep.id) as Row,
    gone: byId.get(gone.id) as Row,
    // The backstop as the coverage decides it: id, revision and timestamps
    // differ between runs by construction
    backstops: backstops.map((b) => ({
      sameGroup: b.group_id === keep.group_id,
      status: b.status,
      kind: b.spec.kind,
      breakevenAfterTp: b.spec.breakevenAfterTp,
      quantity: b.spec.quantity,
      ratioPct: b.spec.ratioPct,
    })),
  };
}

describe.skipIf(!DB_UP)(
  'perp removal-only protection set ignores breakeven (#1596)',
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
      for (const k of keys) {
        await lib.redis.redis.del(`perp:protection:receipt:${USER}:${k}`);
      }
    });

    test('breakeven true: accepted (was 422 breakeven_without_sl), and ends exactly like false', async () => {
      const on = await removeOneOfTwoStops(true);
      expect(on.r.ok && on.r.receipt.ok).toBe(true);
      expect(on.gone.status).toBe('canceled');
      // The 50% left uncovered gets a backstop, from the stop that stays
      expect(on.backstops).toHaveLength(1);
      expect(on.backstops[0]?.sameGroup).toBe(true);

      const off = await removeOneOfTwoStops(false);
      expect(off.r.ok && off.r.receipt.ok).toBe(true);
      expect(off.backstops).toEqual(on.backstops);
      expect(off.keep.spec).toEqual(on.keep.spec);
    });

    test('breakeven false: the stop left keeps its own breakeven — never switched off by the request', async () => {
      const off = await removeOneOfTwoStops(false);
      expect(off.r.ok && off.r.receipt.ok).toBe(true);
      expect(off.keep.status).toBe('active');
      expect(off.keep.spec.breakevenAfterTp).toBe(true);
      expect(off.backstops).toEqual([
        expect.objectContaining({ breakevenAfterTp: true, sameGroup: true }),
      ]);
    });
  },
);
