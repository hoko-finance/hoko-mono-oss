/**
 * Smoke test (Issue #993): perp SL side mixing "fixed + trailing" — one fixed
 * SL guards the bulk, one trailing SL follows the rise, each closing a part.
 * #980 used to reject both on the grounds that "the interaction between the
 * breakeven ratchet moving the fixed line and the trailing floor is
 * unreviewed"; this turns "unreviewed" into "measured". Runs once each for
 * order-attached (strategy → rule list → planRulesToSpecs)
 * and attached later (position protection set setPerpPositionProtection),
 * with a separate minimum position per scenario:
 *
 * - A TP +1% close 50% + fixed SL −2% close 50% + trailing SL (callback 3%)
 *   close 50% + breakeven:
 *   A1 persist legs: both sls carry the breakeven flag, both on the platform
 *      (the fixed one with stageIndex, the trailing one with a hard stop
 *      line);
 *   A2 first TP tier fills → one `[audit] breakeven applied` line per sl: the
 *      fixed line rises to the breakeven price, the trailing leg records the
 *      same breakeven floor;
 *   A3 below the breakeven line (well above fixed −2% and hard stop −3%),
 *      feed the trailing leg first → it closes the remainder at the floor →
 *      flat; the fixed leg is reaped as the group closes fully;
 * - B no breakeven, TP +5% close 50% (out of reach) + fixed −2% 50% +
 *   trailing 3% 50%:
 *   B2 fixed SL triggers → closes half, group not fully consumed; trailing leg
 *      and TP still active (they don't reap each other);
 *   B3 keeps falling through the trailing leg's hard stop line → closes the
 *      remainder → flat, TP reaped;
 * - C same as B, reversed: C2 first rises 2% so the trailing leg records an
 *   extreme, then falls back below the callback line but above the fixed line
 *   → the trailing leg closes half first, the fixed leg still active; C3
 *   breaks the fixed line → fully closed;
 * - D total > 100 (#695 first come, first served): fixed −2% close 60% +
 *   trailing 3% close 60%, no TP: D2 fixed closes 60% first; D3 trailing
 *   triggers and closes only the remaining 40% (capped at the group's
 *   remainder) → flat.
 *
 * ## Why drive the monitor ourselves (same as smoke-perp-breakeven-fee /
 * smoke-perp-protection-set)
 * `poll()` / `breakevenSweep()` scan the whole DB and would act on every
 * user's legs in it. This script builds its own Tracked, swaps PriceBus for a
 * stub with injectable prices, and calls `checkActivation` / `evaluate` /
 * `applyBreakeven` (per group) only on **rows it created**. Repeated price
 * feeds to the same leg reuse the same Tracked (the trailing leg's extreme
 * lives in memory).
 *
 * ## Safety boundaries
 * - Runs only on accounts with `simulated=true`; `--account` is required (via
 *   scripts/lib/script-accounts);
 * - **Stop any external engine before running**: its poll would evaluate these
 *   rows against real market data, racing the fed prices into double
 *   execution;
 * - **The contract must have no position at startup**: each scenario's
 *   cleanup closes the contract's whole position;
 * - Triggering relies entirely on fed prices; real market data won't trigger
 *   (no external engine evaluating);
 * - Cleanup: for each scenario, conditional orders that appeared this run are
 *   finalized, the position is closed and self-verified; clearing only
 *   touches rows created this run, never the account's other contracts /
 *   other in-flight orders. Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-mixed-stop.ts \
 *         --account=<uuid> [--symbol=ETH-USDT-PERP] [--mode=attached|protection|both]
 */
import { schema } from '@hoko/db';
import {
  type ConditionalSpec,
  deriveTemplateFlags,
  type PerpProtectionSetRequestInput,
  type PerpTpslRule,
  perpProtectionSetRequest,
} from '@hoko/schemas';
import { and, eq, inArray } from 'drizzle-orm';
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
import { setPerpPositionProtection } from '../src/lib/perp-protection-set';
import { legEffectiveLine, legFloor } from './lib/leg-lines';
import { requireScriptAccounts } from './lib/script-accounts';

const { conditionalOrders, orders, tpslTemplates } = schema;

const SYMBOL =
  process.argv.find((a) => a.startsWith('--symbol='))?.split('=')[1] ??
  'ETH-USDT-PERP';
