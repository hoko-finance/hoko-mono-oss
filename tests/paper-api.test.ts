/**
 * The api's paper wiring against a real DB (#1899): `/paper/ensure`'s
 * account provisioning, `/paper/reset`, and the guard that keeps live keys
 * out of a paper process. Drives the same functions the routes call
 * (apps/api/src/paper/accounts.ts, reset.ts); routing itself is covered by
 * apps/api/src/paper/mount.test.ts. Skips when the DB is unreachable
 * (REQUIRE_TEST_INFRA=1 makes that red).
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
  type InstalledPaperVenue,
  installPaperAdapters,
  memoryPaperBus,
  memoryPaperKv,
  PaperGuardError,
  paperCredentials,
  paperUserIdOf,
  readBalance,
  readOpenOrders,
  readOpenPositions,
  readWallet,
} from '@hoko/paper-venue';
import { eq, inArray, sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { stubPublicClient } from './helpers/paper-stub';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'paper-api',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '模拟盘 api 接线（开户 / 重置 / 防混用）',
});

const USER = '00000000-0000-4000-8000-000000189911';
const SYMBOL = 'TESTAPI1899-USDT-PERP';
/** A BTC option for the coin-equity case (epic #1997) */
const OPTION_SYMBOL = 'BTC-26FEB27-61000-C';
const ref = {
  exchange: 'okx' as const,
  marketType: 'perp' as const,
  symbol: SYMBOL,
};
const LIMITS = { perExchange: 5, perUser: 10 };

const okxStub = stubPublicClient('okx', SYMBOL);
const bitgetStub = stubPublicClient('bitget', SYMBOL);
let venue: InstalledPaperVenue | undefined;

