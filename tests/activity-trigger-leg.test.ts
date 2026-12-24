/**
 * Real-DB regression: activity order rows say **which Hoko-monitored TP / SL
 * leg placed them** (`triggerLeg`, api's `triggerLegsByOrder`).
 *
 * 2026-12-19: a short's limit-execution stop (a platform leg) triggered,
 * engine rested a reduce-only buy at the stop's limit, the price had already
 * run past it, and the order sat unfilled. The position showed no stop-loss
 * and the chart a bare "买 22.49 SOXL 只减 45.12" — the user read it as the
 * stop having turned into some other order. The row must carry the leg so
 * the chart and the order table can say "止损已触发".
 *
 * Real DB because the whole point is the join `orders.conditional_order_id →
 * conditional_orders.kind`; a fake db would only echo the predicate back.
 * Own user and fixed uuids, cleared before and after (reverse FK order).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'activity-trigger-leg',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '活动委托行带上触发它的止盈止损腿',
});

const USER = '00000000-0000-4000-8000-0000000002d1';
const ACC = '00000000-0000-4000-8000-0000000002d2';
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SL_LEG = id(2301);
const ENTRY = id(2302);
/** Engine's order for the triggered stop: resting, unfilled */
const SL_CHILD = id(2311);
/** Engine's order for a triggered plan entry: no TP / SL leg to name */
const ENTRY_CHILD = id(2312);
/** The user's own reduce-only limit at the same kind of price */
const OWN = id(2313);
/** The stop's order once filled: history says which leg closed it */
const SL_DONE = id(2314);

type Activity = typeof import('../apps/api/src/lib/activity');
let lib: Activity;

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

async function seed(): Promise<void> {
  if (!db) return;
  await db.execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:activity-trigger-leg',
      termsVersion: '2026-08-10',
    }),
  );
  // synced "just now": otherwise the read path starts a background sync that
  // would hit the exchange
  await db.execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, perps_synced_at, options_synced_at)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test', now(), now())
  `);
  const leg = async (n: string, kind: 'sl' | 'entry', spec: unknown) => {
    await db?.execute(sql`
      insert into hoko.conditional_orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
         status, client_order_id, spec)
      values (${n}, ${USER}, ${ACC}, 'okx', 'perp', 'SOXL-USDT-PERP',
              ${sql.raw(`'${kind}'::hoko.conditional_kind`)}, 'triggered',
              ${`cond-tl-${n.slice(-4)}`}, ${JSON.stringify(spec)}::jsonb)
    `);
  };
  await leg(SL_LEG, 'sl', {
    kind: 'sl',
    ratioPct: '100',
    trigger: { price: '45.1', source: 'mark' },
  });
  await leg(ENTRY, 'entry', {
    kind: 'entry',
    order: { quantity: '1' },
    trigger: { price: '44', source: 'last' },
  });
  const order = async (
    n: string,
    status: 'open' | 'filled',
    origin: 'user' | 'engine',
    conditionalOrderId: string | null,
  ) => {
    await db?.execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, price, quantity,
         filled_quantity, status, reduce_only, origin, conditional_order_id)
      values (${n}, ${USER}, ${ACC}, 'okx', 'perp', 'SOXL-USDT-PERP',
              ${`ex-tl-${n.slice(-4)}`}, ${`cli-tl-${n.slice(-4)}`}, 'buy',
              'limit', '45.12', '22.49',
              ${status === 'filled' ? '22.49' : '0'},
              ${sql.raw(`'${status}'::hoko.order_status`)}, true, ${origin},
              ${conditionalOrderId})
    `);
  };
  await order(SL_CHILD, 'open', 'engine', SL_LEG);
  await order(ENTRY_CHILD, 'open', 'engine', ENTRY);
  await order(OWN, 'open', 'user', null);
  await order(SL_DONE, 'filled', 'engine', SL_LEG);
}

if (DB_UP) {
  beforeAll(async () => {
    await cleanup();
    await seed();
    lib = await import('../apps/api/src/lib/activity');
  });
  afterAll(cleanup);
}

describe.if(DB_UP)('activity rows: the TP / SL leg that placed them', () => {
  test('open: the triggered stop names its leg; an entry child and the user’s own order name none', async () => {
    const r = await lib.listActivityOpenOrders(USER, { marketType: 'perp' });
    const leg = new Map(r.orders.map((o) => [o.localOrderId, o.triggerLeg]));
    expect(leg.get(SL_CHILD)).toBe('sl');
    expect(leg.has(ENTRY_CHILD)).toBe(true);
    expect(leg.get(ENTRY_CHILD)).toBeUndefined();
    expect(leg.has(OWN)).toBe(true);
    expect(leg.get(OWN)).toBeUndefined();
  });

  test('history: the filled stop still says it was the stop', async () => {
    const r = await lib.listActivityOrderHistory(USER, { marketType: 'perp' });
    const done = r.orders.find((o) => o.localOrderId === SL_DONE);
    expect(done?.triggerLeg).toBe('sl');
  });
});
