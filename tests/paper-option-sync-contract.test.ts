/**
 * Contract (epic #1997, #2000): the **existing** option sync
 * (`syncOptionActivity`, unchanged) persists what PaperTradingClient reports
 * for options exactly as it persists OKX's. Real DB; skips when the DB is
 * unreachable (REQUIRE_TEST_INFRA=1 makes that red).
 *
 * Set up the way the paper deployment binds it (#1899): an 'okx'
 * `exchange_accounts` row sealed with `paperCredentials`, paper adapters
 * installed. The order row is the api's placeholder (`executeOptionOrder`:
 * client order id, base quantity, no exchange id yet). Then:
 *
 * 1. a buy fills on paper; one sync round must write the order's final
 *    state, its fills (`source='hoko'`, matched to the order), the
 *    `option_positions` snapshot and an open lot;
 * 2. a sell closes it; the next round drops the position and closes the lot;
 * 3. (#2001) an option the venue settled at expiry reaches
 *    `option_settlements` through `getOptionSettlements`, and its lot is
 *    closed by the settlement instead of being written off as unknown.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  paperFills,
  paperLedger,
  paperLiquidityConsumption,
  paperOptionSettlements,
  paperOrders,
  paperPositions,
  paperWallets,
} from '@hoko/db/paper';
import { getAdapter } from '@hoko/exchange-adapters';
import {
  type InstalledPaperVenue,
  installPaperAdapters,
  memoryPaperBus,
  memoryPaperKv,
  paperCredentials,
  settleExpiredOption,
  withWalletLock,
} from '@hoko/paper-venue';
import { eq, inArray, sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { stubPublicClient } from './helpers/paper-stub';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'paper-option-sync-contract',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '模拟盘期权 → syncOptionActivity 落表契约',
});

const USER = '00000000-0000-4000-8000-000000200011';
const ACC = '00000000-0000-4000-8000-000000200012';
const BUY_ROW = '00000000-0000-4000-8000-000000200013';
const SELL_ROW = '00000000-0000-4000-8000-000000200014';
/**
 * Case 3's own account row: the api pulls settlements at most once an hour
 * per account (option-settlements.ts), and case 1 already pulled for ACC
 */
const ACC2 = '00000000-0000-4000-8000-000000200015';
/*
 * Both contracts are dated relative to the clock, never to a calendar day.
 * The first version hard-coded `BTC-04DEC26-…` settled at 2026-12-04 08:00
 * UTC and went red for good a week later: the api pulls settlements only
 * 7 days back (option-settlements.ts `SETTLEMENT_LOOKBACK_MS`), so the
 * record fell out of the window and option_settlements stayed empty. The
 * live contract carried a fixed date too (`26FEB27`): once that passes,
 * cases 1–2 would be trading an expired option, whose lots the ledger
 * reconciles differently (position-lots.ts `withinSettlementGrace`) — not
 * what they set out to check.
 */
const DAY_MS = 86_400_000;
const MONTHS = [
  'JAN',
  'FEB',
  'MAR',
  'APR',
  'MAY',
  'JUN',
  'JUL',
  'AUG',
  'SEP',
  'OCT',
  'NOV',
  'DEC',
] as const;
/** OKX's date segment of an option expiry instant (`04DEC26`), in UTC */
function expirySegment(ts: number): string {
  const d = new Date(ts);
  return [
    String(d.getUTCDate()).padStart(2, '0'),
    MONTHS[d.getUTCMonth()],
    String(d.getUTCFullYear() % 100).padStart(2, '0'),
  ].join('');
}
const T0 = Date.now();
const today0800 = Date.UTC(
  new Date(T0).getUTCFullYear(),
  new Date(T0).getUTCMonth(),
  new Date(T0).getUTCDate(),
  8,
);
/**
 * The latest 08:00 UTC delivery at or before now: under 24 h ago, so well
 * inside the 7-day settlement pull and inside the 26 h settlement grace —
 * the lot is still open when the settlement arrives and is closed by it
 * (the normal path), not first written off by reconciliation and upgraded
 */
