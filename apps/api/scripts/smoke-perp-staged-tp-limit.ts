/**
 * Smoke test (Issue #696): perp **staged TP tiers** executed as limit orders,
 * run on real demo trading.
 *
 * ## What part it verifies
 * Lowering admits staged TP tiers with `exec: 'limit'`; the planner writes
 * them as platform-side GTC limit close orders (same price-offset semantics
 * as single-tier legs), and engine executes them via the existing limit
 * execution and TTL path:
 *
 *   L1 fills: tier 1 at +1% closes 50% with a 1.2% limit offset (order price
 *      ≈ anchor ×0.998, below market, fills on placement) → the child order
 *      is a GTC limit reduceOnly with TTL and closes 50%; tier 2 (market)
 *      closes the remainder → group fully closed, SL reaped;
 *   L2 rests unfilled: tier 1 with offset 0 (order price = trigger price ≈
 *      anchor +1%, above market, rests) → position unchanged; manually run a
 *      TTL expiry once (monitor.ttlExpireRow, a real cancel) → the leg is
 *      revived from done to active (protection_order_expired) → on reaching
 *      the price again, a new generation places a second order (user's call:
 *      keep rearmAfterLegExpired, don't switch to market).
 *
 * ## Why drive the monitor ourselves (same as smoke-perp-staged-trailing)
 * `poll()` / `ttlScan()` scan the whole DB and would act on every user's legs
 * and in-flight orders in it. This script builds its own Tracked, swaps
 * PriceBus for a stub with injectable prices, and calls `checkActivation` /
 * `evaluate` / `ttlExpireRow` only on **rows it created**. The whole path
 * after triggering (CAS → real order → settle → reap / cancel → revive) is
 * real.
 *
 * ## Safety boundaries
 * - Runs only on accounts with `simulated=true`; `--account` is required (via
 *   scripts/lib/script-accounts);
 * - **Stop any external engine before running**: its poll / ttlScan would
 *   race this script into double execution;
 * - **The contract must have no position at startup**: cleanup closes the
 *   contract's whole position, and this gate ensures it only closes what we
 *   opened;
 * - The L2 limit sell resting above market is cancelled by the script itself
 *   via TTL (both orders), nothing left on the exchange;
 * - Cleanup: every conditional order that appeared this run is finalized +
 *   the position is closed, then self-verified after a dozen-odd seconds.
 *   Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-staged-tp-limit.ts \
 *         --account=<uuid> [--symbol=ETH-USDT-PERP] [--fill]
 */
import { schema } from '@hoko/db';
import {
  type ConditionalSpec,
  deriveTemplateFlags,
  type PerpTpslRule,
  planRulesToSpecs,
} from '@hoko/schemas';
import { and, eq, inArray } from 'drizzle-orm';
// The single-leg notation / view these checks are written in: test and
// script kit, not runtime (#1619)
import { lowerPerpRules } from '../../../packages/schemas/src/planners/legs-testkit';
import { ConditionalExecutor } from '../../engine/src/conditional-orders/executor';
import { ConditionalOrderMonitor } from '../../engine/src/conditional-orders/monitor';
import {
  type AccountRow,
  privateClientFor,
} from '../../engine/src/lib/clients';
import { PriceBus } from '../../engine/src/market-data/price-bus';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { syncPerpActivity } from '../src/lib/perp-activity';
import {
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { legShownLine } from './lib/leg-lines';
import { requireScriptAccounts } from './lib/script-accounts';

const { conditionalOrders, orders, tpslTemplates } = schema;

const SYMBOL =
  process.argv.find((a) => a.startsWith('--symbol='))?.split('=')[1] ??
  'ETH-USDT-PERP';
const FILL = process.argv.includes('--fill');

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) pass++;
  else failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Explicitly named, refuses the prod DB, refuses live (#679); this script
// offers no --allow-live escape hatch: phase 2 really opens a position
const [account] = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/smoke-perp-staged-tp-limit.ts --account=<id> [--symbol=ETH-USDT-PERP] [--fill]',
  exchanges: ['okx', 'bitget'],
});
if (account?.simulated !== true || account.status !== 'active') {
  console.error('只在状态正常的模拟盘账户上运行');
  process.exit(1);
}
const EXCHANGE = account.exchange as 'okx' | 'bitget';
const userId = account.userId;
console.log(
  `=== ${EXCHANGE} 模拟盘 ${SYMBOL} account=${account.id} fill=${FILL} ===\n`,
);

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const tick = meta.tickSize;
const lot = meta.lotSize;
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker({
  exchange: EXCHANGE,
  marketType: 'perp',
  symbol: SYMBOL,
});
const mark = Number(ticker.markPrice ?? ticker.last);
if (!(mark > 0)) {
  console.error('取不到标记价');
  process.exit(1);
}
console.log(`  tick=${tick} lot=${lot} 标记价=${mark}`);
const withinLots = (a: number, b: number, n = 0.5) =>
  Math.abs(a - b) <= lot * n + 1e-12;

