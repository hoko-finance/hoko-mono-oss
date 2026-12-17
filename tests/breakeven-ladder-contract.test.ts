/**
 * Breakeven ladder (#2232 / #2234) end to end on a real DB (skips when the DB
 * is unreachable; red under `REQUIRE_TEST_INFRA=1`): rows written by the real
 * rule planner, moved by engine's real ratchet.
 *
 * Position: long 1 BTC @ 100, one lot with a 0.05% open fee, taker pinned at
 * 0.05% → breakeven 100.1; tick 0.01 → the ladder's 2-tick buffer is 0.02.
 * TPs +10 / +20 / +30 % → rungs 110 / 120 / 130.
 *
 * What it pins (Discussion #2231):
 * 1. TP1 fills → the stop moves to breakeven (rung 1, same line as `entry`).
 * 2. TP2 fills, even partly → TP1 − 2 ticks (rung 2); repeated sweeps don't
 *    write again.
 * 3. The leg stays a sweep candidate after it has been ratcheted.
 * 4. A raise past the price is held (rule C, #1586) and the rung is not
 *    recorded, so the sweep retries it.
 * 5. Rungs carried from an earlier group (`ladderFilledRungs`) count: a new
 *    group whose first own TP fills climbs from the global rung.
 * 6. `entry` stays one move.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  type ConditionalSpec,
  isBreakevenBackstop,
  legEffectiveTriggerPrice,
  type PerpTpslRule,
  planRulesToSpecs,
} from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'breakeven-ladder-contract',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '保本阶梯 planner↔engine 契约的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000b22320';
const ACC = '00000000-0000-4000-8000-000000b22321';
const LOT = '00000000-0000-4000-8000-000000b22322';
const SYMBOL = 'BTC-USDT-PERP';

type MonitorMod =
  typeof import('../apps/engine/src/conditional-orders/monitor');
type Row = Awaited<ReturnType<typeof rowById>>;
let monitor: {
  breakeven: {
    takerFeeRate: () => Promise<number | undefined>;
    contractTick: () => Promise<number | undefined>;
    legCurrentPrice: () => Promise<number | undefined>;
    sweepCandidates(
      after: string | undefined,
      limit: number,
    ): Promise<{ id: string; groupId: string | null }[]>;
  };
  applyBreakeven(groupId: string, by: string): Promise<void>;
};

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

let seq = 0;
function uid(): string {
  seq += 1;
  return `00000000-0000-4000-b223-${seq.toString(16).padStart(12, '0')}`;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.position_lots where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seed(): Promise<void> {
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:breakeven-ladder-contract',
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
       entry_fee, fee_currency, opened_at)
    values (${LOT}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL},
            'long', 'cross', 'hoko', '1', '1', '100', '0.05', 'USDT',
            ${new Date(Date.UTC(2026, 10, 1)).toISOString()}::timestamptz)
  `);
}

async function rowById(id: string) {
  const r = await (
    await import('../apps/engine/src/lib/db')
  ).db.query.conditionalOrders.findFirst({
    where: (t, { eq }) => eq(t.id, id),
  });
  if (!r) throw new Error(`row ${id}`);
  return r;
}

const line = (r: Row): number =>
  Number(
    legEffectiveTriggerPrice(
      r.spec as ConditionalSpec & { kind: 'sl' },
      r.state,
    ) ?? Number.NaN,
  );

async function fill(legId: string, qty: string): Promise<void> {
  const id = uid();
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, quantity, filled_quantity, status, origin,
       conditional_order_id)
    values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL},
            ${`hk2232-${id.slice(-6)}`}, 'sell', 'market', ${qty}, ${qty},
            'filled'::hoko.order_status, 'engine', ${legId})
  `);
}

const tp = (value: string, ratio: string): PerpTpslRule => ({
  kind: 'fixed',
  side: 'tp',
  basis: 'change',
  value,
  ratio,
  exec: 'market',
});
const sl: PerpTpslRule = {
  kind: 'fixed',
  side: 'sl',
  basis: 'change',
  value: '5',
  ratio: '100',
  exec: 'market',
};

/** Plan the rules and store them as one active group */
async function store(
  rules: PerpTpslRule[],
  stateOf: (spec: ConditionalSpec) => Record<string, unknown> = () => ({}),
) {
  const out = planRulesToSpecs(
    rules,
    {
      market: 'perp',
      side: 'buy',
      anchorPrice: '100',
      tickSize: 0.01,
      source: 'last',
    },
    {
      baseQty: '1',
      baseManualClosed: '0',
      baseLotId: LOT,
      marginMode: 'cross',
    },
  );
  if (!out.ok) throw new Error(out.reason);
  const groupId = uid();
  const tps: string[] = [];
  const stops: string[] = [];
  for (const spec of out.specs) {
    const id = uid();
    if (spec.kind === 'tp') tps.push(id);
    if (spec.kind === 'sl' && !isBreakevenBackstop(spec)) stops.push(id);
    await conn().execute(sql`
      insert into hoko.conditional_orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
         status, group_id, client_order_id, spec, state)
      values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL}, ${spec.kind},
              'active'::hoko.conditional_status, ${groupId},
              ${`c2232-${id.slice(-6)}`}, ${JSON.stringify(spec)}::jsonb,
              ${JSON.stringify(stateOf(spec))}::jsonb)
    `);
  }
  // TP ids in rung order (a long's rungs rise with distance)
  const priceOf = async (id: string) =>
    Number(
      ((await rowById(id)).spec as { trigger?: { price?: string } }).trigger
        ?.price,
    );
  const withPrice = await Promise.all(
    tps.map(async (id) => ({ id, p: await priceOf(id) })),
  );
  const ordered = withPrice.sort((a, b) => a.p - b.p).map((x) => x.id);
  return { groupId, tps: ordered, stop: stops[0] as string };
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await seed();
  const monitorMod = (await import(
    '../apps/engine/src/conditional-orders/monitor'
  )) as MonitorMod;
  const { ConditionalExecutor } = await import(
    '../apps/engine/src/conditional-orders/executor'
  );
  monitor = new monitorMod.ConditionalOrderMonitor(
    {} as never,
    new ConditionalExecutor(),
  ) as unknown as typeof monitor;
  monitor.breakeven.takerFeeRate = async () => 0.0005;
  monitor.breakeven.contractTick = async () => 0.01;
  monitor.breakeven.legCurrentPrice = async () => 1e6;
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;
const ladder: PerpTpslRule = { kind: 'breakeven', side: 'sl', mode: 'ladder' };
const three = [tp('10', '30'), tp('20', '30'), tp('30', '40')];

describe('breakeven ladder: planner → engine', () => {
  t(
    'TP1 → 保本 100.1；TP2 部分成交 → 110 − 2 tick = 109.98；重复扫描不再写',
    async () => {
      monitor.breakeven.legCurrentPrice = async () => 1e6;
      const g = await store([...three, sl, ladder]);
      const [tp1, tp2] = g.tps as [string, string];

      await fill(tp1, '0.3');
      await monitor.applyBreakeven(g.groupId, tp1);
      let s = await rowById(g.stop);
      expect(line(s)).toBeCloseTo(100.1, 9);
      expect(s.state?.ladderRungApplied).toBe(1);

      // Still a sweep candidate after the first move
      const page = await monitor.breakeven.sweepCandidates(undefined, 10_000);
      expect(page.map((r) => r.id)).toContain(g.stop);

      await fill(tp2, '0.1');
      await monitor.applyBreakeven(g.groupId, tp2);
      s = await rowById(g.stop);
      expect(line(s)).toBeCloseTo(109.98, 9);
      expect(s.state?.ladderRungApplied).toBe(2);

      const rev = s.revision;
      await monitor.applyBreakeven(g.groupId, tp2);
      expect((await rowById(g.stop)).revision).toBe(rev);
    },
  );

  t('TP1 与 TP2 同一轮才看到：直接到第 2 档', async () => {
    const g = await store([...three, sl, ladder]);
    const [tp1, tp2] = g.tps as [string, string];
    await fill(tp1, '0.3');
    await fill(tp2, '0.3');
    await monitor.applyBreakeven(g.groupId, tp1);
    const s = await rowById(g.stop);
    expect(line(s)).toBeCloseTo(109.98, 9);
    expect(s.state?.ladderRungApplied).toBe(2);
  });

  t(
    '第 2 档的线已越过现价：守在保本线（rule C），档位不记，之后价格回到安全侧再上移',
    async () => {
      const g = await store([...three, sl, ladder]);
      const [tp1, tp2] = g.tps as [string, string];
      await fill(tp1, '0.3');
      await monitor.applyBreakeven(g.groupId, tp1);
      await fill(tp2, '0.3');
      monitor.breakeven.legCurrentPrice = async () => 105;
      await monitor.applyBreakeven(g.groupId, tp2);
      let s = await rowById(g.stop);
      expect(line(s)).toBeCloseTo(100.1, 9);
      expect(s.state?.ladderRungApplied).toBe(1);
      expect(s.state?.breakevenProvisional).toBe(true);

      monitor.breakeven.legCurrentPrice = async () => 1e6;
      await monitor.applyBreakeven(g.groupId, 'sweep');
      s = await rowById(g.stop);
      expect(line(s)).toBeCloseTo(109.98, 9);
      expect(s.state?.ladderRungApplied).toBe(2);
    },
  );

  t(
    '换组带来的已成交档位（ladderFilledRungs）计入：新组第一档成交即按第 2 档上移',
    async () => {
      // The earlier group's TP1 (110) filled; this group holds the 120 / 130
      // rungs, written by api with the carried facts on every leg
      const g = await store(
        [tp('20', '30'), tp('30', '40'), sl, ladder],
        () => ({ breakevenTpFilled: true, ladderFilledRungs: ['110'] }),
      );
      const [tp2] = g.tps as [string];
      await fill(tp2, '0.3');
      await monitor.applyBreakeven(g.groupId, tp2);
      const s = await rowById(g.stop);
      expect(line(s)).toBeCloseTo(109.98, 9);
      expect(s.state?.ladderRungApplied).toBe(2);
    },
  );

  t('entry 模式：TP2 成交后仍停在保本价', async () => {
    const g = await store([...three, sl, { kind: 'breakeven', side: 'sl' }]);
    const [tp1, tp2] = g.tps as [string, string];
    await fill(tp1, '0.3');
    await monitor.applyBreakeven(g.groupId, tp1);
    await fill(tp2, '0.3');
    await monitor.applyBreakeven(g.groupId, tp2);
    const s = await rowById(g.stop);
    expect(line(s)).toBeCloseTo(100.1, 9);
    expect(s.state?.ladderRungApplied).toBeUndefined();
  });

  t('没有用户止损：兜底腿随档位上移', async () => {
    const g = await store([...three, ladder]);
    const [tp1, tp2] = g.tps as [string, string];
    await fill(tp1, '0.3');
    await fill(tp2, '0.3');
    await monitor.applyBreakeven(g.groupId, tp1);
    const rows = (
      await (
        await import('../apps/engine/src/lib/db')
      ).db.query.conditionalOrders.findMany({
        where: (c, { eq }) => eq(c.groupId, g.groupId),
      })
    ).filter((r) => isBreakevenBackstop(r.spec));
    expect(rows).toHaveLength(1);
    expect(line(rows[0] as Row)).toBeCloseTo(109.98, 9);
  });
});

/**
 * #2244: the chart's preview. api's view carries every rung (`ladderRungs`)
 * and the anchor; `ladderNextTarget` over them, fed the stop's floor and the
 * engine's breakeven, must name the very line engine's ratchet then moves the
 * stop to — before the TP that just filled in this group was on no view at
 * all, so the preview couldn't be drawn.
 */
describe('breakeven ladder: api view → preview = engine move (#2244)', () => {
  const viewOf = async (id: string) => {
    const { listConditionalOrders } = await import(
      '../apps/api/src/lib/conditional-orders'
    );
    const { items } = await listConditionalOrders(USER, { limit: 200 });
    const v = items.find((i) => i.id === id);
    if (!v) throw new Error(`view ${id}`);
    return v;
  };
  const previewOf = async (stop: string) => {
    const { ladderNextTarget } = await import('@hoko/schemas');
    const v = await viewOf(stop);
    return ladderNextTarget({
      rungs: (v.ladderRungs ?? []).map((r) => ({
        price: Number(r.price),
        filled: r.filled,
      })),
      anchor: Number(v.ladderAnchorPrice),
      favorableUp: true,
      tick: 0.01,
      // The engine's line for this fixture: anchor 100 × (1 + 0.05% + 0.05%)
      breakeven: 100.1,
      held: Number(v.breakevenFloorPrice ?? 0),
    });
  };

  t(
    '同组刚成交的档算已成交；预告与 engine 实际上移一致，最后一档后无预告',
    async () => {
      monitor.breakeven.legCurrentPrice = async () => 1e6;
      const g = await store([...three, sl, ladder]);
      const [tp1, tp2, tp3] = g.tps as [string, string, string];

      let v = await viewOf(g.stop);
      expect(v.ladderAnchorPrice).toBe('100');
      expect(v.ladderRungs?.map((r) => [Number(r.price), r.filled])).toEqual(
        expect.arrayContaining([
          [110, false],
          [120, false],
          [130, false],
        ]),
      );
      let next = await previewOf(g.stop);
      expect(next?.rung).toBe(1);
      expect(next?.tpPrice).toBe(110);
      expect(Number(next?.line)).toBeCloseTo(100.1, 9);

      await fill(tp1, '0.3');
      v = await viewOf(g.stop);
      expect(v.ladderRungs?.find((r) => Number(r.price) === 110)?.filled).toBe(
        true,
      );
      await monitor.applyBreakeven(g.groupId, tp1);
      next = await previewOf(g.stop);
      expect(next?.rung).toBe(2);
      expect(next?.tpPrice).toBe(120);
      await fill(tp2, '0.3');
      await monitor.applyBreakeven(g.groupId, tp2);
      expect(line(await rowById(g.stop))).toBeCloseTo(Number(next?.line), 9);

      next = await previewOf(g.stop);
      expect(next?.rung).toBe(3);
      expect(Number(next?.line)).toBeCloseTo(119.98, 9);
      await fill(tp3, '0.4');
      await monitor.applyBreakeven(g.groupId, tp3);
      expect(line(await rowById(g.stop))).toBeCloseTo(119.98, 9);
      expect(await previewOf(g.stop)).toBeUndefined();
    },
  );

  t('换组带来的已成交档位计入；entry 模式的止损不带档位字段', async () => {
    const g = await store([tp('20', '30'), tp('30', '40'), sl, ladder], () => ({
      breakevenTpFilled: true,
      ladderFilledRungs: ['110'],
    }));
    const next = await previewOf(g.stop);
    expect(next?.rung).toBe(2);
    expect(next?.tpPrice).toBe(120);
    expect(Number(next?.line)).toBeCloseTo(109.98, 9);

    const e = await store([...three, sl, { kind: 'breakeven', side: 'sl' }]);
    const ev = await viewOf(e.stop);
    expect(ev.ladderRungs).toBeUndefined();
    expect(ev.ladderAnchorPrice).toBeUndefined();
  });
});