const EXPIRED_TS = today0800 <= T0 ? today0800 : today0800 - DAY_MS;
/** A live contract, ~3 months out: bought and sold in cases 1–2 */
const SYMBOL = `BTC-${expirySegment(today0800 + 90 * DAY_MS)}-61000-C`;
/** Already expired (at `EXPIRED_TS`): settled by hand in case 3 */
const EXPIRED = `BTC-${expirySegment(EXPIRED_TS)}-40000-C`;
const ref = {
  exchange: 'okx' as const,
  marketType: 'option' as const,
  symbol: SYMBOL,
};

const okxStub = stubPublicClient('okx', 'TEST2000SYNC-USDT-PERP');
const bitgetStub = stubPublicClient('bitget', 'TEST2000SYNC-USDT-PERP');
let venue: InstalledPaperVenue | undefined;

type Lib = {
  option: typeof import('../apps/api/src/lib/option-activity');
  crypto: typeof import('../apps/api/src/lib/crypto');
};
let lib: Lib;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

/**
 * Every `hoko` table with an `exchange_account_id` column, emptied for this
 * account. Discovered rather than listed: the option sync writes several
 * (orders, fills, option_positions, lots, settlements …) and a list would
 * miss the next one added. Children are retried after parents fail on a
 * foreign key, until a pass deletes nothing new.
 */
async function cleanupAccount(acc: string): Promise<void> {
  if (!db) return;
  const tables = await db.execute<{ t: string }>(sql`
    select table_name as t from information_schema.columns
     where table_schema = 'hoko' and column_name = 'exchange_account_id'
       and table_name <> 'exchange_accounts'`);
  let pending = [...tables].map((r) => r.t);
  for (let pass = 0; pass < 6 && pending.length > 0; pass++) {
    const failed: string[] = [];
    for (const t of pending) {
      try {
        if (t === 'orders') {
          await db.execute(
            sql`delete from hoko.orders where exchange_account_id = ${acc} and parent_order_id is not null`,
          );
        }
        await db.execute(
          sql`delete from ${sql.raw(`hoko."${t}"`)} where exchange_account_id = ${acc}`,
        );
      } catch {
        failed.push(t);
      }
    }
    pending = failed;
  }
  await db.execute(sql`delete from hoko.exchange_accounts where id = ${acc}`);
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await cleanupAccount(ACC);
  await cleanupAccount(ACC2);
  const wallets = await db
    .select({ id: paperWallets.id })
    .from(paperWallets)
    .where(eq(paperWallets.userId, USER));
  const ids = wallets.map((w) => w.id);
  if (ids.length > 0) {
    await db
      .delete(paperOptionSettlements)
      .where(inArray(paperOptionSettlements.walletId, ids));
    await db.delete(paperLedger).where(inArray(paperLedger.walletId, ids));
    await db.delete(paperFills).where(inArray(paperFills.walletId, ids));
    await db
      .delete(paperPositions)
      .where(inArray(paperPositions.walletId, ids));
    await db.delete(paperOrders).where(inArray(paperOrders.walletId, ids));
    await db.delete(paperWallets).where(inArray(paperWallets.id, ids));
  }
  await db
    .delete(paperLiquidityConsumption)
    .where(inArray(paperLiquidityConsumption.symbol, [SYMBOL, EXPIRED]));
  await db.execute(sql`delete from hoko.notifications where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

/** The api's placeholder (executeOptionOrder), before placeOrder. */
async function placeholder(
  id: string,
  side: 'buy' | 'sell',
  cloid: string,
): Promise<void> {
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, price, quantity, status, raw, created_at)
    values (${id}, ${USER}, ${ACC}, 'okx', 'option', ${SYMBOL},
            ${cloid}, ${side}, 'limit', '0.03', '1', 'pending',
            ${JSON.stringify({ lots: '100' })}::jsonb,
            now() - interval '1 second')
  `);
}