async function rulesTemplate(
  name: string,
  rules: PerpTpslRule[],
): Promise<typeof tpslTemplates.$inferSelect> {
  const found = await db.query.tpslTemplates.findFirst({
    where: and(
      eq(tpslTemplates.userId, userId),
      eq(tpslTemplates.scope, 'perp'),
      eq(tpslTemplates.name, name),
    ),
  });
  if (found) return found;
  const [row] = await db
    .insert(tpslTemplates)
    .values({
      userId,
      name,
      scope: 'perp',
      mode: 'all',
      breakevenAfterTp: false,
      rules,
      triggerPriceType: 'mark',
      ...deriveTemplateFlags({ rules }),
    })
    .returning();
  if (!row) throw new Error(`模板 ${name} 创建失败`);
  return row;
}
const rulesWith = (offsetPct: string): PerpTpslRule[] => [
  {
    kind: 'fixed',
    side: 'tp',
    basis: 'change',
    value: '1',
    ratio: '50',
    exec: 'limit',
    offsetPct,
  },
  {
    kind: 'fixed',
    side: 'tp',
    basis: 'change',
    value: '2',
    ratio: '50',
    exec: 'market',
  },
  {
    kind: 'fixed',
    side: 'sl',
    basis: 'change',
    value: '3',
    ratio: '100',
    exec: 'market',
  },
];
/**
 * L1: offset 1.2% → order price ≈ anchor ×1.01×0.988 ≈ anchor ×0.998, below
 * market, fills on placement
 */
const l1Rules = rulesWith('1.2');
/**
 * L2: offset 0 → order price = trigger price ≈ anchor +1%, above market,
 * rests unfilled
 */
const l2Rules = rulesWith('0');

