/**
 * Breakeven backstop (#1488) end to end on a real DB (the group skips when
 * the DB is unreachable; red under `REQUIRE_TEST_INFRA=1`): rows written by
 * the real planners / api protection-set writer, read by engine's real
 * ratchet, executor sizing and orphan reaper.
 *
 * Position: long 1 BTC @ 100, one lot with a 0.05% open fee, taker pinned at
 * 0.05% → breakeven line 100.1.
 *
 * What it pins:
 * 1. Before TP1 the backstop has no line; after TP1 the ratchet arms it at
 *    the same breakeven line as the user's stop (no new trigger path).
 * 2. Its close target is "group base − group closed": a resting unfilled TP
 *    isn't deducted, the user's own stop closing its slice is, and it never
 *    exceeds the base.
 * 3. A user stop above breakeven stays at its price; the backstop sits at
 *    breakeven.
 * 4. Protection-set edits: an armed backstop moves into the new group with its
 *    floor; a new one after TP1 carries the regroup marker and is armed by
 *    the sweep; breakeven off or stops at 100% cancel it; emptied groups lose
 *    theirs; a dormant one that can never arm is reaped by engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  type ConditionalSpec,
  isBreakevenBackstop,
  legEffectiveTriggerPrice,
  type TpslRule,
} from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { planPerpLegs } from '../packages/schemas/src/planners/legs-testkit';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'breakeven-backstop-contract',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '保本兜底 api↔engine 契约的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000b14880';
const ACC = '00000000-0000-4000-8000-000000b14881';
const LOT = '00000000-0000-4000-8000-000000b14882';
const SYMBOL = 'BTC-USDT-PERP';
/** avg × (1 + open 0.05% + taker 0.05%) */
const BREAKEVEN = 100.1;

type Plan = typeof import('../apps/api/src/lib/perp-protection-set-plan');
type SetMod = typeof import('../apps/api/src/lib/perp-protection-set');
type BackstopMod = typeof import('../apps/api/src/lib/perp-backstop');
type WriteMod = typeof import('../apps/api/src/lib/protection-set-write');
type Domain = typeof import('../packages/tpsl-domain/src');
type MonitorMod =
  typeof import('../apps/engine/src/conditional-orders/monitor');
type ExecMod = typeof import('../apps/engine/src/conditional-orders/executor');
type CondMod = typeof import('../apps/api/src/lib/conditional-orders');
type ActivityMod = typeof import('../apps/api/src/lib/perp-activity');
type WebSetMod = typeof import('../apps/web/src/lib/perp-protection-set');

let plan: Plan;
let setMod: SetMod;
let backstopMod: BackstopMod;
let writeMod: WriteMod;
let domain: Domain;
let monitorMod: MonitorMod;
let conditionalMod: CondMod;
let activityMod: ActivityMod;
let webSet: WebSetMod;
type Row = Awaited<ReturnType<typeof rowById>>;
let monitor: {
  breakeven: {
    takerFeeRate: () => Promise<number | undefined>;
    contractTick: () => Promise<number | undefined>;
    /** The leg's trigger-source price (rule C, #1586) */
    legCurrentPrice: () => Promise<number | undefined>;
    sweepCandidates(
      after: string | undefined,
      limit: number,
    ): Promise<{ id: string; groupId: string | null }[]>;
  };
  applyBreakeven(groupId: string, by: string): Promise<void>;
  recheckBackstopOrphan(t: {
    row: Row;
    state: Record<string, unknown>;
  }): Promise<void>;
};
let executor: {
  closeTarget(
    row: Row,
    ratioPct: number,
    base: number,
    attempt: number,
  ): Promise<number>;
};

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

