/**
 * **Real-DB regression**: reconcile must not read a dropped, not-yet-rebuilt
 * snapshot as "flat" (the whole group skips when the DB is unreachable).
 *
 * ## What it fixes
 * Production 2026-10-18, OKX BTC-27NOV26-84000-C: the account was unbound and
 * rebound (new egress IP after the AWS move), which deletes the mirror
 * snapshots but keeps the lot ledger. Perp sync's projection reconciles both
 * markets and ran 1s before option sync rebuilt `option_positions`; it read
 * the empty table as 0 and force-closed the held 0.01 as `pnl_basis=unknown`
 * (PostHog: 07:57:18 force-closed → 07:57:19 seeded genesis). The review page
 * showed "对账冲平 / 无法归因" for a position still held.
 *
 * ## The criterion
 * Dropping the mirrors nulls the synced-at columns; reconcile skips a market
 * whose column is null and reconciles as before once it's set.
 *
 * The second group pins the backfill for pairs left before the fix
 * (`reclaimRebindGenesis`, scripts/backfill-1270-rebind-genesis.ts).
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
  tag: 'reconcile-needs-rebuilt-snapshot',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '快照未重建时不对账的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000101801';
const ACC = '00000000-0000-4000-8000-000000101802';
/**
 * Same shape as the incident's BTC-27NOV26-84000-C, but the expiry is always
 * ~90 days ahead. A literal date goes stale: once "now" falls inside the 26h
 * settlement grace after expiry, reconcile deliberately holds the lot
 * ("expired, awaiting settlement record") and the cases below stop testing
 * the snapshot gate — that is how this file went red on 2026-11-27.
 */
const OPTION = `BTC-${optionExpiryCode(Date.now() + 90 * 86_400_000)}-84000-C`;
const PERP = 'BTC-USDT-PERP';

type Lots = typeof import('../apps/api/src/lib/position-lots');
let lib: Lots;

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
  await db.execute(
    sql`delete from hoko.option_positions where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.perp_positions where user_id = ${USER}`,
  );
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await wipe();
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

/** The synced-at columns as `dropAccountMirrors` leaves them, or as a sync sets them */
async function setSyncedAt(at: 'null' | 'now'): Promise<void> {
  const v = at === 'null' ? sql`null` : sql`now()`;
  await conn().execute(sql`
    update hoko.exchange_accounts
       set options_synced_at = ${v}, perps_synced_at = ${v},
           perps_positions_synced_at = ${v}
     where id = ${ACC}
  `);
}

async function seedOpenLot(
  marketType: 'option' | 'perp',
  symbol: string,
  qty: string,
): Promise<void> {
  await conn().execute(sql`
    insert into hoko.position_lots
      (user_id, exchange_account_id, exchange, market_type, symbol, side,
       margin_mode, source, open_qty, remaining_qty, entry_price, entry_fee,
       fee_currency, opened_at)
    values (${USER}, ${ACC}, 'okx', ${marketType}, ${symbol}, 'long',
            'cross', 'hoko', ${qty}, ${qty}, '0.0395', '0', 'BTC',
            '2026-10-15T08:00:00Z'::timestamptz)
  `);
}

async function ledger() {
  const lots = (await conn().execute(sql`
    select market_type, source, remaining_qty from hoko.position_lots
     where user_id = ${USER} order by market_type::text, source
  `)) as unknown as {
    market_type: string;
    source: string;
    remaining_qty: string;
  }[];
  const closes = (await conn().execute(sql`
    select close_kind from hoko.position_lot_closes where user_id = ${USER}
  `)) as unknown as { close_kind: string }[];
  return { lots, closes };
}

