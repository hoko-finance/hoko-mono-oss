import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setSystemTime,
  test,
} from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import {
  getAdapter,
  type PrivateTradingClient,
  registerAdapter,
} from '../packages/exchange-adapters/src';
import type { PositionTpsl } from '../packages/schemas/src';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * The two api-side locks must not silently expire when **slow reads add up
 * past the TTL** (Issue #522).
 *
 * 1. The per-lot attach's `lock:close` (slow reads before the first order,
 *    a renewer created too late) had its cases here until the attach was
 *    removed in #1489 (the protection set, which replaced it, creates its
 *    renewer as soon as it takes the lock: lib/perp-protection-set.ts).
 * 2. The position amend lock `lock:tpsl-order:{orderId}` was a fixed 25s and
 *    never renewed: leg read 8s + fallback position read 8s + amend 10s
 *    exceeds it, and concurrent amends reproduce "the later one reverts the
 *    earlier one to old values".
 *
 * ## How to fake "tens of seconds of slow reads" in a seconds-long test
 * No real sleep: every slow call in the fake client calls `elapse(ms)`, which
 * fast-forwards **both clocks** together — in-process `Date.now()`
 * (`setSystemTime`; the renewer measures elapsed time by it) and the lock
 * key's remaining TTL in Redis (`PEXPIRE pttl-ms`; DEL if not enough is left,
 * equivalent to really expiring). The two clocks move in step, differing from
 * real waiting only in wall time. An expiry records a `lapsed` entry: the
 * assertion is "the lock was never lost during the whole flow".
 *
 * 3. (#555) The native carrier must renew once more right before submitting
 *    (`beforeSubmit`); if renewal fails it doesn't send, and the ledger
 *    records why.
 *
 * 4. (#547 item 8) A Redis failure during renewal used to be folded into "lock
 *    lost", returning 409 `lock_lost` (copy "操作耗时过长、锁已被释放" (operation
 *    took too long, lock released)), while the same failure at acquisition
 *    returned 503 `lock_unavailable`. Both steps now share one definition; a
 *    `lock_unavailable` written to the ledger by the pre-submit gate must also
 *    land in the ledger as the reason the order wasn't sent.
 *
 * Real database + real Redis; the exchange private client temporarily replaces
 * the Bitget factory via `registerAdapter` (the real factory is captured once
 * at module top level and restored in afterAll; reasons in
 * perp-tpsl-amendments.test.ts), and market data and contract metadata keys
 * for this test's own contract are preseeded in the process cache.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-tpsl-lock-renewal',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '补挂/改单锁续期的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000052201';
const ACC = '00000000-0000-4000-8000-000000052202';
/** This test's contract */
const sym = 'LOCKRENEW-USDT-PERP';
const MARK = '100';
const AMEND_ORDER_ID = 'TPSL522';

/**
 * Duration of each slow call: each one's upstream timeout cap (READ 8s / PLACE
 * and AMEND 10s)
 */
const READ_MS = 8_000;
const WRITE_MS = 10_000;

type Lib = {
  pos: typeof import('../apps/api/src/lib/perp-position-tpsl');
  plan: typeof import('../apps/api/src/lib/perp-plan');
  optionOrder: typeof import('../apps/api/src/lib/option-order');
  market: typeof import('../apps/api/src/lib/market');
  crypto: typeof import('../apps/api/src/lib/crypto');
  lock: typeof import('../apps/api/src/lib/lock');
  redis: typeof import('../apps/api/src/lib/redis');
  engineLock: typeof import('../apps/engine/src/lib/lock');
};
let lib: Lib;

const realBitget = getAdapter('bitget');

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

// —— Virtual clock ——

/** The lock key this test watches; elapse only deducts from its TTL */
let watchedKey = '';
let clockBase = 0;
let clockOffset = 0;
/** Which step's duration the lock expired during (empty = held throughout) */
let lapsed: string[] = [];

async function elapse(ms: number, what: string): Promise<void> {
  const r = lib.redis.redis;
  const pttl = await r.pttl(watchedKey);
  if (pttl > 0) {
    if (pttl <= ms) {
      await r.del(watchedKey);
      lapsed.push(what);
    } else {
      await r.pexpire(watchedKey, pttl - ms);
    }
  }
  clockOffset += ms;
  setSystemTime(new Date(clockBase + clockOffset));
}

function resetClock(key: string): void {
  watchedKey = key;
  clockBase = Date.now();
  clockOffset = 0;
  lapsed = [];
}

// —— Fake client ——

/**
 * At each order placement: is the lock still held, and can engine's close
 * slip in
 */
let placeObservations: { held: boolean; engineSlippedIn: boolean }[] = [];

