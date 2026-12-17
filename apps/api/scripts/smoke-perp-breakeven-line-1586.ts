/**
 * Smoke test (#1586, #1539 third review item 2): a stop added with breakeven
 * after the first TP filled and the position was added to — on real demo
 * trading, with real fills for the open, TP1 and the add.
 *
 * Scenario (long): open Q, protection TP 50/50 + stop 25% + breakeven; TP1
 * fills (fed price → engine's executor really closes half), the ratchet arms
 * the group at L0 = avg0 × (1 + fees). Then add to the position: the
 * average rises to avg1 and the new breakeven line L1 = avg1 × (1 + fees)
 * sits above L0. The editor adds a stop with breakeven. With the price fed
 * between L0 and L1:
 * - before the fix (715cc30e): the sweep raises the new stop to L1, above
 *   the price, and the next evaluation fires it at market on the spot;
 * - with rule C: the stop is held at L0 (provisional) and doesn't fire; fed
 *   above L1, the next pass raises it.
 *
 * Only reachable when the add really raises the average (the market moved
 * up between the open and the add); otherwise the run says so and cleans up.
 *
 * Same harness and safety boundaries as smoke-perp-protection-set.ts: demo
 * accounts only, `--account` required, **no external engine running**, no
 * position on the contract at start; the monitor evaluates only rows this
 * run created, prices are fed; cleanup finalizes this run's conditional
 * orders, cancels its native legs and closes the position.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-breakeven-line-1586.ts \
 *         --account=<uuid> [--symbol=ETH-USDT-PERP]
 */
import { schema } from '@hoko/db';
import {
  type ConditionalSpec,
  type PerpProtectionSetRequestInput,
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
import { cancelPerpPlanOrder } from '../src/lib/perp-plan';
import { setPerpPositionProtection } from '../src/lib/perp-protection-set';
import { legEffectiveLine } from './lib/leg-lines';
import { requireScriptAccounts } from './lib/script-accounts';

const { conditionalOrders } = schema;

const SYMBOL =
  process.argv.find((a) => a.startsWith('--symbol='))?.split('=')[1] ??
  'ETH-USDT-PERP';

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) pass++;
  else failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
