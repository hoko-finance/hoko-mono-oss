/**
 * #1679: the conditional order view carries what a live tp/sl leg and its
 * group already closed (`closedQty` / `groupClosedQty`), so web's
 * `platformLegQty` sizes a staged group's SL to the remainder after TP1
 * filled instead of the frozen base.
 *
 * Real database because the numbers come from the executor's closed-qty
 * criterion (`closedSoFarForLegs`: child orders joined to legs) summed over
 * the whole group — terminal legs included, the TP that filled is `done`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'conditional-view-closed-qty',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: 'real-DB tests of the conditional view closed qty (#1679)',
});

const USER = '00000000-0000-4000-8000-0000001679a1';
const ACC = '00000000-0000-4000-8000-0000001679a2';
/** Group A: TP1 done (closed 0.01), TP2 + SL live */
const GROUP_A = '00000000-0000-4000-8000-0000001679c1';
const TP1 = '00000000-0000-4000-8000-0000001679b1';
const TP2 = '00000000-0000-4000-8000-0000001679b2';
const SL = '00000000-0000-4000-8000-0000001679b3';
/** Group B: nothing closed */
const GROUP_B = '00000000-0000-4000-8000-0000001679c2';
const SL_B = '00000000-0000-4000-8000-0000001679b4';
const CHILD = '00000000-0000-4000-8000-0000001679d1';
const SYMBOL = 'CLOSEDQTY-USDT-PERP';

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seedLeg(
  id: string,
  opts: {
    kind: 'tp' | 'sl';
    group: string;
    ratioPct: string;
    stageIndex?: number;
    status: 'active' | 'done';
    price: string;
  },
): Promise<void> {
  const spec = {
    kind: opts.kind,
    marketType: 'perp',
    anchorPremium: '100',
    positionSide: 'long',
    ratioPct: opts.ratioPct,
    ...(opts.stageIndex !== undefined ? { stageIndex: opts.stageIndex } : {}),
    baseQty: '0.02',
    execution: { type: 'market' },
    trigger: {
      source: 'mark',
      price: opts.price,
      direction: opts.kind === 'tp' ? 'risesTo' : 'fallsTo',
    },
  };
  await conn().execute(sql`
    insert into hoko.conditional_orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
       status, client_order_id, group_id, spec)
    values (${id}, ${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, ${opts.kind},
            ${opts.status}::hoko.conditional_status, ${`co-${id}`},
            ${opts.group}, ${JSON.stringify(spec)}::jsonb)
  `);
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:conditional-view-closed-qty',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC}, ${USER}, 'bitget', 'active', 'x', 'x', 'test')
  `);
  await seedLeg(TP1, {
    kind: 'tp',
    group: GROUP_A,
    ratioPct: '50',
    stageIndex: 0,
    status: 'done',
    price: '110',
  });
  await seedLeg(TP2, {
    kind: 'tp',
    group: GROUP_A,
    ratioPct: '50',
    stageIndex: 1,
    status: 'active',
    price: '120',
  });
  await seedLeg(SL, {
    kind: 'sl',
    group: GROUP_A,
    ratioPct: '100',
    status: 'active',
    price: '90',
  });
  await seedLeg(SL_B, {
    kind: 'sl',
    group: GROUP_B,
    ratioPct: '100',
    status: 'active',
    price: '90',
  });
  // TP1's market close: 0.01 filled
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, quantity, filled_quantity, status, origin,
       reduce_only, conditional_order_id)
    values (${CHILD}, ${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL},
            ${`co-${TP1}`}, 'sell', 'market', '0.01', '0.01', 'filled',
            'engine', true, ${TP1})`);
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('conditionalOrderView closed qty (#1679)', () => {
  t(
    'live legs of a group carry what the group closed; an untouched group carries nothing',
    async () => {
      const { listConditionalOrders } = await import(
        '../apps/api/src/lib/conditional-orders'
      );
      const { items } = await listConditionalOrders(USER, { limit: 50 });
      const by = (id: string) => items.find((i) => i.id === id);
      expect(by(SL)?.groupClosedQty).toBe('0.01');
      expect(by(SL)?.closedQty).toBeUndefined();
      expect(by(TP2)?.groupClosedQty).toBe('0.01');
      expect(by(SL_B)?.groupClosedQty).toBeUndefined();
      expect(by(SL_B)?.closedQty).toBeUndefined();
    },
  );
});
