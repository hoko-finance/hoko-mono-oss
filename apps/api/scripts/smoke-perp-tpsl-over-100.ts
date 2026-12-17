/**
 * Smoke test (Issue #695): when a perp rule list's same-side close
 * percentages sum to > 100%, **first come, first served**; run on real demo
 * trading.
 *
 * ## What part it verifies
 * The executor caps staged legs' target qty at the group's remainder
 * (capToGroupRemaining); the last tier absorbs dust only after all other
 * same-kind tiers have settled (lastStageTarget); once the group is fully
 * closed the remaining live legs are reaped (reapStagedTpSiblings judges by
 * whole-group fills). Three scenarios (all long with attached legs, built by
 * template lowering + the planner):
 *
 *   S1 "fixed 90% + trailing finisher 100%", fixed tier triggers first: the
 *      fixed tier closes 90%, the finisher (full leg) closes the remaining
 *      10%, and once fully closed the SL is reaped (oco_sibling_done);
 *   S2 same shape, but the finisher's activation offset is below the fixed
 *      tier, so the finisher triggers first: closes everything at once; the
 *      fixed tier and SL are both reaped;
 *   S3 "60% + 60%": tier 1 closes 60%, tier 2 closes only the remaining 40%
 *      (not 60%); once fully closed the SL is reaped.
 *
 * ## Why drive the monitor ourselves (same as smoke-perp-staged-trailing)
 * `poll()` scans the whole DB, evaluates every user's legs against real market
 * data and really closes on reaching price. This script builds its own
 * Tracked, swaps PriceBus for a stub with injectable prices, and calls
 * `checkActivation` / `evaluate` only on **rows it created**. The whole path
 * after triggering (CAS → real market close order → settle → reap) is real.
 *
 * ## Safety boundaries
 * - Runs only on accounts with `simulated=true`; `--account` is required (via
 *   scripts/lib/script-accounts);
 * - **Stop any external engine before running**: its poll would evaluate these
 *   rows against real market data, racing this script's fed prices into
 *   double execution;
 * - **The contract must have no position at startup**: cleanup closes the
 *   contract's whole position, and this gate ensures it only closes what we
 *   opened;
 * - Trigger offsets ≥ 1%, SL −3%: real market data won't reach them in these
 *   few minutes; only fed prices trigger;
 * - Each scenario opens 10 lots (the 90% / 10% segments each need ≥ 1 lot to
 *   be distinguishable);
 * - Cleanup: every conditional order that appeared this run is finalized (by
 *   the "account + contract" snapshot difference) + the position is closed,
 *   then self-verified after a dozen-odd seconds. Templates are
 *   find-or-create and kept for reuse after the run. Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-tpsl-over-100.ts \
 *         --account=<uuid> [--symbol=ETH-USDT-PERP] [--fill]
 */
