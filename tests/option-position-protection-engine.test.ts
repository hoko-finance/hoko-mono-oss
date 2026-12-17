/**
 * Option **position-level** protection legs on a real DB (#1492 phase 3;
 * the group skips when the DB is unreachable, red under
 * `REQUIRE_TEST_INFRA=1`).
 *
 * The option protection-set editor (a later phase) writes legs shaped like
 * the perp protection set's: no source order, no plan request, no lot id;
 * one group per submission shared by every leg including the breakeven
 * backstop; `baseQty` = position size frozen at write, `anchorPremium` =
 * position average premium; written `active`. Nothing writes them yet, so
 * the rows here are the option planner's real output plus those fields,
 * and every assertion goes through engine's real code: ratchet, executor
 * sizing, the two reapers, the backstop orphan check, fill re-anchoring.
 *
 * Position: OKX coin-margined call, two lots 0.5 @ 0.04 and 0.5 @ 0.06
 * (average 0.05), both paying 2% of premium to open → breakeven line
 * 0.05 × (1.02 / 0.98) ≈ 0.0520408. Legs: TP 50/50 at +20% / +40%, one 50%
 * stop at −30% with breakeven on, so the planner adds a backstop for the
 * other half.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  type ConditionalSpec,
  isBreakevenBackstop,
  legEffectiveTriggerPrice,
  type TpslRule,
} from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { closeGroupKeySql } from '../apps/api/src/lib/close-group-key';
import { createDb } from '../packages/db/src/client';
import { planOptionLegs } from '../packages/schemas/src/planners/legs-testkit';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'option-position-protection-engine',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '期权仓位级保护腿 engine 侧的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000149230';
const ACC = '00000000-0000-4000-8000-000000149231';
const LOT_A = '00000000-0000-4000-8000-000000149232';
const LOT_B = '00000000-0000-4000-8000-000000149233';
const SYMBOL = 'BTC-USD-261225-100000-C';
const EXPIRY = new Date(Date.UTC(2026, 11, 25, 8));
/** Position average premium (two lots 0.5 @ 0.04 / 0.06) */
const AVG = 0.05;
/** Open fee 2% of premium on both lots, close side estimated the same */
const BREAKEVEN = AVG * (1.02 / 0.98);
/** Current option mark when the ratchet runs: past breakeven, below the cap line */
const MARK_AFTER_TP1 = 0.055;

type Domain = typeof import('../packages/tpsl-domain/src');
type MonitorMod =
  typeof import('../apps/engine/src/conditional-orders/monitor');
type ExecMod = typeof import('../apps/engine/src/conditional-orders/executor');
type SizingMod =
  typeof import('../apps/engine/src/conditional-orders/close-sizing');

let domain: Domain;
let monitorMod: MonitorMod;
let sizing: SizingMod;
type Row = Awaited<ReturnType<typeof rowById>>;
type Tracked = {
  row: Row;
  state: Record<string, unknown>;
  unsubs: never[];
  executing: boolean;
  lastStatePersist: number;
  cycleAttempts: number;
  rearms: number;
  rearmUntil: number;
  entryWaits: number;
};
type Monitor = {
  breakeven: {
    optionBreakevenMarkPrice: () => Promise<number | undefined>;
  };
  tracked: Map<string, Tracked>;
  applyBreakeven(groupId: string, by: string): Promise<void>;
  reapOcoSiblings(row: Row): Promise<void>;
  reapStagedTpSiblings(row: Row): Promise<void>;
  recheckBackstopOrphan(t: {
    row: Row;
    state: Record<string, unknown>;
  }): Promise<void>;
  checkFillRescale(t: Tracked, account: unknown): Promise<void>;
  checkActivation(t: Tracked, account: unknown): Promise<void>;
};
let executor: {
  closeTarget(
    row: Row,
    ratioPct: number,
    base: number,
    attempt: number,
  ): Promise<number>;
  ledgerShrunkBase(row: Row, base: number): Promise<number>;
};

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

