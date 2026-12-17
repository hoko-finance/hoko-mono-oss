import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from 'bun:test';
import type { Position } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

/**
 * Option position-level TP/SL legs in coverage (#1492 phase 1): legs with no
 * opening order (`source_order_id IS NULL`), base frozen into spec.baseQty.
 * No writer produces them for options yet; this pins which rows the reader
 * picks up before one does — the arithmetic itself is pinned in
 * tpsl-domain's coverage.test.ts.
 *
 * Real database because the selection is SQL (scope columns, status set, the
 * in-flight child join): a stub would only restate the query.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'option-position-level-coverage',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: 'option position-level TP/SL coverage (real database)',
});

const USER = '00000000-0000-4000-8000-0000000c1492';
const ACC = '00000000-0000-4000-8000-0000000c1493';
const SRC = '00000000-0000-4000-9492-000000000001';
const POS_GROUP = '00000000-0000-4000-9492-0000000000f1';
/**
 * A contract name that doesn't exist in the product: the reader caches
 * nothing per symbol, but other suites do, and sharing a real name invites
 * cross-talk
 */
const SYMBOL = 'COVPOS-28NOV26-95000-C';
const OTHER_SYMBOL = 'COVPOS-28NOV26-99000-C';

type Lib = typeof import('../apps/api/src/lib/option-activity');
let loadPositionLevelCoverageLegs: Lib['loadPositionLevelCoverageLegs'];

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function clearRows(): Promise<void> {
  if (!db) return;
  await db.execute(sql`delete from hoko.orders
    where user_id = ${USER} and conditional_order_id is not null`);
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await clearRows();
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

let seq = 0;
async function seedLeg(args: {
  kind: 'tp' | 'sl';
  status: string;
  baseQty?: string;
  ratioPct?: string;
  sourceOrderId?: string;
  symbol?: string;
  positionSide?: 'long' | 'short';
}): Promise<string> {
  seq += 1;
  const id = `00000000-0000-4000-9492-1${String(seq).padStart(11, '0')}`;
  await conn().execute(sql`
    insert into hoko.conditional_orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
       status, group_id, client_order_id, source_order_id, spec)
    values (${id}, ${USER}, ${ACC}, 'okx', 'option', ${args.symbol ?? SYMBOL},
            ${args.kind}, ${args.status}, ${POS_GROUP},
            ${`hk1492${String(seq).padStart(6, '0')}`},
            ${args.sourceOrderId ?? null},
            ${JSON.stringify({
              kind: args.kind,
              ratioPct: args.ratioPct ?? '100',
              positionSide: args.positionSide ?? 'long',
              execution: { type: 'market' },
              trigger: {
                source: 'premium',
                price: args.kind === 'sl' ? '0.01' : '0.05',
              },
              ...(args.baseQty ? { baseQty: args.baseQty } : {}),
            })}::jsonb)`);
  return id;
}

/** A child order the leg placed: `open` = still in flight */
async function seedChild(
  legId: string,
  status: 'open' | 'filled',
  filled: string,
): Promise<void> {
  seq += 1;
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, quantity, filled_quantity, status, origin,
       conditional_order_id)
    values (${`00000000-0000-4000-9492-2${String(seq).padStart(11, '0')}`},
            ${USER}, ${ACC}, 'okx', 'option', ${SYMBOL},
            ${`hk1492c${String(seq).padStart(5, '0')}`}, 'sell', 'limit',
            '0.1', ${filled}, ${status}, 'engine', ${legId})`);
}

const position = (side: 'long' | 'short' = 'long') =>
  ({
    ref: { exchange: 'okx', marketType: 'option', symbol: SYMBOL },
    side,
    quantity: '1',
  }) as unknown as Position;

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:option-position-level-coverage',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, simulated)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test', true)`);
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, quantity, filled_quantity, status)
    values (${SRC}, ${USER}, ${ACC}, 'okx', 'option', ${SYMBOL}, 'src1492',
            'buy', 'limit', '1', '1', 'filled')`);
  ({ loadPositionLevelCoverageLegs } = await import(
    '../apps/api/src/lib/option-activity'
  ));
});

afterEach(async () => {
  if (!db) return;
  await db.execute(sql`delete from hoko.orders
    where user_id = ${USER} and conditional_order_id is not null`);
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
});
afterAll(cleanup);

const t = DB_UP ? test : test.skip;

describe('option position-level legs in coverage (#1492)', () => {
  t(
    'no position-level rows (all data today) → nothing, order legs untouched',
    async () => {
      await seedLeg({ kind: 'sl', status: 'active', sourceOrderId: SRC });
      expect(await loadPositionLevelCoverageLegs(ACC, position())).toEqual([]);
    },
  );

  t('live position-level legs count against their frozen base', async () => {
    await seedLeg({
      kind: 'tp',
      status: 'active',
      baseQty: '1',
      ratioPct: '40',
    });
    await seedLeg({ kind: 'sl', status: 'pending', baseQty: '1' });
    const legs = await loadPositionLevelCoverageLegs(ACC, position());
    expect(
      legs
        .map((l) => `${l.kind}:${l.ratioPct}:${l.baseQty}:${l.closedSoFar}`)
        .sort(),
    ).toEqual(['sl:100:1:0', 'tp:40:1:0']);
  });

  t(
    'terminal legs drop out; a done leg with a child still in flight stays, closed size counted',
    async () => {
      await seedLeg({ kind: 'sl', status: 'canceled', baseQty: '1' });
      const settled = await seedLeg({
        kind: 'tp',
        status: 'done',
        baseQty: '1',
      });
      await seedChild(settled, 'open', '0.3');
      const legs = await loadPositionLevelCoverageLegs(ACC, position());
      expect(legs).toEqual([
        { kind: 'tp', ratioPct: 100, baseQty: 1, closedSoFar: 0.3 },
      ]);
    },
  );

  t('other contract, other side, or no frozen base → not counted', async () => {
    await seedLeg({
      kind: 'sl',
      status: 'active',
      baseQty: '1',
      symbol: OTHER_SYMBOL,
    });
    await seedLeg({
      kind: 'sl',
      status: 'active',
      baseQty: '1',
      positionSide: 'short',
    });
    // The executor has no base for it either (no_source_order): never closes
    await seedLeg({ kind: 'tp', status: 'active' });
    expect(await loadPositionLevelCoverageLegs(ACC, position())).toEqual([]);
  });
});
