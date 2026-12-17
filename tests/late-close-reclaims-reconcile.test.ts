/**
 * **Real-DB integration regression** for "a late close fill reclaims the
 * reconcile offset row" (#769; the whole group skips when the DB is
 * unreachable).
 *
 * ## What it fixes
 * Snapshot ahead of the close fill: the position snapshot is already 0 and
 * the fills endpoint hasn't returned this close yet, so reconcile offsets the
 * real lot as unknown; the close fill arrives the next round with no lot
 * left to offset, and the reduce-only branch seeds a genesis. One trade
 * becomes two "无法归因" (unattributable) groups — production Bitget SOL on
 * 2026-09-30 (PostHog audit log sequence: 03:23:29 force-closed 39.9 →
 * 03:23:57 seeded genesis).
 *
 * ## Why it must hit a real DB
 * The pure-function layer has unit tests; this pins the driver: consumeBatch
 * reads the time predicate of reconcile candidates by "earliest fill in this
 * batch", applyProjection deletes / shrinks reconcile rows (touching only
 * close_kind='reconcile'), and the backfill reclaimSeededGenesis recognizes
 * genesis seeded by reduce-only via `genesis.opened_at = close.closed_at`.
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
  tag: 'late-close-reclaims-reconcile',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '迟到平仓回收对账冲平行的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000769001';
const ACC = '00000000-0000-4000-8000-000000769002';
const SYMBOL = 'SOL-USDT-PERP';
/** When the close fill happened; reconcile offsets it 6 seconds later */
const FILL_AT = '2026-09-30T03:23:23.860Z';
const RECONCILE_AT = '2026-09-30T03:23:29.561Z';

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

/**
 * A real opening lot already offset by reconcile: lot remainder 0 + one
 * reconcile close row
 */
async function seedReconciledLot(qty: string): Promise<string> {
  const [lot] = (await conn().execute(sql`
    insert into hoko.position_lots
      (user_id, exchange_account_id, exchange, market_type, symbol, side,
       margin_mode, source, open_qty, remaining_qty, entry_price, entry_fee,
       fee_currency, opened_at, closed_at)
    values (${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'short',
            'isolated', 'hoko', ${qty}, '0', '119.132', '0', 'USDT',
            '2026-09-30T03:22:05.530Z'::timestamptz,
            ${RECONCILE_AT}::timestamptz)
    returning id
  `)) as unknown as { id: string }[];
  if (!lot) throw new Error('seed failed');
  await conn().execute(sql`
    insert into hoko.position_lot_closes
      (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
       side, close_kind, qty, fee, pnl_basis, closed_at, close_group_key)
    values (${lot.id}, ${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'short',
            'reconcile', ${qty}, '0', 'unknown', ${RECONCILE_AT}::timestamptz,
            ${closeGroupKeySql({
              closeOrderId: null,
              exchangeAccountId: ACC,
              settlementId: null,
              closeFillId: null,
              symbol: SYMBOL,
              side: 'short',
              closedAtMs: Date.parse(RECONCILE_AT),
            })})
  `);
  return lot.id;
}

async function seedCloseFill(qty: string): Promise<string> {
  const [f] = (await conn().execute(sql`
    insert into hoko.fills
      (user_id, exchange_account_id, exchange, market_type, symbol, side,
       exchange_fill_id, exchange_order_id, price, quantity, fee,
       fee_currency, liquidity, source, reduce_only, margin_mode, ts)
    values (${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'buy',
            'fill-769-close', 'ex-769-close', '119.399', ${qty}, '0',
            'USDT', 'taker', 'hoko', true, 'isolated',
            ${FILL_AT}::timestamptz)
    returning id
  `)) as unknown as { id: string }[];
  if (!f) throw new Error('seed failed');
  return f.id;
}

