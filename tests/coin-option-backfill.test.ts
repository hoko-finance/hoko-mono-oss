/**
 * **Real-DB integration regression** for backfilling "historical
 * coin-margined option closes converted to USD at the then index price"
 * (#775; the whole group skips when the DB is unreachable).
 *
 * Pins three parts:
 * 1. Index prices are backfilled only for **close fills of close rows still
 *    unknown** (opening fills don't need it, USDT-margined doesn't need it;
 *    neither should call the endpoint);
 * 2. Settlement records get the index price from stored data: OKX takes
 *    settlement_price, Deribit takes raw.index_price (Deribit's
 *    settlement_price on options is in coin and 0 at OTM expiry, unusable);
 * 3. After backfill the same recompute upgrades the close rows; settlement
 *    PnL is allocated by the quantities of **all close rows of that record**.
 * The public endpoint is replaced by a fake client (real endpoint behavior is
 * covered by adapter unit tests and the measurement records in the PR).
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
import { closeGroupKeySql } from '../apps/api/src/lib/close-group-key';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'coin-option-backfill',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '币本位期权回填的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000775001';
const ACC = '00000000-0000-4000-8000-000000775002';
const SYMBOL = 'BTC-11SEP26-77000-C';

type Lots = typeof import('../apps/api/src/lib/position-lots');
type Backfill = typeof import('../apps/api/src/lib/coin-option-backfill');
let lots: Lots;
let backfill: Backfill;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function wipe(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.position_lot_closes where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.position_lots where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.fills where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.option_settlements where user_id = ${USER}`,
  );
  await db.execute(sql`
    update hoko.exchange_accounts
       set lots_cursor_ts = null, lots_cursor_fill_id = null
     where id = ${ACC}
  `);
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await wipe();
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seedFill(
  id: string,
  side: 'buy' | 'sell',
  price: string,
  ts: string,
  symbol = SYMBOL,
): Promise<void> {
  await conn().execute(sql`
    insert into hoko.fills
      (user_id, exchange_account_id, exchange, market_type, symbol, side,
       exchange_fill_id, exchange_order_id, price, quantity, fee,
       fee_currency, liquidity, source, margin_mode, ts)
    values (${USER}, ${ACC}, 'deribit', 'option', ${symbol}, ${side},
            ${id}, ${`ex-${id}`}, ${price}, '0.1', '0.00003', 'BTC',
            'taker', 'external', 'cross', ${ts}::timestamptz)
  `);
}

const account = {
  id: ACC,
  userId: USER,
  exchange: 'deribit' as const,
  simulated: false,
  perpPositionMode: null,
};

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:coin-option-775',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC}, ${USER}, 'deribit', 'active', 'x', 'x', 'test')
  `);
  lots = await import('../apps/api/src/lib/position-lots');
  backfill = await import('../apps/api/src/lib/coin-option-backfill');
});

beforeEach(async () => {
  if (DB_UP) await wipe();
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('fill reconciliation: recompute after backfilling the index price of close fills (#775)', () => {
  t('只查仍 unknown 的平仓成交；补上后升级成 attributed', async () => {
    await seedFill('open-775', 'buy', '0.0215', '2026-09-03T05:38:30.532Z');
    await seedFill('close-775', 'sell', '0.0205', '2026-09-03T05:38:36.167Z');
    await lots.projectAccountLots(
      account as Parameters<Lots['projectAccountLots']>[0],
      { reconcile: false },
    );

    const asked: string[] = [];
    const client = {
      getFillIndexPrice: async (a: { fillId: string }) => {
        asked.push(a.fillId);
        return a.fillId === 'close-775' ? '111000' : undefined;
      },
    };
    const r = await conn().transaction(async (tx) => {
      const fill = await backfill.backfillFillIndexPrices(
        account,
        client,
        tx as never,
      );
      const closes = await lots.reattributeRepairedCloses(account, {
        conn: tx as never,
      });
      return { fill, closes };
    });
    // The opening fill's index price isn't needed (the rate is taken at close
    // time), so it must not be queried
    expect(asked).toEqual(['close-775']);
    expect(r.fill).toEqual({
      candidates: 1,
      filled: 1,
      notFound: 0,
      failed: 0,
    });
    expect(r.closes).toBe(1);
    const [row] = (await conn().execute(sql`
      select pnl_basis, realized_pnl_usd, pnl_usd_rate
        from hoko.position_lot_closes where user_id = ${USER}
    `)) as unknown as Record<string, string>[];
    expect(row?.pnl_basis).toBe('attributed');
    expect(Number(row?.realized_pnl_usd)).toBeCloseTo(-17.76, 6);
    expect(Number(row?.pnl_usd_rate)).toBe(111000);
  });

  t('公共接口查不到 / 调用失败：计数如实，行留 unknown', async () => {
    await seedFill('open-a', 'buy', '0.0215', '2026-09-03T05:38:30.532Z');
    await seedFill('close-a', 'sell', '0.0205', '2026-09-03T05:38:36.167Z');
    await lots.projectAccountLots(
      account as Parameters<Lots['projectAccountLots']>[0],
      { reconcile: false },
    );
    const r1 = await conn().transaction((tx) =>
      backfill.backfillFillIndexPrices(
        account,
        { getFillIndexPrice: async () => undefined },
        tx as never,
      ),
    );
    expect(r1).toMatchObject({ candidates: 1, notFound: 1, filled: 0 });
    const r2 = await conn().transaction((tx) =>
      backfill.backfillFillIndexPrices(
        account,
        {
          getFillIndexPrice: async () => {
            throw new Error('429');
          },
        },
        tx as never,
      ),
    );
    expect(r2).toMatchObject({ candidates: 1, failed: 1, filled: 0 });
  });
});

describe('settlement reconciliation: recompute after backfilling the settlement index price (#775)', () => {
  async function seedSettlementWithCloses(opts: {
    exchange: 'okx' | 'deribit';
    settlementPrice: string | null;
    raw: unknown;
  }): Promise<void> {
    await conn().execute(sql`
      update hoko.exchange_accounts set exchange = ${opts.exchange}
       where id = ${ACC}
    `);
    const SID = '00000000-0000-4000-8000-000000775010';
    await conn().execute(sql`
      insert into hoko.option_settlements
        (id, user_id, exchange_account_id, exchange, symbol, side,
         settlement_price, pnl, pnl_currency, exchange_record_id, settled_at,
         raw)
      values (${SID}, ${USER}, ${ACC}, ${opts.exchange}, ${SYMBOL}, 'long',
              ${opts.settlementPrice}, '0.004', 'BTC', 'rec-775',
              '2026-09-11T08:00:00Z'::timestamptz,
              ${JSON.stringify(opts.raw)}::jsonb)
    `);
    // Two lots (0.1 + 0.3) closed by this settlement, both unknown
    for (const q of ['0.1', '0.3']) {
      const [l] = (await conn().execute(sql`
        insert into hoko.position_lots
          (user_id, exchange_account_id, exchange, market_type, symbol, side,
           margin_mode, source, open_qty, remaining_qty, entry_price,
           entry_fee, opened_at, closed_at)
        values (${USER}, ${ACC}, ${opts.exchange}, 'option', ${SYMBOL}, 'long',
                'cross', 'hoko', ${q}, '0', '0.02', '0',
                '2026-09-01T00:00:00Z', '2026-09-11T08:00:00Z')
        returning id
      `)) as unknown as { id: string }[];
      await conn().execute(sql`
        insert into hoko.position_lot_closes
          (lot_id, user_id, exchange_account_id, exchange, market_type,
           symbol, side, settlement_id, close_kind, qty, fee, pnl_basis,
           closed_at, close_group_key)
        values (${l?.id}, ${USER}, ${ACC}, ${opts.exchange}, 'option',
                ${SYMBOL}, 'long', ${SID}, 'settlement', ${q}, '0', 'unknown',
                '2026-09-11T08:00:00Z',
                ${closeGroupKeySql({
                  closeOrderId: null,
                  exchangeAccountId: ACC,
                  settlementId: SID,
                  closeFillId: null,
                  symbol: SYMBOL,
                  side: 'long',
                  closedAtMs: Date.parse('2026-09-11T08:00:00Z'),
                })})
      `);
    }
  }

  async function runSettlement(exchange: 'okx' | 'deribit') {
    return conn().transaction(async (tx) => {
      const idx = await backfill.backfillSettlementIndexPrices(
        { id: ACC, exchange },
        tx as never,
      );
      const closes = await lots.reattributeSettlementCloses(
        { id: ACC },
        tx as never,
      );
      return { idx, closes };
    });
  }

  async function settlementCloses() {
    return (await conn().execute(sql`
      select qty, pnl_basis, realized_pnl_usd, realized_pnl_ccy, pnl_usd_rate
        from hoko.position_lot_closes where user_id = ${USER}
       order by qty
    `)) as unknown as Record<string, string>[];
  }

  t(
    'Deribit：取 raw.index_price（settlement_price 是以币计的 0，不用）',
    async () => {
      await seedSettlementWithCloses({
        exchange: 'deribit',
        settlementPrice: '0',
        raw: { index_price: 78182.07, price: 0 },
      });
      expect(await runSettlement('deribit')).toEqual({ idx: 1, closes: 2 });
      const rows = await settlementCloses();
      // 0.004 BTC allocated 0.1 : 0.3, × 78182.07
      expect(rows.map((r) => Number(r.realized_pnl_ccy))).toEqual([
        expect.closeTo(0.001, 12),
        expect.closeTo(0.003, 12),
      ]);
      expect(Number(rows[1]?.realized_pnl_usd)).toBeCloseTo(
        0.003 * 78182.07,
        6,
      );
      expect(rows.every((r) => r.pnl_basis === 'attributed')).toBe(true);
    },
  );

  t('OKX：取 settlement_price（账单 px 即交割指数）', async () => {
    await seedSettlementWithCloses({
      exchange: 'okx',
      settlementPrice: '76421.5',
      raw: {},
    });
    expect(await runSettlement('okx')).toEqual({ idx: 1, closes: 2 });
    const rows = await settlementCloses();
    expect(Number(rows[0]?.pnl_usd_rate)).toBe(76421.5);
    expect(Number(rows[0]?.realized_pnl_usd)).toBeCloseTo(0.001 * 76421.5, 6);
  });

  t('没有任何可用的指数价 → 不补、不重算', async () => {
    await seedSettlementWithCloses({
      exchange: 'deribit',
      settlementPrice: '0',
      raw: {},
    });
    expect(await runSettlement('deribit')).toEqual({ idx: 0, closes: 0 });
  });
});
