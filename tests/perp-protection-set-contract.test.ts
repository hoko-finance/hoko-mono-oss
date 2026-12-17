/**
 * The api ↔ engine **cross-process contract** (#959) of the protection-set
 * editor (epic #954), real DB (the whole group skips when the DB is
 * unreachable; red outright under `REQUIRE_TEST_INFRA=1`).
 *
 * api writes and engine reads the same `conditional_orders` row, with no
 * shared code in between to keep the two in sync — change api's encoding
 * (`newLegSpec` / `groupLayout` / `regroupSpec` + position group id) and
 * engine's breakeven fee rate, staged reaping and whole-leg reaping quietly
 * change meaning. Here rows are stored with api's real encoding functions
 * and read with engine's real monitor / executor, pinning three things:
 *
 * 1. The breakeven fee rate of position-level legs (no baseLotId, no
 *    sourceOrderId) is weighted by **all in-flight lots of the position**
 *    (#956);
 * 2. After the first TP stage's child fills, engine applies breakeven per
 *    group, with stop line = average price × (1 + opening fee rate + taker);
 * 3. After api regroups (rewriting group_id, revision +1), engine judges
 *    "fully closed" by the **new group** and reaps sibling legs, no longer
 *    counting the old group's terminal legs (the cross-group problem found
 *    in demo trading; see positionProtectionGroupId);
 * 4. A regroup after TP1 already filled (in the old group) carries that fact
 *    (`state.breakevenTpFilled`, written by api's real writePlatformLegs), and
 *    engine's sweep selection ratchets the new group's stops on it right away
 *    — instead of waiting for the next TP in the new group (#1474).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type ConditionalSpec, legEffectiveTriggerPrice } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-protection-set-contract',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '保护集 api↔engine 契约的真库集成测试',
});

const USER = '00000000-0000-4000-8000-00000000c959';
const ACC = '00000000-0000-4000-8000-00000000c95a';
const SYMBOL = 'ETH-USDT-PERP';

type Plan = typeof import('../apps/api/src/lib/perp-protection-set-plan');
type Domain = typeof import('../packages/tpsl-domain/src');
type MonitorMod =
  typeof import('../apps/engine/src/conditional-orders/monitor');
type ExecMod = typeof import('../apps/engine/src/conditional-orders/executor');
type SetMod = typeof import('../apps/api/src/lib/perp-protection-set');
let plan: Plan;
let setMod: SetMod;
let monitorMod: MonitorMod;
let domain: Domain;
/**
 * monitor's private methods (the test drives them directly, without the
 * DB-wide poll / sweep)
 */
type ConditionalRow = Awaited<ReturnType<typeof rowById>>;
type MonitorInternals = {
  /** The breakeven ratchet the monitor owns (breakeven.ts, #1482) */
  breakeven: {
    takerFeeRate: () => Promise<number | undefined>;
    contractTick: () => Promise<number | undefined>;
    perpBreakevenFee(row: ConditionalRow): Promise<number>;
  };
  applyBreakeven(groupId: string, tpRowId: string): Promise<void>;
  reapStagedTpSiblings(row: ConditionalRow): Promise<void>;
  reapOcoSiblings(row: ConditionalRow): Promise<void>;
};
let monitor: MonitorInternals;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