const MODE_ARG =
  process.argv.find((a) => a.startsWith('--mode='))?.split('=')[1] ?? 'both';
const MODES = (
  MODE_ARG === 'both' ? ['attached', 'protection'] : [MODE_ARG]
) as Mode[];
type Mode = 'attached' | 'protection';
if (!MODES.every((m) => m === 'attached' || m === 'protection')) {
  console.error('--mode 只认 attached | protection | both');
  process.exit(1);
}

let pass = 0;
let failed = 0;
const results: string[] = [];
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) pass++;
  else failed++;
  results.push(`${ok ? '✅' : '❌'} ${label}`);
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Explicitly named, refuses the prod DB, refuses live (#679); no --allow-live
// escape hatch: every scenario really opens a position
const [account] = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/smoke-perp-mixed-stop.ts --account=<id> [--symbol=ETH-USDT-PERP] [--mode=attached|protection|both]',
  exchanges: ['okx', 'bitget'],
});
if (account?.simulated !== true || account.status !== 'active') {
  console.error('只在状态正常的模拟盘账户上运行');
  process.exit(1);
}
const EXCHANGE = account.exchange as 'okx' | 'bitget';
const userId = account.userId;
const ACC = account.id;
console.log(
  `=== ${EXCHANGE} 模拟盘 ${SYMBOL} account=${ACC} mode=${MODES.join('+')} ===\n`,
);

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const tick = meta.tickSize;
const lot = meta.lotSize;
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker({
  exchange: EXCHANGE,
  marketType: 'perp',
  symbol: SYMBOL,
});
const mark0 = Number(ticker.markPrice ?? ticker.last);
if (!(mark0 > 0)) {
  console.error('取不到标记价');
  process.exit(1);
}
const decimals = (n: number) => {
  const s = String(n);
  return s.includes('e-')
    ? Number(s.split('e-')[1])
    : (s.split('.')[1]?.length ?? 0);
};
/** Directional rounding to tick: up = round up */
const px = (v: number, up: boolean) =>
  ((up ? Math.ceil(v / tick - 1e-9) : Math.floor(v / tick + 1e-9)) * tick)
    .toFixed(decimals(tick))
    .replace(/\.?0+$/, '');
const q = (v: number) =>
  (Math.round(v / lot) * lot).toFixed(decimals(lot)).replace(/\.?0+$/, '');
// A multiple of 10 lots: 50% / 60% / 40% all land on the lot grid; notional ≥
// 20 USDT
const QTY = Number(
  q(Math.max(10, Math.ceil(20 / (mark0 * lot) / 10) * 10) * lot),
);
console.log(`  tick=${tick} lot=${lot} 标记价=${mark0} 每笔=${QTY}`);

// ---------- Exchange-side readings ----------
async function livePosition(): Promise<
  { side: string; qty: number; avg: number } | undefined
> {
  const client = privateClientFor(account as AccountRow);
  try {
    const p = (await client.getPositions('perp')).find(
      (x) => x.ref.symbol === SYMBOL && Number(x.quantity) > 0,
    );
    return p
      ? { side: p.side, qty: Number(p.quantity), avg: Number(p.entryPrice) }
      : undefined;
  } finally {
    await client.close().catch(() => {});
  }
}
async function waitPosition(
  want: 'open' | 'flat' | { qty: number },
  timeoutMs = 30_000,
) {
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
const sync = () =>
  syncPerpActivity(userId, EXCHANGE, { force: true, accountId: ACC });
async function legRow(id: string) {
  return db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, id),
  });
}
const specOf = (r?: { spec: ConditionalSpec } | null) =>
  (r?.spec ?? {}) as Partial<Extract<ConditionalSpec, { kind: 'tp' | 'sl' }>>;
/** The breakeven flag lives only on sl specs */
const beOf = (r?: { spec: ConditionalSpec } | null) =>
  (r?.spec as { breakevenAfterTp?: boolean } | undefined)?.breakevenAfterTp ===
  true;
const stateOf = (r?: { state: unknown } | null) =>
  (r?.state ?? {}) as {
    breakevenApplied?: boolean;
    effectiveTriggerPrice?: string;
  };