/**
 * Makes only the "renew" Lua script (with pexpire) fail, while acquire (SET)
 * and release (del) work normally — what a Redis failure at the renewal step
 * looks like (#547 item 8). `when` decides from which moment it breaks.
 */
function breakExtend(when: () => boolean = () => true) {
  const r = lib.redis.redis;
  const orig = r.eval.bind(r);
  const calls = { failed: 0 };
  r.eval = ((...a: Parameters<typeof orig>) => {
    if (String(a[0]).includes('pexpire') && when()) {
      calls.failed += 1;
      return Promise.reject(new Error('probe: Connection is closed.'));
    }
    return orig(...a);
  }) as typeof r.eval;
  return {
    calls,
    restore: () => {
      r.eval = orig;
    },
  };
}
/**
 * The amend group: the protection order resting on the exchange (no
 * positionSide = net mode, forcing the fallback position read)
 */
const amendGroups = (): PositionTpsl[] => [
  {
    symbol: sym,
    legs: [
      {
        leg: 'stopLoss',
        orderId: AMEND_ORDER_ID,
        triggerPrice: '95',
        source: 'mark',
        execution: 'market',
        quantity: '10',
      },
    ],
  },
];
let mode: 'place' | 'amend' = 'place';

const fakeClient = {
  getPositionTpsl: async () => {
    await elapse(READ_MS, 'getPositionTpsl');
    return mode === 'amend' ? amendGroups() : [];
  },
  getOpenConditionalOrders: async () => {
    await elapse(READ_MS, 'getOpenConditionalOrders');
    return [];
  },
  getPositions: async () => {
    await elapse(READ_MS, 'getPositions');
    return [
      {
        ref: { exchange: 'bitget', marketType: 'perp', symbol: sym },
        side: 'long',
        quantity: '10',
        marginMode: 'cross',
      },
    ];
  },
  placeConditionalOrder: async () => {
    const held = (await lib.redis.redis.get(watchedKey)) !== null;
    // If the lock is already lost, engine grabbing the same close lock now
    // succeeds — exactly item 6's window
    const e = await lib.engineLock.withLock(
      lib.engineLock.closeLockKey(ACC, sym),
      1_000,
      async () => true,
    );
    placeObservations.push({ held, engineSlippedIn: e.acquired });
    await elapse(WRITE_MS, 'placeConditionalOrder');
    return {
      conditionalOrderId: `PLAN522-${placeObservations.length}`,
      status: 'active',
    };
  },
  amendPositionTpsl: async () => {
    await elapse(WRITE_MS, 'amendPositionTpsl');
  },
  cancelConditionalOrder: async () => {},
  close: async () => {},
} as unknown as PrivateTradingClient;

// —— Fixtures ——

