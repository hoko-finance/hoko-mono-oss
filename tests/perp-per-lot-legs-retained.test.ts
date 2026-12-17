/**
 * Legs the per-lot attach (`POST /perps/positions/tpsl`, "按批补挂") placed
 * before it was removed (#1489) stay readable and cancellable — on a real DB
 * (the group skips when the DB is unreachable; red under
 * `REQUIRE_TEST_INFRA=1`).
 *
 * A per-lot platform group is what the attach stored: the planner's specs
 * for one lot (`baseLotId`, base = the lot's remaining size, anchor = its
 * cost), `active` with no source order, under the old deterministic group id
 * `oco:{lot}:{template}:{version}`; with breakeven and stops under 100% the
 * planner adds a breakeven backstop to the group (#1488). What must hold now
 * that the code that wrote them is gone:
 * - the panel read path lists the user legs as the position's protection and
 *   the backstop in its own list (not as a user leg);
 * - each leg cancels through the trigger-order cancel (`cancelConditionalOrder`,
 *   the handler of `POST /positions/trigger-orders/{id}/cancel`), the backstop
 *   included;
 * - once its user legs are gone, the group's backstop is cancelled by the
 *   orphan cleanup that cancel-all and the protection set run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { isBreakevenBackstop, type TpslRule } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { planPerpLegs } from '../packages/schemas/src/planners/legs-testkit';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-per-lot-legs-retained',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '按批补挂下线后存量按批腿的可读可撤真库测试',
});

const USER = '00000000-0000-4000-8000-000000148901';
const ACC = '00000000-0000-4000-8000-000000148902';
const LOT = '00000000-0000-4000-8000-000000148903';
const TEMPLATE = '00000000-0000-4000-8000-000000148904';
const SYMBOL = 'PERLOT1489-USDT-PERP';

/**
 * The attach's group derivation, inlined: `lotOcoGroupId` left with the
 * attach, but rows it wrote carry exactly this id
 */
function lotGroupId(lotId: string, templateId: string, v: number): string {
  const h = createHash('sha256')
    .update(`oco:${lotId}:${templateId}:${v}`)
    .digest('hex');
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    h.slice(12, 16),
    h.slice(16, 20),
    h.slice(20, 32),
  ].join('-');
}

