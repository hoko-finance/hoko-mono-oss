/**
 * Smoke test (Issue #697): the perp breakeven price is adjusted by the **actual
 * opening fee + the account's taker fee rate**, run on real demo trading.
 *
 * - Phase 1 (read-only): adapter `getTakerFeeRate` is readable on this account
 *   and of plausible magnitude (0 < r < 0.2%);
 * - Phase 2 (`--fill`, really opens a minimum position):
 *   B1 opens long with a "TP +1% close 50% / +2% close 50% + SL −3% +
 *      breakeven" strategy; legs activate;
 *   B2 syncs fills into the lot ledger and computes that fill's actual
 *      opening fee rate;
 *   B3 first TP tier fills → breakeven ratchet: SL line = avg fill price
 *      × (1 + opening fee rate + taker fee rate), and neither side is a
 *      fallback value (the audit log has numbers for both open and close);
 *   B4 feeds a price below the breakeven line (but well above the original
 *      SL at −3%) → SL triggers at the breakeven line, closes the remainder →
 *      flat.
 *
 * ## Why drive the monitor ourselves (same as smoke-perp-staged-trailing)
 * `poll()` / `breakevenSweep()` scan the whole DB and would act on every
 * user's legs in it. This script builds its own Tracked, swaps PriceBus for a
 * stub with injectable prices, and calls `checkActivation` / `evaluate` /
 * `applyBreakeven` (per group) only on **rows it created**.
 *
 * ## Safety boundaries
 * - Runs only on accounts with `simulated=true`; `--account` is required (via
 *   scripts/lib/script-accounts);
 * - **Stop any external engine before running**; **the contract must have no
 *   position at startup** (cleanup closes the whole position);
 * - Cleanup: every conditional order that appeared this run is finalized +
 *   the position is closed, then self-verified after a dozen-odd seconds.
 *   Prints no key material.
 *
 * `--single-tp` (Issue #974, breakeven D3): keeps only **one** TP, +1% close
 * 50%. Previously the rule list required ≥ 2 TP batches to allow breakeven;
 * D3 relaxes this to "TP total < position or ≥ 2 rules" — this mode verifies
 * that engine, given "one staged tier + breakevenAfterTp", still raises the SL
 * after the first tier fills and closes the remainder at the breakeven line
 * on a pullback.
 *
 * `--backstop` (Issue #1488, breakeven backstop): replaces B1–B8 with C1–C5
 * on the strategy "TP +1% close 50% / +2% close 50%, SL −3% **close 25%** +
 * breakeven" — the stops cover only 25%, so the planner adds the backstop:
 *   C1 legs land: 2 TP tiers + the user's 25% stop + one backstop (ratio 100,
 *      no trigger price), all active;
 *   C2 before TP1, a price below where breakeven would be (above the −3%
 *      stop) → nothing fires, the backstop has no line;
 *   C3 TP1 fills → the ratchet arms the backstop at the same breakeven line
 *      as the user's stop (actual opening fee + taker);
 *   C4 price below the breakeven line → the backstop fires and closes the
 *      **whole remaining position** (not just the stop's 25%) → flat, the
 *      group's other legs reaped.
 *
 * `--hold=<file>` (Issue #1511): stop right after B3 — a live position whose
 * user stop (−3%) sits below the breakeven floor the real ratchet just wrote
 * — and wait (up to 45 min) until `<file>` exists, then skip B4 onward and
 * go straight to cleanup. That window is the fixture for checking the
 * "held at the breakeven floor" hints in a browser against the same DB.
 * Edits made in the browser meanwhile (amend, protection-set submit) may
 * replace the legs, so nothing after B3 is asserted; cleanup still finalizes
 * every row this account / contract gained during the run and closes the
 * position. Run it in the background and keep no external engine running.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-breakeven-fee.ts \
 *         --account=<uuid> [--symbol=ETH-USDT-PERP] [--fill] [--single-tp]
 *         [--backstop] [--hold=<file>]
 */
