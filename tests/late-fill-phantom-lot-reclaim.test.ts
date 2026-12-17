/**
 * **Real-DB integration regression** for the late-fill backfill repairs
 * (`reclaimPhantomOppositeLots`, `reclaimWithRecoveredFills`; the whole group
 * skips when the DB is unreachable).
 *
 * ## What they fix
 * Production OKX BEAT-USDT-PERP, a one-way account:
 * - 2026-09-01: short 847 opened 00:03:01; its exchange-placed stop-loss
 *   bought 847 at 00:16:42 (external fills, no reduce-only flag); reconcile
 *   force-closed the short at 00:16:44 before those fills were visible, and
 *   the fills then opened a phantom long the next round force-closed too;
 * - 2026-08-30: long 767 force-closed at 08:37, its close fill never stored.
 *
 * ## Why it must hit a real DB
 * Both repairs are pure SQL shapes plus applyProjection's reconcile-row
 * shrink/delete; the pure reclaimReconciledCloses already has unit tests.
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
  tag: 'late-fill-phantom-lot-reclaim',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '迟到平仓成交反向开出幽灵批次的回填修复真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000127401';
const ACC = '00000000-0000-4000-8000-000000127402';
const SYMBOL = 'BEAT-USDT-PERP';

const SHORT_OPEN = '2026-09-01T00:03:01.482Z';
const SL_FILL = '2026-09-01T00:16:42.084Z';
const SHORT_RECONCILE = '2026-09-01T00:16:44.830Z';
const PHANTOM_RECONCILE = '2026-09-01T00:16:57.052Z';

type Lots = typeof import('../apps/api/src/lib/position-lots');
let lib: Lots;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

const account = (mode: string | null = 'one_way') => ({
  id: ACC,
  userId: USER,
  exchange: 'okx' as const,
  perpPositionMode: mode as 'one_way',
});

async function wipeLedger(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.position_lot_closes where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.position_lots where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.fills where user_id = ${USER}`);
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await wipeLedger();
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

let seq = 0;
async function fill(args: {
  side: 'buy' | 'sell';
  qty: string;
  price: string;
  at: string;
  source?: 'hoko' | 'external';
}): Promise<string> {
  seq += 1;
  const [f] = (await conn().execute(sql`
    insert into hoko.fills
      (user_id, exchange_account_id, exchange, market_type, symbol, side,
       exchange_fill_id, exchange_order_id, price, quantity, fee,
       fee_currency, liquidity, source, ts)
    values (${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL}, ${args.side},
            ${`f1274-${seq}`}, 'ex-sl', ${args.price}, ${args.qty}, '0',
            'USDT', 'taker', ${args.source ?? 'external'},
            ${args.at}::timestamptz)
    returning id
  `)) as unknown as { id: string }[];
  if (!f) throw new Error('seed failed');
  return f.id;
}

/** A lot already force-closed whole by reconcile */
async function reconciledLot(args: {
  side: 'long' | 'short';
  qty: string;
  entry: string;
  openedAt: string;
  reconciledAt: string;
  source?: 'hoko' | 'external';
  openFillId?: string;
}): Promise<string> {
  const [lot] = (await conn().execute(sql`
    insert into hoko.position_lots
      (user_id, exchange_account_id, exchange, market_type, symbol, side,
       margin_mode, source, open_qty, remaining_qty, entry_price, entry_fee,
       fee_currency, open_fill_id, opened_at, closed_at)
    values (${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL}, ${args.side},
            'cross', ${args.source ?? 'hoko'}, ${args.qty}, '0', ${args.entry},
            '0', 'USDT', ${args.openFillId ?? null},
            ${args.openedAt}::timestamptz, ${args.reconciledAt}::timestamptz)
    returning id
  `)) as unknown as { id: string }[];
  if (!lot) throw new Error('seed failed');
  await conn().execute(sql`
    insert into hoko.position_lot_closes
      (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
       side, close_kind, qty, fee, pnl_basis, closed_at, close_group_key)
    values (${lot.id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL}, ${args.side},
            'reconcile', ${args.qty}, '0', 'unknown',
            ${args.reconciledAt}::timestamptz,
            ${closeGroupKeySql({
              closeOrderId: null,
              exchangeAccountId: ACC,
              settlementId: null,
              closeFillId: null,
              symbol: SYMBOL,
              side: args.side,
              closedAtMs: Date.parse(args.reconciledAt),
            })})
  `);
  return lot.id;
}