let seq = 0;
function uid(): string {
  seq += 1;
  return `00000000-0000-4000-b149-${seq.toString(16).padStart(12, '0')}`;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(sql`
    delete from hoko.position_lot_closes where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.fills where user_id = ${USER}`);
  // Order-level legs reference their source order
  await db.execute(sql`
    update hoko.conditional_orders set source_order_id = null
     where user_id = ${USER}`);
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
      privyDid: 'test:option-position-protection-engine',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, simulated)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test', true)
  `);
  for (const [id, px] of [
    [LOT_A, 0.04],
    [LOT_B, 0.06],
  ] as const) {
    await conn().execute(sql`
      insert into hoko.position_lots
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         side, margin_mode, source, open_qty, remaining_qty, entry_price,
         entry_fee, fee_currency, opened_at)
      values (${id}, ${USER}, ${ACC}, 'okx', 'option', ${SYMBOL},
              'long', 'cross', 'hoko', '0.5', '0.5', ${String(px)},
              ${String(0.5 * px * 0.02)}, 'BTC',
              ${new Date(Date.UTC(2026, 10, 1)).toISOString()}::timestamptz)
    `);
  }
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

async function groupRows(groupId: string) {
  return (
    await (
      await import('../apps/engine/src/lib/db')
    ).db.query.conditionalOrders.findMany({
      where: (t, { eq }) => eq(t.groupId, groupId),
    })
  ).sort((a, b) => a.id.localeCompare(b.id));
}

const line = (r: Row): number =>
  Number(
    legEffectiveTriggerPrice(
      r.spec as ConditionalSpec & { kind: 'sl' },
      r.state,
    ) ?? Number.NaN,
  );

/** One close child of a leg (CHILD_OF_LEG via conditional_order_id) */
async function child(
  legId: string,
  qty: string,
  filled: string,
  status: 'filled' | 'open',
): Promise<string> {
  const id = uid();
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, quantity, filled_quantity, status, origin,
       conditional_order_id)
    values (${id}, ${USER}, ${ACC}, 'okx', 'option', ${SYMBOL},
            ${`hk1492-${id.slice(-6)}`}, 'sell', 'limit', ${qty}, ${filled},
            ${status}::hoko.order_status, 'engine', ${legId})
  `);
  return id;
}