import { existsSync } from 'node:fs';
import { schema } from '@hoko/db';
import {
  alignTriggerToGrid,
  type ConditionalSpec,
  type ConditionalState,
  deriveTemplateFlags,
  isBreakevenBackstop,
  legBreakevenFloor,
  legEffectiveTriggerPrice,
  type PerpTpslRule,
} from '@hoko/schemas';
import { and, eq, inArray } from 'drizzle-orm';
import { ConditionalExecutor } from '../../engine/src/conditional-orders/executor';
import {
  ConditionalOrderMonitor,
  lotsOpenFeeRate,
} from '../../engine/src/conditional-orders/monitor';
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

const { conditionalOrders, orders, positionLots, tpslTemplates } = schema;

const SYMBOL =
  process.argv.find((a) => a.startsWith('--symbol='))?.split('=')[1] ??
  'ETH-USDT-PERP';
const FILL = process.argv.includes('--fill');
const SINGLE_TP = process.argv.includes('--single-tp');
const BACKSTOP = process.argv.includes('--backstop');
const HOLD = process.argv.find((a) => a.startsWith('--hold='))?.slice(7);
const HOLD_MAX_MS = 45 * 60_000;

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
    'bun --env-file=../../.env run scripts/smoke-perp-breakeven-fee.ts --account=<id> [--symbol=ETH-USDT-PERP] [--fill] [--single-tp] [--backstop]',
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