/**
 * The 09-01 shape: the real short — **opened by fills**, as in production
 * (two sells, 300 + 547); the first version of this test seeded it without
 * an opening fill and so never saw the repair take the real short for a
 * phantom — plus the stop-loss fills that opened phantom longs
 */
async function seedStopLossRace(reconcileAt = SHORT_RECONCILE) {
  const sells: string[] = [];
  for (const qty of ['300', '547']) {
    const f = await fill({
      side: 'sell',
      qty,
      price: '0.1244',
      at: SHORT_OPEN,
      source: 'hoko',
    });
    sells.push(f);
    await reconciledLot({
      side: 'short',
      qty,
      entry: '0.1244',
      openedAt: SHORT_OPEN,
      reconciledAt: reconcileAt,
      openFillId: f,
    });
  }
  const buys: string[] = [];
  for (const qty of ['60', '194', '593']) {
    const f = await fill({
      side: 'buy',
      qty,
      price: '0.1251',
      at: SL_FILL,
    });
    buys.push(f);
    await reconciledLot({
      side: 'long',
      qty,
      entry: '0.1251',
      openedAt: SL_FILL,
      reconciledAt: PHANTOM_RECONCILE,
      source: 'external',
      openFillId: f,
    });
  }
  return { sells, buys };
}

/** Every close row is the short's, by a stop-loss buy, attributed; no longs */
async function expectStopLossAttributed(): Promise<void> {
  expect(await lotCount('long')).toBe(0);
  expect(await lotCount('short')).toBe(2);
  const rows = await closes();
  expect(rows.length).toBeGreaterThan(0);
  for (const x of rows) {
    expect([x.side, x.close_kind, x.pnl_basis]).toEqual([
      'short',
      'fill',
      'attributed',
    ]);
  }
  expect(rows.reduce((n, x) => n + Number(x.qty), 0)).toBeCloseTo(847, 8);
  const pnl = rows.reduce((n, x) => n + Number(x.realized_pnl_usd), 0);
  // Short from 0.1244 stopped out at 0.1251, no fees seeded
  expect(pnl).toBeCloseTo((0.1244 - 0.1251) * 847, 8);
}

async function closes() {
  return (await conn().execute(sql`
    select l.side, c.close_kind, c.pnl_basis, c.qty, c.realized_pnl_usd
      from hoko.position_lot_closes c
      join hoko.position_lots l on l.id = c.lot_id
     where c.user_id = ${USER}
     order by l.side, c.close_kind, c.qty::numeric
  `)) as unknown as {
    side: string;
    close_kind: string;
    pnl_basis: string;
    qty: string;
    realized_pnl_usd: string | null;
  }[];
}

async function lotCount(side: 'long' | 'short'): Promise<number> {
  const [r] = (await conn().execute(sql`
    select count(*)::int as n from hoko.position_lots
     where user_id = ${USER} and side = ${side}
  `)) as unknown as { n: number }[];
  return r?.n ?? 0;
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:late-fill-phantom-1274',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, perp_position_mode)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test', 'one_way')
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