// =====================================================================
// Phase 1: lowering + planning (no position opened)
// =====================================================================
console.log('\n--- 阶段 1：降格与规划 ---');
{
  const lowered = lowerPerpRules({ rules: l1Rules, triggerPriceType: 'mark' });
  check(
    'P1 止盈分批带限价：降格放行，第一档带 execution=limit + 让价',
    lowered.ok &&
      JSON.stringify(lowered.rules.takeProfit?.stages) ===
        JSON.stringify([
          { value: '1', ratio: '50', execution: 'limit', limitOffset: '1.2' },
          { value: '2', ratio: '50' },
        ]),
    JSON.stringify(lowered.ok ? lowered.rules.takeProfit : lowered),
  );
  // The platform planner the product uses (#1491: `planRulesToSpecs`; the
  // single-leg planner this used to call is gone)
  const out = planRulesToSpecs(l1Rules, {
    market: 'perp',
    side: 'buy',
    source: 'mark',
    anchorPrice: String(mark),
    tickSize: tick,
  });
  const planned = out.ok ? out : { specs: [], skipped: [] };
  const tps = planned.specs.filter((s) => s.kind === 'tp') as Extract<
    ConditionalSpec,
    { kind: 'tp' }
  >[];
  check(
    'P2 规划：第一档 GTC 限价（让价 1.2），第二档与止损市价',
    tps[0]?.execution.type === 'limit' &&
      tps[0].execution.limitOffsetPct === '1.2' &&
      tps[1]?.execution.type === 'market' &&
      planned.specs.find((s) => s.kind === 'sl')?.kind === 'sl',
    JSON.stringify(
      planned.specs.map((s) => [s.kind, 'execution' in s ? s.execution : null]),
    ),
  );
  const slLimit = lowerPerpRules({
    rules: [
      {
        ...(l1Rules[2] as PerpTpslRule),
        ratio: '50',
        exec: 'limit',
      } as PerpTpslRule,
      {
        ...(l1Rules[2] as PerpTpslRule),
        value: '5',
        ratio: '50',
      } as PerpTpslRule,
    ],
    triggerPriceType: 'mark',
  });
  check(
    'P3 止损分批带限价仍拒',
    !slLimit.ok && slLimit.reason === 'staged_limit_unsupported',
    JSON.stringify(slLimit),
  );
}

// =====================================================================
// Phase 2: real path
// =====================================================================
const createdConditionals = new Set<string>();
const preexisting = new Set<string>();
let snapshotOk = false;

async function livePosition(): Promise<
  { side: string; qty: number } | undefined
> {
  const client = privateClientFor(account as AccountRow);
  try {
    const positions = await client.getPositions('perp');
    const p = positions.find(
      (x) => x.ref.symbol === SYMBOL && Number(x.quantity) > 0,
    );
    return p ? { side: p.side, qty: Number(p.quantity) } : undefined;
  } finally {
    await client.close().catch(() => {});
  }
}
async function waitPosition(
  want: 'open' | 'flat' | { qty: number },
  timeoutMs = 30_000,
): Promise<{ side: string; qty: number } | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const p = await livePosition();
    const ok =
      want === 'open'
        ? p !== undefined
        : want === 'flat'
          ? p === undefined
          : p !== undefined && withinLots(p.qty, want.qty);
    if (ok || Date.now() > deadline) return p;
    await sleep(2_000);
  }
}
async function legRow(id: string) {
  return db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, id),
  });
}
const specOf = (r?: { spec: ConditionalSpec } | null) =>
  (r?.spec ?? {}) as Partial<Extract<ConditionalSpec, { kind: 'tp' | 'sl' }>>;
async function children(legId: string) {
  return db.query.orders.findMany({
    where: eq(orders.conditionalOrderId, legId),
    orderBy: (o, { asc }) => [asc(o.createdAt)],
  });
}

async function cleanup(): Promise<void> {
  console.log('\n--- 收尾 ---');
  if (snapshotOk) {
    const now = await db.query.conditionalOrders.findMany({
      where: and(
        eq(conditionalOrders.exchangeAccountId, account?.id ?? ''),
        eq(conditionalOrders.symbol, SYMBOL),
      ),
      columns: { id: true },
    });
    for (const r of now) {
      if (!preexisting.has(r.id)) createdConditionals.add(r.id);
    }
  }
  if (createdConditionals.size) {
    await db
      .update(conditionalOrders)
      .set({ status: 'canceled', error: 'smoke_cleanup' })
      .where(
        and(
          inArray(conditionalOrders.id, [...createdConditionals]),
          inArray(conditionalOrders.status, ['pending', 'active', 'triggered']),
        ),
      );
    console.log(`  条件单终态化（本轮新建 ${createdConditionals.size} 条）`);
  }
  const pos = await waitPosition('open', 20_000);
  if (pos) {
    const r = await closePerpPosition(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      positionSide: pos.side as 'long' | 'short',
      execution: 'market',
    });
    console.log(
      `  平仓 ${pos.side} ${pos.qty}: ${r.ok ? 'ok' : JSON.stringify(r)}`,
    );
  }
  const still = await waitPosition('flat', 45_000);
  check(
    '收尾自查：仓位已平回',
    still === undefined,
    still ? JSON.stringify(still) : '',
  );
  const live = createdConditionals.size
    ? await db.query.conditionalOrders.findMany({
        where: and(
          inArray(conditionalOrders.id, [...createdConditionals]),
          inArray(conditionalOrders.status, ['pending', 'active', 'triggered']),
        ),
      })
    : [];
  check(
    '收尾自查：本轮建的条件单无在途',
    live.length === 0,
    `残留 ${live.length}`,
  );
  const openKids = createdConditionals.size
    ? await db.query.orders.findMany({
        where: and(
          inArray(orders.conditionalOrderId, [...createdConditionals]),
          inArray(orders.status, ['pending', 'open', 'partiallyFilled']),
        ),
      })
    : [];
  check(
    '收尾自查：本轮代发的子单无在途（L2 的限价单都撤掉了）',
    openKids.length === 0,
    openKids.map((o) => `${o.id}:${o.status}`).join(','),
  );
}