// ---------- Monitor stub (evaluates only rows we created) ----------
let stubPrice = mark0;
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
  indexPrice: String(stubPrice),
  volume24h: '0',
  change24hPct: '0',
  ts: Date.now(),
});
busStub.subscribeTicker = () => () => {};
const executor = new ConditionalExecutor();
const monitor = new ConditionalOrderMonitor(bus, executor);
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
/**
 * The same leg reuses its in-memory Tracked (the trailing leg's extreme lives
 * only in memory; monitor may not persist between feeds); if the DB row's
 * revision was advanced elsewhere (the breakeven ratchet writes to the DB),
 * rebuild from the DB — the same basis as monitor's own poll refresh.
 */
async function track(id: string): Promise<Tracked> {
  const row = await legRow(id);
  if (!row) throw new Error(`条件单 ${id} 不见了`);
  const cur = m.tracked.get(id);
  if (cur && cur.row.revision === row.revision) return cur;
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
/** Reaping is fired off with void: wait for it to persist */
async function waitStatus(
  id: string,
  want: string,
  timeoutMs = 15_000,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = (await legRow(id))?.status;
    if (s === want || Date.now() > deadline) return s;
    await sleep(1_000);
  }
}

// ---------- Scenario shapes ----------
interface Shape {
  tp?: { pct: number; ratio: number };
  slFixed: { pct: number; ratio: number };
  slTrail: { cb: number; ratio: number };
  breakeven: boolean;
}
interface Opened {
  groupId: string | null;
  tp?: typeof conditionalOrders.$inferSelect;
  fixed: typeof conditionalOrders.$inferSelect;
  trail: typeof conditionalOrders.$inferSelect;
  anchor: number;
}

function rulesOf(s: Shape): PerpTpslRule[] {
  return [
    ...(s.tp
      ? [
          {
            kind: 'fixed',
            side: 'tp',
            basis: 'change',
            value: String(s.tp.pct),
            ratio: String(s.tp.ratio),
            exec: 'market',
          } as const,
        ]
      : []),
    {
      kind: 'fixed',
      side: 'sl',
      basis: 'change',
      value: String(s.slFixed.pct),
      ratio: String(s.slFixed.ratio),
      exec: 'market',
    },
    {
      kind: 'trailing',
      side: 'sl',
      actBasis: 'change',
      cbMode: 'ratio',
      cb: String(s.slTrail.cb),
      ratio: String(s.slTrail.ratio),
    },
    ...(s.breakeven ? [{ kind: 'breakeven', side: 'sl' } as const] : []),
  ];
}
async function ensureTemplate(s: Shape): Promise<string> {
  const rules = rulesOf(s);
  const name = `smoke #993 ${s.tp ? `止盈${s.tp.pct}%/${s.tp.ratio}` : '无止盈'} 固定${s.slFixed.pct}%/${s.slFixed.ratio} 移动${s.slTrail.cb}%/${s.slTrail.ratio}${s.breakeven ? ' 保本' : ''}`;
  const found = await db.query.tpslTemplates.findFirst({
    where: and(
      eq(tpslTemplates.userId, userId),
      eq(tpslTemplates.scope, 'perp'),
      eq(tpslTemplates.name, name),
    ),
  });
  if (found) return found.id;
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
  if (!row) throw new Error('模板创建失败');
  return row.id;
}

let keySeq = 0;
/**
 * Open a long and attach this protection set; returns undefined on failure
 * (check already recorded)
 */
