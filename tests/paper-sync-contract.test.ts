/**
 * Contract: the **existing** perp sync (`syncPerpActivity`, unchanged)
 * persists what PaperTradingClient reports exactly as it persists OKX's
 * (#1898). Real DB; skips when the DB is unreachable (REQUIRE_TEST_INFRA=1
 * makes that red).
 *
 * The account is set up the way the paper deployment will bind it (#1899):
 * an `exchange_accounts` row for 'okx' whose encrypted credentials are
 * `paperCredentials`, with the paper adapters installed. The order row is
 * the api's placeholder (client order id, no exchange id yet) — what
 * perp-order.ts writes before calling `placeOrder`. Then:
 *
 * 1. a market buy with an attached stop fills on paper; one sync round
 *    must write the order's exchange id and final state, both fills
 *    (`source='hoko'`, matched to the order), the position snapshot (with
 *    the stop read back as position protection) and the lot ledger;
 * 2. the engine fires the stop (venue.ts `fireTrigger`); the next sync must
 *    claim the child order back (`origin='exchange'`, parent = the entry)
 *    from `algoClientOrderId`, drop the position and close the lot.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  paperFills,
  paperLedger,
  paperLiquidityConsumption,
  paperOrders,
  paperPositions,
  paperWallets,
} from '@hoko/db/paper';
import { getAdapter } from '@hoko/exchange-adapters';
import {
  fireTrigger,
  type InstalledPaperVenue,
  installPaperAdapters,
  memoryPaperBus,
  memoryPaperKv,
  paperCredentials,
  withWalletLock,
} from '@hoko/paper-venue';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { stubPublicClient } from './helpers/paper-stub';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'paper-sync-contract',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '模拟盘 → syncPerpActivity 落表契约',
});

const USER = '00000000-0000-4000-8000-000000189811';
const ACC = '00000000-0000-4000-8000-000000189812';
const ORDER_ROW = '00000000-0000-4000-8000-000000189813';
const SYMBOL = 'TESTSYNC1898-USDT-PERP';
const ref = {
  exchange: 'okx' as const,
  marketType: 'perp' as const,
  symbol: SYMBOL,
};
const CLOID = 'hk1898synccontract01';

const okxStub = stubPublicClient('okx', SYMBOL);
const bitgetStub = stubPublicClient('bitget', SYMBOL);
let venue: InstalledPaperVenue | undefined;

type Lib = {
  perp: typeof import('../apps/api/src/lib/perp-activity');
  crypto: typeof import('../apps/api/src/lib/crypto');
};
let lib: Lib;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

/** Tables that hang off the account, children before parents. */
const ACCOUNT_TABLES = [
  'perp_tpsl_leg_sightings',
  'perp_tpsl_amendments',
  'position_lot_closes',
  'position_lots',
  'funding_payments',
  'exchange_position_history',
  'fills',
  'perp_plan_orders',
  'perp_plan_order_requests',
  'conditional_orders',
  'perp_positions',
  'orders',
];

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const t of ACCOUNT_TABLES) {
    if (t === 'orders') {
      // Claimed child orders point at their parent
      await db.execute(
        sql`delete from hoko.orders where exchange_account_id = ${ACC} and parent_order_id is not null`,
      );
    }
    await db.execute(
      sql`delete from ${sql.raw(`hoko.${t}`)} where exchange_account_id = ${ACC}`,
    );
  }
  await db.execute(sql`delete from hoko.exchange_accounts where id = ${ACC}`);
  const wallets = await db
    .select({ id: paperWallets.id })
    .from(paperWallets)
    .where(eq(paperWallets.userId, USER));
  const ids = wallets.map((w) => w.id);
  if (ids.length > 0) {
    await db.delete(paperLedger).where(inArray(paperLedger.walletId, ids));
    await db.delete(paperFills).where(inArray(paperFills.walletId, ids));
    await db
      .delete(paperPositions)
      .where(inArray(paperPositions.walletId, ids));
    await db.execute(
      sql`delete from hoko.paper_orders where wallet_id in ${ids} and parent_order_id is not null`,
    );
    await db.delete(paperOrders).where(inArray(paperOrders.walletId, ids));
    await db.delete(paperWallets).where(inArray(paperWallets.id, ids));
  }
  await db
    .delete(paperLiquidityConsumption)
    .where(eq(paperLiquidityConsumption.symbol, SYMBOL));
  // The sync notifies fills like any account's
  await db.execute(sql`delete from hoko.notifications where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

describe.skipIf(!DB_UP)('paper venue → syncPerpActivity (#1898)', () => {
  beforeAll(async () => {
    lib = {
      perp: await import('../apps/api/src/lib/perp-activity'),
      crypto: await import('../apps/api/src/lib/crypto'),
    };
    await cleanup();
    await conn().execute(
      testUsersInsert({
        id: USER,
        privyDid: 'test:paper-sync-1898',
        termsVersion: '2026-08-10',
      }),
    );
    const enc = lib.crypto.encryptCredentials(paperCredentials('okx', USER), {
      userId: USER,
      exchange: 'okx',
      accountId: ACC,
    });
    await conn().execute(sql`
      insert into hoko.exchange_accounts
        (id, user_id, exchange, status, simulated, credentials_ciphertext,
         dek_ciphertext, kms_key_id)
      values (${ACC}, ${USER}, 'okx', 'active', false,
              ${enc.credentialsCiphertext}, ${enc.dekCiphertext},
              ${enc.kmsKeyId})
    `);
    venue = installPaperAdapters({
      db: conn(),
      bus: memoryPaperBus(),
      kv: memoryPaperKv(),
      publicClients: { okx: okxStub.client, bitget: bitgetStub.client },
    });
  });
  afterAll(async () => {
    venue?.uninstall();
    await cleanup();
  });

  test('fills, order, position and lots land; a fired stop is claimed back', async () => {
    okxStub.setBook(
      [['99.9', '100']],
      [
        ['100.1', '1'],
        ['100.2', '100'],
      ],
    );
    okxStub.setMark('100');
    // The api's placeholder row, before placeOrder (perp-order.ts)
    await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         client_order_id, side, type, quantity, status, created_at)
      values (${ORDER_ROW}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL},
              ${CLOID}, 'buy', 'market', '2', 'pending',
              now() - interval '1 second')
    `);
    const client = getAdapter('okx').createPrivateClient(
      paperCredentials('okx', USER),
    );
    const placed = await client.placeOrder({
      ref,
      side: 'buy',
      type: 'market',
      quantity: '2',
      marginMode: 'cross',
      clientOrderId: CLOID,
      attached: {
        stopLoss: { triggerPrice: '95', source: 'last', execution: 'market' },
      },
    });
    expect(placed.status).toBe('filled');
    // The api's ack write-back, in its OKX shape (acceptance only: open,
    // nothing filled yet) — the final state must come from the sync
    await conn().execute(sql`
      update hoko.orders set exchange_order_id = ${placed.orderId},
                             status = 'open'
       where id = ${ORDER_ROW}`);

    const out = await lib.perp.syncPerpActivity(USER, 'okx', {
      force: true,
      accountId: ACC,
    });
    expect(out.error).toBeUndefined();

    const [order] = await conn().execute<{
      exchange_order_id: string;
      status: string;
      filled_quantity: string;
    }>(sql`select exchange_order_id, status::text, filled_quantity::text
             from hoko.orders where id = ${ORDER_ROW}`);
    expect(order).toMatchObject({
      exchange_order_id: placed.orderId,
      status: 'filled',
    });
    expect(Number(order?.filled_quantity)).toBe(2);

    const fills = await conn().execute<{
      exchange_fill_id: string;
      source: string;
      order_id: string | null;
      price: string;
      quantity: string;
    }>(sql`select exchange_fill_id, source, order_id, price::text, quantity::text
             from hoko.fills where exchange_account_id = ${ACC}
            order by price`);
    expect(
      fills.map((f) => [f.source, Number(f.price), Number(f.quantity)]),
    ).toEqual([
      ['hoko', 100.1, 1],
      ['hoko', 100.2, 1],
    ]);
    expect(fills.every((f) => f.order_id === ORDER_ROW)).toBe(true);

    const positions = await conn().execute<{
      side: string;
      margin_mode: string;
      quantity: string;
      tpsl: { leg: string; triggerPrice: string }[] | null;
    }>(sql`select side, margin_mode, data->>'quantity' as quantity, tpsl
             from hoko.perp_positions where exchange_account_id = ${ACC}`);
    expect(positions).toHaveLength(1);
    expect(positions[0]).toMatchObject({
      side: 'long',
      margin_mode: 'cross',
      quantity: '2',
    });
    expect(
      (positions[0]?.tpsl ?? []).map((l) => [l.leg, l.triggerPrice]),
    ).toEqual([['stopLoss', '95']]);

    const lots = await conn().execute<{ side: string; open: string }>(sql`
      select side, sum(remaining_qty)::text as open
        from hoko.position_lots
       where exchange_account_id = ${ACC} and symbol = ${SYMBOL}
       group by side`);
    expect(lots.map((l) => [l.side, Number(l.open)])).toEqual([['long', 2]]);

    // —— the engine fires the stop ——
    const [leg] = await conn()
      .select()
      .from(paperOrders)
      .where(
        and(
          eq(paperOrders.parentOrderId, placed.orderId),
          eq(paperOrders.tpslRole, 'sl'),
        ),
      );
    if (!leg || !venue) throw new Error('setup');
    const meta = await venue.market.instrument('okx', SYMBOL);
    await withWalletLock(conn(), USER, (tx, wallet) =>
      fireTrigger(tx, wallet, leg.id, {
        book: { ref, bids: [['94.9', '100']], asks: [['95.1', '100']], ts: 0 },
        instrument: meta,
        marks: new Map(),
        now: Date.now(),
      }),
    );

    const again = await lib.perp.syncPerpActivity(USER, 'okx', {
      force: true,
      accountId: ACC,
    });
    expect(again.error).toBeUndefined();

    const claimed = await conn().execute<{
      exchange_order_id: string;
      origin: string;
      parent_order_id: string | null;
      status: string;
    }>(sql`select exchange_order_id, origin, parent_order_id, status::text
             from hoko.orders
            where exchange_account_id = ${ACC} and exchange_order_id = ${leg.id}`);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({
      origin: 'exchange',
      parent_order_id: ORDER_ROW,
      status: 'filled',
    });
    const after = await conn().execute(sql`
      select 1 from hoko.perp_positions where exchange_account_id = ${ACC}`);
    expect(after).toHaveLength(0);
    const open = await conn().execute<{ open: string | null }>(sql`
      select sum(remaining_qty)::text as open from hoko.position_lots
       where exchange_account_id = ${ACC} and symbol = ${SYMBOL}`);
    expect(Number(open[0]?.open ?? 0)).toBe(0);
  });
});