async function phase2(): Promise<void> {
  console.log('\n--- 阶段 2：真实链路 ---');
  const snap = await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.exchangeAccountId, account?.id ?? ''),
      eq(conditionalOrders.symbol, SYMBOL),
    ),
    columns: { id: true },
  });
  for (const r of snap) preexisting.add(r.id);
  snapshotOk = true;
  const before = await livePosition();
  if (before) {
    console.error(
      `启动闸：${SYMBOL} 已有持仓（${before.side} ${before.qty}），拒跑——收尾平的是整仓`,
    );
    process.exit(1);
  }
  const t1 = await rulesTemplate('smoke #696 分批限价（让价 1.2）', l1Rules);
  const t2 = await rulesTemplate('smoke #696 分批限价（让价 0）', l2Rules);

  let stubPrice = mark;
  const bus = new PriceBus();
  const busStub = bus as unknown as {
    lastTicker: (...a: unknown[]) => unknown;
    subscribeTicker: (...a: unknown[]) => () => void;
  };
  busStub.lastTicker = () => ({
    ref: { exchange: EXCHANGE, marketType: 'perp', symbol: SYMBOL },
    last: String(stubPrice),
    bid: String(stubPrice),
    ask: String(stubPrice),
    markPrice: String(stubPrice),
    volume24h: '0',
    change24hPct: '0',
    ts: Date.now(),
  });
  busStub.subscribeTicker = () => () => {};
  const monitor = new ConditionalOrderMonitor(bus, new ConditionalExecutor());
  type Tracked = {
    row: typeof conditionalOrders.$inferSelect;
    state: Record<string, unknown>;
    unsubs: (() => void)[];
    executing: boolean;
    lastStatePersist: number;
    cycleAttempts: number;
    rearms: number;
    rearmUntil: number;
    entryWaits: number;
  };
  const m = monitor as unknown as {
    tracked: Map<string, Tracked>;
    inflight: Set<Promise<void>>;
    evaluate(t: Tracked, a: AccountRow): void;
    checkActivation(t: Tracked, a: AccountRow): Promise<void>;
    ttlSweeper: {
      ttlExpireRow(
        row: typeof orders.$inferSelect,
        a: AccountRow,
      ): Promise<void>;
    };
  };
  async function track(id: string): Promise<Tracked> {
    const row = await legRow(id);
    if (!row) throw new Error(`条件单 ${id} 不见了`);
    const t: Tracked = {
      row,
      state: (row.state ?? {}) as Record<string, unknown>,
      unsubs: [],
      executing: false,
      lastStatePersist: 0,
      cycleAttempts: 0,
      rearms: 0,
      rearmUntil: 0,
      entryWaits: 0,
    };
    m.tracked.set(id, t);
    return t;
  }
  async function feed(id: string, price: number): Promise<void> {
    stubPrice = price;
    m.evaluate(await track(id), account as AccountRow);
    await Promise.allSettled([...m.inflight]);
    await sleep(1_500);
  }
  const effTrigger = (r?: typeof conditionalOrders.$inferSelect) =>
    Number(legShownLine(r));
  async function syncOrders(): Promise<void> {
    await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account?.id,
    });
  }

  const qty = Number(
    (Math.max(10, Math.ceil(20 / (mark * lot))) * lot).toFixed(8),
  );
  console.log(`  每个场景开仓 ${qty}（${Math.round(qty / lot)} lot）`);

  async function openWith(tag: string, templateId: string) {
    const placed = await placePerpOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side: 'buy',
      type: 'market',
      quantity: String(qty),
      marginMode: 'cross',
      templateId,
    });
    if (!placed.ok) {
      check(`${tag} 开仓`, false, JSON.stringify(placed));
      return undefined;
    }
    if (!(await waitPosition('open'))) {
      check(`${tag} 开仓后持仓可见`, false, '30s 内交易所持仓接口仍看不到');
      return undefined;
    }
    const legs = await db.query.conditionalOrders.findMany({
      where: eq(conditionalOrders.sourceOrderId, placed.result.orderId),
    });
    for (const l of legs) createdConditionals.add(l.id);
    for (const l of legs)
      await m.checkActivation(await track(l.id), account as AccountRow);
    const rows = await db.query.conditionalOrders.findMany({
      where: eq(conditionalOrders.sourceOrderId, placed.result.orderId),
    });
    const src = await db.query.orders.findFirst({
      where: eq(orders.id, placed.result.orderId),
    });
    const tps = rows
      .filter((r) => r.kind === 'tp')
      .sort(
        (a, b) =>
          Number(specOf(a).stageIndex ?? 0) - Number(specOf(b).stageIndex ?? 0),
      );
    const sl = rows.find((r) => r.kind === 'sl');
    check(
      `${tag} 落腿并激活：第一档限价、第二档与止损市价`,
      tps.length === 2 &&
        sl !== undefined &&
        rows.every((r) => r.status === 'active') &&
        specOf(tps[0]).execution?.type === 'limit' &&
        specOf(tps[1]).execution?.type === 'market' &&
        specOf(sl).execution?.type === 'market',
      rows
        .map(
          (r) =>
            `${r.kind}#${specOf(r).stageIndex ?? '-'}:${specOf(r).execution?.type}:${r.status}`,
        )
        .join(','),
    );
    return { tps, sl, filled: Number(src?.filledQuantity ?? 0) };
  }

  // ---------------- L1: limit tier fills on placement ----------------
  console.log('\n  L1 限价档（让价 1.2%，委托价在市价之下）成交');
  const l1 = await openWith('L1', t1.id);
  if (!l1) return;
  const [l1a, l1b] = l1.tps;
  if (!l1a || !l1b) return;
  const l1trig = effTrigger(l1a);
  await feed(l1a.id, l1trig + tick);
  const k1 = (await children(l1a.id))[0];
  const expectPx = l1trig * (1 - 0.012);
  check(
    'L1 子单：GTC 限价 reduceOnly 卖出、带 TTL，委托价 ≈ 触发价 ×(1 − 1.2%)',
    k1?.type === 'limit' &&
      k1.timeInForce === 'gtc' &&
      k1.reduceOnly === true &&
      k1.side === 'sell' &&
      Number(k1.ttlMinutes) > 0 &&
      Math.abs(Number(k1.price) - expectPx) <= tick * 2,
    `${k1?.type}/${k1?.timeInForce}/${k1?.side} px=${k1?.price} 期望≈${expectPx.toFixed(4)} ttl=${k1?.ttlMinutes}`,
  );
  const l1half = await waitPosition({ qty: l1.filled * 0.5 });
  check(
    'L1 限价档成交：仓位剩 50%',
    l1half !== undefined && withinLots(l1half.qty, l1.filled * 0.5),
    JSON.stringify(l1half),
  );
  await syncOrders();
  const k1s = (await children(l1a.id))[0];
  check(
    'L1 子单成交量回写 50%',
    withinLots(Number(k1s?.filledQuantity ?? 0), l1.filled * 0.5),
    `${k1s?.status} filled=${k1s?.filledQuantity}`,
  );
  await feed(l1b.id, effTrigger(await legRow(l1b.id)) + tick);
  const l1flat = await waitPosition('flat');
  check(
    'L1 第二档（市价）平剩余 → 清空',
    l1flat === undefined,
    JSON.stringify(l1flat),
  );
  const l1sl = await legRow(l1.sl?.id ?? '');
  check(
    'L1 组平满后止损被收割',
    l1sl?.status === 'canceled' && l1sl.error === 'oco_sibling_done',
    `${l1sl?.status}/${l1sl?.error ?? ''}`,
  );

  // ---------------- L2: limit tier rests unfilled → TTL expiry → revive and
  // re-place ----------------
  console.log(
    '\n  L2 限价档（让价 0，委托价在市价之上）挂着 → TTL 到期 → 复活重挂',
  );
  const l2 = await openWith('L2', t2.id);
  if (!l2) return;
  const [l2a] = l2.tps;
  if (!l2a) return;
  const l2trig = effTrigger(l2a);
  await feed(l2a.id, l2trig + tick);
  const k2 = (await children(l2a.id))[0];
  const afterPlace = await legRow(l2a.id);
  check(
    'L2 挂出 GTC 限价单，委托价 ≈ 触发价（在市价之上），腿按受理收成 done',
    k2?.type === 'limit' &&
      k2.timeInForce === 'gtc' &&
      Math.abs(Number(k2.price) - l2trig) <= tick * 2 &&
      afterPlace?.status === 'done',
    `${k2?.type}/${k2?.status} px=${k2?.price} trig=${l2trig} leg=${afterPlace?.status}`,
  );
  await sleep(3_000);
  const l2pos = await livePosition();
  check(
    'L2 仓位不动（限价挂在市价之上没成交）',
    l2pos !== undefined && withinLots(l2pos.qty, l2.filled),
    JSON.stringify(l2pos),
  );
  if (!k2) return;
  await m.ttlSweeper.ttlExpireRow(k2, account as AccountRow);
  const k2after = await db.query.orders.findFirst({
    where: eq(orders.id, k2.id),
  });
  const rearmed = await legRow(l2a.id);
  check(
    'L2 TTL 到期：子单撤掉（expired）',
    k2after?.status === 'expired' || k2after?.status === 'canceled',
    String(k2after?.status),
  );
  check(
    'L2 腿复活成 active（protection_order_expired），不转市价',
    rearmed?.status === 'active' &&
      rearmed.error === 'protection_order_expired',
    `${rearmed?.status}/${rearmed?.error ?? ''}`,
  );
  await feed(l2a.id, l2trig + tick);
  const kids = await children(l2a.id);
  const k3 = kids[1];
  check(
    'L2 再到价：换代重挂出第二张 GTC 限价单',
    kids.length === 2 &&
      k3?.type === 'limit' &&
      k3.clientOrderId !== k2.clientOrderId,
    kids.map((k) => `${k.clientOrderId}:${k.status}`).join(','),
  );
  if (k3) {
    // Cancel this resting order ourselves (same TTL path); don't leave it on
    // the exchange
    const k3row = await db.query.orders.findFirst({
      where: eq(orders.id, k3.id),
    });
    if (k3row) await m.ttlSweeper.ttlExpireRow(k3row, account as AccountRow);
  }
}

try {
  if (FILL) await phase2();
  else console.log('\n（未加 --fill：跳过真实开仓的阶段 2）');
} finally {
  if (FILL) await cleanup();
  console.log(`\n=== ${pass} pass / ${failed} fail ===`);
  process.exit(failed > 0 ? 1 : 0);
}
