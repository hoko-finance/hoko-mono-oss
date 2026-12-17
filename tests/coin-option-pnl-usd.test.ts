/**
 * **Real-DB integration regression** for "coin-margined option PnL converted
 * to USD at the index price at close" (#774; the whole group skips when the
 * DB is unreachable).
 *
 * ## What it fixes
 * Premiums and fees of coin-margined options (OKX `BTC-USD-*`, Deribit
 * coin-margined) are denominated in BTC/ETH, so realizedPnl's "USD-priced"
 * premise didn't hold and they all showed as "无法归因" (unattributable) in
 * the review — about 90 rows in a read-only production query on 2026-09-30,
 * the largest share of the unattributable bucket. The product basis is
 * "converted to USD at the index price at close time, for stats".
 *
 * ## Why it must hit a real DB
 * The pure function (realizedPnl's coin-margined branch) has unit tests; this
 * pins the driver: consumeBatch reads `fills.index_price` into the
 * projection and determines the premium currency from the symbol,
 * applyProjection stores the three columns raw value / currency / rate; and
 * reattributeRepairedCloses upgrades frozen unknown rows when the index price
 * is backfilled onto the fill **after the fact** (the #775 backfill of
 * existing rows relies on this).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'coin-option-pnl-usd',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '币本位期权盈亏折 USD 的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000774001';
const ACC = '00000000-0000-4000-8000-000000774002';
const SYMBOL = 'BTC-11SEP26-77000-C';

type Lots = typeof import('../apps/api/src/lib/position-lots');
let lib: Lots;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function wipeLedger(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.position_lot_closes where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.position_lots where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.fills where user_id = ${USER}`);
  await db.execute(sql`
    update hoko.exchange_accounts
       set lots_cursor_ts = null, lots_cursor_fill_id = null
     where id = ${ACC}
  `);
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await wipeLedger();
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seedFill(opts: {
  id: string;
  side: 'buy' | 'sell';
  price: string;
  ts: string;
  indexPrice: string | null;
}): Promise<string> {
  const [f] = (await conn().execute(sql`
    insert into hoko.fills
      (user_id, exchange_account_id, exchange, market_type, symbol, side,
       exchange_fill_id, exchange_order_id, price, quantity, fee,
       fee_currency, liquidity, source, margin_mode, index_price, ts)
    values (${USER}, ${ACC}, 'deribit', 'option', ${SYMBOL}, ${opts.side},
            ${opts.id}, ${`ex-${opts.id}`}, ${opts.price}, '0.1', '0.00003',
            'BTC', 'taker', 'external', 'cross', ${opts.indexPrice},
            ${opts.ts}::timestamptz)
    returning id
  `)) as unknown as { id: string }[];
  if (!f) throw new Error('seed failed');
  return f.id;
}

async function closeRow() {
  const [row] = (await conn().execute(sql`
    select pnl_basis, realized_pnl_usd, fee_usd, realized_pnl_ccy, pnl_ccy,
           pnl_usd_rate
      from hoko.position_lot_closes where user_id = ${USER}
  `)) as unknown as Record<string, string | null>[];
  return row;
}

const account = () =>
  ({
    id: ACC,
    userId: USER,
    exchange: 'deribit',
    simulated: false,
    perpPositionMode: null,
  }) as Parameters<Lots['projectAccountLots']>[0];

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:coin-option-774',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC}, ${USER}, 'deribit', 'active', 'x', 'x', 'test')
  `);
  lib = await import('../apps/api/src/lib/position-lots');
});

beforeEach(async () => {
  if (DB_UP) await wipeLedger();
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('coin-margined option PnL converted to USD (#774)', () => {
  t('投影：平仓成交带指数价 → attributed，原值 / 币种 / 汇率落库', async () => {
    await seedFill({
      id: 'open-774',
      side: 'buy',
      price: '0.0215',
      ts: '2026-09-03T05:38:30.532Z',
      indexPrice: '110900',
    });
    await seedFill({
      id: 'close-774',
      side: 'sell',
      price: '0.0205',
      ts: '2026-09-03T05:38:36.167Z',
      indexPrice: '111000',
    });
    const out = await lib.projectAccountLots(account(), { reconcile: false });
    expect(out.consumed).toBe(2);
    const row = await closeRow();
    expect(row?.pnl_basis).toBe('attributed');
    // Net −0.00016 BTC (price diff −0.0001, fees on both sides 0.00006) ×
    // index price at close 111000
    expect(Number(row?.realized_pnl_ccy)).toBeCloseTo(-0.00016, 12);
    expect(Number(row?.realized_pnl_usd)).toBeCloseTo(-17.76, 6);
    expect(Number(row?.fee_usd)).toBeCloseTo(6.66, 6);
    expect(row?.pnl_ccy).toBe('BTC');
    // The rate is the index price of the **close** fill, not the opening one
    expect(Number(row?.pnl_usd_rate)).toBe(111000);
  });

  t('平仓成交没有指数价 → unknown；事后补上指数价后重算升级', async () => {
    await seedFill({
      id: 'open-774b',
      side: 'buy',
      price: '0.0215',
      ts: '2026-09-03T05:38:30.532Z',
      indexPrice: null,
    });
    const closeId = await seedFill({
      id: 'close-774b',
      side: 'sell',
      price: '0.0205',
      ts: '2026-09-03T05:38:36.167Z',
      indexPrice: null,
    });
    await lib.projectAccountLots(account(), { reconcile: false });
    expect((await closeRow())?.pnl_basis).toBe('unknown');
    expect((await closeRow())?.pnl_ccy).toBeNull();

    // The #775 backfill: fill in the index price at fill time from the public
    // endpoint, then run the same recompute
    await conn().execute(sql`
      update hoko.fills set index_price = '111000' where id = ${closeId}
    `);
    expect(await lib.reattributeRepairedCloses(account())).toBe(1);
    const row = await closeRow();
    expect(row?.pnl_basis).toBe('attributed');
    expect(Number(row?.realized_pnl_usd)).toBeCloseTo(-17.76, 6);
    expect(row?.pnl_ccy).toBe('BTC');
  });
});