async function open(
  mode: Mode,
  tag: string,
  s: Shape,
): Promise<Opened | undefined> {
  let rows: (typeof conditionalOrders.$inferSelect)[];
  let groupId: string | null = null;
  if (mode === 'attached') {
    const placed = await placePerpOrder(userId, {
      exchange: EXCHANGE,
      accountId: ACC,
      symbol: SYMBOL,
      side: 'buy',
      type: 'market',
      quantity: String(QTY),
      marginMode: 'cross',
      templateId: await ensureTemplate(s),
    });
    if (!placed.ok) {
      check(`${tag} 随单开仓`, false, JSON.stringify(placed));
      return undefined;
    }
    if (!(await waitPosition('open'))) {
      check(`${tag} 开仓后持仓可见`, false);
      return undefined;
    }
    const src = await db.query.orders.findFirst({
      where: eq(orders.id, placed.result.orderId),
    });
    // Platform-carrier orders don't write a native attached snapshot (tpsl
    // records only native legs): the whole mixed set goes through engine,
    // not a single native leg
    check(
      `${tag} 随单无原生附带（orders.tpsl 为空），保护全在平台条件单`,
      src !== undefined && src.tpsl === null,
      JSON.stringify(src?.tpsl),
    );
    const legs = await db.query.conditionalOrders.findMany({
      where: eq(conditionalOrders.sourceOrderId, placed.result.orderId),
    });
    for (const l of legs) {
      if (l.status === 'pending')
        await m.checkActivation(await track(l.id), account as AccountRow);
    }
    rows = await db.query.conditionalOrders.findMany({
      where: eq(conditionalOrders.sourceOrderId, placed.result.orderId),
    });
    groupId = rows[0]?.groupId ?? null;
  } else {
    const placed = await placePerpOrder(userId, {
      exchange: EXCHANGE,
      accountId: ACC,
      symbol: SYMBOL,
      side: 'buy',
      type: 'market',
      quantity: String(QTY),
      marginMode: 'cross',
    });
    if (!placed.ok) {
      check(`${tag} 开仓`, false, JSON.stringify(placed));
      return undefined;
    }
    const pos = await waitPosition('open');
    if (!pos) {
      check(`${tag} 开仓后持仓可见`, false);
      return undefined;
    }
    await sync();
    const legs: PerpProtectionSetRequestInput['legs'] = [
      ...(s.tp
        ? [
            {
              ref: 'tp',
              side: 'tp',
              kind: 'fixed',
              trigger: px(pos.avg * (1 + s.tp.pct / 100), true),
              qty: q((QTY * s.tp.ratio) / 100),
              exec: { type: 'market' },
              src: 'mark',
              origin: { type: 'new' },
            } as const,
          ]
        : []),
      {
        ref: 'sl-fixed',
        side: 'sl',
        kind: 'fixed',
        trigger: px(pos.avg * (1 - s.slFixed.pct / 100), false),
        qty: q((QTY * s.slFixed.ratio) / 100),
        exec: { type: 'market' },
        src: 'mark',
        origin: { type: 'new' },
      },
      {
        ref: 'sl-trail',
        side: 'sl',
        kind: 'trailing',
        callback: { type: 'pct', value: String(s.slTrail.cb) },
        qty: q((QTY * s.slTrail.ratio) / 100),
        exec: { type: 'market' },
        src: 'mark',
        origin: { type: 'new' },
      },
    ];
    const req = perpProtectionSetRequest.parse({
      exchange: EXCHANGE,
      accountId: ACC,
      symbol: SYMBOL,
      positionSide: 'long',
      marginMode: 'cross',
      legs,
      breakeven: s.breakeven,
      idempotencyKey: `smoke-993-${Date.now()}-${keySeq++}`,
    });
    const r = await setPerpPositionProtection(userId, req);
    if (!r.ok || !r.receipt.groupId) {
      check(`${tag} 保护集提交`, false, JSON.stringify(r));
      return undefined;
    }
    check(
      `${tag} 保护集提交 200（此前 #980 拒 mixed_stop_kinds）`,
      r.receipt.items.every((i) => i.ok),
      JSON.stringify(r.receipt.items.map((i) => `${i.ref}:${i.action}`)),
    );
    groupId = r.receipt.groupId;
    rows = await db.query.conditionalOrders.findMany({
      where: and(
        eq(conditionalOrders.groupId, groupId),
        inArray(conditionalOrders.status, ['pending', 'active']),
      ),
    });
    for (const l of rows) {
      if (l.status === 'pending')
        await m.checkActivation(await track(l.id), account as AccountRow);
    }
    rows = await db.query.conditionalOrders.findMany({
      where: eq(conditionalOrders.groupId, groupId),
    });
  }
  const tp = rows.find((r) => r.kind === 'tp');
  const sls = rows.filter((r) => r.kind === 'sl');
  const fixed = sls.find((r) => !specOf(r).trailing);
  const trail = sls.find((r) => specOf(r).trailing);
  check(
    `${tag} 落腿：两条 sl（固定带 stageIndex、移动带硬止损线）${s.breakeven ? '各带保本标志' : '都不带保本标志'}，全部 active`,
    sls.length === 2 &&
      fixed !== undefined &&
      trail !== undefined &&
      specOf(fixed).stageIndex !== undefined &&
      specOf(trail).stageIndex !== undefined &&
      specOf(trail).trailing?.hardStopPrice !== undefined &&
      beOf(fixed) === s.breakeven &&
      beOf(trail) === s.breakeven &&
      (s.tp ? tp !== undefined : tp === undefined) &&
      rows.every((r) => r.status === 'active'),
    rows
      .map(
        (r) =>
          `${r.kind}${specOf(r).trailing ? '~' : ''}:${r.status}:${specOf(r).ratioPct}%:s${specOf(r).stageIndex ?? '-'}:be=${beOf(r)}`,
      )
      .join(' '),
  );
  if (!fixed || !trail) return undefined;
  return {
    groupId,
    ...(tp ? { tp } : {}),
    fixed,
    trail,
    anchor: Number(specOf(trail).anchorPremium),
  };
}