// =====================================================================
// Phase 1: read-only — account taker fee rate
// =====================================================================
console.log('\n--- 阶段 1：账户 taker 费率（只读） ---');
let takerRate: number | undefined;
{
  const client = privateClientFor(account as AccountRow);
  try {
    takerRate = await client.getTakerFeeRate?.({
      exchange: EXCHANGE,
      marketType: 'perp',
      symbol: SYMBOL,
    });
  } catch (e) {
    // The product path (engine) falls back to a constant on read failure and
    // doesn't throw; here we record a failure instead of crashing the script
    console.log(`  读费率抛错：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    await client.close().catch(() => {});
  }
  check(
    'T1 getTakerFeeRate 读得到、量级合理（0 < r < 0.2%）',
    takerRate !== undefined && takerRate > 0 && takerRate < 0.002,
    `taker=${takerRate}`,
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
          : p !== undefined && Math.abs(p.qty - want.qty) <= lot / 2;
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
  // The sl shape: a superset of the tp one (adds breakevenAfterTp / role)
  (r?.spec ?? {}) as Partial<Extract<ConditionalSpec, { kind: 'sl' }>>;
const stateOf = (r?: { state: unknown } | null) =>
  (r?.state ?? {}) as ConditionalState;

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
  const rules: PerpTpslRule[] = [
    {
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value: '1',
      ratio: '50',
      exec: 'market',
    },
    ...(SINGLE_TP
      ? []
      : [
          {
            kind: 'fixed',
            side: 'tp',
            basis: 'change',
            value: '2',
            ratio: '50',
            exec: 'market',
          } as const,
        ]),
    {
      kind: 'fixed',
      side: 'sl',
      basis: 'change',
      value: '3',
      ratio: '100',
      exec: 'market',
    },
    { kind: 'breakeven', side: 'sl' },
  ];
  const name = SINGLE_TP
    ? 'smoke #974 单条止盈 + 保本'
    : 'smoke #697 分批 + 保本';
  const tpl =
    (await db.query.tpslTemplates.findFirst({
      where: and(
        eq(tpslTemplates.userId, userId),
        eq(tpslTemplates.scope, 'perp'),
        eq(tpslTemplates.name, name),
      ),
    })) ??
    (
      await db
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
        .returning()
    )[0];
  if (!tpl) throw new Error('模板创建失败');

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
    applyBreakeven(groupId: string | null, tpRowId: string): Promise<void>;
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

  if (BACKSTOP) {
    await backstopPhase({ m, track, feed });
    return;
  }

  // ---------------- B1 open, persist legs, activate ----------------
  const qty = Number(
    (Math.max(2, Math.ceil(20 / (mark * lot))) * lot).toFixed(8),
  );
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
    check('B1 开仓', false, JSON.stringify(placed));
    return;
  }
  if (!(await waitPosition('open'))) {
    check('B1 开仓后持仓可见', false);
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
  const tps = rows
    .filter((r) => r.kind === 'tp')
    .sort(
      (a, b) =>
        Number(specOf(a).stageIndex ?? 0) - Number(specOf(b).stageIndex ?? 0),
    );
  const sl = rows.find((r) => r.kind === 'sl');
  check(
    `B1 落腿并激活：${SINGLE_TP ? '一档' : '两档'}止盈 + 带保本的止损`,
    tps.length === (SINGLE_TP ? 1 : 2) &&
      sl !== undefined &&
      specOf(sl).breakevenAfterTp === true &&
      rows.every((r) => r.status === 'active'),
    rows.map((r) => `${r.kind}:${r.status}`).join(','),
  );
  const tp0 = tps[0];
  if (!tp0 || !sl) return;
  const src = await db.query.orders.findFirst({
    where: eq(orders.id, placed.result.orderId),
  });
  const avg = Number(src?.avgFillPrice);
  const anchor = Number(specOf(await legRow(sl.id)).anchorPremium);

  // ---------------- B2 fills into ledger, compute actual opening fee rate
  let openRate: number | undefined;
  const deadline = Date.now() + 30_000;
  for (;;) {
    await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account?.id,
    });
    const lots = await db.query.positionLots.findMany({
      where: eq(positionLots.orderId, placed.result.orderId),
    });
    openRate = lotsOpenFeeRate(lots, SYMBOL.split('-')[1] ?? '');
    if (openRate !== undefined || Date.now() > deadline) break;
    await sleep(2_000);
  }
  check(
    'B2 该笔的实际开仓费率读得到（lot 台账 entryFee / 名义额）',
    openRate !== undefined && openRate > 0 && openRate < 0.002,
    `open=${openRate}`,
  );

  // ---------------- B3 first TP tier fills → breakeven ----------------
  // The line engine fires the TP on (#1487: through the shared reader)
  const trig0 = Number(legEffectiveTriggerPrice(specOf(tp0), stateOf(tp0)));
  await feed(tp0.id, trig0 + tick);
  await waitPosition({ qty: qty / 2 });
  // settle already called it once via void; call again per group here
  // (idempotent) so it's persisted by the time we assert
  await m.applyBreakeven(sl.groupId, tp0.id);
  const slAfter = await legRow(sl.id);
  // #1487: the ratchet writes state.breakevenFloor only; the SL's own -3%
  // stays in spec, and the line engine fires on combines the two
  const be = Number(stateOf(slAfter).breakevenFloor);
  // #1542: stored on the contract's tick grid, a long's floor rounded up
  const expected = alignTriggerToGrid(
    anchor * (1 + (openRate ?? 0) + (takerRate ?? 0)),
    true,
    tick,
  );
  check(
    'B3 保本线 = 锚点 ×(1 + 实际开仓费率 + 账户 taker 费率)，按 tick 向上取整',
    stateOf(slAfter).breakevenApplied === true &&
      Math.abs(be - expected) <= expected * 1e-9,
    `be=${be} 期望=${expected.toFixed(6)}（锚点 ${anchor}、均价 ${avg}、开仓 ${openRate}、taker ${takerRate}）`,
  );
  check(
    'B3 #1487：只写 breakevenFloor（不写旧字段），生效线 = 保本线（原止损在其下）',
    stateOf(slAfter).effectiveTriggerPrice === undefined &&
      Number(legEffectiveTriggerPrice(specOf(slAfter), stateOf(slAfter))) ===
        be,
    `spec=${specOf(slAfter).trigger?.price} effective=${legEffectiveTriggerPrice(specOf(slAfter), stateOf(slAfter))}`,
  );
  check(
    'B3 与旧常量口径（锚点 ×1.0012）对照',
    be <= anchor * 1.0012 + tick,
    `旧口径 ${(anchor * 1.0012).toFixed(4)}，差 ${(anchor * 1.0012 - be).toFixed(4)}`,
  );

  if (HOLD) {
    console.log(
      `\n  HOLD（#1511）：止损腿 ${sl.id} 用户线 ${specOf(slAfter).trigger?.price}、保本线 ${be}；创建 ${HOLD} 后收尾（最长 ${HOLD_MAX_MS / 60_000} 分钟）`,
    );
    const until = Date.now() + HOLD_MAX_MS;
    while (!existsSync(HOLD) && Date.now() < until) await sleep(5_000);
    return;
  }

  // ---------------- B4 below breakeven line → SL closes remainder
  await feed(sl.id, be - tick * 5);
  const fired = await legRow(sl.id);
  check(
    'B4 跌破保本线（远在原止损 −3% 之上）：止损触发并执行',
    fired?.status === 'done',
    `${fired?.status}/${fired?.error ?? ''}`,
  );
  const flat = await waitPosition('flat');
  check('B4 仓位清空', flat === undefined, JSON.stringify(flat));

  /**
   * B5–B8 (#710): breakeven also works when the SL is **trailing**
   * (tracking from entry, #698). For trailing legs engine writes a breakeven
   * floor; evaluateTrailing combines it with the hard stop line (anchor
   * ×0.97) and the drawdown line (high ×0.97), taking whichever exits earlier
   * — after the first TP batch the line = max(breakeven price, high ×0.97).
   */
  console.log('\n  B5–B8 移动止损 + 保本（#710）');
  const trailRules: PerpTpslRule[] = [
    ...rules.filter((r) => r.side === 'tp'),
    {
      kind: 'trailing',
      side: 'sl',
      actBasis: 'change',
      cbMode: 'ratio',
      cb: '3',
      ratio: '100',
    },
    { kind: 'breakeven', side: 'sl' },
  ];
  const tname = SINGLE_TP
    ? 'smoke #974 单条止盈 + 移动止损 + 保本'
    : 'smoke #710 分批 + 移动止损 + 保本';
  const tpl2 =
    (await db.query.tpslTemplates.findFirst({
      where: and(
        eq(tpslTemplates.userId, userId),
        eq(tpslTemplates.scope, 'perp'),
        eq(tpslTemplates.name, tname),
      ),
    })) ??
    (
      await db
        .insert(tpslTemplates)
        .values({
          userId,
          name: tname,
          scope: 'perp',
          mode: 'all',
          breakevenAfterTp: false,
          rules: trailRules,
          triggerPriceType: 'mark',
          ...deriveTemplateFlags({ rules: trailRules }),
        })
        .returning()
    )[0];
  if (!tpl2) throw new Error('模板创建失败');
  const placed2 = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: String(qty),
    marginMode: 'cross',
    templateId: tpl2.id,
  });
  if (!placed2.ok) {
    check('B5 开仓', false, JSON.stringify(placed2));
    return;
  }
  await waitPosition('open');
  const legs2 = await db.query.conditionalOrders.findMany({
    where: eq(conditionalOrders.sourceOrderId, placed2.result.orderId),
  });
  for (const l of legs2) createdConditionals.add(l.id);
  for (const l of legs2)
    await m.checkActivation(await track(l.id), account as AccountRow);
  const rows2 = await db.query.conditionalOrders.findMany({
    where: eq(conditionalOrders.sourceOrderId, placed2.result.orderId),
  });
  const tp2 = rows2
    .filter((r) => r.kind === 'tp')
    .sort(
      (a, b) =>
        Number(specOf(a).stageIndex ?? 0) - Number(specOf(b).stageIndex ?? 0),
    )[0];
  const sl2 = rows2.find((r) => r.kind === 'sl');
  const sl2spec = specOf(sl2);
  check(
    'B5 止损腿是移动（开仓即跟踪：带硬止损线）且带保本标记',
    sl2 !== undefined &&
      sl2spec.trailing?.hardStopPrice !== undefined &&
      sl2spec.breakevenAfterTp === true &&
      rows2.every((r) => r.status === 'active'),
    rows2
      .map((r) => `${r.kind}:${r.status}:${specOf(r).breakevenAfterTp ?? ''}`)
      .join(','),
  );
  if (!tp2 || !sl2) return;
  const anchor2 = Number(specOf(await legRow(sl2.id)).anchorPremium);
  let open2: number | undefined;
  const dl2 = Date.now() + 30_000;
  for (;;) {
    await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account?.id,
    });
    open2 = lotsOpenFeeRate(
      await db.query.positionLots.findMany({
        where: eq(positionLots.orderId, placed2.result.orderId),
      }),
      SYMBOL.split('-')[1] ?? '',
    );
    if (open2 !== undefined || Date.now() > dl2) break;
    await sleep(2_000);
  }
  const trig2 = Number(legEffectiveTriggerPrice(specOf(tp2), stateOf(tp2)));
  await feed(tp2.id, trig2 + tick);
  await waitPosition({ qty: qty / 2 });
  await m.applyBreakeven(sl2.groupId, tp2.id);
  const sl2after = await legRow(sl2.id);
  // #1487: the trailing leg's floor through the shared reader
  const floor2 = Number(legBreakevenFloor(stateOf(sl2after)));
  const expected2 = alignTriggerToGrid(
    anchor2 * (1 + (open2 ?? 0) + (takerRate ?? 0)),
    true,
    tick,
  );
  check(
    'B6 移动止损腿上落下保本地板 = 锚点 ×(1 + 开仓费率 + taker 费率)，按 tick 向上取整',
    (sl2after?.state as { breakevenApplied?: boolean } | null)
      ?.breakevenApplied === true &&
      Math.abs(floor2 - expected2) <= expected2 * 1e-9,
    `floor=${floor2} 期望=${expected2.toFixed(6)}（锚点 ${anchor2}、硬止损 ${sl2spec.trailing?.hardStopPrice}）`,
  );
  // First let the trailing stop activate near the TP price (extreme ≈ anchor
  // +1%, drawdown line ≈ anchor ×0.98 < breakeven line)
  await feed(sl2.id, trig2);
  await feed(sl2.id, trig2);
  check(
    'B7 移动止损已激活、仍未触发（价格在保本线之上）',
    (await legRow(sl2.id))?.status === 'active',
  );
  // Drop below the breakeven line but well above the drawdown line (≈ anchor
  // ×0.98) and the hard stop (anchor ×0.97)
  await feed(sl2.id, floor2 - tick * 5);
  const fired2 = await legRow(sl2.id);
  check(
    'B8 跌破保本线：移动止损按保本地板触发（回撤线与硬止损都还远）',
    fired2?.status === 'done' &&
      floor2 - tick * 5 > Number(sl2spec.trailing?.hardStopPrice) &&
      floor2 - tick * 5 > trig2 * 0.97,
    `${fired2?.status}/${fired2?.error ?? ''}`,
  );
  const flat2 = await waitPosition('flat');
  check('B8 仓位清空', flat2 === undefined, JSON.stringify(flat2));
}

