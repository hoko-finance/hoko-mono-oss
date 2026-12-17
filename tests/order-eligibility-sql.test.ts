/**
 * Real-DB cross-check of `protectableOrderSql` (the SQL twin) against
 * `isProtectable` (the pure function).
 *
 * Why: "can this order take protection" used to have its own status
 * whitelist in each SQL site, and was gotten wrong twice — first `canceled`
 * after an IOC/FOK partial fill (F1), then the ack_unknown protection
 * rebuild's candidate scan missing `canceled` / `expired` orders that had
 * fills (Issue #545). Now all four SQL sites take the same function, derived
 * from the same `LIVE_ORDER_STATUSES`; this compares the two cell by cell
 * over **every status × with/without fills**, so if anyone changes one side
 * without the other, it goes red on that exact cell.
 *
 * `contributesToPositionSql` ⇔ `contributesToPosition` is cross-checked on
 * the same grid: the claim's parent candidates (Issue #556) use it, and it
 * too was once a status whitelist.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  contributesToPosition,
  contributesToPositionSql,
  isProtectable,
  protectableOrderSql,
} from '@hoko/tpsl-domain';
import { and, eq, sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { orderStatusEnum, orders } from '../packages/db/src/schema';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'order-eligibility-sql',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: 'protectableOrderSql 与 isProtectable 的真库对拍',
});

const USER = '00000000-0000-4000-8000-000000545101';
const ACC = '00000000-0000-4000-8000-000000545102';

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

/**
 * Three filled-quantity values: 0, a fraction, and the "string '0.0'" most
 * easily gotten wrong when compared to numeric
 */
const FILLS = ['0', '0.0', '0.4'] as const;
const cells: { id: string; status: string; filled: string }[] = [];

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:order-eligibility-sql',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test')
  `);
  for (const status of orderStatusEnum.enumValues) {
    for (const filled of FILLS) {
      const id = crypto.randomUUID();
      cells.push({ id, status, filled });
      await conn().execute(sql`
        insert into hoko.orders
          (id, user_id, exchange_account_id, exchange, market_type, symbol,
           client_order_id, side, type, price, quantity, filled_quantity,
           status)
        values (${id}, ${USER}, ${ACC}, 'okx', 'option',
                'ELIG545-USD-261231-100000-C', ${`cl-${id}`}, 'buy', 'limit',
                '0.05', '1', ${filled}, ${status}::hoko.order_status)
      `);
    }
  }
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('protectableOrderSql ⇔ isProtectable (all statuses × filled size)', () => {
  t('逐格一致', async () => {
    const hit = new Set(
      (
        await conn()
          .select({ id: orders.id })
          .from(orders)
          .where(and(eq(orders.exchangeAccountId, ACC), protectableOrderSql()))
      ).map((r) => r.id),
    );
    const mismatches = cells
      .filter(
        (c) =>
          hit.has(c.id) !==
          isProtectable({ status: c.status, filledBaseQty: c.filled }),
      )
      .map((c) => `${c.status}/${c.filled}: sql=${hit.has(c.id)}`);
    expect(mismatches).toEqual([]);
    // Control: the two #545 cells must be included, otherwise the
    // "agreement" above could be both sides wrong together
    const pick = (status: string, filled: string) =>
      cells.find((c) => c.status === status && c.filled === filled)?.id ?? '';
    expect(hit.has(pick('canceled', '0.4'))).toBe(true);
    expect(hit.has(pick('expired', '0.4'))).toBe(true);
    expect(hit.has(pick('canceled', '0'))).toBe(false);
  });
});

describe('contributesToPositionSql ⇔ contributesToPosition (all statuses × filled size)', () => {
  t('逐格一致', async () => {
    const hit = new Set(
      (
        await conn()
          .select({ id: orders.id })
          .from(orders)
          .where(
            and(eq(orders.exchangeAccountId, ACC), contributesToPositionSql()),
          )
      ).map((r) => r.id),
    );
    const mismatches = cells
      .filter(
        (c) =>
          hit.has(c.id) !==
          contributesToPosition({ status: c.status, filledBaseQty: c.filled }),
      )
      .map((c) => `${c.status}/${c.filled}: sql=${hit.has(c.id)}`);
    expect(mismatches).toEqual([]);
    // Control: the two #556 cells are included, zero-fill in-flight orders
    // are not (the boundary with protectableOrderSql)
    const pick = (status: string, filled: string) =>
      cells.find((c) => c.status === status && c.filled === filled)?.id ?? '';
    expect(hit.has(pick('canceled', '0.4'))).toBe(true);
    expect(hit.has(pick('expired', '0.4'))).toBe(true);
    expect(hit.has(pick('open', '0'))).toBe(false);
    expect(hit.has(pick('pending', '0.0'))).toBe(false);
  });
});