/**
 * Finalize this scenario's new conditional orders + close the position +
 * self-check; touches only rows that appeared this run
 */
async function settle(tag: string, preexisting: Set<string>): Promise<void> {
  const now = await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.exchangeAccountId, ACC),
      eq(conditionalOrders.symbol, SYMBOL),
      inArray(conditionalOrders.status, ['pending', 'active', 'triggered']),
    ),
    columns: { id: true },
  });
  const ours = now.filter((r) => !preexisting.has(r.id)).map((r) => r.id);
  if (ours.length) {
    await db
      .update(conditionalOrders)
      .set({ status: 'canceled', error: 'smoke_cleanup' })
      .where(inArray(conditionalOrders.id, ours));
    console.log(`  条件单终态化 ${ours.length} 条`);
  }
  for (const id of ours) m.tracked.delete(id);
  const pos = await livePosition();
  if (pos) {
    const r = await closePerpPosition(userId, {
      exchange: EXCHANGE,
      accountId: ACC,
      symbol: SYMBOL,
      positionSide: pos.side as 'long' | 'short',
      execution: 'market',
    });
    console.log(
      `  平仓 ${pos.side} ${pos.qty}: ${r.ok ? 'ok' : JSON.stringify(r)}`,
    );
  }
  const flat = await waitPosition('flat', 45_000);
  if (flat) {
    check(`${tag} 收尾：仓位已平回`, false, JSON.stringify(flat));
    throw new Error('收尾没平干净，后续场景不跑');
  }
}

async function snapshot(): Promise<Set<string>> {
  const rows = await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.exchangeAccountId, ACC),
      eq(conditionalOrders.symbol, SYMBOL),
    ),
    columns: { id: true },
  });
  return new Set(rows.map((r) => r.id));
}

// ---------- Scenarios ----------
const half = QTY / 2;