let seq = 0;
function uid(): string {
  seq += 1;
  return `00000000-0000-4000-9959-${seq.toString(16).padStart(12, '0')}`;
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

/**
 * Three lots: 0.1 @ 2000 fee 0.02%, 0.1 @ 2100 fee 0.05%, 0.1 @ 2200 fee
 * 0.08%
 */
const LOTS: [number, number][] = [
  [2000, 0.0002],
  [2100, 0.0005],
  [2200, 0.0008],
];
const POS_QTY = 0.3;
const AVG = (2000 + 2100 + 2200) / 3;

async function seed(): Promise<void> {
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:protection-set-contract',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, simulated)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test', true)
  `);
  for (const [i, [px, rate]] of LOTS.entries()) {
    await conn().execute(sql`
      insert into hoko.position_lots
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         side, margin_mode, source, open_qty, remaining_qty, entry_price,
         entry_fee, fee_currency, opened_at)
      values (${uid()}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL},
              'long', 'cross', 'hoko', '0.1', '0.1', ${String(px)},
              ${String(0.1 * px * rate)}, 'USDT',
              ${new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString()}::timestamptz)
    `);
  }
}

type Row = { id: string; kind: string; status: string; group_id: string };

/**
 * Store a group of position-level legs with api's encoding (the same
 * functions as writePlatformLegs)
 */
async function writeGroup(
  idempotencyKey: string,
  legs: { ref: string; side: 'tp' | 'sl'; trigger: string; qty: string }[],
): Promise<{ groupId: string; ids: Map<string, string> }> {
  const groupId = domain.positionProtectionGroupId({
    accountId: ACC,
    symbol: SYMBOL,
    positionSide: 'long',
    marginMode: 'cross',
    idempotencyKey,
  });
  const pos = {
    side: 'long' as const,
    avgPrice: AVG,
    qty: POS_QTY,
    marginMode: 'cross' as const,
    tickSize: 0.01,
  };
  const layout = plan.groupLayout(legs, pos);
  const ids = new Map<string, string>();
  for (const l of legs) {
    const lay = layout.get(l.ref);
    if (!lay) throw new Error('layout');
    const built = plan.newLegSpec({
      leg: {
        ref: l.ref,
        side: l.side,
        kind: 'fixed',
        trigger: l.trigger,
        qty: l.qty,
        exec: { type: 'market' },
        src: 'mark',
        origin: { type: 'new' },
      },
      pos,
      ratioPct: lay.ratioPct,
      stageIndex: lay.stageIndex,
      breakeven: true,
    });
    if (!built.ok) throw new Error(built.error);
    const id = uid();
    ids.set(l.ref, id);
    await conn().execute(sql`
      insert into hoko.conditional_orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
         status, group_id, client_order_id, spec)
      values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL}, ${l.side},
              'active'::hoko.conditional_status, ${groupId},
              ${`c959-${id.slice(-6)}`}, ${JSON.stringify(built.spec)}::jsonb)
    `);
  }
  return { groupId, ids };
}

/**
 * One exchange-placed child (leg → child linked via the new
 * conditional_order_id column, CHILD_OF_LEG)
 */
async function childFill(legId: string, qty: string): Promise<void> {
  const id = uid();
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, quantity, filled_quantity, status, origin,
       conditional_order_id)
    values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${SYMBOL},
            ${`hk959-${id.slice(-6)}`}, 'sell', 'market', ${qty}, ${qty},
            'filled'::hoko.order_status, 'engine', ${legId})
  `);
}