type Lib = {
  accounts: typeof import('../apps/api/src/paper/accounts');
  reset: typeof import('../apps/api/src/paper/reset');
  crypto: typeof import('../apps/api/src/lib/crypto');
  db: typeof import('../apps/api/src/lib/db');
};
let lib: Lib;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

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
  const accounts = sql`(select id from hoko.exchange_accounts where user_id = ${USER})`;
  for (const t of ACCOUNT_TABLES) {
    if (t === 'orders') {
      await db.execute(
        sql`delete from hoko.orders where exchange_account_id in ${accounts} and parent_order_id is not null`,
      );
    }
    await db.execute(
      sql`delete from ${sql.raw(`hoko.${t}`)} where exchange_account_id in ${accounts}`,
    );
  }
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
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
    .where(inArray(paperLiquidityConsumption.symbol, [SYMBOL, OPTION_SYMBOL]));
  await db.execute(sql`delete from hoko.notifications where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

describe.skipIf(!DB_UP)('paper api wiring (#1899)', () => {
  beforeAll(async () => {
    lib = {
      accounts: await import('../apps/api/src/paper/accounts'),
      reset: await import('../apps/api/src/paper/reset'),
      crypto: await import('../apps/api/src/lib/crypto'),
      db: await import('../apps/api/src/lib/db'),
    };
    await cleanup();
    await conn().execute(
      testUsersInsert({
        id: USER,
        privyDid: 'test:paper-api-1899',
        termsVersion: '2026-08-10',
      }),
    );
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

  test('ensure is idempotent: two calls, the same rows (one per source)', async () => {
    const first = await lib.accounts.ensurePaperAccounts(
      lib.db.db,
      USER,
      LIMITS,
    );
    const second = await lib.accounts.ensurePaperAccounts(
      lib.db.db,
      USER,
      LIMITS,
    );
    if (!first.ok || !second.ok) throw new Error('unexpected account_limit');
    // okx, bitget and (epic #1997) deribit
    expect(first.created).toBe(3);
    expect(second.created).toBe(0);
    const ids = (r: typeof first) =>
      r.ok ? r.accounts.map((a) => `${a.exchange}:${a.id}`).sort() : [];
    expect(ids(second)).toEqual(ids(first));

    const rows = await conn().execute<{
      exchange: string;
      status: string;
      simulated: boolean;
      exchange_account_ref: string;
      trade: string;
    }>(sql`select exchange::text, status, simulated, exchange_account_ref,
                  last_check->'permissions'->>'trade' as trade
             from hoko.exchange_accounts where user_id = ${USER}
            order by exchange`);
    expect([...rows]).toEqual([
      {
        exchange: 'bitget',
        status: 'active',
        simulated: false,
        exchange_account_ref: 'paper',
        trade: 'true',
      },
      {
        exchange: 'deribit',
        status: 'active',
        simulated: false,
        exchange_account_ref: 'paper',
        trade: 'true',
      },
      {
        exchange: 'okx',
        status: 'active',
        simulated: false,
        exchange_account_ref: 'paper',
        trade: 'true',
      },
    ]);
    // New rows start as "synced, nothing open" for exactly the market types
    // the regular syncs cover per source, so the dashboard's first positions
    // read does not report them as unfetchable; ensure's second call keeps
    // the rows and leaves their stamps alone
    const stamps = await conn().execute<{
      exchange: string;
      perps: boolean;
      options: boolean;
    }>(sql`select exchange::text,
                  perps_synced_at is not null as perps,
                  options_synced_at is not null as options
             from hoko.exchange_accounts where user_id = ${USER}
            order by exchange`);
    expect([...stamps]).toEqual([
      { exchange: 'bitget', perps: true, options: false },
      { exchange: 'deribit', perps: false, options: true },
      { exchange: 'okx', perps: true, options: true },
    ]);
    // Sealed by the regular envelope; opens to paper credentials of this user
    // (Deribit's without a passphrase, its own credential variant)
    for (const row of first.accounts) {
      const creds =
        lib.crypto.decryptCredentials<Parameters<typeof paperUserIdOf>[0]>(row);
      expect(paperUserIdOf(creds)).toBe(USER);
    }
  });

  test('ensure renames rows still labelled 「模拟盘」 and leaves a custom label alone (#1911)', async () => {
    const accounts = await lib.accounts.activePaperAccounts(lib.db.db, USER);
    const [a, b] = accounts;
    if (!a || !b) throw new Error('paper accounts missing');
    await conn().execute(
      sql`update hoko.exchange_accounts set label = ${lib.accounts.LEGACY_PAPER_ACCOUNT_LABEL} where id = ${a.id}`,
    );
    await conn().execute(
      sql`update hoko.exchange_accounts set label = 'my paper' where id = ${b.id}`,
    );
    const out = await lib.accounts.ensurePaperAccounts(lib.db.db, USER, LIMITS);
    if (!out.ok) throw new Error('unexpected account_limit');
    expect(out.created).toBe(0);
    const label = (id: string) => out.accounts.find((r) => r.id === id)?.label;
    expect(label(a.id)).toBe(lib.accounts.PAPER_ACCOUNT_LABEL);
    expect(label(b.id)).toBe('my paper');
    const rows = await conn().execute<{ id: string; label: string }>(
      sql`select id, label from hoko.exchange_accounts where user_id = ${USER}`,
    );
    expect(rows.find((r) => r.id === a.id)?.label).toBe('Hoko 模拟交易');
    expect(rows.find((r) => r.id === b.id)?.label).toBe('my paper');
  });

  test('ensure revives an unbound row without sync stamps: only a real sync vouches for an old row', async () => {
    const accounts = await lib.accounts.activePaperAccounts(lib.db.db, USER);
    const okx = accounts.find((a) => a.exchange === 'okx');
    if (!okx) throw new Error('paper okx account missing');
    await conn().execute(
      sql`update hoko.exchange_accounts
             set status = 'unbound', unbound_at = now(),
                 perps_synced_at = null, options_synced_at = null
           where id = ${okx.id}`,
    );
    const out = await lib.accounts.ensurePaperAccounts(lib.db.db, USER, LIMITS);
    if (!out.ok) throw new Error('unexpected account_limit');
    const revived = out.accounts.find((a) => a.exchange === 'okx');
    expect(revived?.id).toBe(okx.id);
    expect(revived?.status).toBe('active');
    expect(revived?.perpsSyncedAt).toBeNull();
    expect(revived?.optionsSyncedAt).toBeNull();
  });

  test('ensure refuses as a whole when the limit would be crossed', async () => {
    const other = '00000000-0000-4000-8000-000000189912';
    // A user with no rows and a per-user cap of 1: okx would fit, bitget
    // not — neither may be written
    await conn().execute(
      testUsersInsert({ id: other, privyDid: 'test:paper-api-1899-b' }),
    );
    try {
      const out = await lib.accounts.ensurePaperAccounts(lib.db.db, other, {
        perExchange: 5,
        perUser: 1,
      });
      expect(out).toEqual({ ok: false, limit: { scope: 'user', max: 1 } });
      const [n] = await conn().execute<{ n: string }>(
        sql`select count(*)::text as n from hoko.exchange_accounts where user_id = ${other}`,
      );
      expect(n?.n).toBe('0');
    } finally {
      await conn().execute(sql`delete from hoko.users where id = ${other}`);
    }
  });

  test('reset: back to 10,000 in epoch+1, nothing open, snapshots follow', async () => {
    const accounts = await lib.accounts.activePaperAccounts(lib.db.db, USER);
    const okxAccount = accounts.find((a) => a.exchange === 'okx');
    if (!okxAccount) throw new Error('okx paper account missing');

    okxStub.setBook([['99.9', '100']], [['100.1', '100']]);
    okxStub.setMark('100');
    const client = getAdapter('okx').createPrivateClient(
      paperCredentials('okx', USER),
    );
    const filled = await client.placeOrder({
      ref,
      side: 'buy',
      type: 'market',
      quantity: '1',
      marginMode: 'cross',
      clientOrderId: 'hk1899apireset000001',
    });
    expect(filled.status).toBe('filled');
    await client.placeOrder({
      ref,
      side: 'buy',
      type: 'limit',
      price: '50',
      quantity: '1',
      marginMode: 'cross',
      clientOrderId: 'hk1899apireset000002',
    });
    // The local snapshot holds the position before the reset
    const synced = await (
      await import('../apps/api/src/lib/perp-activity')
    ).syncPerpActivity(USER, 'okx', { force: true, accountId: okxAccount.id });
    expect(synced.error).toBeUndefined();
    const snapshot = () =>
      conn().execute<{ n: string }>(
        sql`select count(*)::text as n from hoko.perp_positions
             where exchange_account_id = ${okxAccount.id}`,
      );
    expect((await snapshot())[0]?.n).toBe('1');

    const before = await readWallet(conn(), USER);
    if (!before) throw new Error('wallet missing');
    expect(await readBalance(conn(), before.id, before.epoch)).not.toBe(10_000);

    const out = await lib.reset.resetPaperAccount(
      lib.db.db,
      USER,
      venue?.bus ?? memoryPaperBus(),
    );
    expect(out).toMatchObject({
      fromEpoch: before.epoch,
      toEpoch: before.epoch + 1,
      canceledOrders: 1,
      closedPositions: 1,
    });
    expect(out.sync.map((s) => s.error)).toEqual([null, null, null]);

    const after = await readWallet(conn(), USER);
    if (!after) throw new Error('wallet missing');
    expect(after.epoch).toBe(before.epoch + 1);
    expect(await readBalance(conn(), after.id, after.epoch)).toBe(10_000);
    expect(await readOpenOrders(conn(), after)).toHaveLength(0);
    expect(await readOpenPositions(conn(), after.id)).toHaveLength(0);
    expect((await snapshot())[0]?.n).toBe('0');

    const status = await lib.reset.paperWalletStatus(lib.db.db, USER);
    expect(Number(status.balance)).toBe(10_000);
    expect(Number(status.equity)).toBe(10_000);
    expect(Number(status.available)).toBe(10_000);
    expect(status.epoch).toBe(after.epoch);
    expect(status.resetAt).not.toBeNull();
  });

  test('reset right after an unsynced open: the position still reaches the review, closed by the reset', async () => {
    // A position opened since the last scheduled sync has no local lot yet.
    // The reset must sync once BEFORE voiding it (#1902), or the follow-up
    // sync finds no position and no lot — and the review never shows it
    const accounts = await lib.accounts.activePaperAccounts(lib.db.db, USER);
    const okxAccount = accounts.find((a) => a.exchange === 'okx');
    if (!okxAccount) throw new Error('okx paper account missing');
    okxStub.setBook([['99.9', '100']], [['100.1', '100']]);
    okxStub.setMark('100');
    const client = getAdapter('okx').createPrivateClient(
      paperCredentials('okx', USER),
    );
    const filled = await client.placeOrder({
      ref,
      side: 'buy',
      type: 'market',
      quantity: '2',
      marginMode: 'cross',
      clientOrderId: 'hk1902apiresetunsync01',
    });
    expect(filled.status).toBe('filled');
    const lots = () =>
      conn().execute<{ open_qty: string; closed: boolean; basis: string }>(
        sql`select l.open_qty::text as open_qty, l.closed_at is not null as closed,
                   coalesce(max(c.pnl_basis), '') as basis
              from hoko.position_lots l
              left join hoko.position_lot_closes c on c.lot_id = l.id
             where l.exchange_account_id = ${okxAccount.id}
               and l.opened_at >= now() - interval '1 minute'
               and l.open_qty = 2
             group by l.id`,
      );
    // No sync has run since the fill: nothing local yet
    expect([...(await lots())]).toEqual([]);

    const out = await lib.reset.resetPaperAccount(
      lib.db.db,
      USER,
      venue?.bus ?? memoryPaperBus(),
    );
    expect(out.closedPositions).toBe(1);
    expect(out.sync.map((s) => s.error)).toEqual([null, null, null]);
    expect([...(await lots())]).toEqual([
      { open_qty: '2', closed: true, basis: 'unknown' },
    ]);
  });

  test('in paper mode a live-shaped key builds no private client', () => {
    const live = {
      exchange: 'okx' as const,
      apiKey: 'a1b2c3d4-0000-4000-8000-000000000000',
      apiSecret: 'not-a-paper-secret',
      passphrase: 'not-a-paper-passphrase',
    };
    expect(() => getAdapter('okx').createPrivateClient(live)).toThrow(
      PaperGuardError,
    );
    expect(() =>
      getAdapter('deribit').createPrivateClient({
        exchange: 'deribit',
        apiKey: 'k',
        apiSecret: 's',
      }),
    ).toThrow(PaperGuardError);
  });

  test('status: coin equity is the coin cash plus open options at their marks', async () => {
    okxStub.setIndex('BTC', '50000');
    okxStub.setOption(
      OPTION_SYMBOL,
      { bids: [['0.0280', '10']], asks: [['0.0300', '10']] },
      '0.0290',
    );
    const client = getAdapter('okx').createPrivateClient(
      paperCredentials('okx', USER),
    );
    const bought = await client.placeOrder({
      ref: { exchange: 'okx', marketType: 'option', symbol: OPTION_SYMBOL },
      side: 'buy',
      type: 'limit',
      price: '0.0300',
      timeInForce: 'ioc',
      quantity: '1',
      clientOrderId: 'hk1997apicoinequity01',
    });
    expect(bought.status).toBe('filled');

    const status = await lib.reset.paperWalletStatus(lib.db.db, USER);
    const coin = (c: string) => status.coins.find((x) => x.currency === c);
    const btc = coin('BTC');
    const eth = coin('ETH');
    if (!btc || !eth) throw new Error('coin rows missing');
    // Paid premium + fee out of the 10 BTC; the option is worth 1 × 0.0290
    expect(Number(btc.balance)).toBeLessThan(10 - 0.03 + 1e-9);
    expect(Number(btc.equity)).toBeCloseTo(Number(btc.balance) + 0.029, 9);
    // No ETH options: equity is the cash
    expect(eth.equity).toBe(eth.balance);
  });
});
