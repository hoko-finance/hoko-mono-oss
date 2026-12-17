/**
 * Smoke test (Issue #722, item 1): **while a full-leg TP's GTC limit order
 * rests unfilled, a staged SL trigger** must not be capped by the group into
 * done; run on real demo trading.
 *
 * ## What part it verifies
 * #695 added a "no more than the group's remainder" cap to staged legs
 * (capToGroupRemaining). Before the fix `groupSpoken` counted the unfilled
 * remainder of in-flight child orders of **all** legs in the group, TP legs
 * included: a full-leg TP at +1% limit 100% (offset 0, order price = trigger
 * price, above market, rests unfilled) is done on acceptance and rests within
 * the 30-minute TTL window; when a staged SL at 50% then triggers, its target
 * qty is capped to `base − base = 0` → already_done → monitor closes it out as
 * done (staged legs have no sourceStillOpen way back) — the SL vanishes, and
 * once the limit order expires and revives, the position has only TP left.
 * After the fix (groupSpokenQty counts only same-kind in-flight remainder) the
 * target qty is still 50%, the closable position is occupied by that limit
 * order → nothing_closable soft retry, the leg **stays active**; once the
 * limit order is TTL-cancelled, the next trigger really closes.
 *
 *   S1 TP reaches price: places a GTC limit reduceOnly sell for 100%; the leg
 *      is done on acceptance; position unchanged;
 *   S2 SL tier 1 reaches price (limit order still resting): the leg takes the
 *      nothing_closable soft retry (triggered → scheduled re-evaluation →
 *      active), no child order, position unchanged (before the fix this was
 *      done + zero closed, i.e. #722); tier 2 also still active;
 *   S3 manually run one TTL expiry (real cancel) → TP leg revived to active;
 *   S4 SL tier 1 reaches price again: closes 50% at market; tier 2 reaches
 *      price: closes the remainder → flat, TP leg reaped.
 *
 * ## Why drive the monitor ourselves (same as smoke-perp-staged-tp-limit)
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
 * - The limit sell resting above market is cancelled by the script itself via
 *   TTL, nothing left on the exchange;
 * - Cleanup: every conditional order that appeared this run is finalized +
 *   the position is closed, then self-verified after a dozen-odd seconds.
 *   Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-sl-under-resting-tp-limit.ts \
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
    'bun --env-file=../../.env run scripts/smoke-perp-sl-under-resting-tp-limit.ts --account=<id> [--symbol=ETH-USDT-PERP] [--fill]',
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
/**
 * Full-leg TP limit (offset 0 → order price = trigger price ≈ anchor +1%,
 * above market, rests) + two SL tiers
 */
const RULES: PerpTpslRule[] = [
  {
    kind: 'fixed',
    side: 'tp',
    basis: 'change',
    value: '1',
    ratio: '100',
    exec: 'limit',
    offsetPct: '0',
  },
  {
    kind: 'fixed',
    side: 'sl',
    basis: 'change',
    value: '3',
    ratio: '50',
    exec: 'market',
  },
  {
    kind: 'fixed',
    side: 'sl',
    basis: 'change',
    value: '5',
    ratio: '50',
    exec: 'market',
  },
];

