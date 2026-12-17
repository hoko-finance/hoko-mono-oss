/**
 * Smoke test (#959, epic #954): the perp position **protection set editor**
 * (`PUT /perps/positions/protection`, #957) on real demo trading, covering
 * the six items in §8 of the "Perp Position Protection Set Plan".
 *
 * - S5 + S4 existing exchange-side SL + single 50% TP + breakeven: breakeven
 *   is **allowed** (D3); inject "cancel of the original leg fails" → the
 *   replacement is withdrawn, the native leg is still there, ack
 *   `migrate_failed`; along the way, a single 100% TP + breakeven is rejected;
 * - S1 the same exchange-side SL + two TP tiers + breakeven → ack "migrated 1
 *   + newly placed 2" → the exchange-side SL disappears, the platform
 *   position group has 3 legs (group id = position-group derivation, base =
 *   position qty, two 50% staged tiers) → after the first TP tier fills the
 *   SL's effective price is raised to avg price ×(1 ± opening fee rate +
 *   taker fee rate);
 * - S6 replay the same request → same ack, no extra legs on either the
 *   platform or the exchange side;
 * - S3 amend a placed leg's trigger price and qty → `amended`; amending again
 *   with the old revision → 409 `protection_stale`; cancel one → `canceled`;
 *   naming it for cancel again → 409 `gone`;
 * - S2 position with three lots → fill in one far TP price → what gets placed
 *   is exactly that price (one position-level leg, not fanned out per lot).
 *
 * "Exchange-side SL": OKX uses the order-attached one (attachAlgoOrds, opening
 * with a single-SL strategy); Bitget uses a reduce-only plan order (migrating
 * the two-leg-one-order attached preset is P2, see plan §5). The OKX smoke
 * account is in net mode and can't place reduce-only plan orders (#718), so
 * new legs always land on the platform; on Bitget, without breakeven or
 * trailing they land as native plan orders.
 *
 * ## Why drive the monitor ourselves (same as smoke-perp-breakeven-fee)
 * `poll()` / `breakevenSweep()` scan the whole DB and would act on every
 * user's legs in it. This script builds its own Tracked, swaps PriceBus for a
 * stub with injectable prices, and calls `evaluate` / `applyBreakeven` only
 * on **rows it created**.
 *
 * ## Safety boundaries
 * - Runs only on accounts with `simulated=true`; `--account` is required (via
 *   scripts/lib/script-accounts);
 * - **Stop any external engine before running**: its poll would evaluate these
 *   rows against real market data, racing this script's fed prices into
 *   double execution;
 * - **The contract must have no position at startup**: cleanup closes the
 *   contract's whole position;
 * - Trigger prices are all ≥ 2% from the current price: real market data won't
 *   reach them in these few minutes; only fed prices trigger;
 * - Cleanup: conditional orders that appeared this run are finalized, plan
 *   orders / position-level protection orders that appeared this run are
 *   cancelled, the position is closed, then self-verified after a dozen-odd
 *   seconds. Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-protection-set.ts \
 *         --account=<uuid> [--symbol=ETH-USDT-PERP]
 */