/** A user's own opening order on the contract (filled) */
async function userBuy(qty: string, avg: string): Promise<string> {
  const id = uid();
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, quantity, filled_quantity, avg_fill_price,
       status, origin)
    values (${id}, ${USER}, ${ACC}, 'okx', 'option', ${SYMBOL},
            ${`hk1492u-${id.slice(-6)}`}, 'buy', 'limit', ${qty}, ${qty},
            ${avg}, 'filled'::hoko.order_status, 'user')
  `);
  return id;
}

/**
 * The user sells part of the position in the exchange app: an external fill
 * (no local order) booked on lot A — for options that counts as a manual
 * close in the ledger (@hoko/tpsl-domain ledger-basis.ts)
 */
async function manualCloseInApp(qty: string): Promise<void> {
  const fillId = uid();
  const ts = Date.UTC(2026, 10, 10);
  await conn().execute(sql`
    insert into hoko.fills
      (id, order_id, user_id, exchange_account_id, exchange, market_type,
       symbol, side, exchange_fill_id, price, quantity, fee, fee_currency,
       liquidity, source, ts)
    values (${fillId}, null, ${USER}, ${ACC}, 'okx', 'option', ${SYMBOL},
            'sell', ${`f1492-${fillId.slice(-6)}`}, '0.05', ${qty}, '0', 'BTC',
            'taker', 'external', ${new Date(ts).toISOString()}::timestamptz)
  `);
  await conn().execute(sql`
    insert into hoko.position_lot_closes
      (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
       side, close_fill_id, close_order_id, qty, close_price, fee,
       pnl_basis, closed_at, close_group_key)
    values (${LOT_A}, ${USER}, ${ACC}, 'okx', 'option', ${SYMBOL}, 'long',
            ${fillId}, null, ${qty}, '0.05', '0', 'unknown',
            ${new Date(ts).toISOString()}::timestamptz,
            ${closeGroupKeySql({
              closeOrderId: null,
              exchangeAccountId: ACC,
              settlementId: null,
              closeFillId: fillId,
              symbol: SYMBOL,
              side: 'long',
              closedAtMs: ts,
            })})
  `);
  await conn().execute(sql`
    update hoko.position_lots
       set remaining_qty = remaining_qty - ${qty}::numeric where id = ${LOT_A}`);
}

const rule = (over: Partial<TpslRule>): TpslRule => ({
  triggerType: 'market_trigger',
  execution: 'market',
  ...over,
});

/**
 * The option planner's real legs for the position, decorated with the
 * position-level fields the protection-set writer adds (see file header).
 */
function plannedPositionSpecs(): ConditionalSpec[] {
  const { specs, skipped } = planOptionLegs({
    rules: {
      takeProfit: rule({
        execution: 'staged',
        stages: [
          { value: '20', ratio: '50' },
          { value: '40', ratio: '50' },
        ],
      }),
      stopLoss: rule({
        execution: 'staged',
        stages: [{ value: '30', ratio: '50' }],
      }),
      breakevenAfterTp: true,
    },
    deferred: [{ leg: 'takeProfit' }, { leg: 'stopLoss' }],
    anchorPremium: String(AVG),
    optionType: 'call',
    refPrices: {},
  });
  expect(skipped).toEqual([]);
  expect(specs.filter((s) => isBreakevenBackstop(s))).toHaveLength(1);
  return specs.map((s) =>
    s.kind === 'tp' || s.kind === 'sl'
      ? { ...s, baseQty: '1', baseManualClosed: '0' }
      : s,
  );
}

/** Store specs as one live option group; `source` = an order-level group */
async function storeGroup(
  specs: ConditionalSpec[],
  opts: { source?: string; status?: 'active' | 'pending' } = {},
) {
  const groupId = opts.source ?? uid();
  const ids: string[] = [];
  for (const spec of specs) {
    const id = uid();
    ids.push(id);
    await conn().execute(sql`
      insert into hoko.conditional_orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
         status, group_id, source_order_id, client_order_id, spec, expires_at)
      values (${id}, ${USER}, ${ACC}, 'okx', 'option', ${SYMBOL}, ${spec.kind},
              ${opts.status ?? 'active'}::hoko.conditional_status, ${groupId},
              ${opts.source ?? null}, ${`c1492-${id.slice(-6)}`},
              ${JSON.stringify(spec)}::jsonb,
              ${EXPIRY.toISOString()}::timestamptz)
    `);
  }
  return { groupId, ids };
}

/** The position group, with its legs picked out by role */
async function positionGroup() {
  const { groupId } = await storeGroup(plannedPositionSpecs());
  const rows = await groupRows(groupId);
  const stage = (r: Row) => (r.spec as { stageIndex?: number }).stageIndex;
  const pick = (f: (r: Row) => boolean) => {
    const found = rows.filter(f);
    expect(found).toHaveLength(1);
    return found[0] as Row;
  };
  return {
    groupId,
    tp1: pick((r) => r.kind === 'tp' && stage(r) === 0),
    tp2: pick((r) => r.kind === 'tp' && stage(r) === 1),
    sl: pick((r) => r.kind === 'sl' && !isBreakevenBackstop(r.spec)),
    backstop: pick((r) => isBreakevenBackstop(r.spec)),
  };
}

/** An order-level group on the same contract: TP 100% + SL 100% */
async function orderGroup() {
  const orderId = await userBuy('0.3', '0.07');
  const { specs } = planOptionLegs({
    rules: {
      takeProfit: rule({ value: '50' }),
      stopLoss: rule({ value: '30' }),
      breakevenAfterTp: false,
    },
    deferred: [{ leg: 'takeProfit' }, { leg: 'stopLoss' }],
    anchorPremium: '0.07',
    optionType: 'call',
    refPrices: {},
  });
  await storeGroup(specs, { source: orderId });
  return { orderId, rows: await groupRows(orderId) };
}

/** Same selection as engine's breakevenSweep, restricted to one group */
async function sweepGroup(groupId: string): Promise<string[]> {
  const pendingSl = [
    ...(await conn().execute(sql`
      select group_id as "groupId", state from hoko.conditional_orders
       where group_id = ${groupId} and kind = 'sl'
         and status in ('pending','active')
         and spec->>'breakevenAfterTp' = 'true'
         and coalesce(state->>'breakevenApplied', 'false') <> 'true'`)),
  ] as unknown as { groupId: string; state: null }[];
  // The sweep only looks at TPs of groups that still have a candidate stop
  if (pendingSl.length === 0) return [];
  const tpRows = [
    ...(await conn().execute(sql`
      select id, group_id as "groupId" from hoko.conditional_orders
       where group_id = ${groupId} and kind = 'tp'`)),
  ] as unknown as { id: string; groupId: string }[];
  const closedByTp = await domain.closedSoFarForLegs(
    conn(),
    tpRows.map((r) => r.id),
  );
  const due = monitorMod.breakevenDueGroups({ pendingSl, tpRows, closedByTp });
  for (const d of due) await monitor().applyBreakeven(d.groupId, d.by);
  return due.map((d) => d.by);
}

async function cancelLive(): Promise<void> {
  await conn().execute(sql`
    update hoko.conditional_orders set status = 'canceled'
     where user_id = ${USER} and status in ('pending','active')`);
}

/**
 * A fresh monitor per use: the reapers' and orphan check's per-group /
 * per-leg throttles would otherwise make a second call in one test a no-op
 */
function monitor(): Monitor {
  const m = new monitorMod.ConditionalOrderMonitor(
    {} as never,
    executor as never,
  ) as unknown as Monitor;
  m.breakeven.optionBreakevenMarkPrice = async () => MARK_AFTER_TP1;
  return m;
}

const tracked = (row: Row): Tracked => ({
  row,
  state: { ...(row.state ?? {}) },
  unsubs: [],
  executing: false,
  lastStatePersist: 0,
  cycleAttempts: 0,
  rearms: 0,
  rearmUntil: 0,
  entryWaits: 0,
});

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await seed();
  domain = await import('../packages/tpsl-domain/src');
  sizing = await import('../apps/engine/src/conditional-orders/close-sizing');
  monitorMod = (await import(
    '../apps/engine/src/conditional-orders/monitor'
  )) as MonitorMod;
  const { ConditionalExecutor } = (await import(
    '../apps/engine/src/conditional-orders/executor'
  )) as ExecMod;
  executor = new ConditionalExecutor() as unknown as typeof executor;
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('option position group: TP1 fill ratchets stops to the position breakeven', () => {
  t(
    'TP1 fills 0.5 → group not spent; SL and backstop ratchet to avg premium × real round-trip fee',
    async () => {
      const g = await positionGroup();
      // Before TP1: nothing to ratchet, the backstop has no line
      expect(await sweepGroup(g.groupId)).toEqual([]);
      expect(Number.isNaN(line(await rowById(g.backstop.id)))).toBe(true);

      await child(g.tp1.id, '0.5', '0.5', 'filled');
      await conn().execute(sql`
      update hoko.conditional_orders set status = 'done' where id = ${g.tp1.id}`);
      // Not spent: closed 0.5 of base 1 → the staged reaper keeps everything
      await monitor().reapStagedTpSiblings(await rowById(g.tp1.id));
      for (const id of [g.tp2.id, g.sl.id, g.backstop.id]) {
        expect((await rowById(id)).status).toBe('active');
      }

      // settle's immediate ratchet (by = the TP leg) …
      await monitor().applyBreakeven(g.groupId, g.tp1.id);
      const sl = await rowById(g.sl.id);
      const backstop = await rowById(g.backstop.id);
      // … anchored on the position average premium, with the lots' real open
      // fee (2%) rather than the exchange's premium cap (OKX 7% would put the
      // line at 0.0575, above the 0.055 mark, and clamp it to the bare entry)
      expect(line(sl)).toBeCloseTo(BREAKEVEN, 9);
      expect(line(backstop)).toBeCloseTo(BREAKEVEN, 9);
      expect(sl.state?.breakevenApplied).toBe(true);
      expect(sl.state?.breakevenProvisional).toBeUndefined();
      // Settled: the catch-up sweep has nothing left for this group
      expect(await sweepGroup(g.groupId)).toEqual([]);
      await cancelLive();
    },
  );

  t(
    'a GTC TP1 that fills later is caught by the sweep (by = that TP leg)',
    async () => {
      const g = await positionGroup();
      await child(g.tp1.id, '0.5', '0.2', 'open');
      expect(await sweepGroup(g.groupId)).toEqual([g.tp1.id]);
      expect(line(await rowById(g.backstop.id))).toBeCloseTo(BREAKEVEN, 9);
      await cancelLive();
    },
  );
});

describe('option position group: stop hit reaps what is left', () => {
  t(
    'backstop closes "base − group closed" and, complete, reaps TP2 and the user stop',
    async () => {
      const g = await positionGroup();
      await child(g.tp1.id, '0.5', '0.5', 'filled');
      await monitor().applyBreakeven(g.groupId, g.tp1.id);
      const backstop = await rowById(g.backstop.id);
      // Whole leg: base 1 × 100% − group closed 0.5 (a resting TP2 is not
      // deducted)
      await child(g.tp2.id, '0.5', '0', 'open');
      expect(await executor.closeTarget(backstop, 100, 1, 0)).toBeCloseTo(
        0.5,
        9,
      );
      // It sells the remaining 0.5 in full → settle reaps the group
      await child(backstop.id, '0.5', '0.5', 'filled');
      expect(
        monitorMod.shouldReapOcoSiblings(backstop, {
          ok: true,
          placed: true,
          localOrderId: 'x',
          closeComplete: true,
        } as never),
      ).toBe(true);
      await monitor().reapOcoSiblings(backstop);
      for (const id of [g.tp2.id, g.sl.id]) {
        const r = await rowById(id);
        expect(r.status).toBe('canceled');
        expect(r.error).toBe('oco_sibling_done');
      }
      // The executing leg itself is left to settle
      expect((await rowById(backstop.id)).status).toBe('active');
      await cancelLive();
    },
  );

  t(
    'the 50% user stop closing out the group reaps TP2 and the backstop (staged reaper, by whole-group fills)',
    async () => {
      const g = await positionGroup();
      await child(g.tp1.id, '0.5', '0.5', 'filled');
      await monitor().applyBreakeven(g.groupId, g.tp1.id);
      const sl = await rowById(g.sl.id);
      // Its own slice: base 1 × 50%, within the group's remaining 0.5
      expect(await executor.closeTarget(sl, 50, 1, 0)).toBeCloseTo(0.5, 9);
      await child(sl.id, '0.5', '0.5', 'filled');
      expect(
        monitorMod.shouldCheckStagedTpSpent(sl, {
          ok: true,
          placed: true,
          localOrderId: 'x',
          closeComplete: true,
        } as never),
      ).toBe(true);
      await monitor().reapStagedTpSiblings(sl);
      for (const id of [g.tp2.id, g.backstop.id]) {
        const r = await rowById(id);
        expect(r.status).toBe('canceled');
        expect(r.error).toBe('oco_sibling_done');
      }
      await cancelLive();
    },
  );
});

describe('option position group: frozen base', () => {
  t(
    'a manual partial close in the exchange app does not shrink the base: tiers keep slicing the frozen size, the live position caps them',
    async () => {
      const g = await positionGroup();
      await manualCloseInApp('0.3');
      // The ledger now reports a manual close on this contract …
      const manual = await domain.manualClosedByBasis(conn(), {
        exchangeAccountId: ACC,
        symbol: SYMBOL,
        marketType: 'option',
        by: 'lot',
        ids: [LOT_A],
      });
      expect(manual.get(LOT_A)).toBeCloseTo(0.3, 9);
      // … but a position leg has no lot / order to tie it to (decision (c),
      // same as perps): base stays the frozen 1, on both readers of it
      const tp2 = await rowById(g.tp2.id);
      expect(domain.ledgerBasisOf(tp2)).toBeUndefined();
      expect(await executor.ledgerShrunkBase(tp2, 1)).toBe(1);
      const base = await sizing.loadCloseBase(tp2, {
        requireTerminalSource: true,
        shrink: (r, b) => executor.ledgerShrunkBase(r as Row, b),
      });
      expect(base).toEqual({ ok: true, base: 1 });
      // TP2's target is 50% of the frozen 1; the live 0.7 caps the order
      const target = await executor.closeTarget(tp2, 50, 1, 0);
      expect(target).toBeCloseTo(0.5, 9);
      const { alignCloseQty } = await import(
        '../apps/engine/src/conditional-orders/executor'
      );
      expect(
        alignCloseQty({ target, closable: 0.2, step: 0.1, minBase: 0.1 }),
      ).toBeCloseTo(0.2, 9);
      await cancelLive();
    },
  );
});

describe('option position group: no source order, no re-anchoring', () => {
  t(
    'a fill of an unrelated opening order on the same contract never moves a position leg',
    async () => {
      const g = await positionGroup();
      await userBuy('0.2', '0.08');
      const m = monitor();
      for (const leg of [g.tp1, g.sl]) {
        const before = await rowById(leg.id);
        const tr = tracked(before);
        await m.checkFillRescale(tr, {});
        const after = await rowById(leg.id);
        expect(after.revision).toBe(before.revision);
        expect(after.spec).toEqual(before.spec);
        expect(tr.state.lastRescaledAvgPrice).toBeUndefined();
      }
      await cancelLive();
    },
  );

  t(
    'a *pending* position leg is a data error and is canceled no_source_order (they must be written active)',
    async () => {
      const [spec] = plannedPositionSpecs();
      const { ids } = await storeGroup([spec as ConditionalSpec], {
        status: 'pending',
      });
      const row = await rowById(ids[0] as string);
      await monitor().checkActivation(tracked(row), {});
      const after = await rowById(row.id);
      expect(after.status).toBe('canceled');
      expect(after.error).toBe('no_source_order');
    },
  );
});

describe('option position group: orphaned backstop', () => {
  t(
    'kept while a TP is live; reaped once every TP is gone unfilled',
    async () => {
      const g = await positionGroup();
      await monitor().recheckBackstopOrphan({ row: g.backstop, state: {} });
      expect((await rowById(g.backstop.id)).status).toBe('active');
      await conn().execute(sql`
      update hoko.conditional_orders set status = 'canceled'
       where group_id = ${g.groupId} and kind = 'tp'`);
      await monitor().recheckBackstopOrphan({ row: g.backstop, state: {} });
      const after = await rowById(g.backstop.id);
      expect(after.status).toBe('canceled');
      expect(after.error).toBe('backstop_orphaned');
      await cancelLive();
    },
  );
});

describe('option position group beside an order-level group on the same contract', () => {
  t('neither group reaps, ratchets or counts the other', async () => {
    const pos = await positionGroup();
    const ord = await orderGroup();
    const ordTp = ord.rows.find((r) => r.kind === 'tp') as Row;
    const ordSl = ord.rows.find((r) => r.kind === 'sl') as Row;

    // Order-level SL closes its whole 0.3 → reaps its own TP only
    await child(ordSl.id, '0.3', '0.3', 'filled');
    await monitor().reapOcoSiblings(ordSl);
    expect((await rowById(ordTp.id)).status).toBe('canceled');
    for (const leg of [pos.tp1, pos.tp2, pos.sl, pos.backstop]) {
      expect((await rowById(leg.id)).status).toBe('active');
    }
    // … and its 0.3 is not "group closed" for the position legs
    const backstop = await rowById(pos.backstop.id);
    expect(await executor.closeTarget(backstop, 100, 1, 0)).toBeCloseTo(1, 9);
    expect(await sweepGroup(pos.groupId)).toEqual([]);

    // Position backstop closes everything → reaps its own group only
    await child(pos.tp1.id, '0.5', '0.5', 'filled');
    await child(backstop.id, '0.5', '0.5', 'filled');
    await monitor().reapOcoSiblings(backstop);
    for (const leg of [pos.tp2, pos.sl]) {
      expect((await rowById(leg.id)).status).toBe('canceled');
    }
    // The order group's executing SL is untouched by the position reap
    expect((await rowById(ordSl.id)).status).toBe('active');
    await cancelLive();
  });
});