async function closesOf() {
  return (await conn().execute(sql`
    select c.close_kind, c.pnl_basis, c.qty, c.realized_pnl_usd,
           c.close_price, l.source
      from hoko.position_lot_closes c
      join hoko.position_lots l on l.id = c.lot_id
     where c.user_id = ${USER}
     order by c.close_kind, c.qty
  `)) as unknown as {
    close_kind: string;
    pnl_basis: string;
    qty: string;
    realized_pnl_usd: string | null;
    close_price: string | null;
    source: string;
  }[];
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:late-close-769',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, perp_position_mode)
    values (${ACC}, ${USER}, 'bitget', 'active', 'x', 'x', 'test', 'hedge')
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

describe('live projection: a late close fill reclaims the reconcile offsetting rows', () => {
  t('SOL 复现：不补 genesis，reconcile 行改记为成交核销并归因', async () => {
    await seedReconciledLot('21.2');
    await seedReconciledLot('18.7');
    await seedCloseFill('39.9');

    const [account] = (await conn().execute(sql`
      select * from hoko.exchange_accounts where id = ${ACC}
    `)) as unknown as Record<string, unknown>[];
    // The driver reads only id / userId / exchange / simulated and the
    // position mode re-read inside the transaction
    const row = {
      id: ACC,
      userId: USER,
      exchange: 'bitget',
      simulated: false,
      perpPositionMode: account?.perp_position_mode,
    } as Parameters<Lots['projectAccountLots']>[0];
    const out = await lib.projectAccountLots(row, { reconcile: false });
    expect(out.consumed).toBe(1);

    const rows = await closesOf();
    expect(rows.filter((r) => r.source === 'genesis')).toHaveLength(0);
    expect(rows.filter((r) => r.close_kind === 'reconcile')).toHaveLength(0);
    const fillCloses = rows.filter((r) => r.close_kind === 'fill');
    expect(fillCloses).toHaveLength(2);
    for (const r of fillCloses) {
      expect(r.pnl_basis).toBe('attributed');
      expect(Number(r.close_price)).toBe(119.399);
    }
    const total = fillCloses.reduce(
      (n, r) => n + Number(r.realized_pnl_usd),
      0,
    );
    expect(total).toBeCloseTo((119.132 - 119.399) * 39.9, 6);
  });
});

describe('backfill repair: reclaimSeededGenesis', () => {
  t('修复前留下的错行对：genesis 删掉、reconcile 改记为成交核销', async () => {
    await seedReconciledLot('21.2');
    await seedReconciledLot('18.7');
    const fillId = await seedCloseFill('39.9');
    // The genesis the reduce-only branch left before the fix: opened_at =
    // fill time, remainder 0, closed by the fill
    const [g] = (await conn().execute(sql`
      insert into hoko.position_lots
        (user_id, exchange_account_id, exchange, market_type, symbol, side,
         margin_mode, source, open_qty, remaining_qty, entry_fee,
         opened_at, closed_at)
      values (${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'short',
              'isolated', 'genesis', '39.9', '0', '0',
              ${FILL_AT}::timestamptz, ${FILL_AT}::timestamptz)
      returning id
    `)) as unknown as { id: string }[];
    await conn().execute(sql`
      insert into hoko.position_lot_closes
        (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
         side, close_fill_id, close_kind, qty, close_price, fee, fee_currency,
         pnl_basis, closed_at, close_group_key)
      values (${g?.id}, ${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'short',
              ${fillId}, 'fill', '39.9', '119.399', '0', 'USDT', 'unknown',
              ${FILL_AT}::timestamptz,
              ${closeGroupKeySql({
                closeOrderId: null,
                exchangeAccountId: ACC,
                settlementId: null,
                closeFillId: fillId,
                symbol: SYMBOL,
                side: 'short',
                closedAtMs: Date.parse(FILL_AT),
              })})
    `);

    const r = await conn().transaction((tx) =>
      lib.reclaimSeededGenesis(
        { id: ACC, userId: USER, exchange: 'bitget' },
        tx as never,
      ),
    );
    expect(r.genesisLots).toBe(1);
    expect(r.reclaimedQty).toBeCloseTo(39.9, 8);

    const rows = await closesOf();
    expect(rows.map((x) => [x.close_kind, x.source, x.pnl_basis])).toEqual([
      ['fill', 'hoko', 'attributed'],
      ['fill', 'hoko', 'attributed'],
    ]);
    const [left] = (await conn().execute(sql`
      select count(*)::int as n from hoko.position_lots
       where user_id = ${USER} and source = 'genesis'
    `)) as unknown as { n: number }[];
    expect(left?.n).toBe(0);

    // Idempotent: running again changes nothing
    const again = await conn().transaction((tx) =>
      lib.reclaimSeededGenesis(
        { id: ACC, userId: USER, exchange: 'bitget' },
        tx as never,
      ),
    );
    expect(again.genesisLots).toBe(0);
  });

  t('对账播的 genesis（opened_at ≠ 成交时刻）不碰', async () => {
    await seedReconciledLot('5');
    const fillId = await seedCloseFill('5');
    const [g] = (await conn().execute(sql`
      insert into hoko.position_lots
        (user_id, exchange_account_id, exchange, market_type, symbol, side,
         margin_mode, source, open_qty, remaining_qty, entry_fee,
         opened_at, closed_at)
      values (${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'short',
              'isolated', 'genesis', '5', '0', '0',
              '2026-09-30T03:00:00.000Z'::timestamptz, ${FILL_AT}::timestamptz)
      returning id
    `)) as unknown as { id: string }[];
    await conn().execute(sql`
      insert into hoko.position_lot_closes
        (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
         side, close_fill_id, close_kind, qty, close_price, fee, pnl_basis,
         closed_at, close_group_key)
      values (${g?.id}, ${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'short',
              ${fillId}, 'fill', '5', '119.399', '0', 'unknown',
              ${FILL_AT}::timestamptz,
              ${closeGroupKeySql({
                closeOrderId: null,
                exchangeAccountId: ACC,
                settlementId: null,
                closeFillId: fillId,
                symbol: SYMBOL,
                side: 'short',
                closedAtMs: Date.parse(FILL_AT),
              })})
    `);
    const r = await conn().transaction((tx) =>
      lib.reclaimSeededGenesis(
        { id: ACC, userId: USER, exchange: 'bitget' },
        tx as never,
      ),
    );
    expect(r.genesisLots).toBe(0);
  });
});