describe.skipIf(!DB_UP)('paper venue → syncOptionActivity (#2000)', () => {
  beforeAll(async () => {
    lib = {
      option: await import('../apps/api/src/lib/option-activity'),
      crypto: await import('../apps/api/src/lib/crypto'),
    };
    await cleanup();
    await conn().execute(
      testUsersInsert({
        id: USER,
        privyDid: 'test:paper-option-sync-2000',
        termsVersion: '2026-08-10',
      }),
    );
    for (const [acc, ref] of [
      [ACC, 'paper'],
      [ACC2, 'paper-2'],
    ] as const) {
      const enc = lib.crypto.encryptCredentials(paperCredentials('okx', USER), {
        userId: USER,
        exchange: 'okx',
        accountId: acc,
      });
      await conn().execute(sql`
        insert into hoko.exchange_accounts
          (id, user_id, exchange, status, simulated, credentials_ciphertext,
           dek_ciphertext, kms_key_id, exchange_account_ref)
        values (${acc}, ${USER}, 'okx', 'active', false,
                ${enc.credentialsCiphertext}, ${enc.dekCiphertext},
                ${enc.kmsKeyId}, ${ref})
      `);
    }
    venue = installPaperAdapters({
      db: conn(),
      bus: memoryPaperBus(),
      kv: memoryPaperKv(),
      publicClients: { okx: okxStub.client, bitget: bitgetStub.client },
    });
    okxStub.setIndex('BTC', '50000');
    okxStub.setOption(
      SYMBOL,
      {
        bids: [['0.0280', '10']],
        asks: [
          ['0.0300', '0.5'],
          ['0.0305', '10'],
        ],
      },
      '0.0290',
    );
    okxStub.setOption(
      EXPIRED,
      { bids: [['0.0900', '10']], asks: [['0.1000', '10']] },
      '0.0950',
    );
  });
  afterAll(async () => {
    venue?.uninstall();
    await cleanup();
  });

  test('a buy and a close land as order, fills, option position and lots', async () => {
    const client = getAdapter('okx').createPrivateClient(
      paperCredentials('okx', USER),
    );
    await placeholder(BUY_ROW, 'buy', 'hk2000optsyncbuy01');
    const bought = await client.placeOrder({
      ref,
      side: 'buy',
      type: 'limit',
      price: '0.0310',
      timeInForce: 'ioc',
      quantity: '1',
      clientOrderId: 'hk2000optsyncbuy01',
    });
    expect(bought.status).toBe('filled');
    // The api's ack write-back (acceptance only): the rest must come from sync
    await conn().execute(sql`
      update hoko.orders set exchange_order_id = ${bought.orderId},
                             status = 'open'
       where id = ${BUY_ROW}`);

    const out = await lib.option.syncOptionActivity(USER, 'okx', {
      force: true,
      accountId: ACC,
    });
    expect(out.error).toBeUndefined();

    const [order] = await conn().execute<{
      status: string;
      filled_quantity: string;
    }>(sql`select status::text, filled_quantity::text
             from hoko.orders where id = ${BUY_ROW}`);
    expect(order?.status).toBe('filled');
    expect(Number(order?.filled_quantity)).toBe(1);

    const fills = await conn().execute<{
      source: string;
      order_id: string | null;
      price: string;
      quantity: string;
      fee_currency: string | null;
    }>(sql`select source, order_id, price::text, quantity::text, fee_currency
             from hoko.fills where exchange_account_id = ${ACC}
            order by price`);
    expect(
      fills.map((f) => [f.source, Number(f.price), Number(f.quantity)]),
    ).toEqual([
      ['hoko', 0.03, 0.5],
      ['hoko', 0.0305, 0.5],
    ]);
    expect(fills.every((f) => f.order_id === BUY_ROW)).toBe(true);
    expect(fills.every((f) => f.fee_currency === 'BTC')).toBe(true);

    const positions = await conn().execute<{
      side: string;
      quantity: string;
      market_type: string;
    }>(sql`select side, data->>'quantity' as quantity,
                  data->'ref'->>'marketType' as market_type
             from hoko.option_positions where exchange_account_id = ${ACC}`);
    expect([...positions]).toEqual([
      { side: 'long', quantity: '1', market_type: 'option' },
    ]);

    const lots = await conn().execute<{ open: string | null }>(sql`
      select sum(remaining_qty)::text as open from hoko.position_lots
       where exchange_account_id = ${ACC} and symbol = ${SYMBOL}`);
    expect(Number(lots[0]?.open ?? 0)).toBe(1);

    // —— close ——
    await placeholder(SELL_ROW, 'sell', 'hk2000optsyncsell1');
    const sold = await client.placeOrder({
      ref,
      side: 'sell',
      type: 'limit',
      price: '0.0270',
      timeInForce: 'ioc',
      quantity: '1',
      reduceOnly: true,
      clientOrderId: 'hk2000optsyncsell1',
    });
    expect(sold.status).toBe('filled');
    await conn().execute(sql`
      update hoko.orders set exchange_order_id = ${sold.orderId},
                             status = 'open'
       where id = ${SELL_ROW}`);
    const again = await lib.option.syncOptionActivity(USER, 'okx', {
      force: true,
      accountId: ACC,
    });
    expect(again.error).toBeUndefined();
    const after = await conn().execute(sql`
      select 1 from hoko.option_positions where exchange_account_id = ${ACC}`);
    expect(after).toHaveLength(0);
    const open = await conn().execute<{ open: string | null }>(sql`
      select sum(remaining_qty)::text as open from hoko.position_lots
       where exchange_account_id = ${ACC} and symbol = ${SYMBOL}`);
    expect(Number(open[0]?.open ?? 0)).toBe(0);
  });

  test('an expiry the venue settled lands in option_settlements and closes the lot', async () => {
    const client = getAdapter('okx').createPrivateClient(
      paperCredentials('okx', USER),
    );
    const bought = await client.placeOrder({
      ref: { ...ref, symbol: EXPIRED },
      side: 'buy',
      type: 'market',
      quantity: '2',
      clientOrderId: 'hk2000optsyncexp01',
    });
    expect(bought.status).toBe('filled');
    // The engine's desk, by hand: 40k call delivered at 50k → 0.2 BTC/coin
    const [pos] = await conn()
      .select()
      .from(paperPositions)
      .where(eq(paperPositions.symbol, EXPIRED));
    if (!pos) throw new Error('setup');
    const settled = await withWalletLock(conn(), USER, (tx, wallet) =>
      settleExpiredOption(tx, wallet, pos.id, {
        source: 'okx',
        symbol: EXPIRED,
        deliveryPrice: 50_000,
        now: EXPIRED_TS,
      }),
    );
    expect(settled.settlement?.gross).toBe(0.4);

    const out = await lib.option.syncOptionActivity(USER, 'okx', {
      force: true,
      accountId: ACC2,
    });
    expect(out.error).toBeUndefined();
    const rows = await conn().execute<{
      symbol: string;
      side: string | null;
      quantity: string | null;
      pnl: string;
      pnl_currency: string;
    }>(sql`select symbol, side, quantity::text, pnl::text, pnl_currency
             from hoko.option_settlements where exchange_account_id = ${ACC2}`);
    expect(rows.map((r) => [r.symbol, r.side, Number(r.quantity)])).toEqual([
      [EXPIRED, 'long', 2],
    ]);
    expect(Number(rows[0]?.pnl)).toBeCloseTo(
      0.4 - (settled.settlement?.fee ?? 0),
      10,
    );
    expect(rows[0]?.pnl_currency).toBe('BTC');
    const lots = await conn().execute<{ open: string | null }>(sql`
      select sum(remaining_qty)::text as open from hoko.position_lots
       where exchange_account_id = ${ACC2} and symbol = ${EXPIRED}`);
    expect(Number(lots[0]?.open ?? 0)).toBe(0);
    const basis = await conn().execute<{ basis: string }>(sql`
      select c.pnl_basis::text as basis from hoko.position_lot_closes c
        join hoko.position_lots l on l.id = c.lot_id
       where l.exchange_account_id = ${ACC2} and l.symbol = ${EXPIRED}`);
    expect(basis.map((b) => b.basis)).not.toContain('unknown');
  });
});
