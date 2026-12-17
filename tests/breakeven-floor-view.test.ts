/**
 * #1511: the views carry a fixed stop's breakeven floor and the user's own
 * price separately (read-only), so the panel can show two numbers and the
 * editors can warn that a stop moved past the floor won't take effect.
 *
 * Real database because the fields come out of the two view builders that
 * read stored rows (`listConditionalOrders` → conditionalOrderView,
 * `platformTpslLegsByPosition` → the position's platformTpsl), and what this
 * pins is how they read the engine-owned `state.breakevenFloor`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'breakeven-floor-view',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: 'real-DB tests of the breakeven floor view fields (#1511)',
});

const USER = '00000000-0000-4000-8000-0000001511a1';
const ACC = '00000000-0000-4000-8000-0000001511a2';
/** Long stop at 95 under a floor of 100.12: the floor fires */
const HELD = '00000000-0000-4000-8000-0000001511b1';
/** Long stop at 101.5 above the same floor: the user's price fires */
const TIGHTER = '00000000-0000-4000-8000-0000001511b2';
/** Short stop at 105 over a floor of 99.88: the floor fires */
const HELD_SHORT = '00000000-0000-4000-8000-0000001511b3';
const SYMBOL = 'FLOORVIEW-USDT-PERP';
const SYMBOL_SHORT = 'FLOORVIEWS-USDT-PERP';

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seedSl(
  id: string,
  opts: {
    symbol: string;
    side: 'long' | 'short';
    price: string;
    state: Record<string, unknown>;
  },
): Promise<void> {
  const spec = {
    kind: 'sl',
    marketType: 'perp',
    anchorPremium: '100',
    positionSide: opts.side,
    ratioPct: '100',
    baseQty: '1',
    breakevenAfterTp: true,
    execution: { type: 'market' },
    trigger: {
      source: 'mark',
      price: opts.price,
      direction: opts.side === 'long' ? 'fallsTo' : 'risesTo',
    },
  };
  await conn().execute(sql`
    insert into hoko.conditional_orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
       status, client_order_id, spec, state)
    values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${opts.symbol}, 'sl',
            'active'::hoko.conditional_status, ${`co-${id}`},
            ${JSON.stringify(spec)}::jsonb, ${JSON.stringify(opts.state)}::jsonb)
  `);
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:breakeven-floor-view',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test')
  `);
  const ratcheted = (floor: string) => ({
    breakevenApplied: true,
    breakevenFloor: floor,
  });
  await seedSl(HELD, {
    symbol: SYMBOL,
    side: 'long',
    price: '95',
    state: ratcheted('100.12'),
  });
  await seedSl(TIGHTER, {
    symbol: SYMBOL,
    side: 'long',
    price: '101.5',
    state: ratcheted('100.12'),
  });
  await seedSl(HELD_SHORT, {
    symbol: SYMBOL_SHORT,
    side: 'short',
    price: '105',
    state: ratcheted('99.88'),
  });
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('conditionalOrderView (#1511)', () => {
  t(
    'floor fields: both numbers when the floor fires, the floor alone when the user is tighter',
    async () => {
      const { listConditionalOrders } = await import(
        '../apps/api/src/lib/conditional-orders'
      );
      const { items } = await listConditionalOrders(USER, { limit: 50 });
      const byId = new Map(items.map((i) => [i.id, i]));
      const pick = (id: string) => {
        const v = byId.get(id);
        return {
          price: v?.trigger?.price,
          effective: v?.effectiveTriggerPrice,
          floor: v?.breakevenFloorPrice,
          user: v?.userTriggerPrice,
        };
      };
      expect(pick(HELD)).toEqual({
        price: '100.12',
        effective: '100.12',
        floor: '100.12',
        user: '95',
      });
      expect(pick(TIGHTER)).toEqual({
        price: '101.5',
        effective: undefined,
        floor: '100.12',
        user: '101.5',
      });
      expect(pick(HELD_SHORT)).toEqual({
        price: '99.88',
        effective: '99.88',
        floor: '99.88',
        user: '105',
      });
    },
  );
});

describe('platformTpsl (#1511)', () => {
  t(
    'the position summary carries the floor next to the user price',
    async () => {
      const { platformTpslLegsByPosition } = await import(
        '../apps/api/src/lib/perp-activity'
      );
      const { protecting } = await platformTpslLegsByPosition(USER, [ACC]);
      const legs = [...protecting.values()].flat();
      const of = (id: string) => {
        const l = legs.find((x) => x.conditionalId === id);
        return {
          trigger: l?.triggerPrice,
          effective: l?.effectiveTriggerPrice,
          floor: l?.breakevenFloorPrice,
        };
      };
      expect(of(HELD)).toEqual({
        trigger: '95',
        effective: '100.12',
        floor: '100.12',
      });
      expect(of(TIGHTER)).toEqual({
        trigger: '101.5',
        effective: undefined,
        floor: '100.12',
      });
    },
  );
});