/**
 * C1–C4 (#1488): the breakeven backstop on demo trading. Same harness as
 * B1–B4 (the monitor is driven on this run's rows only).
 */
async function backstopPhase(h: {
  m: {
    checkActivation(t: never, a: AccountRow): Promise<void>;
    applyBreakeven(groupId: string | null, tpRowId: string): Promise<void>;
  };
  track(id: string): Promise<unknown>;
  feed(id: string, price: number): Promise<void>;
}): Promise<void> {
  console.log('\n  C1–C4 保本兜底（#1488）：止损只平 25%');
  const rules: PerpTpslRule[] = [
    {
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value: '1',
      ratio: '50',
      exec: 'market',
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
      ratio: '25',
      exec: 'market',
    },
    { kind: 'breakeven', side: 'sl' },
  ];
  const name = 'smoke #1488 止损 25% + 保本兜底';
  const tpl =
    (await db.query.tpslTemplates.findFirst({
      where: and(
        eq(tpslTemplates.userId, userId),
        eq(tpslTemplates.scope, 'perp'),
        eq(tpslTemplates.name, name),
      ),
    })) ??
    (
      await db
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
        .returning()
    )[0];
  if (!tpl) throw new Error('模板创建失败');

  // An even lot count ≥ 4: half (TP1) and the rest stay on the lot grid
  const lots = Math.max(4, Math.ceil(20 / (mark * lot)));
  const qty = Number(((lots + (lots % 2)) * lot).toFixed(8));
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
    check('C1 开仓', false, JSON.stringify(placed));
    return;
  }
  if (!(await waitPosition('open'))) {
    check('C1 开仓后持仓可见', false);
    return;
  }
  const legs = await db.query.conditionalOrders.findMany({
    where: eq(conditionalOrders.sourceOrderId, placed.result.orderId),
  });
  for (const l of legs) createdConditionals.add(l.id);
  for (const l of legs) {
    await h.m.checkActivation(
      (await h.track(l.id)) as never,
      account as AccountRow,
    );
  }
  const rows = await db.query.conditionalOrders.findMany({
    where: eq(conditionalOrders.sourceOrderId, placed.result.orderId),
  });
  const tps = rows
    .filter((r) => r.kind === 'tp')
    .sort(
      (a, b) =>
        Number(specOf(a).stageIndex ?? 0) - Number(specOf(b).stageIndex ?? 0),
    );
  const userSl = rows.find(
    (r) => r.kind === 'sl' && !isBreakevenBackstop(r.spec),
  );
  const backstop = rows.find((r) => isBreakevenBackstop(r.spec));
  check(
    'C1 落腿：两档止盈 + 25% 止损 + 一条保本兜底（比例 100、无触发价），全部激活',
    tps.length === 2 &&
      userSl !== undefined &&
      specOf(userSl).ratioPct === '25' &&
      backstop !== undefined &&
      specOf(backstop).ratioPct === '100' &&
      specOf(backstop).trigger?.price === undefined &&
      specOf(backstop).breakevenAfterTp === true &&
      rows.every((r) => r.status === 'active'),
    rows
      .map(
        (r) =>
          `${r.kind}${isBreakevenBackstop(r.spec) ? '(兜底)' : ''}:${specOf(r).ratioPct}:${r.status}`,
      )
      .join(','),
  );
  const tp0 = tps[0];
  if (!tp0 || !userSl || !backstop) return;
  const anchor = Number(specOf(await legRow(backstop.id)).anchorPremium);

  // ---------------- C2 before TP1: no line, never fires ----------------
  // Below where breakeven will be, above the user's −3% stop
  await h.feed(backstop.id, anchor * 0.99);
  const dormant = await legRow(backstop.id);
  check(
    'C2 首档前跌到保本价之下（仍在 −3% 止损之上）：兜底不触发、没有触发线',
    dormant?.status === 'active' &&
      legEffectiveTriggerPrice(specOf(dormant), stateOf(dormant)) === undefined,
    `${dormant?.status} line=${legEffectiveTriggerPrice(specOf(dormant), stateOf(dormant))}`,
  );

  // ---------------- C3 TP1 fills → backstop armed at breakeven ----------
  const trig0 = Number(legEffectiveTriggerPrice(specOf(tp0), stateOf(tp0)));
  await h.feed(tp0.id, trig0 + tick);
  await waitPosition({ qty: qty / 2 });
  await h.m.applyBreakeven(backstop.groupId, tp0.id);
  const armed = await legRow(backstop.id);
  const slArmed = await legRow(userSl.id);
  const be = Number(stateOf(armed).breakevenFloor);
  check(
    'C3 首档止盈成交后兜底被抬到保本价，与用户止损同一条保本线',
    stateOf(armed).breakevenApplied === true &&
      be > anchor &&
      Number(legEffectiveTriggerPrice(specOf(armed), stateOf(armed))) === be &&
      Number(stateOf(slArmed).breakevenFloor) === be,
    `backstop=${be} userSl=${stateOf(slArmed).breakevenFloor} anchor=${anchor}`,
  );
  check(
    'C3 #1542：保本线落在合约 tick 网格上（通知 / 编辑器回填读的就是它）',
    tick > 0 && Math.abs(be / tick - Math.round(be / tick)) < 1e-6,
    `breakevenFloor=${stateOf(armed).breakevenFloor} tick=${tick}`,
  );

  // ---------------- C4 below breakeven → the whole remainder closes -------
  await h.feed(backstop.id, be - tick * 5);
  const fired = await legRow(backstop.id);
  check(
    'C4 跌破保本线：兜底触发并执行（整腿口径）',
    fired?.status === 'done',
    `${fired?.status}/${fired?.error ?? ''}`,
  );
  const flat = await waitPosition('flat');
  check(
    'C4 剩余仓位全平（不是只平止损的 25%）',
    flat === undefined,
    JSON.stringify(flat),
  );
  const rest = await db.query.conditionalOrders.findMany({
    where: inArray(
      conditionalOrders.id,
      rows.filter((r) => r.id !== backstop.id).map((r) => r.id),
    ),
  });
  check(
    'C4 组里其余腿不再在途（止盈二档 / 用户止损已收割）',
    rest.every((r) => !['pending', 'active', 'triggered'].includes(r.status)),
    rest.map((r) => `${r.kind}:${r.status}/${r.error ?? ''}`).join(','),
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