// =====================================================================
// Phase 1: lowering + planning (no position opened)
// =====================================================================
console.log('\n--- 阶段 1：降格与规划 ---');
{
  const lowered = lowerPerpRules({ rules: RULES, triggerPriceType: 'mark' });
  check(
    'P1 降格：止盈整腿限价，止损两档',
    lowered.ok &&
      lowered.rules.takeProfit?.execution === 'limit' &&
      lowered.rules.stopLoss?.execution === 'staged' &&
      lowered.rules.stopLoss.stages?.length === 2,
    JSON.stringify(lowered.ok ? lowered.rules : lowered),
  );
  // The platform planner the product uses (#1491: `planRulesToSpecs`; the
  // single-leg planner this used to call is gone)
  const out = planRulesToSpecs(RULES, {
    market: 'perp',
    side: 'buy',
    source: 'mark',
    anchorPrice: String(mark),
    tickSize: tick,
  });
  const planned = out.ok ? out : { specs: [], skipped: [] };
  const sls = planned.specs.filter((s) => s.kind === 'sl') as Extract<
    ConditionalSpec,
    { kind: 'sl' }
  >[];
  const tp = planned.specs.find((s) => s.kind === 'tp') as
    | Extract<ConditionalSpec, { kind: 'tp' }>
    | undefined;
  check(
    'P2 规划：止盈 ratio 100 无 stageIndex（整腿），止损 stageIndex 0/1 各 50',
    tp?.stageIndex === undefined &&
      tp?.ratioPct === '100' &&
      tp.execution.type === 'limit' &&
      sls.length === 2 &&
      sls.every((s) => s.ratioPct === '50' && s.stageIndex !== undefined),
    JSON.stringify(
      planned.specs.map((s) => [
        s.kind,
        'stageIndex' in s ? s.stageIndex : null,
        'ratioPct' in s ? s.ratioPct : null,
      ]),
    ),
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
const legDesc = (r?: typeof conditionalOrders.$inferSelect | null) =>
  `${r?.status}/${r?.error ?? ''}/lastError=${(r?.state as { lastError?: string } | null)?.lastError ?? ''}`;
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
    '收尾自查：本轮代发的子单无在途（限价单撤掉了）',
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
  const tpl = await rulesTemplate('smoke #722 整腿止盈限价 + 止损两档', RULES);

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

  const qty = Number(
    (Math.max(10, Math.ceil(20 / (mark * lot))) * lot).toFixed(8),
  );
  console.log(`  开仓 ${qty}（${Math.round(qty / lot)} lot）`);

  const placed = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: String(qty),
    marginMode: 'cross',
    templateId: tpl.id,
  });
  if (!placed.ok) {
    check('开仓', false, JSON.stringify(placed));
    return;
  }
  if (!(await waitPosition('open'))) {
    check('开仓后持仓可见', false, '30s 内交易所持仓接口仍看不到');
    return;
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
  const filled = Number(src?.filledQuantity ?? 0);
  const tp = rows.find((r) => r.kind === 'tp');
  const sls = rows
    .filter((r) => r.kind === 'sl')
    .sort(
      (a, b) =>
        Number(specOf(a).stageIndex ?? 0) - Number(specOf(b).stageIndex ?? 0),
    );
  const [sl0, sl1] = sls;
  check(
    '落腿并激活：止盈整腿限价、止损两档市价，全部 active',
    tp !== undefined &&
      sl0 !== undefined &&
      sl1 !== undefined &&
      rows.every((r) => r.status === 'active') &&
      specOf(tp).execution?.type === 'limit' &&
      specOf(sl0).execution?.type === 'market',
    rows
      .map(
        (r) =>
          `${r.kind}#${specOf(r).stageIndex ?? '-'}:${specOf(r).execution?.type}:${r.status}`,
      )
      .join(','),
  );
  if (!tp || !sl0 || !sl1) return;

  // ---------------- S1: TP reaches price, GTC limit rests above market
  console.log(
    '\n  S1 止盈到价：挂出 GTC 限价单（委托价 = 触发价，在市价之上）',
  );
  const tpTrig = effTrigger(tp);
  await feed(tp.id, tpTrig + tick);
  const k1 = (await children(tp.id))[0];
  const tpAfter = await legRow(tp.id);
  check(
    'S1 挂出 GTC 限价 reduceOnly 卖出 100%，腿按受理收成 done',
    k1?.type === 'limit' &&
      k1.timeInForce === 'gtc' &&
      k1.reduceOnly === true &&
      withinLots(Number(k1.quantity), filled) &&
      tpAfter?.status === 'done',
    `${k1?.type}/${k1?.timeInForce}/${k1?.status} qty=${k1?.quantity} px=${k1?.price} leg=${tpAfter?.status}`,
  );
  await sleep(3_000);
  const s1pos = await livePosition();
  check(
    'S1 仓位不动（限价挂在市价之上没成交）',
    s1pos !== undefined && withinLots(s1pos.qty, filled),
    JSON.stringify(s1pos),
  );
  if (!k1) return;

  // ---------------- S2: SL tier 1 triggers while the limit order rests
  console.log('\n  S2 止盈限价单挂着时止损第一档到价（#722 第一项）');
  const sl0Trig = effTrigger(sl0);
  await feed(sl0.id, sl0Trig - tick);
  const sl0After = await legRow(sl0.id);
  const sl0Kids = await children(sl0.id);
  // The soft retry lands on triggered + scheduled re-evaluation (failOrRetry
  // soft, back to active after a few seconds); both states count as "the leg
  // is still there"; the criterion is not done, no child order,
  // lastError=nothing_closable
  const sl0Lagging = (sl0After?.state as { lastError?: string } | null)
    ?.lastError;
  check(
    'S2 止损第一档**没被收成 done**（可平量被限价单占住 → nothing_closable 软重试），没有子单',
    (sl0After?.status === 'active' || sl0After?.status === 'triggered') &&
      sl0Lagging === 'nothing_closable' &&
      sl0Kids.length === 0,
    `${legDesc(sl0After)} kids=${sl0Kids.length}`,
  );
  const sl1Mid = await legRow(sl1.id);
  check(
    'S2 止损第二档不受影响，仍 active',
    sl1Mid?.status === 'active',
    legDesc(sl1Mid),
  );
  const s2pos = await livePosition();
  check(
    'S2 仓位不动（止损没平、限价单没成交）',
    s2pos !== undefined && withinLots(s2pos.qty, filled),
    JSON.stringify(s2pos),
  );

  // ---------------- S3: TP limit TTL expires → cancelled, TP leg revived
  console.log('\n  S3 止盈限价单 TTL 到期（真撤单）→ 止盈腿复活');
  await m.ttlSweeper.ttlExpireRow(k1, account as AccountRow);
  const k1After = await db.query.orders.findFirst({
    where: eq(orders.id, k1.id),
  });
  const tpRearmed = await legRow(tp.id);
  check(
    'S3 子单撤掉（expired），止盈腿复活成 active（protection_order_expired）',
    (k1After?.status === 'expired' || k1After?.status === 'canceled') &&
      tpRearmed?.status === 'active' &&
      tpRearmed.error === 'protection_order_expired',
    `kid=${k1After?.status} leg=${legDesc(tpRearmed)}`,
  );

  // ---------------- S4: both SL tiers reach price in turn → close 50% → flat
  // → TP reaped ----------------
  console.log('\n  S4 止损第一档再到价：市价平 50%；第二档到价：平剩余');
  await feed(sl0.id, effTrigger(await legRow(sl0.id)) - tick);
  const half = await waitPosition({ qty: filled * 0.5 });
  const sl0Done = await legRow(sl0.id);
  const sl0Kid = (await children(sl0.id))[0];
  check(
    'S4 止损第一档平 50%：市价 reduceOnly，仓位剩 50%，腿 done',
    half !== undefined &&
      withinLots(half.qty, filled * 0.5) &&
      sl0Kid?.type === 'market' &&
      sl0Kid.reduceOnly === true &&
      sl0Done?.status === 'done',
    `${JSON.stringify(half)} kid=${sl0Kid?.type}/${sl0Kid?.status} leg=${legDesc(sl0Done)}`,
  );
  await feed(sl1.id, effTrigger(await legRow(sl1.id)) - tick);
  const flat = await waitPosition('flat');
  const sl1Done = await legRow(sl1.id);
  check(
    'S4 止损第二档平剩余 → 清空，腿 done',
    flat === undefined && sl1Done?.status === 'done',
    `${JSON.stringify(flat)} leg=${legDesc(sl1Done)}`,
  );
  await sleep(2_000);
  const tpReaped = await legRow(tp.id);
  check(
    'S4 组平满后止盈腿被收割（oco_sibling_done）',
    tpReaped?.status === 'canceled' && tpReaped.error === 'oco_sibling_done',
    legDesc(tpReaped),
  );
}

try {
  if (FILL) await phase2();
  else console.log('\n（未加 --fill：跳过真实开仓的阶段 2）');
} finally {
  if (FILL) await cleanup();
  console.log(`\n=== ${pass} pass / ${failed} fail ===`);
  process.exit(failed > 0 ? 1 : 0);
}
