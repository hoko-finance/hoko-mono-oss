/**
 * Smoke test (Issue #698): the perp SL-side "trailing" **takes effect on
 * open, based on the entry price**; run on real demo trading.
 *
 * ## What part it verifies
 * SL-side trailing rules in templates (rule lists) no longer have an
 * activation condition: the planner writes "activation price = anchor, hard
 * stop line (#225) = anchor ×(1 ∓ callback)"; before activation engine guards
 * the hard stop line, and past the anchor it trails the extreme by the
 * callback. #225's smoke test (smoke-perp-trail-hard-stop) verifies a
 * user-set hard stop on a **standalone trailing order**; this verifies the
 * derived one on **template-built legs** (order-attached / attached later),
 * and its recomputation as the anchor / callback changes.
 *
 * - Phase 1 (no position opened): lowering and the planner convert by the
 *   real contract tick (stored activation offsets ignored; position and
 *   alignment direction of both lines);
 * - Phase 2 (`--fill`, really opens a minimum position):
 *   F1 order-attached (long): persists 1 trailing SL leg, activation price =
 *      anchor, hard stop = anchor ×0.97 (aligned down);
 *   F2 source order fill activates: re-anchored to the avg fill price; the
 *      hard stop line shrinks along with it;
 *   F3 price below entry but above the hard stop: no trigger, no activation;
 *   F4 breaks the hard stop: triggers before activation → market IOC
 *      reduceOnly close long → position flat;
 *   (F5–F7, attached later through the per-lot attach, were removed with
 *   that endpoint in #1489)
 *   F8 order-attached (short): hard stop above, aligned up; breaking upward
 *      triggers the short close.
 *
 * ## Why drive the monitor ourselves (same as smoke-perp-staged-trailing)
 * `poll()` scans the whole DB, evaluates every user's legs against real market
 * data and really closes on reaching price. This script builds its own
 * Tracked, swaps PriceBus for a stub with injectable prices, and calls
 * `checkActivation` / `evaluate` only on **rows it created**. The whole path
 * after triggering (CAS → real market close order → settle) is real.
 *
 * ## Safety boundaries
 * - Runs only on accounts with `simulated=true`; `--account` is required
 *   (memory smoke-account-must-be-named);
 * - **Stop any external engine before running**: its poll would evaluate these
 *   rows against real market data, racing this script's fed prices into
 *   double execution;
 * - **The contract must have no position at startup**: cleanup closes the
 *   contract's whole position, and this gate ensures it only closes what we
 *   opened;
 * - Callback of 2%–3%: real market data won't reach it in these few minutes;
 *   only fed prices trigger;
 * - Cleanup: every conditional order that appeared this run is finalized (by
 *   the "account + contract" snapshot difference) + the position is closed,
 *   then self-verified after a dozen-odd seconds. Templates are
 *   find-or-create and kept for reuse after the run. Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-trailing-sl-from-entry.ts \
 *         --account=<uuid> [--symbol=ETH-USDT-PERP] [--fill]
 * (the exchange comes from the account row, no longer a positional argument)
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
    'bun --env-file=../../.env run scripts/smoke-perp-trailing-sl-from-entry.ts --account=<id> [--symbol=ETH-USDT-PERP] [--fill]',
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
const onGrid = (v: number) => Math.abs(v / tick - Math.round(v / tick)) < 1e-6;
/**
 * Two prices within n ticks of each other.
 *
 * The hard stop line after fill re-anchoring needs 2 ticks of slack: it's
 * aligned once at creation by the estimated anchor (farther from the anchor),
 * then after the fill scaled by "avg price / estimated anchor" and aligned
 * again, so the two roundings stack in the same direction (Bitget demo
 * measured short 2757.25 vs exact 2757.2379). The direction is always farther
 * from the anchor = slightly looser, never crossing the anchor.
 */
const withinTicks = (a: number, b: number, n = 1) =>
  Math.abs(a - b) <= tick * n + 1e-9;
console.log(`  tick=${tick} lot=${meta.lotSize} 标记价=${mark}`);