import { schema } from '@hoko/db';
import {
  type ConditionalSpec,
  deriveTemplateFlags,
  type PerpTpslRule,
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
    'bun --env-file=../../.env run scripts/smoke-perp-tpsl-over-100.ts --account=<id> [--symbol=ETH-USDT-PERP] [--fill]',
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
/** Quantities within n lots of each other */
const withinLots = (a: number, b: number, n = 0.5) =>
  Math.abs(a - b) <= lot * n + 1e-12;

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
const fixedTp = (value: string, ratio: string): PerpTpslRule => ({
  kind: 'fixed',
  side: 'tp',
  basis: 'change',
  value,
  ratio,
  exec: 'market',
});
const tailTp = (act: string, cb: string, ratio: string): PerpTpslRule => ({
  kind: 'trailing',
  side: 'tp',
  actBasis: 'change',
  act,
  cbMode: 'ratio',
  cb,
  ratio,
});
const sl3: PerpTpslRule = {
  kind: 'fixed',
  side: 'sl',
  basis: 'change',
  value: '3',
  ratio: '100',
  exec: 'market',
};
/**
 * S1: fixed +1% close 90%, finisher activates at +1.5%, 0.5% pullback closes
 * 100% (the one from the user's original screenshot)
 */
const s1Rules = [fixedTp('1', '90'), tailTp('1.5', '0.5', '100'), sl3];
/** S2: finisher activation +1% below fixed +3%; finisher triggers first */
const s2Rules = [fixedTp('3', '90'), tailTp('1', '0.5', '100'), sl3];
/** S3: 60% + 60% */
const s3Rules = [fixedTp('1', '60'), fixedTp('2', '60'), sl3];
/**
 * S4: 70% × 3 — tier 2 isn't the last tier; the old logic would close its
 * own 70%, exceeding the group's share
 */
const s4Rules = [
  fixedTp('1', '70'),
  fixedTp('2', '70'),
  fixedTp('3', '70'),
  sl3,
];
/**
 * S5: fixed +3% close 50% + finisher activating at +1% closes 50%; the
 * finisher triggers first (the old logic closed everything by the last tier's
 * cumulative total)
 */
const s5Rules = [fixedTp('3', '50'), tailTp('1', '0.5', '50'), sl3];

// =====================================================================
// Phase 1: input layer (no position opened)
// =====================================================================
console.log('\n--- 阶段 1：降格 ---');
for (const [tag, rules] of [
  ['S1', s1Rules],
  ['S2', s2Rules],
  ['S3', s3Rules],
  ['S4', s4Rules],
] as const) {
  const r = lowerPerpRules({ rules, triggerPriceType: 'mark' });
  const tp = r.ok ? r.rules.takeProfit : undefined;
  check(
    `P ${tag} 合计 > 100 降格放行，比例原样`,
    r.ok &&
      tp?.execution === 'staged' &&
      (tp.stages ?? []).reduce((a, s) => a + Number(s.ratio), 0) +
        Number(tp.trailingTail?.ratio ?? 0) >
        100,
    JSON.stringify(r.ok ? tp : r),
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

/**
 * On OKX demo trading the position endpoint lags a dozen-odd seconds after
 * open / close: always poll (see smoke-perp-trail-hard-stop)
 */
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
type ProtectiveSpec = Extract<ConditionalSpec, { kind: 'tp' | 'sl' }>;
const specOf = (r?: { spec: ConditionalSpec } | null) =>
  (r?.spec ?? {}) as Partial<ProtectiveSpec>;
async function childFilled(legId: string): Promise<number> {
  const kids = await db.query.orders.findMany({
    where: eq(orders.conditionalOrderId, legId),
  });
  return kids.reduce((a, k) => a + Number(k.filledQuantity ?? 0), 0);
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
  const t1 = await rulesTemplate('smoke #695 固定90+收尾100', s1Rules);
  const t2 = await rulesTemplate('smoke #695 收尾先触发', s2Rules);
  const t3 = await rulesTemplate('smoke #695 60+60', s3Rules);
  const t4 = await rulesTemplate('smoke #695 70x3', s4Rules);
  const t5 = await rulesTemplate('smoke #695 收尾50先触发', s5Rules);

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
  /**
   * Feed a price and evaluate one round; wait for in-flight execution and
   * voided reap writes to settle
   */
  async function feed(id: string, price: number): Promise<void> {
    stubPrice = price;
    m.evaluate(await track(id), account as AccountRow);
    await Promise.allSettled([...m.inflight]);
    await sleep(1_500);
  }
  /**
   * Effective trigger price: re-anchored to the avg fill price on activation
   * (state.effectiveTriggerPrice takes precedence)
   */
  const effTrigger = (r?: typeof conditionalOrders.$inferSelect) =>
    Number(legShownLine(r));

  const qty = Number(
    (Math.max(10, Math.ceil(20 / (mark * lot))) * lot).toFixed(8),
  );
  console.log(`  每个场景开仓 ${qty}（${Math.round(qty / lot)} lot）`);

  /**
   * Open (with template) → all legs activated → returns { tp tiers (by
   * stageIndex), sl, filled qty, anchor }
   */
  async function openWith(tag: string, templateId: string, tpCount = 2) {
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
      `${tag} 落腿并全部激活：止盈 ${tps.length} 档 + 止损`,
      tps.length === tpCount &&
        sl !== undefined &&
        rows.every((r) => r.status === 'active'),
      rows
        .map(
          (r) =>
            `${r.kind}#${specOf(r).stageIndex ?? '-'}:${specOf(r).ratioPct}:${r.status}`,
        )
        .join(','),
    );
    return {
      tps,
      sl,
      filled: Number(src?.filledQuantity ?? 0),
      avg: Number(src?.avgFillPrice ?? mark),
    };
  }

  async function expectReaped(tag: string, ids: (string | undefined)[]) {
    for (const id of ids) {
      if (!id) continue;
      const r = await legRow(id);
      check(
        `${tag} ${r?.kind}#${specOf(r).stageIndex ?? '-'} 被收割（canceled / oco_sibling_done）`,
        r?.status === 'canceled' && r.error === 'oco_sibling_done',
        `${r?.status}/${r?.error ?? ''}`,
      );
    }
  }

  // ---------------- S1: fixed 90% triggers first, finisher 100% closes the
  // rest ----------------
  console.log('\n  S1 固定 90% + 收尾 100%，固定档先触发');
  const s1 = await openWith('S1', t1.id);
  if (!s1) return;
  const [s1fix, s1tail] = s1.tps;
  if (!s1fix || !s1tail) return;
  await feed(s1fix.id, effTrigger(s1fix) + tick);
  const s1fixFilled = await childFilled(s1fix.id);
  check(
    'S1 固定档平 90%',
    withinLots(s1fixFilled, s1.filled * 0.9),
    `平 ${s1fixFilled} / 基数 ${s1.filled}`,
  );
  const s1left = await waitPosition({ qty: s1.filled - s1fixFilled });
  check(
    'S1 仓位剩 10%',
    s1left !== undefined && withinLots(s1left.qty, s1.filled * 0.1),
    JSON.stringify(s1left),
  );
  const s1act = Number(
    specOf(await legRow(s1tail.id)).trailing?.activationPrice,
  );
  const s1peak = s1act * 1.01;
  await feed(s1tail.id, s1peak);
  await feed(s1tail.id, s1peak * (1 - 0.005) - tick * 5);
  const s1tailRow = await legRow(s1tail.id);
  const s1tailFilled = await childFilled(s1tail.id);
  check(
    'S1 收尾（整腿 100%）只平剩余 10%',
    s1tailRow?.status === 'done' && withinLots(s1tailFilled, s1.filled * 0.1),
    `${s1tailRow?.status} 平 ${s1tailFilled}`,
  );
  const s1flat = await waitPosition('flat');
  check('S1 仓位清空', s1flat === undefined, JSON.stringify(s1flat));
  await expectReaped('S1', [s1.sl?.id]);

  // ---------------- S2: finisher triggers first, closes all at once
  console.log('\n  S2 收尾激活幅度低于固定档，收尾先触发');
  const s2 = await openWith('S2', t2.id);
  if (!s2) return;
  const [s2fix, s2tail] = s2.tps;
  if (!s2fix || !s2tail) return;
  const s2act = Number(
    specOf(await legRow(s2tail.id)).trailing?.activationPrice,
  );
  // Still below the fixed tier's +3%
  const s2peak = s2act * 1.005;
  await feed(s2tail.id, s2peak);
  check(
    'S2 固定档（+3%）没被碰到',
    (await legRow(s2fix.id))?.status === 'active',
  );
  await feed(s2tail.id, s2peak * (1 - 0.005) - tick * 5);
  const s2tailFilled = await childFilled(s2tail.id);
  check(
    'S2 收尾先触发：按自己的 100% 全平',
    (await legRow(s2tail.id))?.status === 'done' &&
      withinLots(s2tailFilled, s2.filled),
    `平 ${s2tailFilled} / 基数 ${s2.filled}`,
  );
  const s2flat = await waitPosition('flat');
  check('S2 仓位清空', s2flat === undefined, JSON.stringify(s2flat));
  await expectReaped('S2', [s2fix.id, s2.sl?.id]);

  // ---------------- S3: 60% + 60% ----------------
  console.log('\n  S3 60% + 60%');
  const s3 = await openWith('S3', t3.id);
  if (!s3) return;
  const [s3a, s3b] = s3.tps;
  if (!s3a || !s3b) return;
  await feed(s3a.id, effTrigger(s3a) + tick);
  const s3aFilled = await childFilled(s3a.id);
  check(
    'S3 第一档平 60%',
    withinLots(s3aFilled, s3.filled * 0.6),
    `平 ${s3aFilled}`,
  );
  await waitPosition({ qty: s3.filled - s3aFilled });
  await feed(s3b.id, effTrigger(await legRow(s3b.id)) + tick);
  const s3bFilled = await childFilled(s3b.id);
  check(
    'S3 第二档只平剩余 40%（不是 60%）',
    (await legRow(s3b.id))?.status === 'done' &&
      withinLots(s3bFilled, s3.filled - s3aFilled),
    `平 ${s3bFilled}，剩余应为 ${(s3.filled - s3aFilled).toFixed(8)}`,
  );
  const s3flat = await waitPosition('flat');
  check('S3 仓位清空', s3flat === undefined, JSON.stringify(s3flat));
  await expectReaped('S3', [s3.sl?.id]);

  /**
   * S4: the same contract first has a position **without a strategy**
   * (another lot), then one is opened with "70% × 3". Tier 2 isn't the last
   * tier: the old logic closed its own 70%, held in check only by the
   * position's closable qty — the extra 40% closed into that unrelated
   * position (the shape in the M2 comment). The new logic caps at the group's
   * remaining 30%; once fully closed tier 3 is still alive and must be reaped
   * along with the SL (the old logic required "no live TP tiers" before
   * reaping).
   */
  console.log('\n  S4 70% × 3 + 同合约另一笔无策略仓位');
  const plain = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: String(qty),
    marginMode: 'cross',
  });
  if (!plain.ok) {
    check('S4 先开无策略仓位', false, JSON.stringify(plain));
    return;
  }
  await waitPosition({ qty });
  const s4 = await openWith('S4', t4.id, 3);
  if (!s4) return;
  const [s4a, s4b, s4c] = s4.tps;
  if (!s4a || !s4b || !s4c) return;
  const total4 = qty + s4.filled;
  await waitPosition({ qty: total4 });
  await feed(s4a.id, effTrigger(s4a) + tick);
  const s4aFilled = await childFilled(s4a.id);
  check(
    'S4 第一档平 70%',
    withinLots(s4aFilled, s4.filled * 0.7),
    `平 ${s4aFilled}`,
  );
  await waitPosition({ qty: total4 - s4aFilled });
  await feed(s4b.id, effTrigger(await legRow(s4b.id)) + tick);
  const s4bFilled = await childFilled(s4b.id);
  check(
    'S4 第二档（非末档）只平本组剩余 30%，不是 70%',
    (await legRow(s4b.id))?.status === 'done' &&
      withinLots(s4bFilled, s4.filled - s4aFilled),
    `平 ${s4bFilled}，本组剩余 ${(s4.filled - s4aFilled).toFixed(8)}`,
  );
  const s4left = await waitPosition({ qty });
  check(
    'S4 那笔无策略的仓位原封不动',
    s4left !== undefined && withinLots(s4left.qty, qty),
    JSON.stringify(s4left),
  );
  await expectReaped('S4', [s4c.id, s4.sl?.id]);
  const closed4 = await closePerpPosition(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    positionSide: 'long',
    execution: 'market',
  });
  const s4flat = await waitPosition('flat');
  check(
    'S4 平掉无策略仓位后清空',
    closed4.ok && s4flat === undefined,
    JSON.stringify(s4flat),
  );

  /**
   * S5: fixed +3% close 50% + finisher (activating at +1%) close 50%; the
   * finisher triggers first. By distance the finisher sorts as the last tier,
   * so the old logic computed cumulatively (base × 100% − 0) and closed
   * everything at once; the new logic takes only its own 50% while the fixed
   * tier is still alive.
   */
  console.log('\n  S5 固定 50% + 收尾 50%，收尾先触发');
  const s5 = await openWith('S5', t5.id);
  if (!s5) return;
  const [s5fix, s5tail] = s5.tps;
  if (!s5fix || !s5tail) return;
  const s5act = Number(
    specOf(await legRow(s5tail.id)).trailing?.activationPrice,
  );
  const s5peak = s5act * 1.005;
  await feed(s5tail.id, s5peak);
  await feed(s5tail.id, s5peak * (1 - 0.005) - tick * 5);
  const s5tailFilled = await childFilled(s5tail.id);
  check(
    'S5 收尾先触发：只平自己的 50%（固定档还活着，不吸收）',
    (await legRow(s5tail.id))?.status === 'done' &&
      withinLots(s5tailFilled, s5.filled * 0.5),
    `平 ${s5tailFilled} / 基数 ${s5.filled}`,
  );
  const s5left = await waitPosition({ qty: s5.filled - s5tailFilled });
  check(
    'S5 仓位剩 50%，固定档与止损仍在',
    s5left !== undefined &&
      withinLots(s5left.qty, s5.filled * 0.5) &&
      (await legRow(s5fix.id))?.status === 'active' &&
      (await legRow(s5.sl?.id ?? ''))?.status === 'active',
    JSON.stringify(s5left),
  );
  await feed(s5fix.id, effTrigger(await legRow(s5fix.id)) + tick);
  const s5fixFilled = await childFilled(s5fix.id);
  check(
    'S5 固定档随后平剩余 50%',
    withinLots(s5fixFilled, s5.filled - s5tailFilled),
    `平 ${s5fixFilled}`,
  );
  const s5flat = await waitPosition('flat');
  check('S5 仓位清空', s5flat === undefined, JSON.stringify(s5flat));
  await expectReaped('S5', [s5.sl?.id]);
}

try {
  if (FILL) await phase2();
  else console.log('\n（未加 --fill：跳过真实开仓的阶段 2）');
} finally {
  if (FILL) await cleanup();
  console.log(`\n=== ${pass} pass / ${failed} fail ===`);
  process.exit(failed > 0 ? 1 : 0);
}