import { schema } from '@hoko/db';
import {
  type ConditionalSpec,
  deriveTemplateFlags,
  type PerpProtectionSetReceipt,
  type PerpProtectionSetRequestInput,
  type PerpTpslRule,
  perpProtectionSetRequest,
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
import { cancelPerpPlanOrder, placePerpPlanOrder } from '../src/lib/perp-plan';
import { cancelPerpPositionTpsl } from '../src/lib/perp-position-tpsl';
import { setPerpPositionProtection } from '../src/lib/perp-protection-set';
import { legEffectiveLine } from './lib/leg-lines';
import { requireScriptAccounts } from './lib/script-accounts';

const { conditionalOrders, positionLots, tpslTemplates } = schema;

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const [account] = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/smoke-perp-protection-set.ts --account=<id> [--symbol=ETH-USDT-PERP]',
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

// ---------- Read current state ----------
type NativeLeg = {
  carrier: 'exchange' | 'plan';
  id: string;
  side: 'tp' | 'sl';
  triggerPrice: string;
  quantity?: string;
  orderPrice?: string;
  source?: 'last' | 'mark' | 'index';
};
async function nativeLegs(): Promise<NativeLeg[]> {
  const client = privateClientFor(account as AccountRow);
  try {
    const out: NativeLeg[] = [];
    for (const g of (await client.getPositionTpsl?.('perp')) ?? []) {
      if (g.symbol !== SYMBOL) continue;
      for (const l of g.legs) {
        out.push({
          carrier: 'exchange',
          id: l.orderId,
          side: l.leg === 'takeProfit' ? 'tp' : 'sl',
          triggerPrice: l.triggerPrice,
          ...(l.quantity ? { quantity: l.quantity } : {}),
          ...(l.orderPrice ? { orderPrice: l.orderPrice } : {}),
          source: l.source,
        });
      }
    }
    for (const o of await client.getOpenConditionalOrders('perp')) {
      if (o.ref.symbol !== SYMBOL || o.status !== 'active') continue;
      const src = o.request.trigger.source;
      out.push({
        carrier: 'plan',
        id: o.conditionalOrderId,
        // A reduce-only close-long plan order: trigger below the current price
        // means SL
        side: Number(o.request.trigger.price) < mark0 ? 'sl' : 'tp',
        triggerPrice: o.request.trigger.price,
        quantity: o.request.quantity,
        ...(o.request.execution.price
          ? { orderPrice: o.request.execution.price }
          : {}),
        ...(src === 'last' || src === 'mark' || src === 'index'
          ? { source: src }
          : {}),
      });
    }
    return out;
  } finally {
    await client.close().catch(() => {});
  }
}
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
async function sync(): Promise<void> {
  await syncPerpActivity(userId, EXCHANGE, { force: true, accountId: ACC });
}
/**
 * The most recently submitted position group (each submit creates a new
 * group; see positionProtectionGroupId)
 */
let lastGroup: string | undefined;
const groupId = () => lastGroup ?? '00000000-0000-4000-8000-000000000000';
async function groupRows() {
  return db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.groupId, groupId()),
      inArray(conditionalOrders.status, ['pending', 'active']),
    ),
  });
}
const specOf = (r?: { spec: ConditionalSpec } | null) =>
  (r?.spec ?? {}) as Partial<Extract<ConditionalSpec, { kind: 'tp' | 'sl' }>>;

let keySeq = 0;
const newKey = () => `smoke-ps-${Date.now()}-${keySeq++}`;
async function submit(
  body: Omit<
    PerpProtectionSetRequestInput,
    'exchange' | 'accountId' | 'symbol' | 'idempotencyKey'
  > & { idempotencyKey?: string },
  opts: Parameters<typeof setPerpPositionProtection>[2] = {},
) {
  const req = perpProtectionSetRequest.parse({
    exchange: EXCHANGE,
    accountId: ACC,
    symbol: SYMBOL,
    positionSide: 'long',
    marginMode: 'cross',
    idempotencyKey: body.idempotencyKey ?? newKey(),
    ...body,
  });
  const r = await setPerpPositionProtection(userId, req, opts);
  if (r.ok && r.receipt.groupId) lastGroup = r.receipt.groupId;
  console.log(`    → ${JSON.stringify(r)}`);
  return { req, r };
}
/** Turn a native leg we read into the request's existing origin */
function originOf(l: NativeLeg) {
  const seen = {
    triggerPrice: l.triggerPrice,
    ...(l.quantity ? { quantity: l.quantity } : {}),
    ...(l.orderPrice ? { orderPrice: l.orderPrice } : {}),
    ...(l.source ? { source: l.source } : {}),
  };
  return l.carrier === 'exchange'
    ? {
        type: 'existing' as const,
        carrier: 'exchange' as const,
        orderId: l.id,
        seen,
      }
    : {
        type: 'existing' as const,
        carrier: 'plan' as const,
        planOrderId: l.id,
        seen,
      };
}