let seq = 0;
function uid(): string {
  seq += 1;
  return `00000000-0000-4000-b148-${seq.toString(16).padStart(12, '0')}`;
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
      privyDid: 'test:breakeven-backstop-contract',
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

async function groupRows(groupId: string) {
  return (
    await (
      await import('../apps/engine/src/lib/db')
    ).db.query.conditionalOrders.findMany({
      where: (t, { eq }) => eq(t.groupId, groupId),
    })
  ).sort((a, b) => a.id.localeCompare(b.id));
}

const backstopOf = (rows: Row[]) => {
  const found = rows.filter((r) => isBreakevenBackstop(r.spec));
  expect(found).toHaveLength(1);
  return found[0] as Row;
};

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
    values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL},
            ${`hk1488-${id.slice(-6)}`}, 'sell', 'limit', ${qty}, ${filled},
            ${status}::hoko.order_status, 'engine', ${legId})
  `);
  return id;
}

/** A TP leg that executed: its child filled and the leg is done */
async function fillAndFinish(legId: string, qty: string): Promise<void> {
  await child(legId, qty, qty, 'filled');
  await conn().execute(sql`
    update hoko.conditional_orders set status = 'done' where id = ${legId}`);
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
  for (const d of due) await monitor.applyBreakeven(d.groupId, d.by);
  return due.map((d) => d.by);
}

/**
 * The protection editor's breakeven default for this position, the way the
 * web derives it: the panel position's platform lists (api's real listing)
 * and the conditional-order views of its platform legs
 */
async function editorBreakevenDefault(): Promise<boolean> {
  return (await editorFacts()).breakeven;
}

/**
 * What the editor seeds for this position, the way the web derives it from
 * the api's answers: the panel lists (real listing) and the views'
 * `backstopRetired` / `breakevenTpFilled` (set as hydrateConditionalViews
 * sets them, through the same api helpers)
 */
async function editorFacts(): Promise<{
  breakeven: boolean;
  tpFilled: boolean;
}> {
  const listed = await activityMod.platformTpslLegsByPosition(USER, [ACC]);
  const key = `${ACC}:${SYMBOL}:long:cross`;
  const platformTpsl = listed.protecting.get(key) ?? [];
  const platformBackstops = listed.backstops.get(key) ?? [];
  const rows = await (
    await import('../apps/engine/src/lib/db')
  ).db.query.conditionalOrders.findMany({
    where: (c, { and, eq, inArray }) =>
      and(eq(c.userId, USER), inArray(c.status, ['pending', 'active'])),
  });
  const filled = await backstopMod.tpFilledRows(
    USER,
    rows.map((r) => r.id),
  );
  const platformSide: {
    id: string;
    breakevenAfterTp: boolean | undefined;
    backstopRetired?: true;
    breakevenTpFilled?: true;
  }[] = [];
  for (const r of rows) {
    const spec = r.spec as { breakevenAfterTp?: boolean };
    platformSide.push({
      id: r.id,
      breakevenAfterTp: spec.breakevenAfterTp,
      ...(isBreakevenBackstop(r.spec) && !(await backstopMod.backstopUseful(r))
        ? { backstopRetired: true as const }
        : {}),
      ...(filled.has(r.id) ? { breakevenTpFilled: true as const } : {}),
    });
  }
  const p = { platformTpsl, platformBackstops } as Parameters<
    WebSetMod['breakevenOnOf']
  >[0];
  const views = { platformSide } as unknown as Parameters<
    WebSetMod['breakevenOnOf']
  >[1];
  return {
    breakeven: webSet.breakevenOnOf(p, views),
    tpFilled: webSet.tpFilledOf(p, views),
  };
}

/**
 * The breakeven the editor submits for these legs: the user's tick, masked
 * when the set can't carry it (web `breakevenCarried`, which
 * `protectionRequest` applies)
 */
async function sentBreakeven(
  tick: boolean,
  legs: { side: 'tp' | 'sl'; trigger: string; qty: string }[],
  posQty: number,
  tpFilled = false,
): Promise<boolean> {
  const { newRule } = await import('../apps/web/src/lib/position-tpsl-rules');
  return webSet.breakevenCarried(
    tick,
    legs.map((l) =>
      newRule(l.side, 'fixed', { trigger: l.trigger, qty: l.qty }),
    ),
    { entry: 100, lev: 10, qty: posQty, long: true },
    { qtyDp: 4, lotSize: 0.0001 },
    tpFilled,
  );
}

async function cancelLive(): Promise<void> {
  await conn().execute(sql`
    update hoko.conditional_orders set status = 'canceled'
     where user_id = ${USER} and status in ('pending','active')`);
}

const rule = (over: Partial<TpslRule>): TpslRule => ({
  triggerType: 'market_trigger',
  execution: 'market',
  ...over,
});

/** Planner specs stored as one active group (order/lot-attached shape) */
async function storePlanned(specs: ConditionalSpec[]) {
  const groupId = uid();
  const ids: string[] = [];
  for (const spec of specs) {
    const id = uid();
    ids.push(id);
    await conn().execute(sql`
      insert into hoko.conditional_orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
         status, group_id, client_order_id, spec)
      values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL}, ${spec.kind},
              'active'::hoko.conditional_status, ${groupId},
              ${`c1488-${id.slice(-6)}`}, ${JSON.stringify(spec)}::jsonb)
    `);
  }
  return { groupId, ids };
}

type Origin = {
  type: 'existing';
  carrier: 'platform';
  conditionalId: string;
  seen: { revision: number };
};
const SCOPE = {
  userId: USER,
  accountId: ACC,
  symbol: SYMBOL,
  side: 'long' as const,
  marginMode: 'cross' as const,
};

/**
 * One protection-set submit (target platform) through api's real
 * writePlatformLegs, then what runProtectionPlan does after it: cancel the
 * removals, and the post-run orphan cleanup
 */
async function submit(
  key: string,
  args: {
    keep: {
      ref: string;
      id: string;
      side: 'tp' | 'sl';
      trigger: string;
      qty: string;
    }[];
    place: { ref: string; side: 'tp' | 'sl'; trigger: string; qty: string }[];
    remove?: { ref: string; id: string; side: 'tp' | 'sl' }[];
    posQty: number;
    breakeven: boolean;
    /** Breakeven ladder (#2232) */
    ladder?: boolean;
    /** Position average price (default 100, the seeded lot) */
    avgPrice?: number;
  },
): Promise<{ groupId: string; ids: Map<string, string> }> {
  const groupId = domain.positionProtectionGroupId({
    accountId: ACC,
    symbol: SYMBOL,
    positionSide: 'long',
    marginMode: 'cross',
    idempotencyKey: key,
  });
  const pos = {
    side: 'long' as const,
    avgPrice: args.avgPrice ?? 100,
    qty: args.posQty,
    marginMode: 'cross' as const,
    tickSize: 0.01,
  };
  const leg = (
    l: { ref: string; side: 'tp' | 'sl'; trigger: string; qty: string },
    origin: { type: 'new' } | Origin,
  ) => ({
    ref: l.ref,
    side: l.side,
    kind: 'fixed' as const,
    trigger: l.trigger,
    qty: l.qty,
    exec: { type: 'market' as const },
    src: 'mark' as const,
    origin,
  });
  const origin = async (id: string): Promise<Origin> => ({
    type: 'existing',
    carrier: 'platform',
    conditionalId: id,
    seen: { revision: (await rowById(id)).revision },
  });
  const regroups: {
    op: 'regroup';
    leg: ReturnType<typeof leg>;
    origin: Origin;
    changed: boolean;
  }[] = [];
  for (const k of args.keep) {
    const o = await origin(k.id);
    regroups.push({
      op: 'regroup' as const,
      leg: leg(k, o),
      origin: o,
      changed: false,
    });
  }
  const places = args.place.map((p) => leg(p, { type: 'new' }));
  const legs = [...regroups.map((g) => g.leg), ...places];
  const layout = plan.groupLayout(legs, pos);
  const builtSpecs = new Map<string, ConditionalSpec>();
  for (const p of places) {
    const lay = layout.get(p.ref);
    if (!lay) throw new Error('layout');
    const built = plan.newLegSpec({
      leg: p,
      pos,
      ratioPct: lay.ratioPct,
      stageIndex: lay.stageIndex,
      breakeven: args.breakeven,
      ladder: args.ladder,
    });
    if (!built.ok) throw new Error(built.error);
    builtSpecs.set(p.ref, built.spec);
  }
  const remove: { ref: string; side: 'tp' | 'sl'; origin: Origin }[] = [];
  for (const r of args.remove ?? []) {
    remove.push({ ref: r.ref, side: r.side, origin: await origin(r.id) });
  }
  const out = await setMod.writePlatformLegs({
    userId: USER,
    req: {
      exchange: 'okx',
      accountId: ACC,
      symbol: SYMBOL,
      legs,
      remove,
      breakeven: args.breakeven,
      ...(args.ladder ? { breakevenMode: 'ladder' as const } : {}),
      idempotencyKey: key,
    },
    accountId: ACC,
    groupId,
    pos,
    layout,
    builtSpecs,
    renew: async () => true,
    priorIds: [
      ...args.keep.map((k) => k.id),
      ...(args.remove ?? []).map((r) => r.id),
    ],
    scope: SCOPE,
    places,
    replacements: [],
    regroups,
  });
  const ids = new Map<string, string>();
  for (const [ref, r] of out) {
    if (!r.ok) throw new Error(`write ${ref}: ${r.error}`);
    if (r.id) ids.set(ref, r.id);
  }
  for (const r of args.remove ?? []) {
    await conn().execute(sql`
      update hoko.conditional_orders set status = 'canceled'
       where id = ${r.id}`);
  }
  await backstopMod.cancelOrphanedBackstops(SCOPE);
  return { groupId, ids };
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await seed();
  plan = await import('../apps/api/src/lib/perp-protection-set-plan');
  setMod = await import('../apps/api/src/lib/perp-protection-set');
  backstopMod = await import('../apps/api/src/lib/perp-backstop');
  writeMod = await import('../apps/api/src/lib/protection-set-write');
  domain = await import('../packages/tpsl-domain/src');
  conditionalMod = await import('../apps/api/src/lib/conditional-orders');
  activityMod = await import('../apps/api/src/lib/perp-activity');
  webSet = await import('../apps/web/src/lib/perp-protection-set');
  monitorMod = (await import(
    '../apps/engine/src/conditional-orders/monitor'
  )) as MonitorMod;
  const { ConditionalExecutor } = (await import(
    '../apps/engine/src/conditional-orders/executor'
  )) as ExecMod;
  const ex = new ConditionalExecutor();
  executor = ex as unknown as typeof executor;
  monitor = new monitorMod.ConditionalOrderMonitor(
    {} as never,
    ex,
  ) as unknown as typeof monitor;
  monitor.breakeven.takerFeeRate = async () => 0.0005;
  // The contract tick (#1542) comes from a public REST read; pin it so the
  // ratchet never leaves the process
  monitor.breakeven.contractTick = async () => 0.01;
  // In-memory market data the test monitor has none of: a price well above
  // every line, so rule C (#1586) never holds unless a case sets one
  monitor.breakeven.legCurrentPrice = async () => 1e6;
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('breakeven backstop: planner → engine', () => {
  t(
    '多 1、止盈 50/50、止损 25%：首档前兜底无线；首档后与用户止损同价保本；平量 = 组基数 − 组已平，挂着的止盈不抵扣、不超基数',
    async () => {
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
            stages: [{ value: '5', ratio: '25' }],
          }),
          breakevenAfterTp: true,
        },
        side: 'buy',
        anchorPrice: '100',
        tickSize: 0.01,
        baseQty: '1',
        baseManualClosed: '0',
        baseLotId: LOT,
        marginMode: 'cross',
        triggerSource: 'mark',
      });
      const { groupId } = await storePlanned(specs);
      const rows = await groupRows(groupId);
      const b = backstopOf(rows);
      const tp = rows.filter((r) => r.kind === 'tp');
      const tp1 = tp.find(
        (r) => (r.spec as { stageIndex?: number }).stageIndex === 0,
      ) as Row;
      const tp2 = tp.find(
        (r) => (r.spec as { stageIndex?: number }).stageIndex === 1,
      ) as Row;
      const userSl = rows.find(
        (r) => r.kind === 'sl' && !isBreakevenBackstop(r.spec),
      ) as Row;

      // Before TP1: no fills → the sweep has nothing to do, no line
      expect(await sweepGroup(groupId)).toEqual([]);
      expect(Number.isNaN(line(await rowById(b.id)))).toBe(true);

      // TP1 fills 0.5; TP2 rests unfilled at 0.5
      await child(tp1.id, '0.5', '0.5', 'filled');
      await child(tp2.id, '0.5', '0', 'open');
      expect(await sweepGroup(groupId)).toEqual([tp1.id]);
      const armed = await rowById(b.id);
      expect(line(armed)).toBeCloseTo(BREAKEVEN, 6);
      // Same ratchet, same price as the user's stop
      expect(line(await rowById(userSl.id))).toBeCloseTo(BREAKEVEN, 6);

      // Whole remaining 0.5: the resting TP2 is not deducted
      expect(await executor.closeTarget(armed, 100, 1, 0)).toBeCloseTo(0.5, 9);
      // The user's 25% stop closes its slice first → the backstop takes the rest
      await child(userSl.id, '0.25', '0.25', 'filled');
      expect(await executor.closeTarget(armed, 100, 1, 0)).toBeCloseTo(0.25, 9);
      // TP2 fills what's left → nothing for the backstop, never negative
      // closes, never above the base
      await conn().execute(sql`
        update hoko.orders set filled_quantity = '0.25', status = 'filled'
         where conditional_order_id = ${tp2.id}`);
      expect(await executor.closeTarget(armed, 100, 1, 0)).toBeLessThanOrEqual(
        1e-12,
      );
      await cancelLive();
    },
  );

  t(
    '首档止盈全撤、从未成交：休眠兜底永远等不到保本 → engine 收掉；有成交就留着',
    async () => {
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
            stages: [{ value: '5', ratio: '25' }],
          }),
          breakevenAfterTp: true,
        },
        side: 'buy',
        anchorPrice: '100',
        tickSize: 0.01,
        baseQty: '1',
        baseLotId: LOT,
        marginMode: 'cross',
      });
      const { groupId } = await storePlanned(specs);
      const b = backstopOf(await groupRows(groupId));
      // TPs still live → kept
      await monitor.recheckBackstopOrphan({ row: b, state: {} });
      expect((await rowById(b.id)).status).toBe('active');
      // TPs gone, nothing filled → reaped
      await conn().execute(sql`
        update hoko.conditional_orders set status = 'canceled'
         where group_id = ${groupId} and kind = 'tp'`);
      // Fresh monitor: the per-leg throttle of the check above would skip it
      const fresh = new monitorMod.ConditionalOrderMonitor(
        {} as never,
        executor as never,
      ) as unknown as typeof monitor;
      await fresh.recheckBackstopOrphan({ row: b, state: {} });
      const after = await rowById(b.id);
      expect(after.status).toBe('canceled');
      expect(after.error).toBe('backstop_orphaned');
      await cancelLive();
    },
  );
});

describe('breakeven catch-up sweep: candidates are paged by id (#1552)', () => {
  t(
    'a page is the candidates after the cursor, in id order, at most `limit`',
    async () => {
      // Ids above anything gen_random_uuid hands out in practice, so the page
      // after FLOOR holds only these rows whatever else the dev DB has
      const FLOOR = 'ffffffff-ffff-4fff-bfff-ff0000000000';
      const ids = [3, 1, 2].map(
        (n) => `ffffffff-ffff-4fff-bfff-ff000000000${n}`,
      );
      const groupId = uid();
      for (const id of ids) {
        await conn().execute(sql`
        insert into hoko.conditional_orders
          (id, user_id, exchange_account_id, exchange, market_type, symbol,
           kind, status, group_id, client_order_id, spec)
        values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL}, 'sl',
                'active'::hoko.conditional_status, ${groupId},
                ${`c1552-${id.slice(-4)}`},
                ${JSON.stringify({
                  kind: 'sl',
                  trigger: {
                    source: 'mark',
                    direction: 'fallsTo',
                    price: '95',
                    refPrice: '100',
                  },
                  execution: { type: 'market' },
                  ratioPct: '50',
                  anchorPremium: '100',
                  positionSide: 'long',
                  marginMode: 'cross',
                  breakevenAfterTp: true,
                })}::jsonb)
      `);
      }
      try {
        const first = await monitor.breakeven.sweepCandidates(FLOOR, 2);
        expect(first.map((r) => r.id)).toEqual([...ids].sort().slice(0, 2));
        const rest = await monitor.breakeven.sweepCandidates(
          first[1]?.id as string,
          2,
        );
        expect(rest.map((r) => r.id)).toEqual([...ids].sort().slice(2));
        // A ratcheted one drops out of the candidates
        await conn().execute(sql`
        update hoko.conditional_orders
           set state = '{"breakevenApplied": true}'::jsonb
         where id = ${[...ids].sort()[0]}`);
        expect(
          (await monitor.breakeven.sweepCandidates(FLOOR, 10)).map((r) => r.id),
        ).toEqual([...ids].sort().slice(1));
      } finally {
        await conn().execute(sql`
        delete from hoko.conditional_orders where group_id = ${groupId}`);
      }
    },
  );
});

describe('breakeven backstop: protection-set editor', () => {
  /**
   * A removal-only submit (#1548): the removals land, the orphan sweep runs,
   * then the reconcile the platform write would have run (what
   * perp-protection-set does after runProtectionPlan)
   */
  async function removeOnly(ids: string[]): Promise<void> {
    for (const id of ids) {
      await conn().execute(sql`
        update hoko.conditional_orders set status = 'canceled'
         where id = ${id}`);
    }
    await backstopMod.cancelOrphanedBackstops(SCOPE);
    await writeMod.reconcileBackstopsAfterRemovals({
      userId: USER,
      accountId: ACC,
      ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
      scope: SCOPE,
      removedIds: ids,
      clientRef: (g) => `test-1548-${g}`,
    });
  }
  const placeStaged = (key: string, stops: [string, string][]) =>
    submit(key, {
      keep: [],
      place: [
        { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
        { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
        ...stops.map(([trigger, qty], i) => ({
          ref: `sl${i}`,
          side: 'sl' as const,
          trigger,
          qty,
        })),
      ],
      posQty: 1,
      breakeven: true,
    });
  const liveBackstops = async (groupId: string) =>
    (await groupRows(groupId)).filter(
      (r) => isBreakevenBackstop(r.spec) && r.status === 'active',
    );

  t(
    '只删唯一的保本止损（remove-only）：兜底腿随之撤销，不会在首档后以保本价复活（#1548 a）',
    async () => {
      const first = await placeStaged('bk-1548-a', [['95', '0.5']]);
      const b = backstopOf(await groupRows(first.groupId));
      await removeOnly([first.ids.get('sl0') as string]);
      const after = await rowById(b.id);
      expect(after.status).toBe('canceled');
      expect(after.error).toBe('backstop_not_needed');
      await cancelLive();
    },
  );

  t(
    '两条 50% 止损删一条（remove-only）：剩下 50% 没有覆盖，补一条兜底腿（#1548 b）',
    async () => {
      const first = await placeStaged('bk-1548-b', [
        ['95', '0.5'],
        ['90', '0.5'],
      ]);
      expect(await liveBackstops(first.groupId)).toEqual([]);
      await removeOnly([first.ids.get('sl1') as string]);
      const placed = await liveBackstops(first.groupId);
      expect(placed).toHaveLength(1);
      expect(placed[0]?.spec).toMatchObject({ breakevenAfterTp: true });
      expect(placed[0]?.sourceOrderId).toBeNull();
      // Idempotent: the same reconcile again places nothing new
      await removeOnly([first.ids.get('sl1') as string]);
      expect(await liveBackstops(first.groupId)).toHaveLength(1);
      await cancelLive();
    },
  );

  t(
    '取消勾选保本、腿原样送回：止损的 spec_history.fields 记下 breakevenAfterTp（#1597，原来只有 groupId）',
    async () => {
      const first = await placeStaged('bk-1597-a', [['95', '0.5']]);
      const slId = first.ids.get('sl0') as string;
      expect((await rowById(slId)).spec).toMatchObject({
        breakevenAfterTp: true,
      });
      const keepAll = (['tp1', 'tp2', 'sl0'] as const).map((ref) => ({
        ref,
        id: first.ids.get(ref) as string,
        side: ref === 'sl0' ? ('sl' as const) : ('tp' as const),
        trigger: { tp1: '105', tp2: '110', sl0: '95' }[ref],
        qty: '0.5',
      }));
      const second = await submit('bk-1597-a2', {
        keep: keepAll,
        place: [],
        posQty: 1,
        breakeven: false,
      });
      const sl = await rowById(slId);
      expect(sl.spec).toMatchObject({ breakevenAfterTp: false });
      const [h] = [
        ...(await conn().execute(sql`
          select spec_history->-1 as entry
            from hoko.conditional_orders where id = ${slId}`)),
      ] as unknown as {
        entry: { fields: string[]; prevSpec: Record<string, unknown> };
      }[];
      expect(h?.entry.fields).toContain('breakevenAfterTp');
      expect(h?.entry.prevSpec.breakevenAfterTp).toBe(true);
      expect(h?.entry.fields.includes('groupId')).toBe(
        second.groupId !== first.groupId,
      );
      // A TP's breakeven isn't touched: its entry doesn't claim it
      const [tp] = [
        ...(await conn().execute(sql`
          select spec_history->-1->'fields' as fields
            from hoko.conditional_orders
           where id = ${first.ids.get('tp1') as string}`)),
      ] as unknown as { fields: string[] | null }[];
      expect(tp?.fields ?? []).not.toContain('breakevenAfterTp');
      await cancelLive();
    },
  );

  // The editor deleting the only stop while breakeven stays ticked (#1645):
  // a breakeven strategy with no stop — the backstop stays as the whole
  // breakeven stop, dormant until TP1, off the TPs. Unticked, it goes
  // (#1548: "no stop left" must not read as "the stop filled")
  const deleteOnlyStop = async (key: string, breakeven: boolean) => {
    const first = await placeStaged(key, [['95', '0.5']]);
    const b = backstopOf(await groupRows(first.groupId));
    const second = await submit(`${key}-2`, {
      keep: (['tp1', 'tp2'] as const).map((ref) => ({
        ref,
        id: first.ids.get(ref) as string,
        side: 'tp' as const,
        trigger: ref === 'tp1' ? '105' : '110',
        qty: '0.5',
      })),
      place: [],
      remove: [{ ref: 'sl0', id: first.ids.get('sl0') as string, side: 'sl' }],
      posQty: 1,
      breakeven,
    });
    return { b, second, after: await rowById(b.id) };
  };

  t(
    '编辑器送回止盈、删掉唯一的止损、保本仍勾着（#1645）：兜底留下，成为整条保本止损，首档前不触发',
    async () => {
      const { after, second } = await deleteOnlyStop('bk-1645-c', true);
      expect(after.status).toBe('active');
      expect(after.groupId).toBe(second.groupId);
      expect(after.spec).toMatchObject({
        ratioPct: '100',
        breakevenAfterTp: true,
        baseQty: '1',
      });
      expect(Number.isNaN(line(after))).toBe(true);
      await cancelLive();
    },
  );

  t(
    '编辑器送回止盈、删掉唯一的止损、取消保本：兜底腿撤销（#1548）',
    async () => {
      const { after } = await deleteOnlyStop('bk-1548-c', false);
      expect(after.status).toBe('canceled');
      expect(after.error).toBe('backstop_not_needed');
      await cancelLive();
    },
  );

  t(
    '只有止盈 + 保本（#1645）：下单即带一条未武装的兜底，首档成交后 sweep 抬到保本价',
    async () => {
      const first = await placeStaged('bk-1645-tp', []);
      const b = backstopOf(await groupRows(first.groupId));
      expect(b.spec).toMatchObject({
        kind: 'sl',
        ratioPct: '100',
        baseQty: '1',
        breakevenAfterTp: true,
      });
      expect(Number.isNaN(line(b))).toBe(true);
      await fillAndFinish(first.ids.get('tp1') as string, '0.5');
      await sweepGroup(first.groupId);
      expect(line(await rowById(b.id))).toBeCloseTo(BREAKEVEN, 6);
      // It closes the rest (0.5), not the TP's share
      const armed = await rowById(b.id);
      const base = Number((armed.spec as { baseQty?: string }).baseQty);
      expect(await executor.closeTarget(armed, 100, base, 0)).toBeCloseTo(
        0.5,
        9,
      );
      await cancelLive();
    },
  );

  t('只有止盈、不勾保本：没有兜底', async () => {
    const first = await submit('bk-1645-off', {
      keep: [],
      place: [
        { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
        { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
      ],
      posQty: 1,
      breakeven: false,
    });
    expect(await liveBackstops(first.groupId)).toEqual([]);
    await cancelLive();
  });

  t(
    '止损 20% 高于保本价：首档后它留原价、兜底在保本价；改组后兜底带着保本线搬进新组',
    async () => {
      const first = await submit('bk-1', {
        keep: [],
        place: [
          { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
          { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
          { ref: 'sl', side: 'sl', trigger: '103', qty: '0.2' },
        ],
        posQty: 1,
        breakeven: true,
      });
      const b = backstopOf(await groupRows(first.groupId));
      expect(b.spec).toMatchObject({
        ratioPct: '100',
        baseQty: '1',
        breakevenAfterTp: true,
      });
      expect(b.state?.breakevenTpFilled).toBeUndefined();

      await fillAndFinish(first.ids.get('tp1') as string, '0.5');
      await sweepGroup(first.groupId);
      expect(line(await rowById(first.ids.get('sl') as string))).toBe(103);
      expect(line(await rowById(b.id))).toBeCloseTo(BREAKEVEN, 6);

      // Edit after TP1 (0.5 left): the same armed backstop moves with its floor
      const second = await submit('bk-2', {
        keep: [
          {
            ref: 'tp2',
            id: first.ids.get('tp2') as string,
            side: 'tp',
            trigger: '110',
            qty: '0.5',
          },
          {
            ref: 'sl',
            id: first.ids.get('sl') as string,
            side: 'sl',
            trigger: '103',
            qty: '0.1',
          },
        ],
        place: [],
        posQty: 0.5,
        breakeven: true,
      });
      const moved = backstopOf(await groupRows(second.groupId));
      expect(moved.id).toBe(b.id);
      expect(line(moved)).toBeCloseTo(BREAKEVEN, 6);
      expect(moved.spec).toMatchObject({ baseQty: '0.5' });
      expect(moved.state?.breakevenTpFilled).toBe(true);
      // Nothing left behind in the old group
      expect(
        (await groupRows(first.groupId)).filter(
          (r) => isBreakevenBackstop(r.spec) && r.status === 'active',
        ),
      ).toEqual([]);
      await cancelLive();
    },
  );

  t(
    '首档后才加的止损（#1474）：新兜底带「止盈已成交」标记，sweep 当场把它抬到保本',
    async () => {
      const first = await submit('bk-3', {
        keep: [],
        place: [
          { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
          { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
          // Full coverage: no backstop yet
          { ref: 'sl', side: 'sl', trigger: '95', qty: '1' },
        ],
        posQty: 1,
        breakeven: true,
      });
      expect(
        (await groupRows(first.groupId)).filter((r) =>
          isBreakevenBackstop(r.spec),
        ),
      ).toEqual([]);
      await fillAndFinish(first.ids.get('tp1') as string, '0.5');
      await sweepGroup(first.groupId);

      const second = await submit('bk-4', {
        keep: [
          {
            ref: 'tp2',
            id: first.ids.get('tp2') as string,
            side: 'tp',
            trigger: '110',
            qty: '0.5',
          },
        ],
        place: [{ ref: 'sl2', side: 'sl', trigger: '97', qty: '0.1' }],
        remove: [{ ref: 'sl', id: first.ids.get('sl') as string, side: 'sl' }],
        posQty: 0.5,
        breakeven: true,
      });
      const b = backstopOf(await groupRows(second.groupId));
      expect(b.state?.breakevenTpFilled).toBe(true);
      expect(Number.isNaN(line(b))).toBe(true);
      expect(await sweepGroup(second.groupId)).toContain('carried');
      expect(line(await rowById(b.id))).toBeCloseTo(BREAKEVEN, 6);
      await cancelLive();
    },
  );

  t('保本线落在合约 tick 上，多头向上取整（#1542）', async () => {
    const first = await submit('bk-1542', {
      keep: [],
      place: [
        { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
        { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
        { ref: 'sl', side: 'sl', trigger: '95', qty: '0.25' },
      ],
      posQty: 1,
      breakeven: true,
    });
    const b = backstopOf(await groupRows(first.groupId));
    await fillAndFinish(first.ids.get('tp1') as string, '0.5');
    // A coarse grid: 100.1 is between ticks, and a long's floor goes up
    monitor.breakeven.contractTick = async () => 0.25;
    try {
      await sweepGroup(first.groupId);
    } finally {
      monitor.breakeven.contractTick = async () => 0.01;
    }
    for (const id of [first.ids.get('sl') as string, b.id]) {
      const row = await rowById(id);
      expect(row.state?.breakevenFloor).toBe('100.25');
      expect(line(row)).toBe(100.25);
    }
    await cancelLive();
  });

  t('关掉保本 → 兜底撤销；止损补到 100% → 兜底撤销', async () => {
    const first = await submit('bk-5', {
      keep: [],
      place: [
        { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
        { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
        { ref: 'sl', side: 'sl', trigger: '95', qty: '0.25' },
      ],
      posQty: 1,
      breakeven: true,
    });
    const b = backstopOf(await groupRows(first.groupId));
    const keepAll = (slQty: string) => [
      {
        ref: 'tp1',
        id: first.ids.get('tp1') as string,
        side: 'tp' as const,
        trigger: '105',
        qty: '0.5',
      },
      {
        ref: 'tp2',
        id: first.ids.get('tp2') as string,
        side: 'tp' as const,
        trigger: '110',
        qty: '0.5',
      },
      {
        ref: 'sl',
        id: first.ids.get('sl') as string,
        side: 'sl' as const,
        trigger: '95',
        qty: slQty,
      },
    ];
    await submit('bk-6', {
      keep: keepAll('0.25'),
      place: [],
      posQty: 1,
      breakeven: false,
    });
    let gone = await rowById(b.id);
    expect(gone.status).toBe('canceled');
    expect(gone.error).toBe('backstop_not_needed');

    // Breakeven back on → a fresh backstop; then stops raised to 100%
    const on = await submit('bk-7', {
      keep: keepAll('0.25'),
      place: [],
      posQty: 1,
      breakeven: true,
    });
    const b2 = backstopOf(
      (await groupRows(on.groupId)).filter((r) => r.status === 'active'),
    );
    await submit('bk-8', {
      keep: keepAll('1'),
      place: [],
      posQty: 1,
      breakeven: true,
    });
    gone = await rowById(b2.id);
    expect(gone.status).toBe('canceled');
    expect(gone.error).toBe('backstop_not_needed');
    await cancelLive();
  });

  // #1544: the user's own partial stop filled, so the group has no stop
  // left for breakevenBackstopSpec to copy; the next submit (moving a TP)
  // used to cancel the backstop as backstop_not_needed, armed or not
  const stopFilledThenEditTp = async (
    key: string,
    opts: { armFirst: boolean },
  ) => {
    const first = await submit(`${key}-a`, {
      keep: [],
      place: [
        { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
        { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
        { ref: 'sl', side: 'sl', trigger: '95', qty: '0.25' },
      ],
      posQty: 1,
      breakeven: true,
    });
    const b = backstopOf(await groupRows(first.groupId));
    let left = 1;
    if (opts.armFirst) {
      await fillAndFinish(first.ids.get('tp1') as string, '0.5');
      await sweepGroup(first.groupId);
      expect(line(await rowById(b.id))).toBeCloseTo(BREAKEVEN, 6);
      left -= 0.5;
    }
    await fillAndFinish(first.ids.get('sl') as string, '0.25');
    left -= 0.25;
    const before = await rowById(b.id);
    // What the editor sends now: the live TPs, one moved, breakeven on —
    // a set with no stop carries it since #1645 (before, it sent off)
    const tps = opts.armFirst ? ['tp2'] : ['tp1', 'tp2'];
    const keep = tps.map((ref, i) => ({
      ref,
      id: first.ids.get(ref) as string,
      side: 'tp' as const,
      trigger: i === 0 ? '111' : '110',
      qty: String(left / tps.length),
    }));
    const facts = await editorFacts();
    expect(facts.breakeven).toBe(true);
    const breakeven = await sentBreakeven(
      facts.breakeven,
      keep,
      left,
      facts.tpFilled,
    );
    expect(breakeven).toBe(true);
    const second = await submit(`${key}-b`, {
      keep,
      place: [],
      posQty: left,
      breakeven,
    });
    const after = await rowById(b.id);
    expect(after.status).toBe('active');
    expect(after.groupId).toBe(second.groupId);
    // #1570: on the new group's base (the live position the user legs were
    // written on), everything else as it was
    const { baseQty, baseManualClosed, ...rest } = after.spec as Record<
      string,
      unknown
    >;
    const {
      baseQty: _b,
      baseManualClosed: _m,
      ...restBefore
    } = before.spec as Record<string, unknown>;
    expect(rest).toEqual(restBefore);
    expect(Number(baseQty)).toBeCloseTo(left, 9);
    expect(baseManualClosed).toBe(
      (before.spec as { baseManualClosed?: string }).baseManualClosed,
    );
    return { before, after, left };
  };

  t(
    '止损先成交、再改止盈（#1544）：未武装的兜底留着，搬进新组、规格不变',
    async () => {
      const { after } = await stopFilledThenEditTp('bk-1544d', {
        armFirst: false,
      });
      expect(Number.isNaN(line(after))).toBe(true);
      await cancelLive();
    },
  );

  t(
    '首档后止损成交、再改止盈（#1544）：已武装的兜底带着保本线留下',
    async () => {
      const { after, left } = await stopFilledThenEditTp('bk-1544a', {
        armFirst: true,
      });
      expect(line(after)).toBeCloseTo(BREAKEVEN, 6);
      // #1570: it closes what's left (0.25), not the old group's base (1)
      // with none of the old group's fills deducted — what a later add to
      // the position would have exposed (the live-position clamp hid it)
      const base = Number((after.spec as { baseQty?: string }).baseQty);
      expect(await executor.closeTarget(after, 100, base, 0)).toBeCloseTo(
        left,
        9,
      );
      await cancelLive();
    },
  );

  t('用户腿全部移走（只删不加）→ 组里只剩兜底 → 跟着撤', async () => {
    const first = await submit('bk-9', {
      keep: [],
      place: [
        { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
        { ref: 'sl', side: 'sl', trigger: '95', qty: '0.25' },
      ],
      posQty: 1,
      breakeven: true,
    });
    const b = backstopOf(await groupRows(first.groupId));
    // What a removal-only submit / cancel-all leaves behind
    await conn().execute(sql`
      update hoko.conditional_orders set status = 'canceled'
       where group_id = ${first.groupId} and id <> ${b.id}`);
    expect(await backstopMod.cancelOrphanedBackstops(SCOPE)).toEqual([b.id]);
    expect((await rowById(b.id)).error).toBe('backstop_orphaned');
    await cancelLive();
  });
});

/**
 * #1539 re-review A / B / C: the backstop is the stop of the remaining
 * position once the user's own (partial) stop filled and TP1 armed it. Every
 * api path that can retire it must ask the one rule in @hoko/schemas
 * (`breakevenBackstopKept` / `breakevenBackstopRetired`), not just the
 * in-transaction reconcile (#1544 / #1548).
 */
describe('breakeven backstop: armed after the user stop filled (#1539 A/B/C)', () => {
  /** What `POST /positions/trigger-orders/{id}/cancel` runs (routes/positions.ts) */
  const legCancel = async (id: string) => {
    const r = await conditionalMod.cancelConditionalOrder(USER, id, {
      refusePositionSet: true,
    });
    if (r.ok) {
      await writeMod.reconcileBackstopAfterLegCancel({
        userId: USER,
        legId: id,
      });
    }
    return r;
  };

  /** Long 1, TP 50/50, stop 25% filled, TP1 filled → backstop armed */
  const armedAfterStopFill = async (key: string) => {
    const first = await submit(`${key}-a`, {
      keep: [],
      place: [
        { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
        { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
        { ref: 'sl', side: 'sl', trigger: '95', qty: '0.25' },
      ],
      posQty: 1,
      breakeven: true,
    });
    const b = backstopOf(await groupRows(first.groupId));
    await fillAndFinish(first.ids.get('sl') as string, '0.25');
    await fillAndFinish(first.ids.get('tp1') as string, '0.5');
    await sweepGroup(first.groupId);
    expect(line(await rowById(b.id))).toBeCloseTo(BREAKEVEN, 6);
    return { first, b, tp2: first.ids.get('tp2') as string };
  };

  t(
    'A：撤掉剩下那档止盈（remove-only）→ 已武装的兜底留着，剩余仓位仍有保本止损',
    async () => {
      const { b, tp2 } = await armedAfterStopFill('bk-1539a');
      await conn().execute(sql`
        update hoko.conditional_orders set status = 'canceled'
         where id = ${tp2}`);
      await backstopMod.cancelOrphanedBackstops(SCOPE);
      await writeMod.reconcileBackstopsAfterRemovals({
        userId: USER,
        accountId: ACC,
        ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
        scope: SCOPE,
        removedIds: [tp2],
        clientRef: (g) => `test-1539a-${g}`,
      });
      const after = await rowById(b.id);
      expect(after.status).toBe('active');
      expect(line(after)).toBeCloseTo(BREAKEVEN, 6);
      await cancelLive();
    },
  );

  /** Long 1, TP 30/30/40, stop 25%: stop and TP1 fill, the backstop arms */
  const threeTpsArmed = async (key: string) => {
    const first = await submit(`${key}-a`, {
      keep: [],
      place: [
        { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.3' },
        { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.3' },
        { ref: 'tp3', side: 'tp', trigger: '115', qty: '0.4' },
        { ref: 'sl', side: 'sl', trigger: '95', qty: '0.25' },
      ],
      posQty: 1,
      breakeven: true,
    });
    const b = backstopOf(await groupRows(first.groupId));
    await fillAndFinish(first.ids.get('sl') as string, '0.25');
    await fillAndFinish(first.ids.get('tp1') as string, '0.3');
    await sweepGroup(first.groupId);
    expect(line(await rowById(b.id))).toBeCloseTo(BREAKEVEN, 6);
    const keepTps = [
      {
        ref: 'tp2',
        id: first.ids.get('tp2') as string,
        side: 'tp' as const,
        trigger: '110',
        qty: '0.2',
      },
      {
        ref: 'tp3',
        id: first.ids.get('tp3') as string,
        side: 'tp' as const,
        trigger: '115',
        qty: '0.25',
      },
    ];
    return { first, b, keepTps };
  };
  const newStop = {
    ref: 'sl2',
    side: 'sl' as const,
    trigger: '97',
    qty: '0.135',
  };

  t(
    'B / ③ 止损成交后新加 30% 止损：保本恢复勾选，兜底带着原来的保本线进新组',
    async () => {
      const { b, keepTps } = await threeTpsArmed('bk-1539b');
      // ① what the editor seeds: on (no user stop left, a backstop with a job)
      const tick = await editorBreakevenDefault();
      expect(tick).toBe(true);
      const breakeven = await sentBreakeven(tick, [...keepTps, newStop], 0.45);
      expect(breakeven).toBe(true);
      const second = await submit('bk-1539b-b', {
        keep: keepTps,
        place: [newStop],
        posQty: 0.45,
        breakeven,
      });
      const after = await rowById(b.id);
      expect(after.status).toBe('active');
      expect(after.groupId).toBe(second.groupId);
      expect(line(after)).toBeCloseTo(BREAKEVEN, 6);
      await cancelLive();
    },
  );

  t(
    '① 止损先成交、首档未成交（兜底未武装）：默认勾选；止盈全撤且从未成交（永远等不到）：默认不勾',
    async () => {
      const first = await submit('bk-1539-1', {
        keep: [],
        place: [
          { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
          { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
          { ref: 'sl', side: 'sl', trigger: '95', qty: '0.25' },
        ],
        posQty: 1,
        breakeven: true,
      });
      const b = backstopOf(await groupRows(first.groupId));
      await fillAndFinish(first.ids.get('sl') as string, '0.25');
      expect(Number.isNaN(line(await rowById(b.id)))).toBe(true);
      expect(await editorBreakevenDefault()).toBe(true);
      // Both TPs gone unfilled: dormant for good → the server marks it retired
      await conn().execute(sql`
        update hoko.conditional_orders set status = 'canceled'
         where group_id = ${first.groupId} and kind = 'tp'`);
      expect(await editorBreakevenDefault()).toBe(false);
      await cancelLive();
    },
  );

  t(
    '② 没有止损时提交：发出去的是 breakeven=true（#1645 起无止损也带保本），兜底带着保本线留下',
    async () => {
      const { b, keepTps } = await threeTpsArmed('bk-1539-2');
      expect(await editorBreakevenDefault()).toBe(true);
      const breakeven = await sentBreakeven(true, keepTps, 0.45);
      expect(breakeven).toBe(true);
      const second = await submit('bk-1539-2-b', {
        keep: keepTps,
        place: [],
        posQty: 0.45,
        breakeven,
      });
      const after = await rowById(b.id);
      expect(after.status).toBe('active');
      expect(after.groupId).toBe(second.groupId);
      expect(line(after)).toBeCloseTo(BREAKEVEN, 6);
      await cancelLive();
    },
  );

  t(
    '② 没有止损、用户取消保本再提交（#1645）：兜底撤掉，武装过的也一样',
    async () => {
      const { b, keepTps } = await threeTpsArmed('bk-1645-2');
      const breakeven = await sentBreakeven(false, keepTps, 0.45);
      expect(breakeven).toBe(false);
      await submit('bk-1645-2-b', {
        keep: keepTps,
        place: [],
        posQty: 0.45,
        breakeven,
      });
      const after = await rowById(b.id);
      expect(after.status).toBe('canceled');
      expect(after.error).toBe('backstop_not_needed');
      await cancelLive();
    },
  );

  t('④ 用户明确取消保本再加止损：兜底撤掉', async () => {
    const { b, keepTps } = await threeTpsArmed('bk-1539-4');
    const breakeven = await sentBreakeven(false, [...keepTps, newStop], 0.45);
    await submit('bk-1539-4-b', {
      keep: keepTps,
      place: [newStop],
      posQty: 0.45,
      breakeven,
    });
    const after = await rowById(b.id);
    expect(after.status).toBe('canceled');
    expect(after.error).toBe('backstop_not_needed');
    await cancelLive();
  });

  /** Long 1, TP 50/50, one 50% stop with breakeven: the user deletes it */
  const deleteOnlyStopVia = async (key: string, tick: boolean) => {
    const first = await submit(key, {
      keep: [],
      place: [
        { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
        { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
        { ref: 'sl', side: 'sl', trigger: '95', qty: '0.5' },
      ],
      posQty: 1,
      breakeven: true,
    });
    const b = backstopOf(await groupRows(first.groupId));
    // The user's stop carries breakeven: the editor ticks it
    expect(await editorBreakevenDefault()).toBe(true);
    const keep = (['tp1', 'tp2'] as const).map((ref, i) => ({
      ref,
      id: first.ids.get(ref) as string,
      side: 'tp' as const,
      trigger: i ? '110' : '105',
      qty: '0.5',
    }));
    const breakeven = await sentBreakeven(tick, keep, 1);
    // TPs alone carry breakeven since #1645: the tick is sent as it is
    expect(breakeven).toBe(tick);
    const second = await submit(`${key}-b`, {
      keep,
      place: [],
      remove: [{ ref: 'sl', id: first.ids.get('sl') as string, side: 'sl' }],
      posQty: 1,
      breakeven,
    });
    return { after: await rowById(b.id), second };
  };

  t(
    '⑤ 删掉唯一一条保本止损、保本仍勾着（#1645）：兜底留下，成了整条保本止损',
    async () => {
      const { after, second } = await deleteOnlyStopVia('bk-1539-5', true);
      expect(after.status).toBe('active');
      expect(after.groupId).toBe(second.groupId);
      expect(Number.isNaN(line(after))).toBe(true);
      await cancelLive();
    },
  );

  t('⑤ 删掉唯一一条保本止损、同时取消保本：兜底按 #1548 撤掉', async () => {
    const { after } = await deleteOnlyStopVia('bk-1548-5', false);
    expect(after.status).toBe('canceled');
    expect(after.error).toBe('backstop_not_needed');
    await cancelLive();
  });

  t(
    'A（期权保护集）：组里只剩兜底时，已武装的留着、等不到首档的撤掉',
    async () => {
      const OPT = 'BTC-27NOV26-90000-C';
      const optScope = { ...SCOPE, symbol: OPT, marketType: 'option' as const };
      const leg = async (
        groupId: string,
        kind: 'tp' | 'sl',
        status: string,
        spec: Record<string, unknown>,
        state: Record<string, unknown> | null = null,
      ) => {
        const id = uid();
        await conn().execute(sql`
          insert into hoko.conditional_orders
            (id, user_id, exchange_account_id, exchange, market_type, symbol,
             kind, status, group_id, client_order_id, spec, state)
          values (${id}, ${USER}, ${ACC}, 'okx', 'option', ${OPT}, ${kind},
                  ${status}::hoko.conditional_status, ${groupId},
                  ${`c1539-${id.slice(-6)}`}, ${JSON.stringify(spec)}::jsonb,
                  ${state ? JSON.stringify(state) : null}::jsonb)`);
        return id;
      };
      const backstopSpec = {
        kind: 'sl',
        role: 'breakevenBackstop',
        trigger: { source: 'premium', direction: 'fallsTo', refPrice: '0.05' },
        execution: { type: 'market' },
        ratioPct: '100',
        anchorPremium: '0.05',
        baseQty: '2',
        breakevenAfterTp: true,
      };
      const tpSpec = {
        kind: 'tp',
        trigger: { source: 'premium', direction: 'risesTo', price: '0.08' },
        execution: { type: 'market' },
        ratioPct: '50',
        anchorPremium: '0.05',
        baseQty: '2',
        stageIndex: 1,
      };
      // Armed: TP1 filled earlier, the user removes the last TP
      const g1 = uid();
      const bk1 = await leg(g1, 'sl', 'active', backstopSpec, {
        breakevenFloor: '0.0501',
        breakevenApplied: true,
      });
      const tp1 = await leg(g1, 'tp', 'canceled', tpSpec);
      // Dormant, its only TP gone unfilled: can never arm
      const g2 = uid();
      const bk2 = await leg(g2, 'sl', 'active', backstopSpec);
      const tp2 = await leg(g2, 'tp', 'canceled', tpSpec);
      expect(
        await backstopMod.cancelOrphanedBackstops(optScope, {
          removedIds: [tp1, tp2],
        }),
      ).toEqual([bk2]);
      expect((await rowById(bk1)).status).toBe('active');
      expect((await rowById(bk2)).error).toBe('backstop_orphaned');
      await cancelLive();
    },
  );

  t(
    'C：委托表里单独撤掉唯一的保本止损 → 兜底跟着撤（同保护集的 remove，#1548）',
    async () => {
      const first = await submit('bk-1539c', {
        keep: [],
        place: [
          { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
          { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
          { ref: 'sl', side: 'sl', trigger: '95', qty: '0.5' },
        ],
        posQty: 1,
        breakeven: true,
      });
      const b = backstopOf(await groupRows(first.groupId));
      const r = await legCancel(first.ids.get('sl') as string);
      expect(r.ok).toBe(true);
      const after = await rowById(b.id);
      expect(after.status).toBe('canceled');
      expect(after.error).toBe('backstop_not_needed');
      await cancelLive();
    },
  );

  t('C：两条 50% 止损在委托表里撤一条 → 剩下 50% 补一条兜底', async () => {
    const first = await submit('bk-1539c2', {
      keep: [],
      place: [
        { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
        { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
        { ref: 'sl0', side: 'sl', trigger: '95', qty: '0.5' },
        { ref: 'sl1', side: 'sl', trigger: '90', qty: '0.5' },
      ],
      posQty: 1,
      breakeven: true,
    });
    const r = await legCancel(first.ids.get('sl1') as string);
    expect(r.ok).toBe(true);
    const placed = (await groupRows(first.groupId)).filter(
      (x) => isBreakevenBackstop(x.spec) && x.status === 'active',
    );
    expect(placed).toHaveLength(1);
    await cancelLive();
  });

  t(
    'C：委托表整组逐条撤销（止损先撤）→ 兜底已被系统撤掉，再撤它回成功；一键撤销照样撤掉已武装的兜底',
    async () => {
      const { first, b, tp2 } = await armedAfterStopFill('bk-1539c3');
      // Group cancel order: the panel puts the backstop last
      expect((await legCancel(tp2)).ok).toBe(true);
      // Armed and the user removed a TP, not a stop: still guarding
      expect((await rowById(b.id)).status).toBe('active');
      expect((await legCancel(b.id)).ok).toBe(true);
      expect((await rowById(b.id)).status).toBe('canceled');
      // Cancelling it again (a second click, a stale row) answers done too
      expect((await legCancel(b.id)).ok).toBe(true);
      // A user leg that's gone still answers not_cancelable
      const again = await legCancel(first.ids.get('tp1') as string);
      expect(again.ok).toBe(false);

      // cancel-all: armed or not, every backstop of the emptied groups goes
      const next = await armedAfterStopFill('bk-1539c4');
      await conn().execute(sql`
        update hoko.conditional_orders set status = 'canceled'
         where id = ${next.tp2}`);
      expect(
        await backstopMod.cancelOrphanedBackstops(SCOPE, { all: true }),
      ).toEqual([next.b.id]);
      await cancelLive();
    },
  );
});

/**
 * #1539 re-review B, second half: after TP1 the breakeven blocker's TP rules
 * guard a first fill that already happened (`breakevenBlocker`'s
 * `tpFilled`). The api answers it (`positionTpFilledFor` for the submit,
 * `tpFilledRows` per view row for the editor), and the two agree.
 */
describe('breakeven blocker after TP1 (#1539 re-review B)', () => {
  const validate = async (
    legs: { ref: string; side: 'tp' | 'sl'; trigger: string; qty: string }[],
    keepIds: string[],
    posQty: number,
  ) =>
    plan.validateRequest({
      req: {
        exchange: 'okx',
        accountId: ACC,
        symbol: SYMBOL,
        legs: legs.map((l) => ({
          ref: l.ref,
          side: l.side,
          kind: 'fixed' as const,
          trigger: l.trigger,
          qty: l.qty,
          exec: { type: 'market' as const },
          src: 'mark' as const,
          origin: { type: 'new' as const },
        })),
        remove: [],
        breakeven: true,
        idempotencyKey: 'v-1539',
      },
      positionQty: posQty,
      exchange: 'okx',
      target: 'platform',
      tpFilled: await writeMod.positionTpFilledFor(USER, SCOPE, keepIds),
      positionSide: 'long',
    });

  t(
    'review 原场景：止损 25% + 止盈 50/50，止损与首档成交后加 30% 止损 → 保本可勾、兜底保留、保本线不变，新止损沿用这条线',
    async () => {
      const first = await submit('bk-1539t-a', {
        keep: [],
        place: [
          { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
          { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
          { ref: 'sl', side: 'sl', trigger: '95', qty: '0.25' },
        ],
        posQty: 1,
        breakeven: true,
      });
      const b = backstopOf(await groupRows(first.groupId));
      await fillAndFinish(first.ids.get('sl') as string, '0.25');
      await fillAndFinish(first.ids.get('tp1') as string, '0.5');
      await sweepGroup(first.groupId);
      const floorBefore = (await rowById(b.id)).state?.breakevenFloor;
      expect(Number(floorBefore)).toBeCloseTo(BREAKEVEN, 6);

      const facts = await editorFacts();
      expect(facts).toEqual({ breakeven: true, tpFilled: true });
      const tp2 = first.ids.get('tp2') as string;
      // TP2 clamped to what's left: one TP covering the whole remainder
      const keep = [
        {
          ref: 'tp2',
          id: tp2,
          side: 'tp' as const,
          trigger: '110',
          qty: '0.25',
        },
      ];
      const sl2 = {
        ref: 'sl2',
        side: 'sl' as const,
        trigger: '97',
        qty: '0.075',
      };
      // Editor and server agree: no blocker once a TP filled
      const sent = await sentBreakeven(
        facts.breakeven,
        [...keep, sl2],
        0.25,
        facts.tpFilled,
      );
      expect(sent).toBe(true);
      expect(await validate([...keep, sl2], [tp2], 0.25)).toBeUndefined();
      // Without the fact, the blocker's old answer (what turned it off)
      expect(await sentBreakeven(true, [...keep, sl2], 0.25, false)).toBe(
        false,
      );

      const second = await submit('bk-1539t-b', {
        keep,
        place: [sl2],
        posQty: 0.25,
        breakeven: sent,
      });
      const after = await rowById(b.id);
      expect(after.status).toBe('active');
      expect(after.groupId).toBe(second.groupId);
      expect(after.state?.breakevenFloor).toBe(floorBefore);
      // The sweep arms the new stop on the line the position already has
      const sl2Id = second.ids.get('sl2') as string;
      expect(await sweepGroup(second.groupId)).toContain('carried');
      const newSl = await rowById(sl2Id);
      expect(newSl.state?.breakevenFloor).toBe(floorBefore);
      expect(line(newSl)).toBeCloseTo(BREAKEVEN, 6);
      await cancelLive();
    },
  );

  t(
    '首档后新加的止损沿用组里已有的保本线：已有线比按现在重算的高时不往下落',
    async () => {
      const first = await submit('bk-1539t-h', {
        keep: [],
        place: [
          { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
          { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
          { ref: 'sl', side: 'sl', trigger: '95', qty: '0.25' },
        ],
        posQty: 1,
        breakeven: true,
      });
      const b = backstopOf(await groupRows(first.groupId));
      await fillAndFinish(first.ids.get('sl') as string, '0.25');
      await fillAndFinish(first.ids.get('tp1') as string, '0.5');
      await sweepGroup(first.groupId);
      // The line the position holds sits above today's breakeven (as after
      // averaging down): what engine wrote earlier, written here directly
      await conn().execute(sql`
        update hoko.conditional_orders
           set state = jsonb_set(state, '{breakevenFloor}', '"100.5"')
         where id = ${b.id}`);
      const keep = [
        {
          ref: 'tp2',
          id: first.ids.get('tp2') as string,
          side: 'tp' as const,
          trigger: '110',
          qty: '0.25',
        },
      ];
      const second = await submit('bk-1539t-h2', {
        keep,
        place: [{ ref: 'sl2', side: 'sl', trigger: '97', qty: '0.075' }],
        posQty: 0.25,
        breakeven: true,
      });
      await sweepGroup(second.groupId);
      const newSl = await rowById(second.ids.get('sl2') as string);
      expect(newSl.state?.breakevenFloor).toBe('100.5');
      expect((await rowById(b.id)).state?.breakevenFloor).toBe('100.5');
      await cancelLive();
    },
  );

  t(
    '首档后只剩一档止盈、用户自己的保本止损还在：改止盈时保本不被关掉',
    async () => {
      const first = await submit('bk-1539t-2', {
        keep: [],
        place: [
          { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
          { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
          { ref: 'sl', side: 'sl', trigger: '95', qty: '0.5' },
        ],
        posQty: 1,
        breakeven: true,
      });
      await fillAndFinish(first.ids.get('tp1') as string, '0.5');
      await sweepGroup(first.groupId);
      const slId = first.ids.get('sl') as string;
      expect(line(await rowById(slId))).toBeCloseTo(BREAKEVEN, 6);
      const facts = await editorFacts();
      expect(facts).toEqual({ breakeven: true, tpFilled: true });
      const keep = [
        {
          ref: 'tp2',
          id: first.ids.get('tp2') as string,
          side: 'tp' as const,
          trigger: '112',
          qty: '0.5',
        },
        { ref: 'sl', id: slId, side: 'sl' as const, trigger: '95', qty: '0.5' },
      ];
      const sent = await sentBreakeven(
        facts.breakeven,
        keep,
        0.5,
        facts.tpFilled,
      );
      expect(sent).toBe(true);
      await submit('bk-1539t-2b', {
        keep,
        place: [],
        posQty: 0.5,
        breakeven: sent,
      });
      const sl = await rowById(slId);
      expect(sl.spec).toMatchObject({ breakevenAfterTp: true });
      expect(line(sl)).toBeCloseTo(BREAKEVEN, 6);
      await cancelLive();
    },
  );

  t('首档未成交：没有止盈 / 一档止盈平满照常拦截', async () => {
    const first = await submit('bk-1539t-3', {
      keep: [],
      place: [
        { ref: 'tp1', side: 'tp', trigger: '105', qty: '1' },
        { ref: 'sl', side: 'sl', trigger: '95', qty: '0.5' },
      ],
      posQty: 1,
      breakeven: false,
    });
    const tp1 = first.ids.get('tp1') as string;
    const sl = first.ids.get('sl') as string;
    expect((await editorFacts()).tpFilled).toBe(false);
    expect(
      await validate(
        [
          { ref: 'tp1', side: 'tp', trigger: '105', qty: '1' },
          { ref: 'sl', side: 'sl', trigger: '95', qty: '0.5' },
        ],
        [tp1, sl],
        1,
      ),
    ).toBe('breakeven_tp_closes_all');
    expect(
      await validate(
        [{ ref: 'sl', side: 'sl', trigger: '95', qty: '0.5' }],
        [sl],
        1,
      ),
    ).toBe('breakeven_without_tp');
    await cancelLive();
  });
});

/**
 * #1579: after TP1 the group can be down to its stops (the other TPs filled
 * or cancelled). "Has a TP" then comes from the TP that already filled
 * (`breakevenBackstopSpec`'s `tpFilled`, api `positionTpAlreadyFilled`), so
 * stops covering < 100% get their backstop back — on the line the group
 * already holds.
 */
describe('backstop rebuilt after TP1 with no live TP left (#1579)', () => {
  const legCancel = async (id: string) => {
    const r = await conditionalMod.cancelConditionalOrder(USER, id, {
      refusePositionSet: true,
    });
    if (r.ok) {
      await writeMod.reconcileBackstopAfterLegCancel({
        userId: USER,
        legId: id,
      });
    }
    return r;
  };
  const removeOnly = async (ids: string[]) => {
    for (const id of ids) {
      await conn().execute(sql`
        update hoko.conditional_orders set status = 'canceled'
         where id = ${id}`);
    }
    await backstopMod.cancelOrphanedBackstops(SCOPE, { removedIds: ids });
    await writeMod.reconcileBackstopsAfterRemovals({
      userId: USER,
      accountId: ACC,
      ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
      scope: SCOPE,
      removedIds: ids,
      clientRef: (g) => `test-1579-${g}`,
    });
  };
  const liveBackstops = async (groupId: string) =>
    (await groupRows(groupId)).filter(
      (r) => isBreakevenBackstop(r.spec) && r.status === 'active',
    );

  /**
   * Long 1, TP 50/50, stop 25% + breakeven → TP1 fills, the backstop and
   * the stop arm → TP2 cancelled from the order tab (the backstop stays) →
   * a second stop added in the editor: stops cover all that's left, so the
   * backstop is cancelled. Returns the group and the two stops.
   */
  const twoStopsAfterTp1 = async (key: string) => {
    const first = await submit(`${key}-a`, {
      keep: [],
      place: [
        { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
        { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
        { ref: 'sl', side: 'sl', trigger: '95', qty: '0.25' },
      ],
      posQty: 1,
      breakeven: true,
    });
    const b = backstopOf(await groupRows(first.groupId));
    await fillAndFinish(first.ids.get('tp1') as string, '0.5');
    await sweepGroup(first.groupId);
    expect(line(await rowById(b.id))).toBeCloseTo(BREAKEVEN, 6);
    expect((await legCancel(first.ids.get('tp2') as string)).ok).toBe(true);
    expect((await rowById(b.id)).status).toBe('active');
    const sl = first.ids.get('sl') as string;
    const second = await submit(`${key}-b`, {
      keep: [{ ref: 'sl', id: sl, side: 'sl', trigger: '95', qty: '0.25' }],
      place: [{ ref: 'sl2', side: 'sl', trigger: '96', qty: '0.25' }],
      posQty: 0.5,
      breakeven: true,
    });
    // The stops cover all of what's left: no backstop
    expect(await liveBackstops(second.groupId)).toEqual([]);
    expect((await rowById(b.id)).status).toBe('canceled');
    await sweepGroup(second.groupId);
    return {
      groupId: second.groupId,
      sl,
      sl2: second.ids.get('sl2') as string,
    };
  };

  t(
    '按腿撤销一条止损（组里已没有活止盈）→ 兜底补建，保本线 = 组里已有的那条',
    async () => {
      const { groupId, sl, sl2 } = await twoStopsAfterTp1('bk-1579-a');
      expect((await legCancel(sl2)).ok).toBe(true);
      const [rebuilt] = await liveBackstops(groupId);
      expect(rebuilt).toBeDefined();
      expect(rebuilt?.state?.breakevenTpFilled).toBe(true);
      await sweepGroup(groupId);
      const armed = await rowById((rebuilt as Row).id);
      expect(armed.state?.breakevenFloor).toBe(
        (await rowById(sl)).state?.breakevenFloor,
      );
      expect(line(armed)).toBeCloseTo(BREAKEVEN, 6);
      await cancelLive();
    },
  );

  t(
    '编辑器只删腿提交同一条止损 → 同样补建；组里的线比现在重算的高时沿用那条',
    async () => {
      const { groupId, sl, sl2 } = await twoStopsAfterTp1('bk-1579-b');
      // The line the group holds sits above today's breakeven
      await conn().execute(sql`
        update hoko.conditional_orders
           set state = jsonb_set(state, '{breakevenFloor}', '"100.5"')
         where id = ${sl}`);
      await removeOnly([sl2]);
      const [rebuilt] = await liveBackstops(groupId);
      expect(rebuilt).toBeDefined();
      await sweepGroup(groupId);
      expect((await rowById((rebuilt as Row).id)).state?.breakevenFloor).toBe(
        '100.5',
      );
      await cancelLive();
    },
  );

  t('对照：首档没成交、组里只有止损 → 不补建（行为不变）', async () => {
    const first = await submit('bk-1579-c', {
      keep: [],
      place: [
        { ref: 'sl0', side: 'sl', trigger: '95', qty: '0.5' },
        { ref: 'sl1', side: 'sl', trigger: '90', qty: '0.5' },
      ],
      posQty: 1,
      breakeven: false,
    });
    // Breakeven carried by the stops, but no TP ever: never a backstop
    await conn().execute(sql`
      update hoko.conditional_orders
         set spec = jsonb_set(spec, '{breakevenAfterTp}', 'true')
       where group_id = ${first.groupId}`);
    expect((await legCancel(first.ids.get('sl1') as string)).ok).toBe(true);
    expect(await liveBackstops(first.groupId)).toEqual([]);
    await cancelLive();
  });
});

/**
 * #1539 third review, items 1 and 3: the backstop's keep rule was written for
 * "this group, platform carrier". A position with a second group (an order's
 * legs next to the position's) or a native stop next to a live backstop
 * slipped past it.
 */
describe('backstop across groups and carriers (#1539 third review 1/3)', () => {
  const legCancel = async (id: string) => {
    const r = await conditionalMod.cancelConditionalOrder(USER, id, {
      refusePositionSet: true,
    });
    if (r.ok) {
      await writeMod.reconcileBackstopAfterLegCancel({
        userId: USER,
        legId: id,
      });
    }
    return r;
  };
  const removeOnly = async (ids: string[]) => {
    for (const id of ids) {
      await conn().execute(sql`
        update hoko.conditional_orders set status = 'canceled'
         where id = ${id}`);
    }
    await backstopMod.cancelOrphanedBackstops(SCOPE, { removedIds: ids });
    await writeMod.reconcileBackstopsAfterRemovals({
      userId: USER,
      accountId: ACC,
      ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
      scope: SCOPE,
      removedIds: ids,
      clientRef: (g) => `test-1539r3-${g}`,
    });
  };

  /**
   * The old position: TP 50/50, stop 25% + breakeven; stop and TP1 fill, the
   * backstop arms; TP2 is cancelled from the order tab. The armed backstop
   * is the only live leg of that group.
   */
  const lonelyArmedBackstop = async (key: string) => {
    // A failed case above leaves its legs live
    await cancelLive();
    const first = await submit(`${key}-a`, {
      keep: [],
      place: [
        { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
        { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
        { ref: 'sl', side: 'sl', trigger: '95', qty: '0.25' },
      ],
      posQty: 1,
      breakeven: true,
    });
    const b = backstopOf(await groupRows(first.groupId));
    await fillAndFinish(first.ids.get('sl') as string, '0.25');
    await fillAndFinish(first.ids.get('tp1') as string, '0.5');
    await sweepGroup(first.groupId);
    expect((await legCancel(first.ids.get('tp2') as string)).ok).toBe(true);
    const armed = await rowById(b.id);
    expect(armed.status).toBe('active');
    expect(line(armed)).toBeCloseTo(BREAKEVEN, 6);
    return { oldGroup: first.groupId, b: armed };
  };

  /** An add order's own platform legs: TP 100% and the given stops */
  const orderLegs = (stops: { value: string; ratio: string }[], be: boolean) =>
    storePlanned(
      planPerpLegs({
        rules: {
          takeProfit: rule({
            execution: 'staged',
            stages: [{ value: '5', ratio: '100' }],
          }),
          stopLoss: rule({ execution: 'staged', stages: stops }),
          breakevenAfterTp: be,
        },
        side: 'buy',
        anchorPrice: '100',
        tickSize: 0.01,
        baseQty: '0.5',
        baseManualClosed: '0',
        marginMode: 'cross',
        triggerSource: 'mark',
      }).specs,
    );
  const stopsOf = async (groupId: string) =>
    (await groupRows(groupId)).filter(
      (r) => r.kind === 'sl' && !isBreakevenBackstop(r.spec),
    );

  t('1：委托表撤掉加仓单的止损 → 老仓位已生效的兜底不受影响', async () => {
    const { b } = await lonelyArmedBackstop('bk-r3-1a');
    const order = await orderLegs([{ value: '5', ratio: '100' }], false);
    const [sl] = await stopsOf(order.groupId);
    expect((await legCancel((sl as Row).id)).ok).toBe(true);
    const after = await rowById(b.id);
    expect(after.status).toBe('active');
    expect(after.groupId).toBe(b.groupId);
    expect(line(after)).toBeCloseTo(BREAKEVEN, 6);
    await cancelLive();
  });

  t('1：编辑器只删加仓单的止损提交 → 同样不动老兜底', async () => {
    const { b } = await lonelyArmedBackstop('bk-r3-1b');
    const order = await orderLegs([{ value: '5', ratio: '100' }], false);
    const [sl] = await stopsOf(order.groupId);
    await removeOnly([(sl as Row).id]);
    const after = await rowById(b.id);
    expect(after.status).toBe('active');
    expect(after.groupId).toBe(b.groupId);
    await cancelLive();
  });

  t(
    '1 变体：加仓单撤一条止损后自己需要兜底 → 另建一条，老兜底不被搬走、保本线不变',
    async () => {
      const { b } = await lonelyArmedBackstop('bk-r3-1c');
      const order = await orderLegs(
        [
          { value: '5', ratio: '50' },
          { value: '8', ratio: '50' },
        ],
        true,
      );
      const [sl] = await stopsOf(order.groupId);
      expect((await legCancel((sl as Row).id)).ok).toBe(true);
      const after = await rowById(b.id);
      expect(after.status).toBe('active');
      expect(after.groupId).toBe(b.groupId);
      expect(line(after)).toBeCloseTo(BREAKEVEN, 6);
      const own = (await groupRows(order.groupId)).filter(
        (r) => isBreakevenBackstop(r.spec) && r.status === 'active',
      );
      expect(own).toHaveLength(1);
      expect(Number.isNaN(line(own[0] as Row))).toBe(true);
      await cancelLive();
    },
  );

  t(
    '3：仓位上有原生止损 + 活着的兜底 → 前端读保本为开，图上拖线 / 行内改价不撤兜底',
    async () => {
      const { b } = await lonelyArmedBackstop('bk-r3-3');
      const listed = await activityMod.platformTpslLegsByPosition(USER, [ACC]);
      const key = `${ACC}:${SYMBOL}:long:cross`;
      // A native (exchange) stop of the add order, half the position
      const p = {
        platformTpsl: listed.protecting.get(key) ?? [],
        platformBackstops: listed.backstops.get(key) ?? [],
        tpsl: [{ leg: 'stopLoss', orderId: 'x1', triggerPrice: '96' }],
      } as unknown as Parameters<WebSetMod['breakevenOnOf']>[0];
      expect(p.platformBackstops?.length).toBe(1);
      const views = {
        platformSide: [
          {
            id: b.id,
            breakevenAfterTp: true,
            ...((await backstopMod.tpFilledRows(USER, [b.id])).has(b.id)
              ? { breakevenTpFilled: true }
              : {}),
          },
        ],
      } as unknown as Parameters<WebSetMod['breakevenOnOf']>[1];
      const on = webSet.breakevenOnOf(p, views);
      expect(on).toBe(true);
      // Row amend keeps the native leg's own amend (breakeven on)
      expect(webSet.rowAmendViaProtectionSet(p, views)).toBe(false);
      // A chart drag goes through the protection set with breakeven as read:
      // the native stop migrates to the platform (backstop live) — the
      // backstop stays with the rest of the position
      await submit('bk-r3-3-b', {
        keep: [],
        place: [{ ref: 'sl', side: 'sl', trigger: '96.5', qty: '0.25' }],
        posQty: 0.5,
        breakeven: on,
      });
      const after = await rowById(b.id);
      expect(after.status).toBe('active');
      expect(line(after)).toBeCloseTo(BREAKEVEN, 6);
      await cancelLive();
    },
  );
});

/**
 * #1539 third review, item 2 (#1586). Rule C in engine: once a group holds a
 * breakeven line, a later raise whose new line is already past the price
 * holds at the line the group has (provisional) instead of firing the stop
 * on the spot; the first raise after TP1 is unchanged.
 */
describe('breakeven line past the price (#1586)', () => {
  const setPrice = (p: number | undefined) => {
    monitor.breakeven.legCurrentPrice = async () => p;
  };
  /**
   * Long 1 @ 100, TP 50/50, stop 25% + breakeven; TP1 fills, the backstop and
   * the stop arm at 100.1. Then the position is added to (avg 104) and the
   * editor adds a 98 stop with breakeven (TP2 and the stop kept).
   */
  const addedAfterTp1 = async (key: string) => {
    await cancelLive();
    const first = await submit(`${key}-a`, {
      keep: [],
      place: [
        { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
        { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
        { ref: 'sl', side: 'sl', trigger: '95', qty: '0.25' },
      ],
      posQty: 1,
      breakeven: true,
    });
    const b = backstopOf(await groupRows(first.groupId));
    await fillAndFinish(first.ids.get('tp1') as string, '0.5');
    await sweepGroup(first.groupId);
    expect(line(await rowById(b.id))).toBeCloseTo(BREAKEVEN, 6);
    const second = await submit(`${key}-b`, {
      keep: [
        {
          ref: 'tp2',
          id: first.ids.get('tp2') as string,
          side: 'tp',
          trigger: '110',
          qty: '0.5',
        },
        {
          ref: 'sl',
          id: first.ids.get('sl') as string,
          side: 'sl',
          trigger: '95',
          qty: '0.25',
        },
      ],
      place: [{ ref: 'sl2', side: 'sl', trigger: '98', qty: '0.25' }],
      posQty: 1,
      avgPrice: 104,
      breakeven: true,
    });
    return { second, sl2: second.ids.get('sl2') as string, b: b.id };
  };

  t(
    '新线越过现价 → 不抬、不触发，原线还在（provisional）；价格回到新线之上 → 下一轮抬上去',
    async () => {
      const { second, sl2, b } = await addedAfterTp1('bk-1586-c1');
      setPrice(103.5);
      await sweepGroup(second.groupId);
      const held = await rowById(sl2);
      // Held at the line the group has, not raised past the price
      expect(line(held)).toBeCloseTo(BREAKEVEN, 6);
      expect(held.state?.breakevenProvisional).toBe(true);
      expect(line(await rowById(b))).toBeCloseTo(BREAKEVEN, 6);
      // Price back above the new line: the next pass raises it
      setPrice(105);
      await monitor.applyBreakeven(second.groupId, 'carried');
      const raised = await rowById(sl2);
      expect(line(raised)).toBeGreaterThan(104);
      expect(line(raised)).toBeLessThan(105);
      expect(raised.state?.breakevenProvisional).toBeUndefined();
      setPrice(1e6);
      await cancelLive();
    },
  );

  t('新线没越过现价 → 照常抬', async () => {
    const { second, sl2 } = await addedAfterTp1('bk-1586-c2');
    setPrice(106);
    await sweepGroup(second.groupId);
    const raised = await rowById(sl2);
    expect(line(raised)).toBeGreaterThan(104);
    expect(raised.state?.breakevenProvisional).toBeUndefined();
    setPrice(1e6);
    await cancelLive();
  });

  t(
    'TP1 后的第一次抬线不受影响：价格已跌回保本线下也照常抬（随后按保本平）',
    async () => {
      await cancelLive();
      const first = await submit('bk-1586-c3', {
        keep: [],
        place: [
          { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
          { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
          { ref: 'sl', side: 'sl', trigger: '95', qty: '0.25' },
        ],
        posQty: 1,
        breakeven: true,
      });
      const b = backstopOf(await groupRows(first.groupId));
      await fillAndFinish(first.ids.get('tp1') as string, '0.5');
      setPrice(99);
      await sweepGroup(first.groupId);
      const armed = await rowById(b.id);
      expect(line(armed)).toBeCloseTo(BREAKEVEN, 6);
      expect(armed.state?.breakevenProvisional).toBeUndefined();
      setPrice(1e6);
      await cancelLive();
    },
  );
});

describe('the line api checks is the line engine writes (#1586 A)', () => {
  t(
    '止盈已成交、组里还没有保本线、价格跌回保本线下：拦下；engine 抬出来的线与 api 算的是同一个数',
    async () => {
      await cancelLive();
      const { perpBreakevenAhead } = await import(
        '../apps/api/src/lib/perp-breakeven-ahead'
      );
      // TP-only set; TP1 fills
      const first = await submit('bk-1586-a', {
        keep: [],
        place: [
          { ref: 'tp1', side: 'tp', trigger: '105', qty: '0.5' },
          { ref: 'tp2', side: 'tp', trigger: '110', qty: '0.5' },
        ],
        posQty: 1,
        breakeven: false,
      });
      await fillAndFinish(first.ids.get('tp1') as string, '0.5');
      const ahead = (price: number) =>
        perpBreakevenAhead({
          client: { getTakerFeeRate: async () => 0.0005 },
          exchange: 'okx',
          scope: SCOPE,
          avgPrice: 100,
          tickSize: 0.01,
          heldRows: [],
          price,
        });
      const below = await ahead(99.5);
      expect(below.line).toBeCloseTo(BREAKEVEN, 6);
      // Nothing held yet: engine would raise, and the stop would fire
      expect(below.hold).toBe(false);
      expect(below.refuse).toBe('line');
      expect((await ahead(101)).refuse).toBeUndefined();
      // With a line held in the group: engine holds it (rule C) — let
      // through; unless the held line itself is past the price (that
      // protection is firing), then refused too
      const held = (price: number) =>
        perpBreakevenAhead({
          client: { getTakerFeeRate: async () => 0.0005 },
          exchange: 'okx',
          scope: SCOPE,
          avgPrice: 104,
          tickSize: 0.01,
          heldRows: [
            {
              spec: { kind: 'sl', positionSide: 'long' },
              state: { breakevenFloor: '100.1' },
            },
          ],
          price,
        });
      const at1035 = await held(103.5);
      expect(at1035.hold).toBe(true);
      expect(at1035.effective).toBeCloseTo(BREAKEVEN, 6);
      expect(at1035.refuse).toBeUndefined();
      expect((await held(100)).refuse).toBe('floor');
      // The same submit, let through: engine writes exactly that line
      const second = await submit('bk-1586-a-b', {
        keep: [
          {
            ref: 'tp2',
            id: first.ids.get('tp2') as string,
            side: 'tp',
            trigger: '110',
            qty: '0.5',
          },
        ],
        place: [{ ref: 'sl', side: 'sl', trigger: '95', qty: '0.5' }],
        posQty: 1,
        breakeven: true,
      });
      await sweepGroup(second.groupId);
      const sl = await rowById(second.ids.get('sl') as string);
      expect(sl.state?.breakevenFloor).toBe(String(below.line));
      await cancelLive();
    },
  );
});

/**
 * Breakeven ladder (#2232 / #2235) through the protection-set editor: a
 * submit after TP1 moves the live legs into a fresh group, and the filled
 * rung (its price) has to travel with them — with only the boolean marker,
 * the next TP fill would put the stop back at breakeven instead of TP1.
 */
describe('breakeven ladder: protection-set regroup carries filled rungs', () => {
  t(
    'TP1 成交后改保护集：新组各腿带 ladderFilledRungs=[110]；新组 TP2 成交 → 止损到 110 − 2 tick',
    async () => {
      await cancelLive();
      const first = await submit('ladder-1', {
        keep: [],
        place: [
          { ref: 'tp1', side: 'tp', trigger: '110', qty: '0.3' },
          { ref: 'tp2', side: 'tp', trigger: '120', qty: '0.3' },
          { ref: 'tp3', side: 'tp', trigger: '130', qty: '0.4' },
          { ref: 'sl', side: 'sl', trigger: '95', qty: '1' },
        ],
        posQty: 1,
        breakeven: true,
        ladder: true,
      });
      const id = (ref: string) => first.ids.get(ref) as string;
      const stop0 = await rowById(id('sl'));
      expect((stop0.spec as { breakevenMode?: string }).breakevenMode).toBe(
        'ladder',
      );

      await fillAndFinish(id('tp1'), '0.3');
      await monitor.applyBreakeven(first.groupId, id('tp1'));
      expect(line(await rowById(id('sl')))).toBeCloseTo(BREAKEVEN, 9);

      // The user nudges TP3: every live leg moves into a new group
      const second = await submit('ladder-2', {
        keep: [
          { ref: 'tp2', id: id('tp2'), side: 'tp', trigger: '120', qty: '0.3' },
          { ref: 'tp3', id: id('tp3'), side: 'tp', trigger: '131', qty: '0.4' },
          { ref: 'sl', id: id('sl'), side: 'sl', trigger: '95', qty: '0.7' },
        ],
        place: [],
        posQty: 0.7,
        breakeven: true,
        ladder: true,
      });
      expect(second.groupId).not.toBe(first.groupId);
      for (const ref of ['tp2', 'tp3', 'sl']) {
        const r = await rowById(id(ref));
        expect(r.groupId).toBe(second.groupId);
        expect(r.state?.breakevenTpFilled).toBe(true);
        expect(r.state?.ladderFilledRungs).toEqual(['110']);
      }

      await fillAndFinish(id('tp2'), '0.3');
      await monitor.applyBreakeven(second.groupId, id('tp2'));
      const s = await rowById(id('sl'));
      expect(line(s)).toBeCloseTo(109.98, 9);
      expect(s.state?.ladderRungApplied).toBe(2);
    },
  );

  t(
    '切回普通保本：换组时止损上的 breakevenMode 被摘掉，档位事实照样带着',
    async () => {
      await cancelLive();
      const first = await submit('ladder-3', {
        keep: [],
        place: [
          { ref: 'tp1', side: 'tp', trigger: '110', qty: '0.3' },
          { ref: 'tp2', side: 'tp', trigger: '120', qty: '0.3' },
          { ref: 'tp3', side: 'tp', trigger: '130', qty: '0.4' },
          { ref: 'sl', side: 'sl', trigger: '95', qty: '1' },
        ],
        posQty: 1,
        breakeven: true,
        ladder: true,
      });
      const id = (ref: string) => first.ids.get(ref) as string;
      await fillAndFinish(id('tp1'), '0.3');
      await submit('ladder-4', {
        keep: [
          { ref: 'tp2', id: id('tp2'), side: 'tp', trigger: '120', qty: '0.3' },
          { ref: 'tp3', id: id('tp3'), side: 'tp', trigger: '130', qty: '0.4' },
          { ref: 'sl', id: id('sl'), side: 'sl', trigger: '95', qty: '0.7' },
        ],
        place: [],
        posQty: 0.7,
        breakeven: true,
      });
      const stop = await rowById(id('sl'));
      expect('breakevenMode' in (stop.spec as object)).toBe(false);
      expect(stop.state?.ladderFilledRungs).toEqual(['110']);
    },
  );
});