describe('reclaimPhantomOppositeLots', () => {
  t('BEAT 09-01：幽灵多仓删掉，空仓的冲平改记为止损成交并归因', async () => {
    await seedStopLossRace();
    const r = await conn().transaction((tx) =>
      lib.reclaimPhantomOppositeLots(account(), tx as never),
    );
    expect(r.lots).toBe(3);
    expect(r.reclaimedQty).toBeCloseTo(847, 8);
    await expectStopLossAttributed();

    const again = await conn().transaction((tx) =>
      lib.reclaimPhantomOppositeLots(account(), tx as never),
    );
    expect(again.lots).toBe(0);
  });

  t('双向持仓 / 模式未知的账户整户跳过', async () => {
    await seedStopLossRace();
    for (const mode of ['hedge', null]) {
      const r = await conn().transaction((tx) =>
        lib.reclaimPhantomOppositeLots(account(mode), tx as never),
      );
      expect(r.lots).toBe(0);
      expect(r.skipped).toBeDefined();
    }
    expect(await lotCount('long')).toBe(3);
  });

  t('冲平晚于成交超过窗口：不是这笔成交造成的，不碰', async () => {
    await seedStopLossRace('2026-09-01T01:30:00.000Z');
    const r = await conn().transaction((tx) =>
      lib.reclaimPhantomOppositeLots(account(), tx as never),
    );
    expect(r.lots).toBe(0);
    expect(await lotCount('long')).toBe(3);
  });

  t('冲平早于成交：对账不是因这笔成交而起，不碰', async () => {
    await seedStopLossRace('2026-09-01T00:16:40.000Z');
    const r = await conn().transaction((tx) =>
      lib.reclaimPhantomOppositeLots(account(), tx as never),
    );
    expect(r.lots).toBe(0);
  });
});

describe('undoInvertedLateFillReclaims', () => {
  t(
    '第一次生产执行留下的倒置核销：恢复真空仓，止损成交改记为它的平仓',
    async () => {
      // The state the first production run left (2026-10-28): the short lots
      // and their force-closes deleted, the phantom longs' force-closes
      // replaced by write-offs from the **opening** sells, dated 00:03 — before
      // those longs were opened at 00:16
      const { sells, buys } = await seedStopLossRace();
      await conn().execute(sql`
      delete from hoko.position_lot_closes
       where user_id = ${USER}
    `);
      await conn().execute(sql`
      delete from hoko.position_lots where user_id = ${USER} and side = 'short'
    `);
      const longs = (await conn().execute(sql`
      select id, open_qty from hoko.position_lots
       where user_id = ${USER} order by open_qty::numeric
    `)) as unknown as { id: string; open_qty: string }[];
      // 60 + 194 + 46 from the 300 sell, 547 from the 547 sell
      const inverted: [string | undefined, string | undefined, string][] = [
        [longs[0]?.id, sells[0], '60'],
        [longs[1]?.id, sells[0], '194'],
        [longs[2]?.id, sells[0], '46'],
        [longs[2]?.id, sells[1], '547'],
      ];
      for (const [lotId, fillId, qty] of inverted) {
        await conn().execute(sql`
        insert into hoko.position_lot_closes
          (lot_id, user_id, exchange_account_id, exchange, market_type,
           symbol, side, close_fill_id, close_kind, qty, close_price, fee,
           realized_pnl_usd, fee_usd, pnl_basis, closed_at, close_group_key)
        values (${lotId}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL}, 'long',
                ${fillId}, 'fill', ${qty}, '0.1244', '0', '0', '0',
                'attributed', ${SHORT_OPEN}::timestamptz,
                ${closeGroupKeySql({
                  closeOrderId: null,
                  exchangeAccountId: ACC,
                  settlementId: null,
                  closeFillId: fillId ?? null,
                  symbol: SYMBOL,
                  side: 'long',
                  closedAtMs: Date.parse(SHORT_OPEN),
                })})
      `);
      }

      // Same order as the script: undo → reclaim the released fills → phantom
      const out = await conn().transaction(async (tx) => {
        const undo = await lib.undoInvertedLateFillReclaims(
          account(),
          tx as never,
        );
        const rec = await lib.reclaimWithRecoveredFills(
          account(),
          tx as never,
          undo.releasedFillIds,
        );
        const ph = await lib.reclaimPhantomOppositeLots(account(), tx as never);
        return { undo, rec, ph };
      });
      expect(out.undo.lotsRestored).toBe(2);
      expect(out.undo.phantomLotsDeleted).toBe(3);
      expect([...out.undo.releasedFillIds].sort()).toEqual([...buys].sort());
      expect(out.rec.reclaimedQty).toBeCloseTo(847, 8);
      expect(out.rec.unreclaimed).toEqual([]);
      expect(out.ph.lots).toBe(0);
      await expectStopLossAttributed();

      const again = await conn().transaction((tx) =>
        lib.undoInvertedLateFillReclaims(account(), tx as never),
      );
      expect(again.lotsRestored).toBe(0);
    },
  );
});