function accountRow() {
  // The driver reads only id / userId / exchange / simulated and the position
  // mode re-read inside the transaction
  return {
    id: ACC,
    userId: USER,
    exchange: 'okx',
    simulated: false,
    perpPositionMode: 'one_way',
  } as Parameters<Lots['projectAccountLots']>[0];
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:reconcile-rebuilt-snapshot',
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
  if (DB_UP) await wipe();
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('reconcile waits for a rebuilt snapshot', () => {
  t('镜像刚被清空：在世批次不冲平、不补 genesis', async () => {
    await seedOpenLot('option', OPTION, '0.01');
    await seedOpenLot('perp', PERP, '0.002');
    await setSyncedAt('null');

    const out = await lib.projectAccountLots(accountRow());
    expect(out.caughtUp).toBe(true);
    expect(out.reconciled).toBe(0);

    const { lots, closes } = await ledger();
    expect(closes).toHaveLength(0);
    expect(lots).toEqual([
      { market_type: 'option', source: 'hoko', remaining_qty: '0.01' },
      { market_type: 'perp', source: 'hoko', remaining_qty: '0.002' },
    ]);
  });

  t('快照重建过之后照旧对账：快照里真没有就冲平', async () => {
    await seedOpenLot('option', OPTION, '0.01');
    await setSyncedAt('now');

    await lib.projectAccountLots(accountRow());

    const { lots, closes } = await ledger();
    expect(closes.map((c) => c.close_kind)).toEqual(['reconcile']);
    expect(lots.map((l) => Number(l.remaining_qty))).toEqual([0]);
  });

  t('快照重建过且仓位还在：不动', async () => {
    await seedOpenLot('option', OPTION, '0.01');
    await setSyncedAt('now');
    await conn().execute(sql`
      insert into hoko.option_positions
        (user_id, exchange_account_id, exchange, symbol, side, data, synced_at)
      values (${USER}, ${ACC}, 'okx', ${OPTION}, 'long',
              ${JSON.stringify({ quantity: '0.01' })}::jsonb, now())
    `);

    await lib.projectAccountLots(accountRow());

    const { lots, closes } = await ledger();
    expect(closes).toHaveLength(0);
    expect(lots.map((l) => l.remaining_qty)).toEqual(['0.01']);
  });
});

/** Production times (UTC): force-close, then the genesis 1s later */
const RECONCILED_AT = '2026-10-18T07:57:18.590Z';
const SEEDED_AT = '2026-10-18T07:57:19.545Z';

/**
 * The production pair: a real lot force-closed by reconcile (remaining 0 +
 * one reconcile row) and a genesis of the same qty seeded at `seededAt`
 */
async function seedPair(opts: {
  seededAt: string;
  genesisQty?: string;
  genesisRemaining?: string;
}): Promise<{ lotId: string; genesisId: string }> {
  const [lot] = (await conn().execute(sql`
    insert into hoko.position_lots
      (user_id, exchange_account_id, exchange, market_type, symbol, side,
       margin_mode, source, open_qty, remaining_qty, entry_price, entry_fee,
       fee_currency, opened_at, closed_at)
    values (${USER}, ${ACC}, 'okx', 'option', ${OPTION}, 'long', 'cross',
            'hoko', '0.01', '0', '0.0395', '0', 'BTC',
            '2026-10-15T08:00:00Z'::timestamptz,
            ${RECONCILED_AT}::timestamptz)
    returning id
  `)) as unknown as { id: string }[];
  if (!lot) throw new Error('seed failed');
  await conn().execute(sql`
    insert into hoko.position_lot_closes
      (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
       side, close_kind, qty, fee, pnl_basis, closed_at, close_group_key)
    values (${lot.id}, ${USER}, ${ACC}, 'okx', 'option', ${OPTION}, 'long',
            'reconcile', '0.01', '0', 'unknown',
            ${RECONCILED_AT}::timestamptz,
            ${closeGroupKeySql({
              closeOrderId: null,
              exchangeAccountId: ACC,
              settlementId: null,
              closeFillId: null,
              symbol: OPTION,
              side: 'long',
              closedAtMs: Date.parse(RECONCILED_AT),
            })})
  `);
  const qty = opts.genesisQty ?? '0.01';
  const [g] = (await conn().execute(sql`
    insert into hoko.position_lots
      (user_id, exchange_account_id, exchange, market_type, symbol, side,
       margin_mode, source, open_qty, remaining_qty, entry_fee, opened_at)
    values (${USER}, ${ACC}, 'okx', 'option', ${OPTION}, 'long', 'cross',
            'genesis', ${qty}, ${opts.genesisRemaining ?? qty}, '0',
            ${opts.seededAt}::timestamptz)
    returning id
  `)) as unknown as { id: string }[];
  if (!g) throw new Error('seed failed');
  return { lotId: lot.id, genesisId: g.id };
}

async function repair() {
  return conn().transaction((tx) =>
    lib.reclaimRebindGenesis({ id: ACC }, tx as never),
  );
}

describe('backfill: reclaimRebindGenesis', () => {
  t('生产那一对：删冲平行与 genesis，原批次恢复在持', async () => {
    const { lotId } = await seedPair({ seededAt: SEEDED_AT });

    const pairs = await repair();
    expect(pairs).toHaveLength(1);
    expect(pairs[0]?.skipped).toBeUndefined();

    const { lots, closes } = await ledger();
    expect(closes).toHaveLength(0);
    expect(lots).toEqual([
      { market_type: 'option', source: 'hoko', remaining_qty: '0.01' },
    ]);
    const [row] = (await conn().execute(sql`
      select id, closed_at from hoko.position_lots where id = ${lotId}
    `)) as unknown as { id: string; closed_at: Date | null }[];
    expect(row?.closed_at).toBeNull();
    // Idempotent: nothing left to match on a second run
    expect(await repair()).toHaveLength(0);
  });

  t('genesis 之后已被平掉：只列出，不动', async () => {
    const { genesisId } = await seedPair({
      seededAt: SEEDED_AT,
      genesisRemaining: '0',
    });

    const pairs = await repair();
    expect(pairs.map((p) => [p.genesisLotId, p.skipped])).toEqual([
      [genesisId, 'genesis_already_closed'],
    ]);
    const { lots, closes } = await ledger();
    expect(closes.map((c) => c.close_kind)).toEqual(['reconcile']);
    expect(lots.map((l) => l.source).sort()).toEqual(['genesis', 'hoko']);
  });

  t('不像同一个快照空档的不配对：genesis 隔太久 / 数量对不上', async () => {
    await seedPair({ seededAt: '2026-10-18T09:00:00Z' });
    expect(await repair()).toHaveLength(0);

    await wipe();
    await seedPair({ seededAt: SEEDED_AT, genesisQty: '0.02' });
    expect(await repair()).toHaveLength(0);
    expect((await ledger()).closes).toHaveLength(1);
  });
});

/** `DDMMMYY` as in OKX option symbols (parsed by `parseOptionExpiryTs`) */
function optionExpiryCode(ms: number): string {
  const d = new Date(ms);
  const months = 'JANFEBMARAPRMAYJUNJULAUGSEPOCTNOVDEC';
  const mon = months.slice(d.getUTCMonth() * 3, d.getUTCMonth() * 3 + 3);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${dd}${mon}${String(d.getUTCFullYear() % 100).padStart(2, '0')}`;
}