// ---------- Cleanup ----------
const preexistingConds = new Set<string>();
const preexistingNative = new Set<string>();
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
  for (const l of await nativeLegs().catch(() => [])) {
    if (preexistingNative.has(`${l.carrier}:${l.id}`)) continue;
    const r =
      l.carrier === 'plan'
        ? await cancelPerpPlanOrder(userId, {
            exchange: EXCHANGE,
            accountId: ACC,
            symbol: SYMBOL,
            planOrderId: l.id,
          })
        : await cancelPerpPositionTpsl(userId, {
            exchange: EXCHANGE,
            accountId: ACC,
            symbol: SYMBOL,
            orderId: l.id,
          });
    console.log(
      `  撤 ${l.carrier} ${l.id}: ${r.ok ? 'ok' : JSON.stringify(r)}`,
    );
  }
  const pos = await waitPosition('open', 10_000);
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
  const left = (await nativeLegs().catch(() => [])).filter(
    (l) => !preexistingNative.has(`${l.carrier}:${l.id}`),
  );
  check(
    '收尾自查：本轮的原生腿无残留',
    left.length === 0,
    `残留 ${left.length}`,
  );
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
  applyBreakeven(groupId: string | null, tpRowId: string): Promise<void>;
  breakeven: { takerFeeRate(sl: unknown): Promise<number | undefined> };
};
async function feed(id: string, price: number): Promise<void> {
  const row = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, id),
  });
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
  stubPrice = price;
  m.evaluate(t, account as AccountRow);
  await Promise.allSettled([...m.inflight]);
  await sleep(1_500);
}

async function ensureSlTemplate(): Promise<string> {
  const name = 'smoke #959 单条止损 −5%';
  const rules: PerpTpslRule[] = [
    {
      kind: 'fixed',
      side: 'sl',
      basis: 'change',
      value: '5',
      ratio: '100',
      exec: 'market',
    },
  ];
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

/**
 * Open a market long; `withSl` = also have the exchange place an SL (OKX
 * order-attached / Bitget plan order)
 */
async function openLong(qty: string, withSl: boolean): Promise<boolean> {
  const placed = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    accountId: ACC,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: qty,
    marginMode: 'cross',
    ...(withSl && EXCHANGE === 'okx'
      ? { templateId: await ensureSlTemplate() }
      : {}),
  });
  if (!placed.ok) {
    console.log(`  开仓被拒：${JSON.stringify(placed)}`);
    return false;
  }
  if (!(await waitPosition('open'))) return false;
  if (withSl && EXCHANGE === 'bitget') {
    const r = await placePerpPlanOrder(userId, {
      exchange: EXCHANGE,
      accountId: ACC,
      symbol: SYMBOL,
      side: 'sell',
      quantity: qty,
      triggerPrice: px(mark0 * 0.95, false),
      triggerSource: 'mark',
      execution: 'market',
      marginMode: 'cross',
      reduceOnly: true,
    });
    if (!r.ok) {
      console.log(`  计划委托止损被拒：${JSON.stringify(r)}`);
      return false;
    }
  }
  return true;
}

async function exchangeSl(): Promise<NativeLeg | undefined> {
  for (let i = 0; i < 5; i++) {
    const sl = (await nativeLegs()).find((l) => l.side === 'sl');
    if (sl) return sl;
    await sleep(1_500);
  }
  return undefined;
}

