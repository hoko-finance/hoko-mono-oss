/**
 * **Real-database regression** for the `close_group_key` drift repair
 * (`apps/api/src/lib/close-group-key-repair.ts`; the group skips when the
 * DB is unreachable).
 *
 * Why it exists: `db:smoke:prod` failed its 0052 check on 2026-11-05 with 5
 * rows whose stored key was still on the external tier (`x:`) after the
 * attribution repair had filled `close_order_id` (recomputed tier `o:`). The
 * writers now refresh the key in place; this pins the one-off repair that
 * cleans up what they left behind: it reports exactly the drifted rows, the
 * rewrite converges in one run, and a row whose key is already right is
 * never touched.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { closeGroupKeySql } from '../apps/api/src/lib/close-group-key';
import {
  closeGroupKeyDrift,
  closeGroupKeyDriftRows,
  repairCloseGroupKeys,
} from '../apps/api/src/lib/close-group-key-repair';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'close-group-key-repair',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: 'close_group_key 漂移修复的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000520001';
const ACC = '00000000-0000-4000-8000-000000520002';
const SYMBOL = 'COMP-USDT-PERP';

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.position_lot_closes where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.position_lots where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.fills where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

let seq = 0;
/**
 * One lot + one close fill (with a local order) + one close row. `stale`
 * stores the key as if `close_order_id` were still null — the shape the
 * pre-fix attribution repair left behind.
 */
async function seedClose(opts: { stale: boolean }): Promise<{
  closeId: string;
  orderId: string;
}> {
  seq += 1;
  const closedAt = new Date(Date.UTC(2026, 9, 28, 12, seq)).toISOString();
  const [order] = (await conn().execute(sql`
    insert into hoko.orders
      (user_id, exchange_account_id, exchange, market_type, symbol,
       exchange_order_id, client_order_id, side, type, quantity,
       filled_quantity, status)
    values (${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, ${`ex-052-${seq}`},
            ${`ho052${seq}`}, 'sell', 'market', '1', '1',
            'filled'::hoko.order_status)
    returning id
  `)) as unknown as { id: string }[];
  const [fill] = (await conn().execute(sql`
    insert into hoko.fills
      (user_id, exchange_account_id, exchange, market_type, symbol, side,
       exchange_fill_id, exchange_order_id, order_id, price, quantity, fee,
       fee_currency, liquidity, source, reduce_only, margin_mode, ts)
    values (${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'sell',
            ${`fill-052-${seq}`}, ${`ex-052-${seq}`}, ${order?.id}::uuid,
            '26.3', '1', '0.05', 'USDT', 'taker', 'hoko', true, 'isolated',
            ${closedAt}::timestamptz)
    returning id
  `)) as unknown as { id: string }[];
  const [lot] = (await conn().execute(sql`
    insert into hoko.position_lots
      (user_id, exchange_account_id, exchange, market_type, symbol, side,
       margin_mode, source, open_qty, remaining_qty, entry_price, entry_fee,
       fee_currency, opened_at, closed_at)
    values (${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'long', 'isolated',
            'hoko', '1', '0', '26', '0.1', 'USDT',
            ${closedAt}::timestamptz - interval '1 minute',
            ${closedAt}::timestamptz)
    returning id
  `)) as unknown as { id: string }[];
  if (!order || !fill || !lot) throw new Error('seed failed');
  const [close] = (await conn().execute(sql`
    insert into hoko.position_lot_closes
      (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
       side, close_fill_id, close_order_id, close_kind, qty, close_price, fee,
       fee_currency, realized_pnl_usd, fee_usd, pnl_basis, closed_at,
       close_group_key)
    values (${lot.id}, ${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'long',
            ${fill.id}, ${order.id}, 'fill', '1', '26.3', '0.1', 'USDT',
            '0.2', '0.1', 'attributed', ${closedAt}::timestamptz,
            ${closeGroupKeySql({
              closeOrderId: opts.stale ? null : order.id,
              exchangeAccountId: ACC,
              settlementId: null,
              closeFillId: fill.id,
              symbol: SYMBOL,
              side: 'long',
              closedAtMs: Date.parse(closedAt),
            })})
    returning id
  `)) as unknown as { id: string }[];
  if (!close) throw new Error('seed failed');
  return { closeId: close.id, orderId: order.id };
}

async function keyOf(id: string): Promise<string | undefined> {
  const [row] = (await conn().execute(sql`
    select close_group_key from hoko.position_lot_closes where id = ${id}
  `)) as unknown as { close_group_key: string }[];
  return row?.close_group_key;
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:close-group-key-repair',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, perp_position_mode)
    values (${ACC}, ${USER}, 'bitget', 'active', 'x', 'x', 'test', 'hedge')
  `);
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('close_group_key drift repair (db:smoke 0052)', () => {
  t('只报漂了的行；改写一次收敛；对的行不动', async () => {
    const stale = await seedClose({ stale: true });
    const fine = await seedClose({ stale: false });
    const fineKey = await keyOf(fine.closeId);
    expect(fineKey).toBe(`o:${fine.orderId}`);
    expect(await keyOf(stale.closeId)).toMatch(/^x:/);

    // Other test files may leave drifted rows of their own; look only at ours
    const mine = <T extends { id: string }>(rows: T[]): T[] =>
      rows.filter((r) => r.id === stale.closeId || r.id === fine.closeId);

    const before = await closeGroupKeyDriftRows(conn(), 10_000);
    expect(mine(before)).toHaveLength(1);
    expect(mine(before)[0]).toMatchObject({
      id: stale.closeId,
      closeKind: 'fill',
      recomputed: `o:${stale.orderId}`,
    });
    expect(mine(before)[0]?.stored).toMatch(/^x:/);
    const buckets = await closeGroupKeyDrift(conn());
    expect(
      buckets.find(
        (b) =>
          b.storedTier === 'x:' &&
          b.recomputedTier === 'o:' &&
          b.closeKind === 'fill',
      )?.n,
    ).toBeGreaterThanOrEqual(1);

    const changed = await repairCloseGroupKeys(conn());
    expect(changed).toBeGreaterThanOrEqual(1);
    expect(await keyOf(stale.closeId)).toBe(`o:${stale.orderId}`);
    expect(await keyOf(fine.closeId)).toBe(fineKey);
    expect(mine(await closeGroupKeyDriftRows(conn(), 10_000))).toHaveLength(0);
    // Converged: a second run leaves our rows exactly where they are
    await repairCloseGroupKeys(conn());
    expect(await keyOf(stale.closeId)).toBe(`o:${stale.orderId}`);
    expect(await keyOf(fine.closeId)).toBe(fineKey);
  });
});