describe('reclaimWithRecoveredFills', () => {
  const LONG_OPEN = '2026-08-30T00:36:30.134Z';
  const LONG_RECONCILE = '2026-08-30T08:37:33.025Z';

  t('BEAT 08-30：找回的平仓成交把多仓冲平改记为成交核销', async () => {
    await reconciledLot({
      side: 'long',
      qty: '767',
      entry: '0.1372',
      openedAt: LONG_OPEN,
      reconciledAt: LONG_RECONCILE,
    });
    const sell = await fill({
      side: 'sell',
      qty: '767',
      price: '0.1366',
      at: '2026-08-30T00:50:39.928Z',
    });
    const r = await conn().transaction((tx) =>
      lib.reclaimWithRecoveredFills(account(), tx as never, [sell]),
    );
    expect(r.fills).toBe(1);
    expect(r.reclaimedQty).toBeCloseTo(767, 8);
    expect(r.unreclaimed).toEqual([]);

    const rows = await closes();
    expect(rows.map((x) => [x.side, x.close_kind, x.pnl_basis])).toEqual([
      ['long', 'fill', 'attributed'],
    ]);
    expect(Number(rows[0]?.realized_pnl_usd)).toBeCloseTo(
      (0.1366 - 0.1372) * 767,
      8,
    );

    // Already referenced by the ledger: a re-run skips it
    const again = await conn().transaction((tx) =>
      lib.reclaimWithRecoveredFills(account(), tx as never, [sell]),
    );
    expect(again.fills).toBe(0);
  });

  t('之后还有别的成交：冲平不算这笔找回的成交造成的，不碰', async () => {
    await reconciledLot({
      side: 'long',
      qty: '767',
      entry: '0.1372',
      openedAt: LONG_OPEN,
      reconciledAt: LONG_RECONCILE,
    });
    const sell = await fill({
      side: 'sell',
      qty: '767',
      price: '0.1366',
      at: '2026-08-30T00:50:39.928Z',
    });
    // A stored fill between the recovered one and the force-close: the
    // position changed again, so that force-close may be about something else
    await fill({
      side: 'buy',
      qty: '5',
      price: '0.13',
      at: '2026-08-30T03:00:00.000Z',
    });
    const r = await conn().transaction((tx) =>
      lib.reclaimWithRecoveredFills(account(), tx as never, [sell]),
    );
    expect(r.fills).toBe(0);
    expect(r.unreclaimed.map((u) => u.qty)).toEqual([767]);
  });

  t('多出来的量不开新批次，只报出来', async () => {
    await reconciledLot({
      side: 'long',
      qty: '700',
      entry: '0.1372',
      openedAt: LONG_OPEN,
      reconciledAt: LONG_RECONCILE,
    });
    const sell = await fill({
      side: 'sell',
      qty: '767',
      price: '0.1366',
      at: '2026-08-30T00:50:39.928Z',
    });
    const r = await conn().transaction((tx) =>
      lib.reclaimWithRecoveredFills(account(), tx as never, [sell]),
    );
    expect(r.reclaimedQty).toBeCloseTo(700, 8);
    expect(r.unreclaimed.map((u) => u.qty)).toEqual([67]);
    expect(await lotCount('short')).toBe(0);
  });
});