async function seedMarket(opts: { ticker?: boolean } = {}): Promise<void> {
  const tag = lib.market.marketEnvTag('bitget', true);
  // Generous TTL: the virtual clock fast-forwards nearly a minute per test,
  // so a 60s key would "expire" midway
  if (opts.ticker !== false) {
    await lib.market.cached(
      `perp:mark:bitget${tag}:${sym}`,
      3_600_000,
      async () => ({ last: MARK, markPrice: MARK, indexPrice: MARK }),
    );
  }
  await lib.market.cached(
    `perp:inst:bitget${tag}:${sym}`,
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
    'perp_tpsl_amendments',
    'conditional_orders',
    'perp_plan_orders',
    'perp_plan_order_requests',
    'position_lots',
    'perp_positions',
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
      privyDid: 'test:perp-tpsl-lock-renewal',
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

async function resetRows(): Promise<void> {
  for (const table of [
    'perp_tpsl_amendments',
    'conditional_orders',
    'perp_plan_orders',
    'perp_plan_order_requests',
    'position_lots',
    'perp_positions',
  ]) {
    await conn().execute(
      sql`delete from ${sql.raw(`hoko.${table}`)} where user_id = ${USER}`,
    );
  }
}

describe.skipIf(!DB_UP)('api-side lock renewal (#522)', () => {
  beforeAll(async () => {
    lib = {
      pos: await import('../apps/api/src/lib/perp-position-tpsl'),
      plan: await import('../apps/api/src/lib/perp-plan'),
      optionOrder: await import('../apps/api/src/lib/option-order'),
      market: await import('../apps/api/src/lib/market'),
      crypto: await import('../apps/api/src/lib/crypto'),
      lock: await import('../apps/api/src/lib/lock'),
      redis: await import('../apps/api/src/lib/redis'),
      engineLock: await import('../apps/engine/src/lib/lock'),
    };
    registerAdapter({ ...realBitget, createPrivateClient: () => fakeClient });
    await cleanup();
    await seed();
  });
  afterAll(async () => {
    setSystemTime();
    registerAdapter(realBitget);
    if (lib) {
      await lib.redis.redis.del(lib.lock.closeLockKey(ACC, sym));
      await lib.redis.redis.del(lib.lock.tpslOrderLockKey(AMEND_ORDER_ID));
    }
    await cleanup();
  });

  /**
   * #555 item 3: the native carrier's pre-submit gate. beforeSubmit returns
   * false → not a byte is written on the exchange side: placeConditionalOrder
   * isn't called, the ledger records rejected / lock_lost, and 409 is
   * returned.
   */
  test('native: pre-submit gate (beforeSubmit) fails to renew → no order sent, ledger rejected/lock_lost, 409', async () => {
    mode = 'place';
    placeObservations = [];
    await resetRows();
    await seedMarket();
    resetClock(lib.lock.closeLockKey(ACC, sym));
    const order: string[] = [];
    try {
      const r = await lib.plan.placePerpPlanOrder(
        USER,
        {
          exchange: 'bitget',
          symbol: sym,
          side: 'sell',
          quantity: '10',
          triggerPrice: '95',
          triggerSource: 'mark',
          execution: 'market',
          marginMode: 'cross',
          reduceOnly: true,
        },
        {
          idempotencyKey: 't555-before-submit',
          beforeSubmit: async () => {
            order.push('beforeSubmit');
            return false;
          },
        },
      );
      expect(r).toEqual({ ok: false, status: 409, error: 'lock_lost' });
      expect(order).toEqual(['beforeSubmit']);
      expect(placeObservations).toHaveLength(0);
      const ledger = (await conn().execute(
        sql`select status, error from hoko.perp_plan_order_requests where user_id = ${USER}`,
      )) as unknown as { status: string; error: string | null }[];
      expect(ledger).toEqual([{ status: 'rejected', error: 'lock_lost' }]);
    } finally {
      setSystemTime();
    }
  });

  test('position amend: read legs 8s + fallback position query 8s + amend 10s (26s > 25s TTL), amend lock never lost throughout', async () => {
    mode = 'amend';
    await resetRows();
    await seedMarket();
    resetClock(lib.lock.tpslOrderLockKey(AMEND_ORDER_ID));
    try {
      const r = await lib.pos.amendPerpPositionTpsl(USER, {
        exchange: 'bitget',
        symbol: sym,
        orderId: AMEND_ORDER_ID,
        stopLossTriggerPrice: '94',
      });
      expect(r).toEqual({ ok: true });
      expect(
        lapsed,
        `改单锁在这些慢调用里过期了：${lapsed.join(', ')}`,
      ).toEqual([]);
    } finally {
      setSystemTime();
    }
  });

  test('native: Redis failure when the pre-submit gate renews → no order sent, ledger rejected/lock_unavailable', async () => {
    mode = 'place';
    placeObservations = [];
    await resetRows();
    await seedMarket();
    resetClock(lib.lock.closeLockKey(ACC, sym));
    try {
      const r = await lib.plan.placePerpPlanOrder(
        USER,
        {
          exchange: 'bitget',
          symbol: sym,
          side: 'sell',
          quantity: '10',
          triggerPrice: '95',
          triggerSource: 'mark',
          execution: 'market',
          marginMode: 'cross',
          reduceOnly: true,
        },
        {
          idempotencyKey: 't547-before-submit-unavailable',
          beforeSubmit: Object.assign(async () => false, {
            failure: 'lock_unavailable' as const,
          }),
        },
      );
      expect(r).toMatchObject({ ok: false, error: 'lock_unavailable' });
      expect(placeObservations).toHaveLength(0);
      const ledger = (await conn().execute(
        sql`select status, error from hoko.perp_plan_order_requests where user_id = ${USER}`,
      )) as unknown as { status: string; error: string | null }[];
      expect(ledger).toEqual([
        { status: 'rejected', error: 'lock_unavailable' },
      ]);
    } finally {
      setSystemTime();
    }
  });

  test('position amend: Redis failure at the renewal step → 503 lock_unavailable, amend not sent', async () => {
    mode = 'amend';
    await resetRows();
    await seedMarket();
    resetClock(lib.lock.tpslOrderLockKey(AMEND_ORDER_ID));
    const broken = breakExtend();
    try {
      const r = await lib.pos.amendPerpPositionTpsl(USER, {
        exchange: 'bitget',
        symbol: sym,
        orderId: AMEND_ORDER_ID,
        stopLossTriggerPrice: '94',
      });
      expect(broken.calls.failed).toBeGreaterThan(0);
      expect(r).toEqual({ ok: false, status: 503, error: 'lock_unavailable' });
    } finally {
      broken.restore();
      await lib.redis.redis.del(watchedKey);
      setSystemTime();
    }
  });
});