async function run(): Promise<void> {
  // Startup gate and snapshot
  for (const r of await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.exchangeAccountId, ACC),
      eq(conditionalOrders.symbol, SYMBOL),
    ),
    columns: { id: true },
  }))
    preexistingConds.add(r.id);
  for (const l of await nativeLegs())
    preexistingNative.add(`${l.carrier}:${l.id}`);
  snapshotOk = true;
  const before = await livePosition();
  if (before) {
    console.error(
      `启动闸：${SYMBOL} 已有持仓（${before.side} ${before.qty}），拒跑`,
    );
    process.exit(1);
  }

  // An even number of lots: two 50% tiers must divide evenly (with an odd
  // count the tiers become 47%, making the staged assertions meaningless)
  const lots0 = Math.max(4, Math.ceil(40 / (mark0 * lot)));
  const qty = q((lots0 + (lots0 % 2)) * lot);
  const half = q(Number(qty) / 2);
  console.log(`\n--- 开仓 ${qty}（带交易所侧止损）---`);
  if (!(await openLong(qty, true))) {
    check('开仓 + 交易所侧止损', false);
    return;
  }
  const sl0 = await exchangeSl();
  check('交易所侧止损已挂', sl0 !== undefined, JSON.stringify(sl0));
  if (!sl0) return;
  await sync();
  const slLeg = {
    ref: 'sl',
    side: 'sl' as const,
    kind: 'fixed' as const,
    trigger: sl0.triggerPrice,
    qty: sl0.quantity ?? qty,
    exec: sl0.orderPrice
      ? { type: 'limit' as const, price: sl0.orderPrice }
      : { type: 'market' as const },
    src: sl0.source ?? ('mark' as const),
    origin: originOf(sl0),
  };
  const tp = (ref: string, mult: number, qtyStr: string) => ({
    ref,
    side: 'tp' as const,
    kind: 'fixed' as const,
    trigger: px(mark0 * mult, true),
    qty: qtyStr,
    exec: { type: 'market' as const },
    src: 'mark' as const,
    origin: { type: 'new' as const },
  });

  // ---------------- S4: D3 criterion ----------------
  console.log('\n--- S4 保本判据（D3）---');
  const s4neg = await submit({
    legs: [slLeg, tp('tp1', 1.03, qty)],
    breakeven: true,
  });
  check(
    'S4 单条 100% 止盈 + 保本 → 422 breakeven_tp_closes_all（没有剩余仓位可保）',
    !s4neg.r.ok && s4neg.r.error === 'breakeven_tp_closes_all',
  );

  // ---------------- S5: cancelling the old leg fails mid-migration
  console.log('\n--- S5 迁移中撤旧失败（注入）---');
  const s5 = await submit(
    { legs: [slLeg, tp('tp1', 1.03, half)], breakeven: true },
    {
      wrapIo: (io) => ({
        ...io,
        cancelNative: async () => ({
          ok: false,
          error: 'injected_cancel_failure',
        }),
      }),
    },
  );
  check('S4 单条 50% 止盈 + 已挂止损 + 保本 → 放行（不是 422）', s5.r.ok);
  const s5items = s5.r.ok ? s5.r.receipt.items : [];
  check(
    'S5 回执：止损 migrated / migrate_failed，止盈 placed ok',
    s5items.find((i) => i.ref === 'sl')?.error === 'migrate_failed' &&
      s5items.find((i) => i.ref === 'tp1')?.ok === true,
    JSON.stringify(s5items),
  );
  const s5rows = await groupRows();
  check(
    'S5 替身已撤回：仓位组里只剩新挂的止盈',
    s5rows.length === 1 && s5rows[0]?.kind === 'tp',
    s5rows.map((r) => `${r.kind}:${r.status}`).join(','),
  );
  check('S5 原生止损仍在', (await exchangeSl())?.id === sl0.id);
  // Clear S5's TP, leaving S1 to start from scratch
  const s5tp = s5rows[0];
  if (s5tp) {
    await submit({
      legs: [],
      remove: [
        {
          ref: 'rm',
          side: 'tp',
          origin: {
            type: 'existing',
            carrier: 'platform',
            conditionalId: s5tp.id,
            seen: { revision: s5tp.revision },
          },
        },
      ],
      breakeven: false,
    });
  }

  // ---------------- S1: migrate + two TP tiers + breakeven ----------------
  console.log('\n--- S1 迁移 + 两档止盈 + 保本 ---');
  const s1 = await submit({
    legs: [slLeg, tp('tp1', 1.03, half), tp('tp2', 1.06, half)],
    breakeven: true,
  });
  const items = s1.r.ok ? s1.r.receipt.items : [];
  check(
    'S1 回执全成：止损 migrated、两档止盈 placed、目标载体 platform',
    s1.r.ok &&
      s1.r.receipt.ok &&
      s1.r.receipt.targetCarrier === 'platform' &&
      items.find((i) => i.ref === 'sl')?.action === 'migrated' &&
      items.filter((i) => i.action === 'placed').length === 2,
    JSON.stringify(items),
  );
  const nativeAfter = (await nativeLegs()).filter(
    (l) => !preexistingNative.has(`${l.carrier}:${l.id}`),
  );
  check(
    'S1 交易所侧止损消失',
    !nativeAfter.some((l) => l.id === sl0.id),
    JSON.stringify(nativeAfter),
  );
  const rows = await groupRows();
  const slRow = rows.find((r) => r.kind === 'sl');
  const tpRows = rows
    .filter((r) => r.kind === 'tp')
    .sort(
      (a, b) => Number(specOf(a).stageIndex) - Number(specOf(b).stageIndex),
    );
  check(
    'S1 平台仓位组 3 条腿：组 id = 仓位组派生式、基数 = 持仓量、两档 50% 分档、止损带保本',
    rows.length === 3 &&
      tpRows.length === 2 &&
      specOf(slRow).breakevenAfterTp === true &&
      Number(specOf(slRow).baseQty) === Number(qty) &&
      specOf(slRow).ratioPct === '100' &&
      tpRows.every((r) => specOf(r).ratioPct === '50') &&
      specOf(tpRows[0]).stageIndex === 0 &&
      specOf(tpRows[1]).stageIndex === 1 &&
      rows.every((r) => specOf(r).baseLotId === undefined),
    rows
      .map(
        (r) =>
          `${r.kind}:${specOf(r).ratioPct}%:s${specOf(r).stageIndex ?? '-'}:${specOf(r).trigger?.price}`,
      )
      .join(','),
  );
  check(
    'S1 止损替身触发价 = 原交易所侧止损的价',
    Number(specOf(slRow).trigger?.price) === Number(sl0.triggerPrice),
    `${specOf(slRow).trigger?.price} vs ${sl0.triggerPrice}`,
  );

  // ---------------- S6: idempotent replay ----------------
  console.log('\n--- S6 幂等重放 ---');
  const replay = await submit({
    ...s1.req,
    legs: s1.req.legs,
    remove: s1.req.remove,
    breakeven: s1.req.breakeven,
    idempotencyKey: s1.req.idempotencyKey,
  });
  check(
    'S6 同一个键重放 → 同一份回执',
    replay.r.ok &&
      s1.r.ok &&
      JSON.stringify(replay.r.receipt) === JSON.stringify(s1.r.receipt),
  );
  check('S6 平台腿不多出', (await groupRows()).length === 3);
  check(
    'S6 交易所侧不多出腿',
    (await nativeLegs()).filter(
      (l) => !preexistingNative.has(`${l.carrier}:${l.id}`),
    ).length === 0,
  );

  // ---------------- S1 cont.: first TP tier fills → breakeven
  console.log('\n--- S1 续：首档止盈成交 → 保本 ---');
  const tp1 = tpRows[0];
  const pos1 = await livePosition();
  if (!tp1 || !slRow || !pos1) {
    check('S1 续：腿与仓位齐全', false);
    return;
  }
  // Capture engine's audit lines: Bitget's constant fallback (0.06%) happens
  // to equal the actual fee rate, so comparing numbers alone can't tell
  // "computed per lot" from "fell back"; check whether open= is followed by
  // fallback (#956)
  const audit: string[] = [];
  const origLog = console.log;
  console.log = (...a: unknown[]) => {
    audit.push(a.map(String).join(' '));
    origLog(...a);
  };
  try {
    await feed(tp1.id, Number(specOf(tp1).trigger?.price) + tick);
    await waitPosition({ qty: Number(half) });
    await m.applyBreakeven(groupId(), tp1.id);
  } finally {
    console.log = origLog;
  }
  const feeLine = audit.find((l) => l.includes('[audit] breakeven fee'));
  check(
    'S1 保本开仓费率取自整仓批次（审计行 open= 不是 fallback）',
    feeLine !== undefined && !/open=fallback/.test(feeLine),
    feeLine ?? '没有审计行',
  );
  const slAfter = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, slRow.id),
  });
  const st = (slAfter?.state ?? {}) as {
    breakevenApplied?: boolean;
    effectiveTriggerPrice?: string;
  };
  await sync();
  const lots = await db.query.positionLots.findMany({
    where: and(
      eq(positionLots.exchangeAccountId, ACC),
      eq(positionLots.symbol, SYMBOL),
    ),
  });
  const openLots = lots.filter(
    (l) => Number(l.remainingQty) > 0 || Number(l.quantity) > 0,
  );
  const openRate = lotsOpenFeeRate(openLots, SYMBOL.split('-')[1] ?? '');
  const taker = await m.breakeven.takerFeeRate(slAfter);
  const anchor = Number(specOf(slAfter).anchorPremium);
  const expected = anchor * (1 + (openRate ?? 0) + (taker ?? 0));
  // #1487: the effective line through the shared reader
  const be = Number(legEffectiveLine(slAfter));
  check(
    'S1 首档止盈成交后止损生效价抬到 锚点(均价) ×(1 + 开仓费率 + taker 费率)',
    st.breakevenApplied === true &&
      Math.abs(be - expected) <= Math.max(tick, expected * 1e-6),
    `be=${be} 期望≈${expected.toFixed(6)}（锚点 ${anchor}=均价 ${pos1.avg}、开仓 ${openRate}、taker ${taker}）`,
  );

  // ---------------- S3: amend / cancel / 409 ----------------
  console.log('\n--- S3 改 / 撤 / stale / gone ---');
  const tp2Row = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, tpRows[1]?.id ?? ''),
  });
  const slNow = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, slRow.id),
  });
  if (!tp2Row || !slNow) {
    check('S3 腿齐全', false);
    return;
  }
  const remain = await livePosition();
  const remainQty = remain ? q(remain.qty) : half;
  const platformLeg = (
    row: typeof tp2Row,
    over: { trigger?: string; qty?: string; ref: string },
  ) => ({
    ref: over.ref,
    side: row.kind as 'tp' | 'sl',
    kind: 'fixed' as const,
    trigger: over.trigger ?? (specOf(row).trigger?.price as string),
    qty:
      over.qty ??
      q((Number(specOf(row).baseQty) * Number(specOf(row).ratioPct)) / 100),
    exec: { type: 'market' as const },
    src: 'mark' as const,
    origin: {
      type: 'existing' as const,
      carrier: 'platform' as const,
      conditionalId: row.id,
      seen: { revision: row.revision },
    },
  });
  const newTp2 = px(mark0 * 1.08, true);
  const amendQty = q(Number(remainQty) / 2);
  const s3 = await submit({
    legs: [
      platformLeg(slNow, { ref: 'sl', qty: remainQty }),
      platformLeg(tp2Row, { ref: 'tp2', trigger: newTp2, qty: amendQty }),
    ],
    breakeven: true,
  });
  const tp2After = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, tp2Row.id),
  });
  const effQty =
    (Number(specOf(tp2After).baseQty) * Number(specOf(tp2After).ratioPct)) /
    100;
  check(
    'S3 改已挂腿触发价与数量 → amended，触发价 / 数量落库',
    s3.r.ok &&
      s3.r.receipt.items.find((i) => i.ref === 'tp2')?.action === 'amended' &&
      Number(specOf(tp2After).trigger?.price) === Number(newTp2) &&
      Math.abs(effQty - Number(amendQty)) <= lot / 2,
    `trigger=${specOf(tp2After).trigger?.price} qty=${effQty}`,
  );
  const stale = await submit({
    legs: [
      platformLeg(tp2Row, { ref: 'tp2', trigger: px(mark0 * 1.09, true) }),
    ],
    breakeven: false,
  });
  check(
    'S3 拿旧 revision 再改 → 409 protection_stale',
    !stale.r.ok &&
      stale.r.status === 409 &&
      stale.r.error === 'protection_stale' &&
      (stale.r.stale ?? []).includes('tp2'),
    JSON.stringify(stale.r),
  );
  const tp2Fresh = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, tp2Row.id),
  });
  const removal = {
    ref: 'rm-tp2',
    side: 'tp' as const,
    origin: {
      type: 'existing' as const,
      carrier: 'platform' as const,
      conditionalId: tp2Row.id,
      seen: { revision: tp2Fresh?.revision ?? 0 },
    },
  };
  const s3c = await submit({ legs: [], remove: [removal], breakeven: false });
  check(
    'S3 撤一条 → canceled',
    s3c.r.ok &&
      s3c.r.receipt.items[0]?.action === 'canceled' &&
      s3c.r.receipt.items[0]?.ok === true,
  );
  const gone = await submit({ legs: [], remove: [removal], breakeven: false });
  check(
    'S3 再点名撤它 → 409 gone',
    !gone.r.ok &&
      gone.r.status === 409 &&
      (gone.r.gone ?? []).includes('rm-tp2'),
    JSON.stringify(gone.r),
  );

  // ---------------- S2: position with three lots, absolute price as is
  console.log('\n--- S2 三批次仓位 ---');
  // First clear S1/S3's platform legs and close, starting from a clean
  // three-lot position
  const leftRows = await groupRows();
  if (leftRows.length) {
    await db
      .update(conditionalOrders)
      .set({ status: 'canceled', error: 'smoke_cleanup' })
      .where(
        inArray(
          conditionalOrders.id,
          leftRows.map((r) => r.id),
        ),
      );
  }
  const p2 = await livePosition();
  if (p2) {
    await closePerpPosition(userId, {
      exchange: EXCHANGE,
      accountId: ACC,
      symbol: SYMBOL,
      positionSide: 'long',
      execution: 'market',
    });
    await waitPosition('flat');
  }
  const batch = q(Math.max(lot, Math.ceil(15 / (mark0 * lot)) * lot));
  for (let i = 0; i < 3; i++) {
    if (!(await openLong(batch, false))) {
      check(`S2 第 ${i + 1} 批开仓`, false);
      return;
    }
    await waitPosition({ qty: Number(batch) * (i + 1) });
    await sleep(1_000);
  }
  await sync();
  const pos3 = await livePosition();
  const lots3 = (
    await db.query.positionLots.findMany({
      where: and(
        eq(positionLots.exchangeAccountId, ACC),
        eq(positionLots.symbol, SYMBOL),
      ),
    })
  ).filter((l) => Number(l.remainingQty) > 0);
  check('S2 仓位有 3 个在途批次', lots3.length >= 3, `${lots3.length} 批`);
  const farTp = px(mark0 * 1.1, true);
  const s2 = await submit({
    legs: [tp('far', 1.1, q(pos3?.qty ?? Number(batch) * 3))],
    breakeven: false,
  });
  const farItem = s2.r.ok ? s2.r.receipt.items[0] : undefined;
  let gotTrigger: string | undefined;
  let legCount = 0;
  if (farItem?.carrier === 'platform') {
    const rows2 = await groupRows();
    legCount = rows2.length;
    gotTrigger = specOf(rows2[0]).trigger?.price;
  } else {
    const n = (await nativeLegs()).filter(
      (l) => !preexistingNative.has(`${l.carrier}:${l.id}`) && l.side === 'tp',
    );
    legCount = n.length;
    gotTrigger = n[0]?.triggerPrice;
  }
  check(
    'S2 一条仓位级腿（不按批次扇出），挂出去的触发价 = 填的价',
    s2.r.ok && legCount === 1 && Number(gotTrigger) === Number(farTp),
    `载体=${farItem?.carrier} 腿数=${legCount} 触发价=${gotTrigger} 填=${farTp}`,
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

export type { PerpProtectionSetReceipt };