// ---------- Templates (rule lists, find-or-create, kept for reuse after the
// run) ----------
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
const slTrail = (cb: string, act?: string): PerpTpslRule => ({
  kind: 'trailing',
  side: 'sl',
  actBasis: 'change',
  ...(act !== undefined ? { act } : {}),
  cbMode: 'ratio',
  cb,
  ratio: '100',
});
/**
 * The shape the form saves under the new semantics: trailing SL has no
 * activation condition
 */
const freshRules = [slTrail('3')];
/**
 * Stored template: trailing SL with a leftover +5% activation condition
 * (should be ignored under the new semantics; user's call in #698)
 */
const legacyRules = [slTrail('3', '5')];

// =====================================================================
// Phase 1: lowering + planner (by real contract tick, no position opened)
// =====================================================================
console.log('\n--- 阶段 1：降格与规划 ---');
{
  const lowered = lowerPerpRules({
    rules: legacyRules,
    triggerPriceType: 'mark',
  });
  const leg = lowered.ok ? lowered.rules.stopLoss : undefined;
  check(
    'P1 存量模板降格：止损移动不带激活幅度',
    leg?.execution === 'trailing' &&
      leg.value === undefined &&
      leg.trailingOffset === '3',
    JSON.stringify(leg),
  );
  for (const side of ['buy', 'sell'] as const) {
    // The platform planner the product uses (#1491: `planRulesToSpecs`;
    // the single-leg planner this used to call is gone)
    const out = planRulesToSpecs(legacyRules, {
      market: 'perp',
      side,
      source: 'mark',
      anchorPrice: String(mark),
      tickSize: tick,
    });
    const planned = out.ok ? out : { specs: [], skipped: [] };
    const s = planned.specs[0] as
      | Extract<ConditionalSpec, { kind: 'tp' | 'sl' }>
      | undefined;
    const act = Number(s?.trailing?.activationPrice);
    const hs = Number(s?.trailing?.hardStopPrice);
    const long = side === 'buy';
    const rawHs = mark * (long ? 0.97 : 1.03);
    check(
      `P2 ${long ? '多' : '空'}头：激活价 = 锚点（不外推），方向 ${long ? 'risesTo' : 'fallsTo'}`,
      planned.skipped.length === 0 &&
        s?.kind === 'sl' &&
        withinTicks(act, mark, 0.5) &&
        s.trigger?.direction === (long ? 'risesTo' : 'fallsTo'),
      `act=${act} mark=${mark} skipped=${JSON.stringify(planned.skipped)}`,
    );
    check(
      `P3 ${long ? '多' : '空'}头：硬止损 = 锚点 ×${long ? '0.97' : '1.03'}，落网格、离锚点更远`,
      onGrid(hs) &&
        withinTicks(hs, rawHs) &&
        (long ? hs <= rawHs : hs >= rawHs),
      `hardStop=${hs} raw=${rawHs.toFixed(6)}`,
    );
  }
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

/**
 * On OKX demo trading the position endpoint lags a dozen-odd seconds after
 * open / close: always poll (see smoke-perp-trail-hard-stop)
 */
async function waitPosition(
  want: 'open' | 'flat',
  timeoutMs = 30_000,
): Promise<{ side: string; qty: number } | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const p = await livePosition();
    if ((want === 'open') === (p !== undefined)) return p;
    if (Date.now() > deadline) return p;
    await sleep(2_000);
  }
}

async function legRow(id: string) {
  return db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, id),
  });
}
type ProtectiveSpec = Extract<ConditionalSpec, { kind: 'tp' | 'sl' }>;
const specOf = (r?: { spec: ConditionalSpec } | null) =>
  (r?.spec ?? {}) as Partial<ProtectiveSpec>;
