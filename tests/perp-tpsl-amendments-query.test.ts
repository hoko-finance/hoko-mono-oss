import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * The read side of the TP/SL amendment audit (Issue #392). Pins four things:
 *
 * 1. **Account-row basis**: fetch only by the one resolved account row —
 *    other users' rows, and the same user's unbound old account rows (left
 *    by a rebind cutover), must not be mixed in;
 * 2. **"The last one before T"**: endpoint inclusive, one row per leg,
 *    changes after T don't count; for claimed children T is the
 *    exchange-side creation time, and reduce-only children narrow by side
 *    (rows with undeterminable side are kept);
 * 3. **ack_unknown comes out as is**, with outcome carried along (the UI
 *    marks "待核实" (to be verified) from it);
 * 4. **Empty results**: never amended = empty array with no error; account
 *    not found / not an exchange-placed child / no trigger time each have
 *    their own error, not confused with "never amended".
 *
 * Real DB, no module mocks; contract names don't exist in the product;
 * cleanup by user id.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-tpsl-amendments-query',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '止盈止损改单审计查询的真库集成测试',
});

const USER_A = '00000000-0000-4000-8000-0000000392a1';
const USER_B = '00000000-0000-4000-8000-0000000392b1';
const USER_C = '00000000-0000-4000-8000-0000000392c1';
const ACC_A = '00000000-0000-4000-8000-0000000392a2';
/** A's unbound old account row on the same exchange (left by the cutover) */
const ACC_A_OLD = '00000000-0000-4000-8000-0000000392a3';
const ACC_B = '00000000-0000-4000-8000-0000000392b2';
/**
 * A's exchange-placed child (sell reduce-only = close long), triggered at T
 */
const CHILD_A = '00000000-0000-4000-8000-0000000392a4';
/** A's regular order: not an exchange-placed child */
const USER_ORDER_A = '00000000-0000-4000-8000-0000000392a5';
/** A's exchange-placed child, but with no exchange-side creation time */
const CHILD_A_NO_TS = '00000000-0000-4000-8000-0000000392a6';
/** B's exchange-placed child: A asking by its id must find no such order */
const CHILD_B = '00000000-0000-4000-8000-0000000392b4';
const SYMBOL = 'AMDQRY-USDT-PERP';
const OTHER_SYMBOL = 'AMDQRYX-USDT-PERP';
/**
 * Contract dedicated to attached-leg narrowing (release #401 review): its
 * answers don't interfere with the cases above
 */
const ATT_SYMBOL = 'AMDQRYA-USDT-PERP';
/** Contract dedicated to the microsecond endpoint */
const US_SYMBOL = 'AMDQRYU-USDT-PERP';
/** A's exchange-placed child, claimed to parent PARENT_A */
const CHILD_ATT = '00000000-0000-4000-8000-0000000392a7';
/**
 * A's exchange-placed child not claimed to a parent (via the plan-order
 * ledger path, or not claimed at all)
 */
const CHILD_ATT_ORPHAN = '00000000-0000-4000-8000-0000000392a8';
/**
 * The children's parent, and an unrelated in-flight order on the same contract
 */
const PARENT_A = '00000000-0000-4000-8000-0000000392a9';
const UNRELATED_A = '00000000-0000-4000-8000-0000000392aa';

const BASE = Date.UTC(2026, 8, 20, 8, 0, 0);
const T1 = BASE;
const T2 = BASE + 60_000;
const T2_5 = BASE + 90_000;
const T3 = BASE + 120_000;
const T_TRIGGER = BASE + 150_000;
const T4 = BASE + 180_000;

type Q = typeof import('../apps/api/src/lib/perp-tpsl-amendments-query');
let q: Q;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

const USERS = [USER_A, USER_B, USER_C];

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const u of USERS) {
    await db.execute(
      sql`delete from hoko.perp_tpsl_amendments where user_id = ${u}`,
    );
    await db.execute(sql`delete from hoko.orders where user_id = ${u}`);
    await db.execute(
      sql`delete from hoko.exchange_accounts where user_id = ${u}`,
    );
    await db.execute(sql`delete from hoko.users where id = ${u}`);
  }
}

