import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * Lot ledger rows for bar replay (#1252). Pins:
 *
 * 1. **Ownership**: only the resolved account row of the caller — another
 *    user's lots, the same user's unbound old row, and another contract are
 *    never mixed in; two live accounts on one exchange without `accountId`
 *    → `account_required`, not a guess;
 * 2. **Range**: lots open somewhere in `[sinceTs, untilTs]` — closed before
 *    the range or opened after it are left out; each comes with all its
 *    closes (including ones before `sinceTs`: the remainder at a bar needs
 *    them);
 * 3. **Ledger start**: the earliest of the account's fills and lots;
 *    absent while the projection has never run.
 *
 * Real DB, no module mocks; contract names don't exist in the product;
 * cleanup by user id.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-replay-lots',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '回放持仓台账查询的真库集成测试',
});

const USER_A = '00000000-0000-4000-8000-0000001252a1';
const USER_B = '00000000-0000-4000-8000-0000001252b1';
/** Two live accounts on one exchange: accountId becomes mandatory */
const USER_C = '00000000-0000-4000-8000-0000001252c1';
const ACC_A = '00000000-0000-4000-8000-0000001252a2';
const ACC_A_OLD = '00000000-0000-4000-8000-0000001252a3';
const ACC_B = '00000000-0000-4000-8000-0000001252b2';
const ACC_C1 = '00000000-0000-4000-8000-0000001252c2';
const ACC_C2 = '00000000-0000-4000-8000-0000001252c3';
const SYMBOL = 'RPLOTS-USDT-PERP';
const OTHER_SYMBOL = 'RPLOTSX-USDT-PERP';

const BASE = Date.UTC(2026, 9, 1, 0, 0, 0);
const H = 3_600_000;

type Q = typeof import('../apps/api/src/lib/perp-replay-lots');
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
      sql`delete from hoko.position_lot_closes where user_id = ${u}`,
    );
    await db.execute(sql`delete from hoko.position_lots where user_id = ${u}`);
    await db.execute(sql`delete from hoko.fills where user_id = ${u}`);
    await db.execute(
      sql`delete from hoko.exchange_accounts where user_id = ${u}`,
    );
    await db.execute(sql`delete from hoko.users where id = ${u}`);
  }
}

async function lot(r: {
  id: string;
  user: string;
  account: string;
  symbol?: string;
  side?: 'long' | 'short';
  source?: 'hoko' | 'genesis';
  qty: string;
  remaining: string;
  price: string | null;
  openedAt: number;
  closedAt?: number;
}): Promise<void> {
  await conn().execute(sql`
    insert into hoko.position_lots
      (id, user_id, exchange_account_id, exchange, market_type, symbol, side,
       margin_mode, simulated, source, open_qty, remaining_qty, entry_price,
       opened_at, closed_at)
    values (${r.id}, ${r.user}, ${r.account}, 'bitget', 'perp',
            ${r.symbol ?? SYMBOL}, ${r.side ?? 'long'}, 'cross', true,
            ${r.source ?? 'hoko'}, ${r.qty}, ${r.remaining}, ${r.price},
            ${new Date(r.openedAt).toISOString()}::timestamptz,
            ${r.closedAt === undefined ? null : new Date(r.closedAt).toISOString()}::timestamptz)
  `);
}

async function close(r: {
  lot: string;
  user: string;
  account: string;
  qty: string;
  at: number;
}): Promise<void> {
  await conn().execute(sql`
    insert into hoko.position_lot_closes
      (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
       side, simulated, close_kind, qty, pnl_basis, closed_at,
       close_group_key)
    values (${r.lot}, ${r.user}, ${r.account}, 'bitget', 'perp', ${SYMBOL},
            'long', true, 'reconcile', ${r.qty}, 'unknown',
            ${new Date(r.at).toISOString()}::timestamptz,
            ${`r:${r.account}:${SYMBOL}:long:${r.at}`})
  `);
}

async function fill(user: string, account: string, at: number) {
  await conn().execute(sql`
    insert into hoko.fills
      (user_id, exchange_account_id, exchange, market_type, symbol, side,
       simulated, exchange_fill_id, price, quantity, fee, fee_currency,
       liquidity, source, ts)
    values (${user}, ${account}, 'bitget', 'perp', ${SYMBOL}, 'buy', true,
            ${`F${at}`}, '100', '1', '0', 'USDT', 'taker', 'hoko',
            ${new Date(at).toISOString()}::timestamptz)
  `);
}

const L = (n: number) => `00000000-0000-4000-8000-00000012520${n}`;

