/**
 * #428: paths that write filled quantity inline within the request must send
 * the fill notification themselves, and only one lands when racing the
 * reconcile path.
 *
 * Real-DB case (the notifications `(user_id, dedupe_key)` unique index is
 * the last gate of "only one lands", which pure functions can't test). The
 * user has no push endpoint and no Telegram binding, so the outbound half is
 * a no-op and nothing actually gets sent.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { schema } from '../packages/db/src/index';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'order-fill-notify',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '成交通知的真库集成测试',
});

const USER = '00000000-0000-4000-8000-0000000004a1';
const ACC = '00000000-0000-4000-8000-0000000004a2';
const CLOSE = '00000000-0000-4000-8000-0000000004a3';
const PARTIAL = '00000000-0000-4000-8000-0000000004a4';

const { orders } = schema;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(sql`delete from hoko.notifications where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seedOrder(id: string, clid: string): Promise<void> {
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       exchange_order_id, client_order_id, side, type, quantity,
       filled_quantity, status, reduce_only, margin_mode)
    values (${id}, ${USER}, ${ACC}, 'okx', 'perp', 'BTC-USDT-PERP',
            ${`ex-${clid}`}, ${clid}, 'sell', 'market', '0.1', '0',
            'open'::hoko.order_status, true, 'cross')
  `);
}

async function fillNotes(orderId: string): Promise<{ title: string }[]> {
  return (await conn().execute(sql`
    select title from hoko.notifications
     where user_id = ${USER} and dedupe_key like ${`fill:${orderId}:%`}
     order by created_at
  `)) as unknown as { title: string }[];
}

/**
 * notifyInlineFill isn't awaited: poll until the expected count (or timeout)
 * before asserting
 */
async function waitNotes(orderId: string, n: number): Promise<number> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const rows = await fillNotes(orderId);
    if (rows.length >= n || Date.now() > deadline) return rows.length;
    await Bun.sleep(50);
  }
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:order-fill-notify',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test')
  `);
  await seedOrder(CLOSE, 'ofnclose1');
  await seedOrder(PARTIAL, 'ofnpart1');
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('fill written in-request + seen again by reconcile: persisted only once (#428)', () => {
  t(
    '市价平仓 IOC 回查写库 → 发「已成交」；对账随后看到同一笔（含不同字面）不重发',
    async () => {
      const { settleOrdersWithFillNotify } = await import(
        '../apps/api/src/lib/order-settle'
      );
      const { notifyOrderFill } = await import('@hoko/notifications');

      // In-request settle: in flight → filled 0.1 (before the change this only
      // wrote the DB without notifying)
      await settleOrdersWithFillNotify(
        eq(orders.id, CLOSE),
        {
          status: 'filled',
          filledQuantity: '0.1',
          avgFillPrice: '60000',
          updatedAt: new Date(),
        },
        { status: 'filled', filledQuantity: '0.1', avgFillPrice: '60000' },
      );
      expect(await waitNotes(CLOSE, 1)).toBe(1);
      const [note] = await fillNotes(CLOSE);
      expect(note?.title).toContain('已成交');

      // Reconcile (or another path) reports the same fill again from a
      // **stale snapshot**, with the exchange returning '0.10': the quantity
      // is normalized before entering the dedupe key, so a different literal
      // mustn't produce an extra one
      const stale = await conn().query.orders.findFirst({
        where: eq(orders.id, CLOSE),
      });
      if (!stale) throw new Error('row missing');
      await notifyOrderFill(
        conn(),
        { ...stale, filledQuantity: '0' },
        { status: 'filled', filledQuantity: '0.10', avgFillPrice: '60000' },
      );
      // Reconcile reads the already-written row: before == after, do nothing
      await notifyOrderFill(conn(), stale, {
        status: 'filled',
        filledQuantity: '0.1',
      });
      expect((await fillNotes(CLOSE)).length).toBe(1);
    },
  );

  t('部分成交 → 全部成交：各一条（每条说的是那一段进展）', async () => {
    const { notifyOrderFill } = await import('@hoko/notifications');
    const row = await conn().query.orders.findFirst({
      where: eq(orders.id, PARTIAL),
    });
    if (!row) throw new Error('row missing');
    await notifyOrderFill(conn(), row, {
      status: 'partiallyFilled',
      filledQuantity: '0.04',
    });
    await notifyOrderFill(
      conn(),
      { ...row, filledQuantity: '0.04' },
      { status: 'filled', filledQuantity: '0.1' },
    );
    const notes = await fillNotes(PARTIAL);
    expect(notes.map((n) => n.title.split(' · ')[0])).toEqual([
      '部分成交',
      '已成交',
    ]);
  });

  t('CAS 没命中（别的路径已收口）：不发', async () => {
    const { settleOrdersWithFillNotify } = await import(
      '../apps/api/src/lib/order-settle'
    );
    // Reconcile settles it as filled first (filled quantity written too)
    await conn().execute(sql`
      update hoko.orders set status = 'filled', filled_quantity = '0.1'
       where id = ${PARTIAL}
    `);
    const before = (await fillNotes(PARTIAL)).length;
    // The condition includes status = 'open', so it misses: this write
    // advanced no row and shouldn't notify
    await settleOrdersWithFillNotify(
      sql`${orders.id} = ${PARTIAL} and ${orders.status} = 'open'`,
      { status: 'filled', filledQuantity: '0.2', updatedAt: new Date() },
      { status: 'filled', filledQuantity: '0.2' },
    );
    await Bun.sleep(300);
    expect((await fillNotes(PARTIAL)).length).toBe(before);
  });
});