const leg = (triggerPrice: string) =>
  JSON.stringify({ triggerPrice, source: 'last', execution: 'market' });

async function amend(r: {
  user: string;
  account: string;
  symbol?: string;
  leg: 'takeProfit' | 'stopLoss';
  before: string | null;
  after: string | null;
  outcome?: 'accepted' | 'ack_unknown';
  positionSide?: 'long' | 'short' | null;
  /**
   * Position-level by default; attached legs always have empty position_side
   * (same as the write side)
   */
  attachedTo?: string;
  at: number;
  /** A timestamptz literal given directly (with microseconds), overrides at */
  atLiteral?: string;
}): Promise<void> {
  const attached = r.attachedTo !== undefined;
  await conn().execute(sql`
    insert into hoko.perp_tpsl_amendments
      (user_id, exchange_account_id, exchange, simulated, symbol,
       position_side, target, exchange_order_id, local_order_id, leg, before,
       after, outcome, created_at)
    values (${r.user}, ${r.account}, 'bitget', true, ${r.symbol ?? SYMBOL},
            ${attached ? null : r.positionSide === undefined ? 'long' : r.positionSide},
            ${attached ? 'order_attached' : 'position_leg'}, 'PROT392',
            ${r.attachedTo ?? null}, ${r.leg},
            ${r.before ? leg(r.before) : null}::jsonb,
            ${r.after ? leg(r.after) : null}::jsonb,
            ${r.outcome ?? 'accepted'},
            ${r.atLiteral ?? new Date(r.at).toISOString()}::timestamptz)
  `);
}