async function scenarioA(mode: Mode): Promise<void> {
  const tag = `[${mode}] A`;
  console.log(`\n--- ${tag} 止盈 50% + 固定 50% + 移动 50% + 保本 ---`);
  const o = await open(mode, tag, {
    tp: { pct: 1, ratio: 50 },
    slFixed: { pct: 2, ratio: 50 },
    slTrail: { cb: 3, ratio: 50 },
    breakeven: true,
  });
  if (!o?.tp) return;
  const audit: string[] = [];
  const origLog = console.log;
  console.log = (...a: unknown[]) => {
    audit.push(a.map(String).join(' '));
    origLog(...a);
  };
  try {
    await feed(o.tp.id, Number(specOf(o.tp).trigger?.price) + tick);
    await waitPosition({ qty: half });
    // settle already called it once via void; call again per group
    // (idempotent) so it's persisted by the time we assert
    await m.applyBreakeven(o.groupId, o.tp.id);
  } finally {
    console.log = origLog;
  }
  const fixed = await legRow(o.fixed.id);
  const trail = await legRow(o.trail.id);
  // #1487: through the shared readers — the fixed leg's effective line
  // (user price combined with breakevenFloor), the trailing leg's floor
  const beFixed = Number(legEffectiveLine(fixed));
  const floor = Number(legFloor(trail));
  const appliedFor = (id: string) =>
    audit.some((l) => l.includes(`[audit] breakeven applied sl=${id}`));
  check(
    `${tag}2 首档止盈成交 → 两条 sl 各一行 [audit] breakeven applied`,
    appliedFor(o.fixed.id) && appliedFor(o.trail.id),
    audit.filter((l) => l.includes('breakeven applied')).join(' | '),
  );
  check(
    `${tag}2 固定线抬到保本价、移动腿地板 = 同一个保本价（> 锚点）`,
    stateOf(fixed).breakevenApplied === true &&
      stateOf(trail).breakevenApplied === true &&
      beFixed > o.anchor &&
      Math.abs(beFixed - floor) <= tick,
    `固定 ${specOf(o.fixed).trigger?.price} → ${beFixed}；移动地板 ${floor}；锚点 ${o.anchor}`,
  );
  /**
   * In real markets the price must have crossed entry before the TP fills, so
   * the trailing leg would long since be activated; we only fed the TP leg,
   * so first let the trailing leg activate for one beat at the TP price (same
   * as B7 in smoke-perp-breakeven-fee). That activation beat only records the
   * extreme and doesn't check the line (evaluateTrailing's activation branch
   * returns first); unrelated to mixing.
   */
  await feed(o.trail.id, Number(specOf(o.tp).trigger?.price) + tick);
  check(
    `${tag}3 移动腿在止盈价上激活、未触发`,
    (await legRow(o.trail.id))?.status === 'active',
  );
  // Well above fixed −2% and hard stop −3%: only the breakeven floor can make
  // the trailing leg trigger
  const price = floor - tick * 5;
  await feed(o.trail.id, price);
  const fired = await legRow(o.trail.id);
  check(
    `${tag}3 跌破保本线：移动腿按地板触发（固定线 ${beFixed}、硬止损 ${specOf(o.trail).trailing?.hardStopPrice} 都不是它的触发原因）`,
    fired?.status === 'done' &&
      price > Number(specOf(o.trail).trailing?.hardStopPrice) &&
      price > Number(specOf(o.fixed).trigger?.price),
    `${fired?.status}/${fired?.error ?? ''}`,
  );
  check(`${tag}3 仓位清空`, (await waitPosition('flat')) === undefined);
  check(
    `${tag}3 组平满 → 固定腿被收割（canceled，未再下单）`,
    (await waitStatus(o.fixed.id, 'canceled')) === 'canceled',
  );
}

async function scenarioB(mode: Mode): Promise<void> {
  const tag = `[${mode}] B`;
  console.log(`\n--- ${tag} 不勾保本：固定先触发，移动后平剩余 ---`);
  const o = await open(mode, tag, {
    tp: { pct: 5, ratio: 50 },
    slFixed: { pct: 2, ratio: 50 },
    slTrail: { cb: 3, ratio: 50 },
    breakeven: false,
  });
  if (!o?.tp) return;
  const fixedTrig = Number(specOf(o.fixed).trigger?.price);
  await feed(o.fixed.id, fixedTrig - tick);
  check(
    `${tag}2 固定止损触发并执行`,
    (await legRow(o.fixed.id))?.status === 'done',
  );
  const p = await waitPosition({ qty: half });
  await sleep(3_000);
  check(
    `${tag}2 平一半、组未吃满：移动腿与止盈仍 active（互不收割）`,
    p !== undefined &&
      Math.abs(p.qty - half) <= lot / 2 &&
      (await legRow(o.trail.id))?.status === 'active' &&
      (await legRow(o.tp.id))?.status === 'active',
    `pos=${p?.qty}`,
  );
  const hard = Number(specOf(o.trail).trailing?.hardStopPrice);
  await feed(o.trail.id, hard - tick);
  check(
    `${tag}3 继续跌破硬止损线：移动腿触发并执行`,
    (await legRow(o.trail.id))?.status === 'done',
  );
  check(`${tag}3 仓位清空`, (await waitPosition('flat')) === undefined);
  check(
    `${tag}3 组平满 → 止盈被收割`,
    (await waitStatus(o.tp.id, 'canceled')) === 'canceled',
  );
}