const stateOf = (r?: { state: unknown } | null) =>
  (r?.state ?? {}) as {
    trailingActivated?: boolean;
    trailingExtreme?: string;
    manualOverrideFields?: string[];
  };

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
  } else {
    console.log('  ⚠️ 开跑前快照没取成，只收本次拿到 id 的那些（不按合约扫）');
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
  const freshTpl = await rulesTemplate(
    'smoke #698 止损移动（新语义）',
    freshRules,
  );

  // ---------- Price stub + in-process monitor ----------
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
  };
  async function track(id: string): Promise<Tracked> {
    const row = await legRow(id);
    if (!row) throw new Error(`条件单 ${id} 不见了`);
    const existing = m.tracked.get(id);
    if (existing) {
      existing.row = row;
      if (!existing.executing)
        existing.state = (row.state ?? {}) as Record<string, unknown>;
      return existing;
    }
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
  async function feed(t: Tracked, price: number): Promise<void> {
    stubPrice = price;
    m.evaluate(t, account as AccountRow);
    await Promise.allSettled([...m.inflight]);
    await sleep(300);
  }

  const lots = Math.max(1, Math.ceil(20 / (mark * meta.lotSize)));
  const qty = Number((lots * meta.lotSize).toFixed(8));

  /**
   * Open; wait until both the exchange position and the local snapshot see it
   * (attaching later reads the local ledger)
   */
  async function open(
    side: 'buy' | 'sell',
    templateId?: string,
  ): Promise<typeof orders.$inferSelect | undefined> {
    const placed = await placePerpOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side,
      type: 'market',
      quantity: String(qty),
      marginMode: 'cross',
      ...(templateId ? { templateId } : {}),
    });
    if (!placed.ok) {
      check(`开仓 ${side}`, false, JSON.stringify(placed));
      return undefined;
    }
    if (!(await waitPosition('open'))) {
      check('开仓后持仓可见', false, '30s 内交易所持仓接口仍看不到');
      return undefined;
    }
    const deadline = Date.now() + 30_000;
    for (;;) {
      await syncPerpActivity(userId, EXCHANGE, {
        force: true,
        accountId: account?.id,
      });
      const s = await db.query.perpPositions.findMany({
        where: and(
          eq(schema.perpPositions.exchangeAccountId, account?.id ?? ''),
          eq(schema.perpPositions.symbol, SYMBOL),
        ),
      });
      if (s.some((x) => Number(x.data.quantity ?? 0) > 0)) break;
      if (Date.now() > deadline) {
        check('开仓后本地快照可见', false, '30s 内快照仍没有这笔仓位');
        return undefined;
      }
      await sleep(2_000);
    }
    return db.query.orders.findFirst({
      where: eq(orders.id, placed.result.orderId),
    });
  }

  /**
   * Post-trigger check: leg done, child order market IOC reduceOnly, position
   * flat
   */
  async function expectFired(
    tag: string,
    legId: string,
    closeSide: 'buy' | 'sell',
    wasActivated: boolean,
  ): Promise<void> {
    const fired = await legRow(legId);
    check(
      `${tag} 触发并执行`,
      fired?.status === 'done',
      `${fired?.status}/${fired?.error ?? ''}`,
    );
    check(
      `${tag} 触发时${wasActivated ? '已' : '仍未'}激活`,
      (stateOf(fired).trailingActivated === true) === wasActivated,
      JSON.stringify(fired?.state),
    );
    const child = (
      await db.query.orders.findMany({
        where: eq(orders.conditionalOrderId, legId),
      })
    )[0];
    check(
      `${tag} 子单：市价 IOC reduceOnly ${closeSide === 'sell' ? '平多' : '平空'}`,
      child?.type === 'market' &&
        child?.timeInForce === 'ioc' &&
        child?.reduceOnly === true &&
        child?.side === closeSide,
      `${child?.type}/${child?.timeInForce}/${child?.side}/${child?.status}`,
    );
    const flat = await waitPosition('flat');
    check(
      `${tag} 仓位已清空`,
      flat === undefined,
      flat ? `${flat.side} ${flat.qty}` : '',
    );
  }

  // ---------------- F1–F4: order-attached (long) ----------------
  const src = await open('buy', freshTpl.id);
  if (!src) return;
  const legs1 = await db.query.conditionalOrders.findMany({
    where: eq(conditionalOrders.sourceOrderId, src.id),
  });
  for (const l of legs1) createdConditionals.add(l.id);
  const leg1 = legs1[0];
  const anchor1 = Number(
    (src.raw as { tpslAnchorPrice?: string } | null)?.tpslAnchorPrice,
  );
  const s1 = specOf(leg1);
  check(
    'F1 随单落 1 条止损移动腿（platform 条件单）',
    legs1.length === 1 && leg1?.kind === 'sl' && s1.trailing !== undefined,
    `legs=${legs1.map((l) => l.kind).join(',')}`,
  );
  check(
    'F1 激活价 = 锚点、硬止损 = 锚点 ×0.97（向下对齐）',
    withinTicks(Number(s1.trailing?.activationPrice), anchor1, 0.5) &&
      withinTicks(Number(s1.trailing?.hardStopPrice), anchor1 * 0.97) &&
      Number(s1.trailing?.hardStopPrice) <= anchor1 * 0.97 + 1e-9,
    `anchor=${anchor1} act=${s1.trailing?.activationPrice} hs=${s1.trailing?.hardStopPrice}`,
  );
  if (!leg1) return;

  const t1 = await track(leg1.id);
  await m.checkActivation(t1, account as AccountRow);
  const act1 = await legRow(leg1.id);
  const srcAfter = await db.query.orders.findFirst({
    where: eq(orders.id, src.id),
  });
  const avg1 = Number(srcAfter?.avgFillPrice);
  const sa1 = specOf(act1);
  const hs1 = Number(sa1.trailing?.hardStopPrice);
  check(
    'F2 源单成交 → 腿 active',
    act1?.status === 'active',
    String(act1?.status),
  );
  check(
    'F2 按成交均价重锚：锚点 = 均价，硬止损 ≈ 均价 ×0.97',
    withinTicks(Number(sa1.anchorPremium), avg1, 1) &&
      withinTicks(hs1, avg1 * 0.97, 2),
    `avg=${avg1} anchor=${sa1.anchorPremium} hs=${hs1}`,
  );

  await feed(await track(leg1.id), avg1 * 0.985);
  const f3 = await legRow(leg1.id);
  check(
    'F3 开仓价下方、硬止损之上：不触发、不激活',
    f3?.status === 'active' && stateOf(f3).trailingActivated !== true,
    `${f3?.status} ${JSON.stringify(f3?.state)}`,
  );
  await feed(await track(leg1.id), hs1 - tick * 5);
  await expectFired('F4 跌破硬止损', leg1.id, 'sell', false);

  // Removed in #1489: F5–F7 placed their legs through the per-lot attach
  // (POST /perps/positions/tpsl), which is gone; bringing them back means
  // placing the trailing SL on the open position through the protection set
  // (`setPerpPositionProtection`), whose trailing SL tracks from the
  // position's average entry rather than per-lot cost.

  // ---------------- F8: order-attached (short) ----------------
  const short = await open('sell', freshTpl.id);
  if (!short) return;
  const legs8 = await db.query.conditionalOrders.findMany({
    where: eq(conditionalOrders.sourceOrderId, short.id),
  });
  for (const l of legs8) createdConditionals.add(l.id);
  const leg8 = legs8[0];
  if (!leg8) {
    check('F8 空头随单落腿', false);
    return;
  }
  const t8 = await track(leg8.id);
  await m.checkActivation(t8, account as AccountRow);
  const r8 = await legRow(leg8.id);
  const s8 = specOf(r8);
  const anchor8 = Number(s8.anchorPremium);
  const hs8 = Number(s8.trailing?.hardStopPrice);
  check(
    'F8 空头：硬止损 = 锚点 ×1.03（向上对齐），激活方向 fallsTo，腿 active',
    r8?.status === 'active' &&
      s8.trigger?.direction === 'fallsTo' &&
      withinTicks(hs8, anchor8 * 1.03, 2) &&
      hs8 >= anchor8 * 1.03 - tick,
    `anchor=${anchor8} hs=${hs8} dir=${s8.trigger?.direction}`,
  );
  await feed(await track(leg8.id), anchor8 * 1.015);
  check(
    'F8 开仓价上方、硬止损之下：不触发',
    (await legRow(leg8.id))?.status === 'active',
  );
  await feed(await track(leg8.id), hs8 + tick * 5);
  await expectFired('F8 涨破硬止损', leg8.id, 'buy', false);
}

try {
  if (FILL) await phase2();
  else console.log('\n（未加 --fill：跳过真实开仓的阶段 2）');
} finally {
  if (FILL) await cleanup();
  console.log(`\n=== ${pass} pass / ${failed} fail ===`);
  process.exit(failed > 0 ? 1 : 0);
}