function note(label: string): void {
  console.log(`  ℹ️  ${label}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const [account] = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/smoke-perp-breakeven-line-1586.ts --account=<id> [--symbol=ETH-USDT-PERP]',
  exchanges: ['okx', 'bitget'],
});
if (account?.simulated !== true || account.status !== 'active') {
  console.error('只在状态正常的模拟盘账户上运行');
  process.exit(1);
}
const EXCHANGE = account.exchange as 'okx' | 'bitget';
const userId = account.userId;
const ACC = account.id;
console.log(`=== ${EXCHANGE} 模拟盘 ${SYMBOL} account=${ACC} ===\n`);

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const tick = meta.tickSize;
const lot = meta.lotSize;
async function markNow(): Promise<number> {
  const t = await getPublicClient(EXCHANGE, { simulated: true }).getTicker({
    exchange: EXCHANGE,
    marketType: 'perp',
    symbol: SYMBOL,
  });
  return Number(t.markPrice ?? t.last);
}
const mark0 = await markNow();
if (!(mark0 > 0)) {
  console.error('取不到标记价');
  process.exit(1);
}
const dp = Math.max(0, Math.round(-Math.log10(tick)));
const px = (v: number, up: boolean) =>
  (
    (up ? Math.ceil(v / tick - 1e-9) : Math.floor(v / tick + 1e-9)) * tick
  ).toFixed(dp);
const qdp = Math.max(0, Math.round(-Math.log10(lot)));
const q = (v: number) => (Math.floor(v / lot + 1e-9) * lot).toFixed(qdp);
console.log(`  tick=${tick} lot=${lot} 标记价=${mark0}`);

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
async function planIds(): Promise<string[]> {
  const client = privateClientFor(account as AccountRow);
  try {
    return (await client.getOpenConditionalOrders('perp'))
      .filter((o) => o.ref.symbol === SYMBOL && o.status === 'active')
      .map((o) => o.conditionalOrderId);
  } finally {
    await client.close().catch(() => {});
  }
}
const sync = () =>
  syncPerpActivity(userId, EXCHANGE, { force: true, accountId: ACC });
const specOf = (r?: { spec: ConditionalSpec } | null) =>
  (r?.spec ?? {}) as Partial<Extract<ConditionalSpec, { kind: 'tp' | 'sl' }>>;

let keySeq = 0;
async function submit(
  body: Omit<
    PerpProtectionSetRequestInput,
    'exchange' | 'accountId' | 'symbol' | 'idempotencyKey'
  >,
) {
  const req = perpProtectionSetRequest.parse({
    exchange: EXCHANGE,
    accountId: ACC,
    symbol: SYMBOL,
    positionSide: 'long',
    marginMode: 'cross',
    idempotencyKey: `smoke-1586-${Date.now()}-${keySeq++}`,
    ...body,
  });
  const r = await setPerpPositionProtection(userId, req, {});
  console.log(`    → ${JSON.stringify(r)}`);
  return r;
}
const rowsOf = (groupId: string) =>
  db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.groupId, groupId),
      inArray(conditionalOrders.status, ['pending', 'active']),
    ),
  });
const rowById = (id: string) =>
  db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, id),
  });

// ---------- Cleanup ----------
const preexistingConds = new Set<string>();
const preexistingPlans = new Set<string>();
let snapshotOk = false;
async function cleanup(): Promise<void> {
  console.log('\n--- 收尾 ---');
  if (!snapshotOk) return;
  const now = await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.exchangeAccountId, ACC),
      eq(conditionalOrders.symbol, SYMBOL),
      inArray(conditionalOrders.status, ['pending', 'active', 'triggered']),
    ),
    columns: { id: true },
  });
  const ours = now.filter((r) => !preexistingConds.has(r.id)).map((r) => r.id);
  if (ours.length) {
    await db
      .update(conditionalOrders)
      .set({ status: 'canceled', error: 'smoke_cleanup' })
      .where(inArray(conditionalOrders.id, ours));
    console.log(`  条件单终态化 ${ours.length} 条`);
  }
  for (const id of await planIds().catch(() => [])) {
    if (preexistingPlans.has(id)) continue;
    const r = await cancelPerpPlanOrder(userId, {
      exchange: EXCHANGE,
      accountId: ACC,
      symbol: SYMBOL,
      planOrderId: id,
    });
    console.log(`  撤计划委托 ${id}: ${r.ok ? 'ok' : JSON.stringify(r)}`);
  }
  const pos = await waitPosition('open', 5_000);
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
  check(
    '收尾自查：仓位已平回',
    (await waitPosition('flat', 45_000)) === undefined,
  );
  const left = (await planIds().catch(() => [])).filter(
    (id) => !preexistingPlans.has(id),
  );
  check('收尾自查：本轮的计划委托无残留', left.length === 0);
}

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
  applyBreakeven(groupId: string | null, by: string): Promise<void>;
};
async function track(id: string): Promise<Tracked> {
  const row = await rowById(id);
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
  const t = await track(id);
  stubPrice = price;
  m.evaluate(t, account as AccountRow);
  await Promise.allSettled([...m.inflight]);
  await sleep(1_500);
}
/** The ratchet over a group, its stops tracked (rule C reads their price) */
async function ratchet(groupId: string, price: number, by: string) {
  stubPrice = price;
  for (const r of await rowsOf(groupId)) {
    if (r.kind === 'sl') await track(r.id);
  }
  await m.applyBreakeven(groupId, by);
}

async function openLong(qty: string): Promise<boolean> {
  const placed = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    accountId: ACC,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: qty,
    marginMode: 'cross',
  });
  if (!placed.ok) {
    console.log(`  开仓被拒：${JSON.stringify(placed)}`);
    return false;
  }
  return true;
}

const leg = (
  ref: string,
  side: 'tp' | 'sl',
  trigger: string,
  qty: string,
  origin:
    | { type: 'new' }
    | {
        type: 'existing';
        carrier: 'platform';
        conditionalId: string;
        seen: { revision: number };
      } = { type: 'new' },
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
const existing = async (id: string) => ({
  type: 'existing' as const,
  carrier: 'platform' as const,
  conditionalId: id,
  seen: { revision: (await rowById(id))?.revision ?? 0 },
});

async function run(): Promise<void> {
  for (const r of await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.exchangeAccountId, ACC),
      eq(conditionalOrders.symbol, SYMBOL),
    ),
    columns: { id: true },
  }))
    preexistingConds.add(r.id);
  for (const id of await planIds()) preexistingPlans.add(id);
  snapshotOk = true;
  const before = await livePosition();
  if (before) {
    console.error(
      `启动闸：${SYMBOL} 已有持仓（${before.side} ${before.qty}），拒跑`,
    );
    process.exit(1);
  }

  // Four lots or more, a multiple of four: TP 50/50 and a 25% stop
  const lots0 = Math.max(4, Math.ceil(40 / (mark0 * lot)));
  const Q = q((lots0 + ((4 - (lots0 % 4)) % 4)) * lot);
  const H = q(Number(Q) / 2);
  const QUARTER = q(Number(Q) / 4);
  console.log(`\n--- 开仓 ${Q} ---`);
  if (!(await openLong(Q))) return check('开仓', false);
  const p0 = await waitPosition({ qty: Number(Q) });
  if (!p0) return check('开仓成交', false);
  await sync();
  console.log(`  均价 ${p0.avg}`);

  console.log('\n--- 保护集：止盈 50/50 + 止损 25% + 保本 ---');
  const r1 = await submit({
    legs: [
      leg('tp1', 'tp', px(p0.avg * 1.03, true), H),
      leg('tp2', 'tp', px(p0.avg * 1.06, true), H),
      leg('sl', 'sl', px(p0.avg * 0.95, false), QUARTER),
    ],
    breakeven: true,
  });
  if (!r1.ok || !r1.receipt.groupId) return check('保护集提交', false);
  const g1 = r1.receipt.groupId;
  const rows1 = await rowsOf(g1);
  const tp1 = rows1.find(
    (r) => r.kind === 'tp' && Number(specOf(r).trigger?.price) < p0.avg * 1.04,
  );
  const tp2 = rows1.find((r) => r.kind === 'tp' && r.id !== tp1?.id);
  const sl = rows1.find(
    (r) => r.kind === 'sl' && specOf(r).role !== 'breakevenBackstop',
  );
  const bk = rows1.find((r) => specOf(r).role === 'breakevenBackstop');
  check('组里有两档止盈、止损与兜底', !!(tp1 && tp2 && sl && bk));
  if (!tp1 || !tp2 || !sl || !bk) return;

  console.log('\n--- 首档止盈成交（喂价，真平仓）→ 保本 ---');
  await feed(tp1.id, Number(specOf(tp1).trigger?.price) + tick);
  const p1 = await waitPosition({ qty: Number(Q) - Number(H) });
  check(
    '首档真成交，仓位剩一半',
    p1 !== undefined && Math.abs(p1.qty - (Number(Q) - Number(H))) <= lot / 2,
    `仓位 ${p1?.qty}`,
  );
  await ratchet(g1, await markNow(), tp1.id);
  const L0 = Number(legEffectiveLine(await rowById(bk.id)));
  check(
    '首次抬线：兜底武装在 L0（首次不受规则 C 影响）',
    L0 > p0.avg,
    `L0=${L0}`,
  );

  // api's check (#1586 A) reads the real ticker: the submit only lands with
  // the real price above the held line L0, and the add only lifts the new
  // line past the price when the price is up less than ~3× the fee from the
  // open. Wait (bounded) for a price in that window before adding
  const hi = p0.avg + 3 * (L0 - p0.avg);
  console.log(`\n--- 等现价进入 (${L0}, ${hi.toFixed(dp)})，最多 10 分钟 ---`);
  let inWindow: number | undefined;
  for (const end = Date.now() + 600_000; Date.now() < end; ) {
    const mk = await markNow();
    if (mk > L0 + 2 * tick && mk < hi - 2 * tick) {
      inWindow = mk;
      break;
    }
    await sleep(5_000);
  }
  if (inWindow === undefined) {
    note('10 分钟内现价没进入窗口，本轮够不到这个场景');
    return;
  }
  console.log(`  现价 ${inWindow}`);

  console.log(`\n--- 加仓 ${Q} ---`);
  if (!(await openLong(Q))) return check('加仓', false);
  const p2 = await waitPosition({ qty: Number(Q) * 1.5 });
  if (!p2) return check('加仓成交', false);
  await sync();
  console.log(`  均价 ${p0.avg} → ${p2.avg}`);
  const L1approx = (p2.avg * L0) / p0.avg;
  if (!(L1approx > L0 + 2 * tick)) {
    note(
      `加仓后均价没有抬高到让新保本线高过 L0（价格自开仓以来没涨），本轮够不到这个场景`,
    );
    return;
  }

  const real = await markNow();
  if (!(real > L0 && real < L1approx)) {
    note(
      `加仓后现价 ${real} 不在 (L0=${L0}, 新线≈${L1approx.toFixed(dp)}) 之间，本轮够不到这个场景`,
    );
    return;
  }
  console.log('\n--- 编辑器：保留止盈与原止损，新加一条止损并勾保本 ---');
  const sl2Px = px(p2.avg * 0.95, false);
  const r2 = await submit({
    legs: [
      leg(
        'tp2',
        'tp',
        specOf(tp2).trigger?.price as string,
        H,
        await existing(tp2.id),
      ),
      leg(
        'sl',
        'sl',
        specOf(sl).trigger?.price as string,
        QUARTER,
        await existing(sl.id),
      ),
      leg('sl2', 'sl', sl2Px, QUARTER),
    ],
    breakeven: true,
  });
  check(
    '提交受理（组里已持有保本线，不在拦截范围）',
    r2.ok,
    r2.ok ? '' : JSON.stringify(r2),
  );
  if (!r2.ok || !r2.receipt.groupId) return;
  const g2 = r2.receipt.groupId;
  const sl2 = (await rowsOf(g2)).find(
    (r) =>
      r.kind === 'sl' && Number(specOf(r).trigger?.price) === Number(sl2Px),
  );
  if (!sl2) return check('新止损在组里', false);

  // Price between the held line and the new one
  // The real price, which is what A checked against
  const mid = Number(px(Math.min(real, L1approx - tick), false));
  console.log(
    `\n--- 巡检，价格 ${mid}（在 L0=${L0} 与新线≈${L1approx.toFixed(dp)} 之间）---`,
  );
  await ratchet(g2, mid, 'carried');
  const after = await rowById(sl2.id);
  const line = Number(legEffectiveLine(after));
  const provisional = (after?.state as { breakevenProvisional?: boolean })
    ?.breakevenProvisional;
  console.log(`  新止损生效线 ${line}，provisional=${provisional}`);
  check(
    '规则 C：新止损停在 L0、记 provisional，没有被抬过现价',
    line <= mid && provisional === true,
    `line=${line} 价=${mid}`,
  );
  const before2 = await livePosition();
  await feed(sl2.id, mid);
  const after2 = await livePosition();
  check(
    '按这个价评估：新止损不触发，仓位不变',
    (await rowById(sl2.id))?.status === 'active' &&
      before2?.qty === after2?.qty,
    `仓位 ${before2?.qty} → ${after2?.qty}，止损 ${(await rowById(sl2.id))?.status}`,
  );

  const above = Number(px(L1approx * 1.002, true));
  console.log(`\n--- 价格回到新线之上 ${above}，下一轮巡检 ---`);
  await ratchet(g2, above, 'carried');
  const raised = await rowById(sl2.id);
  const line2 = Number(legEffectiveLine(raised));
  check(
    '价格回到新线之上 → 抬到新保本线',
    line2 > L0 &&
      line2 < above &&
      (raised?.state as { breakevenProvisional?: boolean })
        ?.breakevenProvisional === undefined,
    `line=${line2}`,
  );
}

try {
  await run();
} catch (e) {
  failed++;
  console.error(`脚本异常：${e instanceof Error ? (e.stack ?? e.message) : e}`);
} finally {
  await cleanup().catch((e) => {
    failed++;
    console.error(`收尾异常：${e instanceof Error ? e.message : e}`);
  });
  console.log(`\n结果：${pass} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
}