type Activity = typeof import('../apps/api/src/lib/perp-activity');
type Conditional = typeof import('../apps/api/src/lib/conditional-orders');
type Backstop = typeof import('../apps/api/src/lib/perp-backstop');
let activity: Activity;
let conditional: Conditional;
let backstop: Backstop;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const table of [
    'conditional_orders',
    'position_lots',
    'exchange_accounts',
  ]) {
    await db.execute(
      sql`delete from ${sql.raw(`hoko.${table}`)} where user_id = ${USER}`,
    );
  }
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seed(): Promise<void> {
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:perp-per-lot-legs-retained',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, simulated)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test', true)
  `);
  await conn().execute(sql`
    insert into hoko.position_lots
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       side, margin_mode, source, open_qty, remaining_qty, entry_price,
       opened_at)
    values (${LOT}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL},
            'long', 'cross', 'hoko', '1', '1', '100',
            now() - interval '1 day')
  `);
}

const rule = (over: Partial<TpslRule>): TpslRule => ({
  triggerType: 'market_trigger',
  execution: 'market',
  ...over,
});

/** One lot's group, stored the way the attach stored it */
async function storeLotGroup(): Promise<{
  groupId: string;
  tp: string[];
  sl: string;
  backstop: string;
}> {
  const { specs } = planPerpLegs({
    rules: {
      takeProfit: rule({
        execution: 'staged',
        stages: [
          { value: '5', ratio: '50' },
          { value: '10', ratio: '50' },
        ],
      }),
      stopLoss: rule({
        execution: 'staged',
        stages: [{ value: '5', ratio: '50' }],
      }),
      breakevenAfterTp: true,
    },
    side: 'buy',
    anchorPrice: '100',
    tickSize: 0.01,
    baseQty: '1',
    baseLotId: LOT,
    marginMode: 'cross',
    triggerSource: 'mark',
  });
  const groupId = lotGroupId(LOT, TEMPLATE, 1);
  const out = { groupId, tp: [] as string[], sl: '', backstop: '' };
  let n = 0;
  for (const spec of specs) {
    n += 1;
    const id = `00000000-0000-4000-a489-${n.toString(16).padStart(12, '0')}`;
    await conn().execute(sql`
      insert into hoko.conditional_orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
         status, group_id, client_order_id, spec)
      values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL}, ${spec.kind},
              'active'::hoko.conditional_status, ${groupId},
              ${`c1489-${n}`}, ${JSON.stringify(spec)}::jsonb)
    `);
    if (isBreakevenBackstop(spec)) out.backstop = id;
    else if (spec.kind === 'tp') out.tp.push(id);
    else out.sl = id;
  }
  return out;
}

async function statusOf(id: string): Promise<string | undefined> {
  const [r] = (await conn().execute(
    sql`select status from hoko.conditional_orders where id = ${id}`,
  )) as unknown as { status: string }[];
  return r?.status;
}

beforeAll(async () => {
  if (!DB_UP) return;
  activity = await import('../apps/api/src/lib/perp-activity');
  conditional = await import('../apps/api/src/lib/conditional-orders');
  backstop = await import('../apps/api/src/lib/perp-backstop');
  await cleanup();
  await seed();
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;
const SCOPE = {
  userId: USER,
  accountId: ACC,
  symbol: SYMBOL,
  side: 'long' as const,
  marginMode: 'cross' as const,
};

describe('per-lot legs placed before #1489', () => {
  t(
    'read: user legs are the position protection, the backstop is listed apart',
    async () => {
      await conn().execute(
        sql`delete from hoko.conditional_orders where user_id = ${USER}`,
      );
      const g = await storeLotGroup();
      expect(g.tp).toHaveLength(2);
      expect(g.sl).not.toBe('');
      expect(g.backstop).not.toBe('');

      const legs = await activity.platformTpslLegsByPosition(USER, [ACC]);
      const key = activity.platformTpslKey(ACC, SYMBOL, 'long', 'cross');
      const protecting = legs.protecting.get(key) ?? [];
      expect(protecting.map((l) => l.conditionalId).sort()).toEqual(
        [...g.tp, g.sl].sort(),
      );
      expect(protecting.find((l) => l.conditionalId === g.sl)?.leg).toBe(
        'stopLoss',
      );
      expect(
        (legs.backstops.get(key) ?? []).map((b) => b.conditionalId),
      ).toEqual([g.backstop]);
      // Not awaiting anything: the attach stored them active, with no source
      expect(legs.awaiting.get(key) ?? []).toEqual([]);
    },
  );

  t(
    'cancel: each leg cancels through the trigger-order cancel; the emptied group loses its backstop',
    async () => {
      await conn().execute(
        sql`delete from hoko.conditional_orders where user_id = ${USER}`,
      );
      const g = await storeLotGroup();
      // A user leg cancelled alone leaves the backstop (its group still has
      // the TP legs)
      expect(
        await conditional.cancelConditionalOrder(USER, g.sl),
      ).toMatchObject({ ok: true });
      expect(await statusOf(g.sl)).toBe('canceled');
      expect(await backstop.cancelOrphanedBackstops(SCOPE)).toEqual([]);
      expect(await statusOf(g.backstop)).toBe('active');

      for (const id of g.tp) {
        expect(
          await conditional.cancelConditionalOrder(USER, id),
        ).toMatchObject({ ok: true });
      }
      // No user leg left in the lot group: the cleanup cancel-all and the
      // protection set run takes its backstop
      expect(await backstop.cancelOrphanedBackstops(SCOPE)).toEqual([
        g.backstop,
      ]);
      expect(await statusOf(g.backstop)).toBe('canceled');
      const legs = await activity.platformTpslLegsByPosition(USER, [ACC]);
      const key = activity.platformTpslKey(ACC, SYMBOL, 'long', 'cross');
      expect(legs.protecting.get(key) ?? []).toEqual([]);
      expect(legs.backstops.get(key) ?? []).toEqual([]);
    },
  );

  t(
    'cancel: the backstop itself cancels through the trigger-order cancel',
    async () => {
      await conn().execute(
        sql`delete from hoko.conditional_orders where user_id = ${USER}`,
      );
      const g = await storeLotGroup();
      expect(
        await conditional.cancelConditionalOrder(USER, g.backstop),
      ).toMatchObject({ ok: true });
      expect(await statusOf(g.backstop)).toBe('canceled');
      // The user legs are untouched
      for (const id of [...g.tp, g.sl])
        expect(await statusOf(id)).toBe('active');
    },
  );
});
