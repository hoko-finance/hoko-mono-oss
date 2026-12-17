/**
 * #1583: the platform tp/sl legs of a perp position side that's closed in
 * full are cancelled — on Hoko's own full close at once
 * (`cancelPerpLegsAfterPositionClosed`), and on a side closed elsewhere by
 * the sync once it has been seen empty for `POSITIONLESS_CONFIRM_MS`
 * (`reapClosedPositionPlatformLegs`). Left `active`, they showed as the next
 * same-side position's protection and closed it at their old price, up to
 * their old base.
 *
 * What must never be touched: the other side's legs, `pending` legs (they
 * wait for an opening / plan order), legs whose opening order is still open
 * (its later fills are a new position they protect), `triggered` ones.
 * Real DB (skips when unreachable; red under `REQUIRE_TEST_INFRA=1`).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;
const DB_UP = await infraUp({
  tag: 'perp-legs-after-full-close',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '永续全平后收腿的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000158301';
const ACC = '00000000-0000-4000-8000-000000158302';
const SYMBOL = 'ETH-USDT-PERP';

type CondLib = typeof import('../apps/api/src/lib/conditional-orders');
type ReapLib = typeof import('../apps/api/src/lib/perp-closed-position-legs');
let cond: CondLib;
let reap: ReapLib;

const conn = () => {
  if (!db) throw new Error('db unavailable');
  return db;
};
let seq = 0;
const uid = () =>
  `00000000-0000-4000-b583-${(++seq).toString(16).padStart(12, '0')}`;

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function order(status: string): Promise<string> {
  const id = uid();
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, quantity, filled_quantity, status)
    values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL},
            ${`hk1583-${id.slice(-6)}`}, 'buy', 'limit', '1', '0.5',
            ${status}::hoko.order_status)`);
  return id;
}

async function leg(o: {
  kind?: 'tp' | 'sl';
  status?: string;
  side?: 'long' | 'short';
  mode?: 'cross' | 'isolated';
  source?: string;
  role?: string;
}): Promise<string> {
  const id = uid();
  const spec = {
    kind: o.kind ?? 'tp',
    trigger: { source: 'mark', direction: 'risesTo', price: '2000' },
    execution: { type: 'market' },
    ratioPct: '100',
    anchorPremium: '1800',
    positionSide: o.side ?? 'long',
    marginMode: o.mode ?? 'cross',
    baseQty: '1',
    ...(o.role ? { role: o.role } : {}),
  };
  await conn().execute(sql`
    insert into hoko.conditional_orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
       status, group_id, client_order_id, source_order_id, spec)
    values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL}, ${o.kind ?? 'tp'},
            ${o.status ?? 'active'}::hoko.conditional_status, ${uid()},
            ${`c1583-${id.slice(-6)}`}, ${o.source ?? null},
            ${JSON.stringify(spec)}::jsonb)`);
  return id;
}

const statusOf = async (id: string) =>
  (
    (await conn().execute(
      sql`select status, error from hoko.conditional_orders where id = ${id}`,
    )) as unknown as { status: string; error: string | null }[]
  )[0];

/** One of each kind of leg on the long cross side, plus the ones to keep */
async function fixture() {
  const filled = await order('filled');
  const open = await order('partiallyFilled');
  return {
    position: await leg({}),
    orderLeg: await leg({ kind: 'sl', source: filled }),
    backstop: await leg({ kind: 'sl', role: 'breakevenBackstop' }),
    keep: [
      await leg({ side: 'short' }),
      await leg({ mode: 'isolated' }),
      await leg({ status: 'pending', source: filled }),
      await leg({ source: open }),
      await leg({ status: 'triggered' }),
    ],
  };
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:perp-legs-after-full-close',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, simulated)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test', true)`);
  cond = await import('../apps/api/src/lib/conditional-orders');
  reap = await import('../apps/api/src/lib/perp-closed-position-legs');
});
afterAll(cleanup);

const t = DB_UP ? test : test.skip;

describe("Hoko's own full close cancels that side's legs (#1583)", () => {
  t(
    'position-level, order (opening order done) and backstop legs go; the rest stay',
    async () => {
      const f = await fixture();
      const gone = await cond.cancelPerpLegsAfterPositionClosed({
        exchangeAccountId: ACC,
        symbol: SYMBOL,
        positionSide: 'long',
        marginMode: 'cross',
      });
      expect(new Set(gone)).toEqual(
        new Set([f.position, f.orderLeg, f.backstop]),
      );
      for (const id of [f.position, f.orderLeg, f.backstop]) {
        expect(await statusOf(id)).toEqual({
          status: 'canceled',
          error: 'position_closed',
        });
      }
      for (const id of f.keep) {
        expect((await statusOf(id))?.status).not.toBe('canceled');
      }
      await conn().execute(
        sql`delete from hoko.conditional_orders where user_id = ${USER}`,
      );
    },
  );
});

describe('a side closed elsewhere: the sync reaps after it stays empty (#1583)', () => {
  t(
    'first empty round observes; a round with the position resets; 90s+ of empty cancels',
    async () => {
      const f = await fixture();
      const empty = new Map<string, number>();
      const T = Date.now();
      // First round with the side empty: only the timer starts
      expect(
        await reap.reapClosedPositionPlatformLegs({
          accountId: ACC,
          positionQty: empty,
          now: T,
        }),
      ).toEqual([]);
      // The position is read back (a transient empty read): timers reset
      await reap.reapClosedPositionPlatformLegs({
        accountId: ACC,
        positionQty: new Map([
          [`${SYMBOL}:long`, 1],
          [`${SYMBOL}:short`, 1],
        ]),
        now: T + 10_000,
      });
      expect(
        await reap.reapClosedPositionPlatformLegs({
          accountId: ACC,
          positionQty: empty,
          now: T + 100_000,
        }),
      ).toEqual([]);
      // Empty for the whole confirm window: cancelled (long and short alike;
      // the short-side leg's side is empty too here)
      const gone = await reap.reapClosedPositionPlatformLegs({
        accountId: ACC,
        positionQty: empty,
        now: T + 200_000,
      });
      expect(gone).toEqual(
        expect.arrayContaining([f.position, f.orderLeg, f.backstop]),
      );
      for (const id of [f.position, f.orderLeg, f.backstop]) {
        expect((await statusOf(id))?.error).toBe('position_closed');
      }
      // pending / opening order still open / triggered: never candidates
      const [, , pending, openSource, triggered] = f.keep;
      for (const id of [pending, openSource, triggered] as string[]) {
        expect((await statusOf(id))?.status).not.toBe('canceled');
      }
      await conn().execute(
        sql`delete from hoko.conditional_orders where user_id = ${USER}`,
      );
    },
  );

  t('a side that still has a position is never reaped', async () => {
    const f = await fixture();
    const held = new Map([[`${SYMBOL}:long`, 0.5]]);
    const T = Date.now() + 1_000_000;
    await reap.reapClosedPositionPlatformLegs({
      accountId: ACC,
      positionQty: held,
      now: T,
    });
    await reap.reapClosedPositionPlatformLegs({
      accountId: ACC,
      positionQty: held,
      now: T + 200_000,
    });
    for (const id of [f.position, f.orderLeg, f.backstop]) {
      expect((await statusOf(id))?.status).toBe('active');
    }
    await conn().execute(
      sql`delete from hoko.conditional_orders where user_id = ${USER}`,
    );
  });
});