async function rows(): Promise<Row[]> {
  return [
    ...(await conn().execute(sql`
      select id, kind, status, group_id from hoko.conditional_orders
       where user_id = ${USER} order by id`)),
  ] as unknown as Row[];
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

/** Breakeven line engine computes for these lots (taker pinned at 0.05%) */
const BREAKEVEN =
  AVG *
  (1 +
    LOTS.reduce((n, [px, r]) => n + 0.1 * px * r, 0) /
      LOTS.reduce((n, [px]) => n + 0.1 * px, 0) +
    0.0005);

type BeState = {
  breakevenApplied?: boolean;
  breakevenTpFilled?: boolean;
  /** The ratchet's output since #1487 */
  breakevenFloor?: string;
  /**
   * The pre-#1487 field, read off the raw row only to pin that nothing
   * writes it again (#1510 dropped it from the schema)
   */
  effectiveTriggerPrice?: string;
};
const beState = (r: { state: unknown }) => (r.state ?? {}) as BeState;
/**
 * The line engine closes a fixed leg on (#1487): the user's spec price
 * combined with the breakeven floor, through the one shared reader
 */
const effectiveLine = (r: { spec: unknown; state: unknown }): number =>
  Number(
    legEffectiveTriggerPrice(r.spec as ConditionalSpec, beState(r)) ??
      Number.NaN,
  );

type PlatformOrigin = {
  type: 'existing';
  carrier: 'platform';
  conditionalId: string;
  seen: { revision: number };
};

const fixedLeg = (
  ref: string,
  side: 'tp' | 'sl',
  trigger: string,
  qty: string,
  origin: { type: 'new' } | PlatformOrigin,
) => ({
  ref,
  side,
  kind: 'fixed' as const,
  trigger,
  qty,
  exec: { type: 'market' as const },
  src: 'mark' as const,
  origin,
});

/**
 * One protection-set submit (target = platform) through api's **real**
 * writePlatformLegs, then the removals canceled the way runProtectionPlan
 * does (after the write). Position after TP1: 0.15 left.
 */
async function submit(
  idempotencyKey: string,
  args: {
    keep: {
      ref: string;
      id: string;
      side: 'tp' | 'sl';
      trigger: string;
      /** The user edited this leg in the editor (the plan's `changed`) */
      changed?: boolean;
      /** Per-leg size; defaults to `qty` */
      qty?: string;
    }[];
    place: { ref: string; side: 'tp' | 'sl'; trigger: string }[];
    remove: string[];
    qty: string;
    /** Live position size; defaults to 0.15 (what is left after TP1) */
    posQty?: number;
  },
): Promise<{ groupId: string; ids: Map<string, string> }> {
  const groupId = domain.positionProtectionGroupId({
    accountId: ACC,
    symbol: SYMBOL,
    positionSide: 'long',
    marginMode: 'cross',
    idempotencyKey,
  });
  const pos = {
    side: 'long' as const,
    avgPrice: AVG,
    qty: args.posQty ?? 0.15,
    marginMode: 'cross' as const,
    tickSize: 0.01,
  };
  const regroups: Extract<
    import('../apps/api/src/lib/perp-protection-set-plan').LegOp,
    { op: 'regroup' }
  >[] = [];
  for (const k of args.keep) {
    const r = await rowById(k.id);
    const origin: PlatformOrigin = {
      type: 'existing',
      carrier: 'platform',
      conditionalId: k.id,
      seen: { revision: r.revision },
    };
    regroups.push({
      op: 'regroup' as const,
      leg: fixedLeg(k.ref, k.side, k.trigger, k.qty ?? args.qty, origin),
      origin,
      changed: k.changed ?? false,
    });
  }
  const places = args.place.map((p) =>
    fixedLeg(p.ref, p.side, p.trigger, args.qty, { type: 'new' }),
  );
  const legs = [...regroups.map((g) => g.leg), ...places];
  const layout = plan.groupLayout(legs, pos);
  type Spec = Awaited<ReturnType<typeof rowById>>['spec'];
  const builtSpecs = new Map<string, Spec>();
  for (const p of places) {
    const lay = layout.get(p.ref);
    if (!lay) throw new Error('layout');
    const built = plan.newLegSpec({
      leg: p,
      pos,
      ratioPct: lay.ratioPct,
      stageIndex: lay.stageIndex,
      breakeven: true,
    });
    if (!built.ok) throw new Error(built.error);
    builtSpecs.set(p.ref, built.spec);
  }
  const out = await setMod.writePlatformLegs({
    userId: USER,
    req: {
      exchange: 'okx',
      accountId: ACC,
      symbol: SYMBOL,
      legs,
      remove: [],
      breakeven: true,
      idempotencyKey,
    },
    accountId: ACC,
    groupId,
    pos,
    layout,
    builtSpecs,
    renew: async () => true,
    priorIds: [...args.keep.map((k) => k.id), ...args.remove],
    scope: {
      userId: USER,
      accountId: ACC,
      symbol: SYMBOL,
      side: 'long',
      marginMode: 'cross',
    },
    places,
    replacements: [],
    regroups,
  });
  const ids = new Map<string, string>();
  for (const [ref, r] of out) {
    if (!r.ok) throw new Error(`write ${ref}: ${r.error}`);
    if (r.id) ids.set(ref, r.id);
  }
  for (const id of args.remove) {
    await conn().execute(sql`
      update hoko.conditional_orders set status = 'canceled'
       where id = ${id}`);
  }
  return { groupId, ids };
}

/**
 * What engine's breakevenSweep would ratchet this round, restricted to one
 * group (the real sweep scans the whole table, and other fixtures in a shared
 * dev DB must not be touched): the same candidate predicate, the same TP-fill
 * read and the real selection function, then applyBreakeven per due group
 */
async function sweepGroup(groupId: string): Promise<string[]> {
  const pendingSl = [
    ...(await conn().execute(sql`
      select group_id as "groupId", state from hoko.conditional_orders
       where group_id = ${groupId} and kind = 'sl'
         and status in ('pending','active')
         and spec->>'breakevenAfterTp' = 'true'
         and coalesce(state->>'breakevenApplied', 'false') <> 'true'`)),
  ] as unknown as { groupId: string; state: BeState | null }[];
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

async function cancelLive(): Promise<void> {
  await conn().execute(sql`
    update hoko.conditional_orders set status = 'canceled'
     where user_id = ${USER} and status = 'active'`);
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await seed();
  plan = await import('../apps/api/src/lib/perp-protection-set-plan');
  domain = await import('../packages/tpsl-domain/src');
  setMod = await import('../apps/api/src/lib/perp-protection-set');
  monitorMod = (await import(
    '../apps/engine/src/conditional-orders/monitor'
  )) as MonitorMod;
  const { ConditionalOrderMonitor } = monitorMod;
  const { ConditionalExecutor } = (await import(
    '../apps/engine/src/conditional-orders/executor'
  )) as ExecMod;
  monitor = new ConditionalOrderMonitor(
    {} as never,
    new ConditionalExecutor(),
  ) as unknown as MonitorInternals;
  // The taker fee rate is a private exchange read: the contract tests the
  // lot half, so this side is pinned at 0.05%
  monitor.breakeven.takerFeeRate = async () => 0.0005;
  // The contract tick (#1542) comes from a public REST read; pin it so the
  // ratchet never leaves the process
  monitor.breakeven.contractTick = async () => 0.01;
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('protection set api↔engine contract', () => {
  t('仓位级止损的保本费率 = 整仓在途批次按名义额加权（#956）', async () => {
    const { ids } = await writeGroup('k-fee', [
      { ref: 'sl', side: 'sl', trigger: '1900', qty: '0.3' },
      { ref: 'tp', side: 'tp', trigger: '2300', qty: '0.15' },
    ]);
    const sl = await rowById(ids.get('sl') as string);
    const fee = sl.spec.kind === 'sl' ? sl.spec : undefined;
    expect(fee?.baseLotId).toBeUndefined();
    expect(sl.sourceOrderId).toBeNull();
    const weighted =
      LOTS.reduce((n, [px, r]) => n + 0.1 * px * r, 0) /
      LOTS.reduce((n, [px]) => n + 0.1 * px, 0);
    const pct = await monitor.breakeven.perpBreakevenFee(sl);
    expect(pct).toBeCloseTo((weighted + 0.0005) * 100, 10);
    await conn().execute(sql`
      update hoko.conditional_orders set status = 'canceled'
       where user_id = ${USER} and status = 'active'`);
  });

  t(
    '首档止盈子单成交 → engine 按组保本：止损线 = 均价 ×(1 + 开仓费率 + taker)',
    async () => {
      const { groupId, ids } = await writeGroup('k-be', [
        { ref: 'sl', side: 'sl', trigger: '1900', qty: '0.3' },
        { ref: 'tp1', side: 'tp', trigger: '2300', qty: '0.15' },
        { ref: 'tp2', side: 'tp', trigger: '2400', qty: '0.15' },
      ]);
      await childFill(ids.get('tp1') as string, '0.15');
      await monitor.applyBreakeven(groupId, ids.get('tp1') as string);
      const sl = await rowById(ids.get('sl') as string);
      const st = beState(sl);
      const weighted =
        LOTS.reduce((n, [px, r]) => n + 0.1 * px * r, 0) /
        LOTS.reduce((n, [px]) => n + 0.1 * px, 0);
      expect(st.breakevenApplied).toBe(true);
      // #1487: the ratchet writes only the floor; the user's 1900 stays in spec
      expect(Number(st.breakevenFloor)).toBeCloseTo(
        AVG * (1 + weighted + 0.0005),
        1,
      );
      expect(st.effectiveTriggerPrice).toBeUndefined();
      expect((sl.spec as { trigger?: { price?: string } }).trigger?.price).toBe(
        '1900',
      );
      expect(effectiveLine(sl)).toBeCloseTo(AVG * (1 + weighted + 0.0005), 1);
      await conn().execute(sql`
      update hoko.conditional_orders set status = 'canceled'
       where user_id = ${USER} and status = 'active'`);
    },
  );

  t(
    '并组后按新组判平满：旧组已终态腿的成交不算进来，新组平满才收割兄弟腿',
    async () => {
      // Old group (previous submission): one TP already closed 0.3 (whole
      // position), terminal
      const old = await writeGroup('k-old', [
        { ref: 'tp', side: 'tp', trigger: '2300', qty: '0.3' },
      ]);
      await childFill(old.ids.get('tp') as string, '0.3');
      await conn().execute(sql`
      update hoko.conditional_orders set status = 'done'
       where id = ${old.ids.get('tp') as string}`);
      // This submission: SL + two TP stages, a new group
      const cur = await writeGroup('k-new', [
        { ref: 'sl', side: 'sl', trigger: '1900', qty: '0.3' },
        { ref: 'tp1', side: 'tp', trigger: '2300', qty: '0.15' },
        { ref: 'tp2', side: 'tp', trigger: '2400', qty: '0.15' },
      ]);
      expect(cur.groupId).not.toBe(old.groupId);
      // The first stage closed 0.15: the new group isn't fully closed (the
      // old group's 0.3 must not count), sibling legs all remain
      await childFill(cur.ids.get('tp1') as string, '0.15');
      await conn().execute(sql`
      update hoko.conditional_orders set status = 'done'
       where id = ${cur.ids.get('tp1') as string}`);
      await monitor.reapStagedTpSiblings(
        await rowById(cur.ids.get('tp1') as string),
      );
      let live = (await rows()).filter(
        (r) => r.group_id === cur.groupId && r.status === 'active',
      );
      expect(live.map((r) => r.kind).sort()).toEqual(['sl', 'tp']);

      // api regroups (next submission, regroupSpec + rewrite group_id,
      // revision +1): the two live legs move into the new group
      const next = domain.positionProtectionGroupId({
        accountId: ACC,
        symbol: SYMBOL,
        positionSide: 'long',
        marginMode: 'cross',
        idempotencyKey: 'k-regroup',
      });
      const pos = {
        side: 'long' as const,
        avgPrice: AVG,
        qty: 0.15,
        marginMode: 'cross' as const,
        tickSize: 0.01,
      };
      const layout = plan.groupLayout(
        [
          { ref: 'sl', side: 'sl', qty: '0.15', trigger: '1900' },
          { ref: 'tp2', side: 'tp', qty: '0.15', trigger: '2400' },
        ],
        pos,
      );
      for (const ref of ['sl', 'tp2'] as const) {
        const r = await rowById(cur.ids.get(ref) as string);
        const lay = layout.get(ref);
        const spec = plan.regroupSpec({
          spec: r.spec,
          pos,
          ratioPct: lay?.ratioPct ?? '100',
          stageIndex: lay?.stageIndex,
          breakeven: true,
        });
        await conn().execute(sql`
        update hoko.conditional_orders
           set spec = ${JSON.stringify(spec)}::jsonb, group_id = ${next},
               revision = revision + 1
         where id = ${r.id} and revision = ${r.revision}`);
      }
      // The second stage closes the remaining 0.15 → the new group (base
      // 0.15) is fully closed → reap the stop-loss
      await childFill(cur.ids.get('tp2') as string, '0.15');
      await conn().execute(sql`
      update hoko.conditional_orders set status = 'done'
       where id = ${cur.ids.get('tp2') as string}`);
      await monitor.reapOcoSiblings(
        await rowById(cur.ids.get('tp2') as string),
      );
      live = (await rows()).filter((r) => r.status === 'active');
      expect(live).toEqual([]);
      const sl = await rowById(cur.ids.get('sl') as string);
      expect(sl.status).toBe('canceled');
      expect(sl.groupId).toBe(next);
    },
  );
});

describe('regroup after TP1 filled carries breakeven (#1474)', () => {
  /** TP1 of the original group closes 0.15 of the 0.3 position */
  async function afterTp1(key: string) {
    const g = await writeGroup(key, [
      { ref: 'sl', side: 'sl', trigger: '1900', qty: '0.3' },
      { ref: 'tp1', side: 'tp', trigger: '2300', qty: '0.15' },
      { ref: 'tp2', side: 'tp', trigger: '2400', qty: '0.15' },
    ]);
    await childFill(g.ids.get('tp1') as string, '0.15');
    await conn().execute(sql`
      update hoko.conditional_orders set status = 'done'
       where id = ${g.ids.get('tp1') as string}`);
    return g;
  }

  t(
    '已保本的旧止损保留 + 新加止损：新止损当场抬到保本；旧的不二次抬，高于保本的用户价不动',
    async () => {
      const g = await afterTp1('k-1474-a');
      await monitor.applyBreakeven(g.groupId, g.ids.get('tp1') as string);
      const oldSl = await rowById(g.ids.get('sl') as string);
      // The panel shows (and the editor seeds) the effective line
      const oldLine = String(effectiveLine(oldSl));
      const oldFloor = beState(oldSl).breakevenFloor;
      expect(beState(oldSl).breakevenApplied).toBe(true);
      expect(Number(oldFloor)).toBeCloseTo(BREAKEVEN, 1);

      const next = await submit('k-1474-a2', {
        keep: [
          { ref: 'sl', id: oldSl.id, side: 'sl', trigger: oldLine },
          {
            ref: 'tp2',
            id: g.ids.get('tp2') as string,
            side: 'tp',
            trigger: '2400',
          },
        ],
        place: [
          { ref: 'slNew', side: 'sl', trigger: '1950' },
          // User-set line above breakeven: the ratchet must leave it alone
          { ref: 'slHigh', side: 'sl', trigger: '2150' },
        ],
        remove: [],
        qty: '0.05',
      });
      expect(next.groupId).not.toBe(g.groupId);
      const slNew0 = await rowById(next.ids.get('slNew') as string);
      expect(slNew0.groupId).toBe(next.groupId);
      expect(beState(slNew0).breakevenTpFilled).toBe(true);
      expect(beState(slNew0).breakevenApplied).toBeUndefined();

      // No TP in the new group has fills: before #1474 nothing was due here
      expect(await sweepGroup(next.groupId)).toEqual(['carried']);

      const slNew = await rowById(next.ids.get('slNew') as string);
      expect(beState(slNew).breakevenApplied).toBe(true);
      expect(effectiveLine(slNew)).toBeCloseTo(BREAKEVEN, 1);
      const slHigh = await rowById(next.ids.get('slHigh') as string);
      expect(beState(slHigh).breakevenApplied).toBe(true);
      // #1487: the floor is the pure breakeven price; the user's higher line
      // stays in spec and wins on read
      expect(Number(beState(slHigh).breakevenFloor)).toBeCloseTo(BREAKEVEN, 1);
      expect(effectiveLine(slHigh)).toBe(2150);
      // The already-ratcheted stop kept its state through the regroup and was
      // not lifted a second time (one revision bump = the regroup itself)
      const oldAfter = await rowById(oldSl.id);
      expect(oldAfter.groupId).toBe(next.groupId);
      expect(beState(oldAfter).breakevenFloor).toBe(oldFloor);
      expect(effectiveLine(oldAfter)).toBe(Number(oldLine));
      expect(oldAfter.revision).toBe(oldSl.revision + 1);
      await cancelLive();
    },
  );

  t(
    '旧止损全删、只加新止损（TP1 已成交、还没抬过保本）：证据取自旧组的止盈成交，连改两次也不丢',
    async () => {
      const g = await afterTp1('k-1474-b');
      const tp2 = g.ids.get('tp2') as string;
      const next = await submit('k-1474-b2', {
        keep: [{ ref: 'tp2', id: tp2, side: 'tp', trigger: '2400' }],
        place: [{ ref: 'slNew', side: 'sl', trigger: '1950' }],
        remove: [g.ids.get('sl') as string],
        qty: '0.15',
      });
      expect((await rowById(g.ids.get('sl') as string)).status).toBe(
        'canceled',
      );
      // The surviving TP carries the fact too (read back by the next submit)
      expect(beState(await rowById(tp2)).breakevenTpFilled).toBe(true);
      expect(await sweepGroup(next.groupId)).toEqual(['carried']);
      const slNew = await rowById(next.ids.get('slNew') as string);
      expect(beState(slNew).breakevenApplied).toBe(true);
      expect(effectiveLine(slNew)).toBeCloseTo(BREAKEVEN, 1);

      // Chain: another submit before anything else fills. TP1's group is no
      // longer referenced by any live leg; the fact must come from the legs
      const third = await submit('k-1474-b3', {
        keep: [{ ref: 'tp2', id: tp2, side: 'tp', trigger: '2400' }],
        place: [{ ref: 'slThird', side: 'sl', trigger: '1960' }],
        remove: [slNew.id],
        qty: '0.15',
      });
      expect(await sweepGroup(third.groupId)).toEqual(['carried']);
      const slThird = await rowById(third.ids.get('slThird') as string);
      expect(effectiveLine(slThird)).toBeCloseTo(BREAKEVEN, 1);
      await cancelLive();
    },
  );

  t('从未有止盈成交：并组不写标记，新止损不抬（行为不变）', async () => {
    const g = await writeGroup('k-1474-c', [
      { ref: 'sl', side: 'sl', trigger: '1900', qty: '0.3' },
      { ref: 'tp1', side: 'tp', trigger: '2300', qty: '0.15' },
    ]);
    const next = await submit('k-1474-c2', {
      keep: [
        {
          ref: 'tp1',
          id: g.ids.get('tp1') as string,
          side: 'tp',
          trigger: '2300',
        },
      ],
      place: [{ ref: 'slNew', side: 'sl', trigger: '1950' }],
      remove: [g.ids.get('sl') as string],
      qty: '0.15',
    });
    const slNew = await rowById(next.ids.get('slNew') as string);
    expect(beState(slNew).breakevenTpFilled).toBeUndefined();
    expect(await sweepGroup(next.groupId)).toEqual([]);
    expect(beState(await rowById(slNew.id)).breakevenApplied).toBeUndefined();
    await cancelLive();
  });
});

/**
 * Breakeven fires on **a TP leg's fill**, not on a price stored when
 * breakeven was set (`breakevenDueGroups`: "a TP leg in the group really has
 * fills"). So moving TP1 moves the moment breakeven happens with it, and
 * cancelling TP1 hands the job to the next TP left in the group. Pinned here
 * because the question came up from use: "after I move TP1, does breakeven
 * still fire at the old TP1 price?" — no; and "what if TP1 is cancelled?"
 */
describe('breakeven follows the live TP legs, not the TP1 price at set time', () => {
  const POS = 0.3;
  /** SL 100% + TP1 0.1 @2300 + TP2 0.1 @2400, breakeven on, no TP filled */
  async function base(key: string) {
    return writeGroup(key, [
      { ref: 'sl', side: 'sl', trigger: '1900', qty: '0.3' },
      { ref: 'tp1', side: 'tp', trigger: '2300', qty: '0.1' },
      { ref: 'tp2', side: 'tp', trigger: '2400', qty: '0.1' },
    ]);
  }
  const triggerOf = (r: { spec: unknown; state: unknown }) =>
    legEffectiveTriggerPrice(r.spec as ConditionalSpec, beState(r));

  t(
    '编辑器把首档止盈从 2300 改到 2250：同一行原地改价，保本只在这一行成交后触发，旧价 2300 不留痕',
    async () => {
      const g = await base('k-be-amend');
      const tp1 = g.ids.get('tp1') as string;
      const tp2 = g.ids.get('tp2') as string;
      const sl = g.ids.get('sl') as string;
      const next = await submit('k-be-amend2', {
        keep: [
          { ref: 'sl', id: sl, side: 'sl', trigger: '1900', qty: '0.3' },
          { ref: 'tp1', id: tp1, side: 'tp', trigger: '2250', changed: true },
          { ref: 'tp2', id: tp2, side: 'tp', trigger: '2400' },
        ],
        place: [],
        remove: [],
        qty: '0.1',
        posQty: POS,
      });
      // Same row, moved into the new group, line now 2250 (what engine reads)
      expect(next.ids.get('tp1')).toBe(tp1);
      const tp1Row = await rowById(tp1);
      expect(tp1Row.groupId).toBe(next.groupId);
      expect(triggerOf(tp1Row)).toBe('2250');
      expect(JSON.stringify(tp1Row.spec)).not.toContain('2300');
      // Nothing on the stop remembers a TP price
      const slRow = await rowById(sl);
      expect(slRow.groupId).toBe(next.groupId);
      expect(JSON.stringify(slRow.spec)).not.toContain('2300');
      expect(JSON.stringify(slRow.state ?? {})).not.toContain('2300');
      expect(beState(slRow).breakevenTpFilled).toBeUndefined();

      // No TP has filled: nothing is due, whatever the price did
      expect(await sweepGroup(next.groupId)).toEqual([]);
      expect(effectiveLine(await rowById(sl))).toBe(1900);

      // TP1 (at its new 2250) fills → breakeven, triggered by that row
      await childFill(tp1, '0.1');
      expect(await sweepGroup(next.groupId)).toEqual([tp1]);
      const after = await rowById(sl);
      expect(beState(after).breakevenApplied).toBe(true);
      expect(effectiveLine(after)).toBeCloseTo(BREAKEVEN, 1);
      await cancelLive();
    },
  );

  t(
    '编辑器删掉首档止盈：保本留着，改由剩下的止盈（原第二档）成交触发',
    async () => {
      const g = await base('k-be-drop');
      const tp1 = g.ids.get('tp1') as string;
      const tp2 = g.ids.get('tp2') as string;
      const sl = g.ids.get('sl') as string;
      // The editor's own check: one TP of 0.1 left on a 0.3 position is
      // still a valid breakeven set (something is left after it fills)
      expect(
        plan.validateRequest({
          req: {
            exchange: 'okx',
            accountId: ACC,
            symbol: SYMBOL,
            legs: [
              fixedLeg('sl', 'sl', '1900', '0.3', { type: 'new' }),
              fixedLeg('tp2', 'tp', '2400', '0.1', { type: 'new' }),
            ],
            remove: [],
            breakeven: true,
            idempotencyKey: 'k-be-drop-v',
          },
          positionQty: POS,
          exchange: 'okx',
          target: 'platform',
          tpFilled: false,
          positionSide: 'long',
        }),
      ).toBeUndefined();
      const next = await submit('k-be-drop2', {
        keep: [
          { ref: 'sl', id: sl, side: 'sl', trigger: '1900', qty: '0.3' },
          { ref: 'tp2', id: tp2, side: 'tp', trigger: '2400' },
        ],
        place: [],
        remove: [tp1],
        qty: '0.1',
        posQty: POS,
      });
      expect((await rowById(tp1)).status).toBe('canceled');
      const slRow = await rowById(sl);
      expect(slRow.groupId).toBe(next.groupId);
      expect(
        (slRow.spec as { breakevenAfterTp?: boolean }).breakevenAfterTp,
      ).toBe(true);
      expect(await sweepGroup(next.groupId)).toEqual([]);

      await childFill(tp2, '0.1');
      expect(await sweepGroup(next.groupId)).toEqual([tp2]);
      expect(effectiveLine(await rowById(sl))).toBeCloseTo(BREAKEVEN, 1);
      await cancelLive();
    },
  );

  t(
    '订单页单腿撤掉首档止盈（不经编辑器）：组不变，保本同样改由第二档成交触发',
    async () => {
      const g = await base('k-be-leg-cancel');
      const tp1 = g.ids.get('tp1') as string;
      const tp2 = g.ids.get('tp2') as string;
      const sl = g.ids.get('sl') as string;
      const { cancelConditionalOrder } = await import(
        '../apps/api/src/lib/conditional-orders'
      );
      expect(
        await cancelConditionalOrder(USER, tp1, { refusePositionSet: true }),
      ).toEqual({ ok: true });
      expect((await rowById(tp1)).status).toBe('canceled');
      expect(await sweepGroup(g.groupId)).toEqual([]);

      await childFill(tp2, '0.1');
      expect(await sweepGroup(g.groupId)).toEqual([tp2]);
      expect(effectiveLine(await rowById(sl))).toBeCloseTo(BREAKEVEN, 1);
      await cancelLive();
    },
  );

  t(
    '唯一一档止盈被撤：编辑器拒绝带保本提交（breakeven_without_tp）；单腿撤的话止损永远停在用户价，不会被抬',
    async () => {
      expect(
        plan.validateRequest({
          req: {
            exchange: 'okx',
            accountId: ACC,
            symbol: SYMBOL,
            legs: [fixedLeg('sl', 'sl', '1900', '0.3', { type: 'new' })],
            remove: [],
            breakeven: true,
            idempotencyKey: 'k-be-only-v',
          },
          positionQty: POS,
          exchange: 'okx',
          target: 'platform',
          tpFilled: false,
          positionSide: 'long',
        }),
      ).toBe('breakeven_without_tp');

      const g = await writeGroup('k-be-only', [
        { ref: 'sl', side: 'sl', trigger: '1900', qty: '0.3' },
        { ref: 'tp1', side: 'tp', trigger: '2300', qty: '0.1' },
      ]);
      const { cancelConditionalOrder } = await import(
        '../apps/api/src/lib/conditional-orders'
      );
      await cancelConditionalOrder(USER, g.ids.get('tp1') as string, {
        refusePositionSet: true,
      });
      expect(await sweepGroup(g.groupId)).toEqual([]);
      const slRow = await rowById(g.ids.get('sl') as string);
      expect(beState(slRow).breakevenApplied).toBeUndefined();
      expect(effectiveLine(slRow)).toBe(1900);
      await cancelLive();
    },
  );
});