async function order(r: {
  id: string;
  user: string;
  account: string;
  origin: 'user' | 'exchange';
  exchangeCreatedAt: number | null;
  symbol?: string;
  parentOrderId?: string;
}): Promise<void> {
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, simulated, market_type,
       symbol, exchange_order_id, client_order_id, side, type, quantity,
       filled_quantity, status, reduce_only, origin, exchange_created_at,
       parent_order_id)
    values (${r.id}, ${r.user}, ${r.account}, 'bitget', true, 'perp',
            ${r.symbol ?? SYMBOL}, ${`X${r.id.slice(-4)}`},
            ${`hk392${r.id.slice(-4)}`},
            'sell', 'market', '10', '10', 'filled', true, ${r.origin},
            ${r.exchangeCreatedAt === null ? null : new Date(r.exchangeCreatedAt).toISOString()},
            ${r.parentOrderId ?? null})
  `);
}

async function seed(): Promise<void> {
  const crypto = await import('../apps/api/src/lib/crypto');
  for (const [u, did] of [
    [USER_A, 'test:perp-tpsl-amend-query-a'],
    [USER_B, 'test:perp-tpsl-amend-query-b'],
    [USER_C, 'test:perp-tpsl-amend-query-c'],
  ] as const) {
    await conn().execute(
      testUsersInsert({ id: u, privyDid: did, termsVersion: '2026-08-10' }),
    );
  }
  for (const [id, u, status] of [
    [ACC_A, USER_A, 'active'],
    [ACC_A_OLD, USER_A, 'unbound'],
    [ACC_B, USER_B, 'active'],
  ] as const) {
    const enc = crypto.encryptCredentials(
      { apiKey: 'test', apiSecret: 'test', passphrase: 'test' },
      { userId: u, exchange: 'bitget', accountId: id },
    );
    await conn().execute(sql`
      insert into hoko.exchange_accounts
        (id, user_id, exchange, status, simulated, credentials_ciphertext,
         dek_ciphertext, kms_key_id)
      values (${id}, ${u}, 'bitget', ${status}, true,
              ${enc.credentialsCiphertext}, ${enc.dekCiphertext},
              ${enc.kmsKeyId})
    `);
  }

  // A's current account: TP amended once, SL twice (the second with unknown
  // result), one with mismatched side, one after the trigger
  await amend({
    user: USER_A,
    account: ACC_A,
    leg: 'takeProfit',
    before: '0.09',
    after: '0.095',
    at: T1,
  });
  await amend({
    user: USER_A,
    account: ACC_A,
    leg: 'stopLoss',
    before: '0.076',
    after: '0.07',
    at: T1,
  });
  await amend({
    user: USER_A,
    account: ACC_A,
    leg: 'stopLoss',
    before: '0.07',
    after: '0.068',
    outcome: 'ack_unknown',
    positionSide: null,
    at: T2,
  });
  await amend({
    user: USER_A,
    account: ACC_A,
    leg: 'stopLoss',
    before: '0.2',
    after: '0.21',
    positionSide: 'short',
    at: T2_5,
  });
  await amend({
    user: USER_A,
    account: ACC_A,
    leg: 'stopLoss',
    before: '0.068',
    after: '0.06',
    at: T4,
  });
  await amend({
    user: USER_A,
    account: ACC_A,
    symbol: OTHER_SYMBOL,
    leg: 'stopLoss',
    before: '1',
    after: '2',
    at: T2,
  });
  // A's old account row and B's account: both before T and newer than any of
  // A's rows — mixed in, they'd displace the answer
  await amend({
    user: USER_A,
    account: ACC_A_OLD,
    leg: 'stopLoss',
    before: '9',
    after: '8',
    at: T3,
  });
  await amend({
    user: USER_B,
    account: ACC_B,
    leg: 'stopLoss',
    before: '7',
    after: '6',
    at: T3,
  });
  await amend({
    user: USER_B,
    account: ACC_B,
    leg: 'takeProfit',
    before: '5',
    after: null,
    at: T3,
  });

  await order({
    id: CHILD_A,
    user: USER_A,
    account: ACC_A,
    origin: 'exchange',
    exchangeCreatedAt: T_TRIGGER,
  });
  await order({
    id: USER_ORDER_A,
    user: USER_A,
    account: ACC_A,
    origin: 'user',
    exchangeCreatedAt: T_TRIGGER,
  });
  await order({
    id: CHILD_A_NO_TS,
    user: USER_A,
    account: ACC_A,
    origin: 'exchange',
    exchangeCreatedAt: null,
  });
  // Attached-leg narrowing: position-level SL at T1; the child's parent
  // amended its attached SL at T2; an unrelated in-flight order on the same
  // contract amended its attached SL later (T3) — without narrowing, it would
  // displace the first two as the answer
  await amend({
    user: USER_A,
    account: ACC_A,
    symbol: ATT_SYMBOL,
    leg: 'stopLoss',
    before: '0.076',
    after: '0.07',
    at: T1,
  });
  await amend({
    user: USER_A,
    account: ACC_A,
    symbol: ATT_SYMBOL,
    leg: 'stopLoss',
    before: '0.07',
    after: '0.066',
    attachedTo: PARENT_A,
    at: T2,
  });
  await amend({
    user: USER_A,
    account: ACC_A,
    symbol: ATT_SYMBOL,
    leg: 'stopLoss',
    before: '0.05',
    after: '0.04',
    attachedTo: UNRELATED_A,
    at: T3,
  });
  await order({
    id: CHILD_ATT,
    user: USER_A,
    account: ACC_A,
    origin: 'exchange',
    exchangeCreatedAt: T_TRIGGER,
    symbol: ATT_SYMBOL,
    parentOrderId: PARENT_A,
  });
  await order({
    id: CHILD_ATT_ORPHAN,
    user: USER_A,
    account: ACC_A,
    origin: 'exchange',
    exchangeCreatedAt: T_TRIGGER,
    symbol: ATT_SYMBOL,
  });

  // Microsecond endpoint: at microsecond 456 within T4's millisecond (now()'s
  // real precision)
  await amend({
    user: USER_A,
    account: ACC_A,
    symbol: US_SYMBOL,
    leg: 'takeProfit',
    before: '1',
    after: '1.1',
    at: T4,
    atLiteral: `${new Date(T4).toISOString().slice(0, -1)}456Z`,
  });

  await order({
    id: CHILD_B,
    user: USER_B,
    account: ACC_B,
    origin: 'exchange',
    exchangeCreatedAt: T_TRIGGER,
  });
}

describe.skipIf(!DB_UP)('TP/SL amend audit query (#392)', () => {
  beforeAll(async () => {
    q = await import('../apps/api/src/lib/perp-tpsl-amendments-query');
    await cleanup();
    await seed();
  });
  afterAll(async () => {
    await cleanup();
  });

  test('history: returns only records of the current account row, newest first; no records from other users or old account rows mixed in', async () => {
    const res = await q.listPerpTpslAmendments(USER_A, {
      exchange: 'bitget',
      symbol: SYMBOL,
    });
    expect(res.error).toBeUndefined();
    expect(res.amendments).toHaveLength(5);
    expect(
      res.amendments.slice(0, 3).map((a) => a.after?.triggerPrice),
    ).toEqual(['0.06', '0.21', '0.068']);
    // The two T1 rows share a timestamp, ordered by id as a fallback; compare
    // only as a set
    expect(
      new Set(res.amendments.slice(3).map((a) => a.after?.triggerPrice)),
    ).toEqual(new Set(['0.095', '0.07']));
    const prices = res.amendments.map((a) => a.after?.triggerPrice);
    for (const foreign of ['8', '6']) expect(prices).not.toContain(foreign);

    const b = await q.listPerpTpslAmendments(USER_B, { exchange: 'bitget' });
    expect(b.amendments.map((a) => a.after?.triggerPrice ?? null)).toEqual(
      expect.arrayContaining(['6', null]),
    );
    expect(b.amendments).toHaveLength(2);
  });

  test('history: filters by leg, time window (inclusive of endpoints) and count', async () => {
    const sl = await q.listPerpTpslAmendments(USER_A, {
      exchange: 'bitget',
      symbol: SYMBOL,
      leg: 'stopLoss',
      sinceTs: T2,
      untilTs: T2_5,
    });
    expect(sl.amendments.map((a) => a.after?.triggerPrice)).toEqual([
      '0.21',
      '0.068',
    ]);
    const one = await q.listPerpTpslAmendments(USER_A, {
      exchange: 'bitget',
      limit: 1,
    });
    expect(one.amendments).toHaveLength(1);
    expect(one.amendments[0]?.createdTs).toBe(T4);
  });

  test('last one before T: inclusive, one row per leg, those after T excluded; ack_unknown carries outcome as is', async () => {
    const res = await q.latestPerpTpslAmendments(USER_A, {
      exchange: 'bitget',
      symbol: SYMBOL,
      atTs: T2,
    });
    expect(res.atTs).toBe(T2);
    const byLeg = Object.fromEntries(res.amendments.map((a) => [a.leg, a]));
    expect(byLeg.takeProfit?.after?.triggerPrice).toBe('0.095');
    // The row at endpoint T2 counts
    expect(byLeg.stopLoss?.after?.triggerPrice).toBe('0.068');
    expect(byLeg.stopLoss?.outcome).toBe('ack_unknown');
    expect(byLeg.stopLoss?.before?.triggerPrice).toBe('0.07');

    // Without side narrowing, the latest SL before T3 is that short row (B's
    // and the old account's T3 rows don't count)
    const t3 = await q.latestPerpTpslAmendments(USER_A, {
      exchange: 'bitget',
      symbol: SYMBOL,
      atTs: T3,
      leg: 'stopLoss',
    });
    expect(t3.amendments).toHaveLength(1);
    expect(t3.amendments[0]?.after?.triggerPrice).toBe('0.21');
  });

  test('placed child orders: T is the exchange-side creation time; reduce-only sell orders only match long and unknown-side rows', async () => {
    const res = await q.perpTpslAmendmentsAtOrder(USER_A, CHILD_A);
    expect(res?.error).toBeUndefined();
    expect(res?.atTs).toBe(T_TRIGGER);
    const byLeg = Object.fromEntries(
      (res?.amendments ?? []).map((a) => [a.leg, a]),
    );
    // The T2_5 short row is narrowed out by side; the T2 row with unknown
    // side is kept; T4 is after the trigger
    expect(byLeg.stopLoss?.after?.triggerPrice).toBe('0.068');
    expect(byLeg.stopLoss?.outcome).toBe('ack_unknown');
    expect(byLeg.takeProfit?.after?.triggerPrice).toBe('0.095');
    expect(byLeg.takeProfit?.outcome).toBe('accepted');
  });

  test('placed child orders: orders of others are not found; regular orders and missing trigger time each get a reason code', async () => {
    expect(await q.perpTpslAmendmentsAtOrder(USER_A, CHILD_B)).toBeUndefined();
    const b = await q.perpTpslAmendmentsAtOrder(USER_B, CHILD_B);
    // B asking itself: sees only B's rows (A's 0.068 / 0.095 absent)
    expect(b?.amendments.map((a) => a.after?.triggerPrice ?? null)).toEqual(
      expect.arrayContaining(['6', null]),
    );
    expect(b?.amendments).toHaveLength(2);

    expect(await q.perpTpslAmendmentsAtOrder(USER_A, USER_ORDER_A)).toEqual({
      amendments: [],
      error: 'not_exchange_child_order',
    });
    expect(await q.perpTpslAmendmentsAtOrder(USER_A, CHILD_A_NO_TS)).toEqual({
      amendments: [],
      error: 'trigger_time_unknown',
    });
  });

  test('placed child orders: attached legs only match the claimed parent order; unrelated open orders on the same contract do not count', async () => {
    const withParent = await q.perpTpslAmendmentsAtOrder(USER_A, CHILD_ATT);
    expect(withParent?.amendments).toHaveLength(1);
    expect(withParent?.amendments[0]?.target).toBe('order_attached');
    expect(withParent?.amendments[0]?.after?.triggerPrice).toBe('0.066');

    // Not claimed to a parent: no attached legs taken at all, only the
    // position-level one remains
    const orphan = await q.perpTpslAmendmentsAtOrder(USER_A, CHILD_ATT_ORPHAN);
    expect(orphan?.amendments).toHaveLength(1);
    expect(orphan?.amendments[0]?.target).toBe('position_leg');
    expect(orphan?.amendments[0]?.after?.triggerPrice).toBe('0.07');

    // /latest has no parent to resolve: position-level only
    const latest = await q.latestPerpTpslAmendments(USER_A, {
      exchange: 'bitget',
      symbol: ATT_SYMBOL,
      atTs: T4,
      leg: 'stopLoss',
    });
    expect(latest.amendments.map((a) => a.after?.triggerPrice)).toEqual([
      '0.07',
    ]);
  });

  test('endpoint inclusion holds at microsecond precision: querying with the createdTs of a row finds that row', async () => {
    const [row] = (
      await q.listPerpTpslAmendments(USER_A, {
        exchange: 'bitget',
        symbol: US_SYMBOL,
      })
    ).amendments;
    expect(row?.createdTs).toBe(T4);
    const id = row?.id ?? '';
    expect(id).not.toBe('');
    const until = await q.listPerpTpslAmendments(USER_A, {
      exchange: 'bitget',
      symbol: US_SYMBOL,
      untilTs: T4,
    });
    expect(until.amendments.map((a) => a.id)).toEqual([id]);
    const latest = await q.latestPerpTpslAmendments(USER_A, {
      exchange: 'bitget',
      symbol: US_SYMBOL,
      atTs: T4,
    });
    expect(latest.amendments.map((a) => a.id)).toEqual([id]);
    // The previous millisecond still doesn't count
    const before = await q.latestPerpTpslAmendments(USER_A, {
      exchange: 'bitget',
      symbol: US_SYMBOL,
      atTs: T4 - 1,
    });
    expect(before.amendments).toEqual([]);
  });

  test('empty result: never amended is an empty array without error; no bound account carries error', async () => {
    const early = await q.latestPerpTpslAmendments(USER_A, {
      exchange: 'bitget',
      symbol: SYMBOL,
      atTs: T1 - 1,
    });
    expect(early).toEqual({ amendments: [], atTs: T1 - 1 });
    const none = await q.listPerpTpslAmendments(USER_A, {
      exchange: 'bitget',
      symbol: 'NOPE392-USDT-PERP',
    });
    expect(none).toEqual({ amendments: [] });
    // No account bound on another exchange
    expect(await q.listPerpTpslAmendments(USER_A, { exchange: 'okx' })).toEqual(
      { amendments: [], error: 'no_exchange_account' },
    );
    expect(
      await q.latestPerpTpslAmendments(USER_C, {
        exchange: 'bitget',
        symbol: SYMBOL,
        atTs: T4,
      }),
    ).toEqual({ amendments: [], error: 'no_exchange_account' });
  });
});