async function seed(): Promise<void> {
  const crypto = await import('../apps/api/src/lib/crypto');
  for (const [u, did] of [
    [USER_A, 'test:perp-replay-lots-a'],
    [USER_B, 'test:perp-replay-lots-b'],
    [USER_C, 'test:perp-replay-lots-c'],
  ] as const) {
    await conn().execute(
      testUsersInsert({ id: u, privyDid: did, termsVersion: '2026-08-10' }),
    );
  }
  for (const [id, u, status, cursor] of [
    [ACC_A, USER_A, 'active', BASE + 10 * H],
    [ACC_A_OLD, USER_A, 'unbound', null],
    [ACC_B, USER_B, 'active', BASE],
    [ACC_C1, USER_C, 'active', null],
    [ACC_C2, USER_C, 'active', null],
  ] as const) {
    const enc = crypto.encryptCredentials(
      { apiKey: 'test', apiSecret: 'test', passphrase: 'test' },
      { userId: u, exchange: 'bitget', accountId: id },
    );
    await conn().execute(sql`
      insert into hoko.exchange_accounts
        (id, user_id, exchange, status, simulated, credentials_ciphertext,
         dek_ciphertext, kms_key_id, lots_cursor_ts)
      values (${id}, ${u}, 'bitget', ${status}, true,
              ${enc.credentialsCiphertext}, ${enc.dekCiphertext},
              ${enc.kmsKeyId},
              ${cursor === null ? null : new Date(cursor).toISOString()}::timestamptz)
    `);
  }

  // A: first fill at BASE + 1h is the ledger start
  await fill(USER_A, ACC_A, BASE + H);
  // Opened at 2h, half closed at 3h (before the range), rest at 8h
  await lot({
    id: L(1),
    user: USER_A,
    account: ACC_A,
    qty: '2',
    remaining: '0',
    price: '100',
    openedAt: BASE + 2 * H,
    closedAt: BASE + 8 * H,
  });
  await close({
    lot: L(1),
    user: USER_A,
    account: ACC_A,
    qty: '1',
    at: BASE + 3 * H,
  });
  await close({
    lot: L(1),
    user: USER_A,
    account: ACC_A,
    qty: '1',
    at: BASE + 8 * H,
  });
  // Fully closed before the range
  await lot({
    id: L(2),
    user: USER_A,
    account: ACC_A,
    qty: '1',
    remaining: '0',
    price: '90',
    openedAt: BASE + 2 * H,
    closedAt: BASE + 3 * H,
  });
  // Still open, cost unknown
  await lot({
    id: L(3),
    user: USER_A,
    account: ACC_A,
    source: 'genesis',
    qty: '1',
    remaining: '1',
    price: null,
    openedAt: BASE + 5 * H,
  });
  // Opened after the range
  await lot({
    id: L(4),
    user: USER_A,
    account: ACC_A,
    qty: '1',
    remaining: '1',
    price: '110',
    openedAt: BASE + 20 * H,
  });
  // Same account, another contract
  await lot({
    id: L(5),
    user: USER_A,
    account: ACC_A,
    symbol: OTHER_SYMBOL,
    qty: '1',
    remaining: '1',
    price: '1',
    openedAt: BASE + 4 * H,
  });
  // A's old row and B's account, same contract, inside the range
  await lot({
    id: L(6),
    user: USER_A,
    account: ACC_A_OLD,
    qty: '9',
    remaining: '9',
    price: '9',
    openedAt: BASE + 4 * H,
  });
  await lot({
    id: L(7),
    user: USER_B,
    account: ACC_B,
    qty: '7',
    remaining: '7',
    price: '7',
    openedAt: BASE + 4 * H,
  });
}

beforeAll(async () => {
  if (!DB_UP) return;
  q = await import('../apps/api/src/lib/perp-replay-lots');
  await cleanup();
  await seed();
});

afterAll(async () => {
  await cleanup();
});

describe.skipIf(!DB_UP)('listPerpReplayLots', () => {
  test('only the caller’s account row and contract, lots open in the range', async () => {
    const r = await q.listPerpReplayLots(USER_A, {
      exchange: 'bitget',
      symbol: SYMBOL,
      sinceTs: BASE + 4 * H,
      untilTs: BASE + 10 * H,
    });
    expect(r.error).toBeUndefined();
    expect(r.truncated).toBeUndefined();
    // Oldest first; L2 closed before, L4 opened after, L5–L7 not this
    // account row / contract
    expect(r.lots.map((l) => l.id)).toEqual([L(1), L(3)]);
    const [l1, l3] = r.lots;
    // Closes before sinceTs come along: the remainder at 4h needs them
    expect(l1?.closes).toEqual([
      { qty: '1', closedTs: BASE + 3 * H },
      { qty: '1', closedTs: BASE + 8 * H },
    ]);
    expect(l1?.entryPrice).toBe('100');
    expect(l3).toMatchObject({
      source: 'genesis',
      entryPrice: null,
      closes: [],
      openedTs: BASE + 5 * H,
    });
    expect(r.ledgerStartTs).toBe(BASE + H);
  });

  test('another user asking with A’s account id gets nothing of A’s', async () => {
    const r = await q.listPerpReplayLots(USER_B, {
      exchange: 'bitget',
      accountId: ACC_A,
      symbol: SYMBOL,
      sinceTs: BASE,
    });
    expect(r).toEqual({ lots: [], error: 'no_exchange_account' });
  });

  test('B sees only B’s lot; ledger start from the lot when no fill', async () => {
    const r = await q.listPerpReplayLots(USER_B, {
      exchange: 'bitget',
      symbol: SYMBOL,
      sinceTs: BASE,
    });
    expect(r.lots.map((l) => l.id)).toEqual([L(7)]);
    expect(r.ledgerStartTs).toBe(BASE + 4 * H);
  });

  test('two live accounts and no accountId: account_required', async () => {
    const r = await q.listPerpReplayLots(USER_C, {
      exchange: 'bitget',
      symbol: SYMBOL,
      sinceTs: BASE,
    });
    expect(r).toEqual({ lots: [], error: 'account_required' });
  });

  test('projection never ran: no ledger start', async () => {
    const r = await q.listPerpReplayLots(USER_C, {
      exchange: 'bitget',
      accountId: ACC_C1,
      symbol: SYMBOL,
      sinceTs: BASE,
    });
    expect(r).toEqual({ lots: [] });
  });

  test('exchange outside perp trading: refused', async () => {
    const r = await q.listPerpReplayLots(USER_A, {
      exchange: 'deribit',
      symbol: SYMBOL,
      sinceTs: BASE,
    });
    expect(r.error).toBe('exchange_not_supported');
  });
});