async function scenarioC(mode: Mode): Promise<void> {
  const tag = `[${mode}] C`;
  console.log(`\n--- ${tag} 反向：移动先触发，固定后平剩余 ---`);
  const o = await open(mode, tag, {
    tp: { pct: 5, ratio: 50 },
    slFixed: { pct: 2, ratio: 50 },
    slTrail: { cb: 3, ratio: 50 },
    breakeven: false,
  });
  if (!o?.tp) return;
  const high = o.anchor * 1.02;
  await feed(o.trail.id, high);
  await feed(o.trail.id, high);
  const line = high * 0.97;
  const fixedTrig = Number(specOf(o.fixed).trigger?.price);
  check(
    `${tag}2 涨 2% 记下极值后仍 active（回撤线 ≈ ${line.toFixed(2)} > 固定线 ${fixedTrig}）`,
    (await legRow(o.trail.id))?.status === 'active' && line > fixedTrig,
  );
  // Below the callback line, above the fixed line
  const price = (line + fixedTrig) / 2;
  await feed(o.trail.id, price);
  check(
    `${tag}2 回落到 ${price.toFixed(2)}：移动腿先触发并执行`,
    (await legRow(o.trail.id))?.status === 'done',
  );
  const p = await waitPosition({ qty: half });
  await sleep(3_000);
  check(
    `${tag}2 平一半：固定腿与止盈仍 active`,
    p !== undefined &&
      Math.abs(p.qty - half) <= lot / 2 &&
      (await legRow(o.fixed.id))?.status === 'active' &&
      (await legRow(o.tp.id))?.status === 'active',
    `pos=${p?.qty}`,
  );
  await feed(o.fixed.id, fixedTrig - tick);
  check(
    `${tag}3 击穿固定线：固定止损触发并执行`,
    (await legRow(o.fixed.id))?.status === 'done',
  );
  check(`${tag}3 仓位清空`, (await waitPosition('flat')) === undefined);
}

async function scenarioD(mode: Mode): Promise<void> {
  const tag = `[${mode}] D`;
  console.log(`\n--- ${tag} 合计 120%：先到先得、按组剩余封顶（#695） ---`);
  const o = await open(mode, tag, {
    slFixed: { pct: 2, ratio: 60 },
    slTrail: { cb: 3, ratio: 60 },
    breakeven: false,
  });
  if (!o) return;
  const fixedTrig = Number(specOf(o.fixed).trigger?.price);
  await feed(o.fixed.id, fixedTrig - tick);
  const rest = Number(q(QTY * 0.4));
  const p = await waitPosition({ qty: rest });
  check(
    `${tag}2 固定先平 60%`,
    (await legRow(o.fixed.id))?.status === 'done' &&
      p !== undefined &&
      Math.abs(p.qty - rest) <= lot / 2,
    `pos=${p?.qty}`,
  );
  const hard = Number(specOf(o.trail).trailing?.hardStopPrice);
  await feed(o.trail.id, hard - tick);
  const closed = (await executor.closedByLegs([o.trail.id])).get(o.trail.id);
  check(
    `${tag}3 移动腿只平剩下的 40%（不是自己的 60%）`,
    (await legRow(o.trail.id))?.status === 'done' &&
      closed !== undefined &&
      Math.abs(closed - rest) <= lot / 2,
    `closed=${closed} 期望 ${rest}`,
  );
  check(`${tag}3 仓位清空`, (await waitPosition('flat')) === undefined);
}

// ---------- Main flow ----------
const before = await livePosition();
if (before) {
  console.error(
    `启动闸：${SYMBOL} 已有持仓（${before.side} ${before.qty}），拒跑——收尾平的是整仓`,
  );
  process.exit(1);
}
try {
  for (const mode of MODES) {
    for (const [name, run] of [
      ['A', scenarioA],
      ['B', scenarioB],
      ['C', scenarioC],
      ['D', scenarioD],
    ] as const) {
      const pre = await snapshot();
      try {
        await run(mode);
      } catch (e) {
        check(
          `[${mode}] ${name} 抛错`,
          false,
          e instanceof Error ? e.message : String(e),
        );
      } finally {
        await settle(`[${mode}] ${name}`, pre);
      }
    }
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  failed++;
} finally {
  console.log('\n=== 汇总 ===');
  for (const r of results) console.log(`  ${r}`);
  console.log(`\n=== ${pass} pass / ${failed} fail ===`);
  process.exit(failed > 0 ? 1 : 0);
}
