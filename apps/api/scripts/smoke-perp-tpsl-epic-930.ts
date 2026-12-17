/**
 * Smoke test (epic #930 "savable means orderable"): runs this batch of newly
 * allowed strategy shapes on real demo trading.
 *
 * ## Which parts it verifies
 * - Phase 1 (no position opened): the save gate `tpslTemplateUpsert` — the
 *   four newly allowed shapes can be saved, the six unorderable shapes can't
 *   (#926).
 * - Phase 2 (`--fill`, really opens minimum positions; all via
 *   order-attached platform-side legs):
 *   R1 ROE (#924/#925): order without `leverage` → the server reads the
 *      exchange's current leverage to convert; SL / TP each close 50%,
 *      trigger price = anchor ×(1 ∓ ROE ÷ leverage); feed a price to trigger
 *      the SL → closes only half.
 *   R2 PnL amount (#927/#934): order-attached — trigger price = anchor ×(1 ±
 *      amount ÷ (qty × anchor × ratio)); feed a price to trigger the TP →
 *      closes only half. (Its attached-later half and R2b, the same across
 *      two lots, went through the per-lot attach and were removed with it in
 *      #1489.)
 *   R3 single trailing partial close (#929/#932): trailing TP closes 50%
 *      (encoded as tier 0) + fixed SL closes all; activate → callback
 *      triggers → closes only half, SL leg still there; then trigger the SL
 *      to close the remainder.
 *   R4 spread callback (#928/#933): both TP / SL trailing legs use an
 *      absolute price spread; hard stop = anchor − spread, after engine
 *      re-anchors on fill = avg price − spread; after amending the spread the
 *      hard stop is recomputed; after the TP activates, a pullback of one
 *      spread triggers → fully closed → SL leg reaped by OCO.
 *
 * ## Why drive the monitor ourselves (same as
 * smoke-perp-trailing-sl-from-entry)
 * `poll()` scans the whole DB, evaluates every user's legs against real market
 * data and really closes on reaching price. This script builds its own
 * Tracked, swaps PriceBus for a stub with injectable prices, and calls
 * `checkActivation` / `evaluate` only on **rows it created**. The whole path
 * after triggering (CAS → real market IOC reduceOnly order → settle) is real.
 *
 * ## Safety boundaries
 * - Runs only on accounts with `simulated=true`; `--account` is required;
 *   refuses the prod DB and live (script-accounts);
 * - **Stop any external engine before running**: its poll would evaluate these
 *   rows against real market data, racing the fed prices into double
 *   execution;
 * - **The contract must have no position at startup**: cleanup closes the
 *   contract's whole position, and this gate ensures it only closes what we
 *   opened;
 * - Trigger distances of 3%–6%: real market data won't reach them in these
 *   few minutes; only fed prices trigger;
 * - Leverage is not changed: R1 verifies exactly "read the exchange's current
 *   setting when leverage is absent";
 * - Cleanup: every conditional order that appeared this run is finalized (by
 *   the "account + contract" snapshot difference) + the position is closed,
 *   then self-verified after a dozen-odd seconds. Templates are
 *   find-or-create and kept for reuse after the run. Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-tpsl-epic-930.ts \
 *         --account=<uuid> [--symbol=ETH-USDT-PERP] [--fill] [--only=r1,r2,r3,r4]
 */
import { schema } from '@hoko/db';
import {
  type ConditionalSpec,
  deriveTemplateFlags,
  type PerpTpslRule,
  tpslTemplateUpsert,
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
import { amendConditionalOrder } from '../src/lib/tpsl-amend';
import { requireScriptAccounts } from './lib/script-accounts';

const { conditionalOrders, orders, tpslTemplates } = schema;

const SYMBOL =
  process.argv.find((a) => a.startsWith('--symbol='))?.split('=')[1] ??
  'ETH-USDT-PERP';
const FILL = process.argv.includes('--fill');
const ONLY = new Set(
  (process.argv.find((a) => a.startsWith('--only='))?.split('=')[1] ?? '')
    .split(',')
    .filter(Boolean),
);
const runs = (r: string) => ONLY.size === 0 || ONLY.has(r);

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
    'bun --env-file=../../.env run scripts/smoke-perp-tpsl-epic-930.ts --account=<id> [--symbol=ETH-USDT-PERP] [--fill] [--only=r1,r2,r3,r4]',
  exchanges: ['okx', 'bitget'],
});
if (account?.simulated !== true || account.status !== 'active') {
  console.error('只在状态正常的模拟盘账户上运行');
  process.exit(1);
}
const EXCHANGE = account.exchange as 'okx' | 'bitget';
const userId = account.userId;
const REF = { exchange: EXCHANGE, marketType: 'perp' as const, symbol: SYMBOL };
console.log(
  `=== ${EXCHANGE} 模拟盘 ${SYMBOL} account=${account.id} fill=${FILL} only=${[...ONLY].join(',') || 'all'} ===\n`,
);

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const tick = meta.tickSize;
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker(
  REF,
);
const mark = Number(ticker.markPrice ?? ticker.last);
if (!(mark > 0)) {
  console.error('取不到标记价');
  process.exit(1);
}
const withinTicks = (a: number, b: number, n = 1) =>
  Math.abs(a - b) <= tick * n + 1e-9;
/**
 * Position size: about 30 USDT, **an even number of lots** — the 50% tier is
 * exactly half, leaving no floor dust for the assertions to guess at. Bitget's
 * minimum notional is 5 USDT (45110), so half at 15 USDT is enough.
 */
const lotsHalf = Math.max(1, Math.ceil(15 / (mark * meta.lotSize)));
const qty = Number((lotsHalf * 2 * meta.lotSize).toFixed(8));
const half = Number((lotsHalf * meta.lotSize).toFixed(8));
console.log(`  tick=${tick} lot=${meta.lotSize} 标记价=${mark} 开仓量=${qty}`);

// ---------- Templates (rule lists, find-or-create, kept for reuse after the
// run) ----------
async function rulesTemplate(
  name: string,
  rules: PerpTpslRule[],
): Promise<typeof tpslTemplates.$inferSelect> {
  // Pass the save gate first: unsavable shapes must be rejected here; the
  // smoke test must not bypass it and write to the DB directly
  const parsed = tpslTemplateUpsert.safeParse({
    name,
    scope: 'perp',
    mode: 'all',
    breakevenAfterTp: false,
    isDefault: false,
    triggerPriceType: 'mark',
    rules,
  });
  if (!parsed.success)
    throw new Error(
      `模板 ${name} 过不了保存闸门：${parsed.error.issues[0]?.message}`,
    );
  const found = await db.query.tpslTemplates.findFirst({
    where: and(
      eq(tpslTemplates.userId, userId),
      eq(tpslTemplates.scope, 'perp'),
      eq(tpslTemplates.name, name),
    ),
  });
  // Same name but the rules changed (script edited): update to the current
  // rules so old shapes aren't used to test new code
  if (found) {
    if (JSON.stringify(found.rules) === JSON.stringify(rules)) return found;
    const [row] = await db
      .update(tpslTemplates)
      .set({
        rules,
        ...deriveTemplateFlags({ rules }),
      })
      .where(eq(tpslTemplates.id, found.id))
      .returning();
    if (!row) throw new Error(`模板 ${name} 更新失败`);
    return row;
  }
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
const fixed = (
  side: 'tp' | 'sl',
  basis: 'change' | 'roi' | 'pnl',
  value: string,
  ratio: string,
): PerpTpslRule => ({
  kind: 'fixed',
  side,
  basis,
  value,
  ratio,
  exec: 'market',
});
const trail = (
  side: 'tp' | 'sl',
  cb: string,
  opts: { act?: string; cbMode?: 'ratio' | 'spread'; ratio?: string } = {},
): PerpTpslRule => ({
  kind: 'trailing',
  side,
  actBasis: 'change',
  ...(opts.act !== undefined ? { act: opts.act } : {}),
  cbMode: opts.cbMode ?? 'ratio',
  cb,
  ratio: opts.ratio ?? '100',
});
/**
 * Absolute spread as a percentage of mark price, rounded to tick as a string
 * (templates span contracts; the smoke test sizes it by this contract's
 * current price)
 */
const spreadOf = (pct: number) =>
  String(Number((Math.round((mark * pct) / 100 / tick) * tick).toFixed(8)));

// =====================================================================
// Phase 1: save gate (no position opened)
// =====================================================================
console.log('\n--- 阶段 1：保存闸门（#926） ---');
{
  const save = (rules: PerpTpslRule[]) =>
    tpslTemplateUpsert.safeParse({
      name: 'gate',
      scope: 'perp',
      mode: 'all',
      breakevenAfterTp: false,
      isDefault: false,
      triggerPriceType: 'mark',
      rules,
    });
  const accepted: [string, PerpTpslRule[]][] = [
    ['收益率', [fixed('sl', 'roi', '30', '100')]],
    ['盈亏额', [fixed('tp', 'pnl', '5', '50')]],
    ['价差回撤', [trail('sl', spreadOf(3), { cbMode: 'spread' })]],
    ['单条移动平 50%', [trail('tp', '1', { act: '2', ratio: '50' })]],
  ];
  for (const [name, rules] of accepted)
    check(`G 存得下：${name}`, save(rules).success);
  const rejected: [string, PerpTpslRule[]][] = [
    [
      '止损固定 + 移动混排',
      [fixed('sl', 'change', '3', '50'), trail('sl', '2', { ratio: '50' })],
    ],
    [
      '同侧两条移动',
      [
        trail('tp', '1', { act: '2', ratio: '50' }),
        trail('tp', '1', { act: '4', ratio: '50' }),
      ],
    ],
    [
      '止损分批限价',
      [
        { ...fixed('sl', 'change', '2', '50'), exec: 'limit' },
        fixed('sl', 'change', '4', '50'),
      ],
    ],
    [
      '同侧 7 条固定',
      ['1', '2', '3', '4', '5', '6', '7'].map((v) =>
        fixed('tp', 'change', v, '10'),
      ),
    ],
    [
      '同口径同值两档',
      [fixed('tp', 'change', '3', '50'), fixed('tp', 'change', '3', '50')],
    ],
    [
      '保本但没有止损',
      [
        fixed('tp', 'change', '3', '50'),
        fixed('tp', 'change', '6', '50'),
        { kind: 'breakeven', side: 'sl' },
      ],
    ],
  ];
  for (const [name, rules] of rejected)
    check(`G 存不下：${name}`, !save(rules).success);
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
 * Poll until the position meets the condition (on OKX demo trading the
 * position endpoint lags a dozen-odd seconds after open / close)
 */
async function waitPosition(
  want: (p: { side: string; qty: number } | undefined) => boolean,
  timeoutMs = 30_000,
): Promise<{ side: string; qty: number } | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const p = await livePosition();
    if (want(p)) return p;
    if (Date.now() > deadline) return p;
    await sleep(2_000);
  }
}
const isOpen = (p?: { qty: number }) => p !== undefined;
const isFlat = (p?: { qty: number }) => p === undefined;
const qtyNear = (want: number) => (p?: { qty: number }) =>
  p !== undefined && Math.abs(p.qty - want) <= meta.lotSize / 2;

async function legRow(id: string) {
  return db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, id),
  });
}
type ProtectiveSpec = Extract<ConditionalSpec, { kind: 'tp' | 'sl' }>;
const specOf = (r?: { spec: ConditionalSpec } | null) =>
  (r?.spec ?? {}) as Partial<ProtectiveSpec>;
const stateOf = (r?: { state: unknown } | null) =>
  (r?.state ?? {}) as { trailingActivated?: boolean; trailingExtreme?: string };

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
  await flatten();
  const still = await waitPosition(isFlat, 45_000);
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

/**
 * Close the contract's position (the startup gate guarantees it can only be
 * one this script opened)
 */
async function flatten(): Promise<void> {
  const pos = await waitPosition(isOpen, 15_000);
  if (!pos) return;
  const r = await closePerpPosition(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    positionSide: pos.side as 'long' | 'short',
    execution: 'market',
  });
  console.log(
    `  平仓 ${pos.side} ${pos.qty}: ${r.ok ? 'ok' : JSON.stringify(r)}`,
  );
  await waitPosition(isFlat, 45_000);
}

/**
 * Finalize conditional orders created this run that are still in flight (used
 * between segments so groups don't bleed into each other)
 */
async function settleLegs(ids: Iterable<string>): Promise<void> {
  const list = [...ids];
  if (!list.length) return;
  await db
    .update(conditionalOrders)
    .set({ status: 'canceled', error: 'smoke_cleanup' })
    .where(
      and(
        inArray(conditionalOrders.id, list),
        inArray(conditionalOrders.status, ['pending', 'active', 'triggered']),
      ),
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

  // ---------- Price stub + in-process monitor ----------
  let stubPrice = mark;
  const bus = new PriceBus();
  const busStub = bus as unknown as {
    lastTicker: (...a: unknown[]) => unknown;
    subscribeTicker: (...a: unknown[]) => () => void;
  };
  busStub.lastTicker = () => ({
    ref: REF,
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
  async function feed(id: string, price: number): Promise<void> {
    stubPrice = price;
    m.evaluate(await track(id), account as AccountRow);
    await Promise.allSettled([...m.inflight]);
    await sleep(300);
  }
  async function activate(ids: string[]): Promise<void> {
    for (const id of ids)
      await m.checkActivation(await track(id), account as AccountRow);
  }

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
    if (!(await waitPosition(isOpen))) {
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
  async function legsOf(sourceOrderId: string) {
    const legs = await db.query.conditionalOrders.findMany({
      where: eq(conditionalOrders.sourceOrderId, sourceOrderId),
    });
    for (const l of legs) createdConditionals.add(l.id);
    return legs;
  }
  const anchorOf = (o: typeof orders.$inferSelect) =>
    Number((o.raw as { tpslAnchorPrice?: string } | null)?.tpslAnchorPrice);
  /**
   * After trigger: leg done, child order market IOC reduceOnly, position down
   * to want (0 = fully closed)
   */
  async function expectFired(
    tag: string,
    legId: string,
    closeSide: 'buy' | 'sell',
    want: number,
  ): Promise<void> {
    const fired = await legRow(legId);
    check(
      `${tag} 触发并执行`,
      fired?.status === 'done',
      `${fired?.status}/${fired?.error ?? ''}`,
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
      `${child?.type}/${child?.timeInForce}/${child?.side}/qty=${child?.quantity}/${child?.status}`,
    );
    const p = await waitPosition(want > 0 ? qtyNear(want) : isFlat);
    check(
      `${tag} 仓位剩 ${want > 0 ? want : 0}`,
      want > 0 ? qtyNear(want)(p) : p === undefined,
      p ? `${p.side} ${p.qty}` : '已平光',
    );
  }

  // ================= R1: ROE (#925) =================
  if (runs('r1')) {
    console.log(
      '\n[R1] 收益率口径：不带 leverage 下单，服务端读交易所当前杠杆',
    );
    const client = privateClientFor(account as AccountRow);
    let lev: number | undefined;
    try {
      lev = (await client.getLeverage?.(REF, 'cross'))?.long;
    } finally {
      await client.close().catch(() => {});
    }
    check('R1 交易所当前杠杆读得到', Number(lev) > 0, `lev=${lev}`);
    if (Number(lev) > 0) {
      const L = Number(lev);
      // SL / TP offsets chosen as "3% / 6% of price after conversion": the
      // current price won't reach them in minutes; only fed prices trigger
      const slRoi = String(3 * L);
      const tpRoi = String(6 * L);
      const tpl = await rulesTemplate(
        `smoke #930 R1 收益率 ${slRoi}/${tpRoi}`,
        [fixed('sl', 'roi', slRoi, '50'), fixed('tp', 'roi', tpRoi, '50')],
      );
      const src = await open('buy', tpl.id);
      if (src) {
        const legs = await legsOf(src.id);
        const a = anchorOf(src);
        const sl = legs.find((l) => l.kind === 'sl');
        const tp = legs.find((l) => l.kind === 'tp');
        check(
          'R1 随单落两条平台腿（各平 50%）',
          legs.length === 2 &&
            specOf(sl).ratioPct === '50' &&
            specOf(tp).ratioPct === '50',
          legs.map((l) => `${l.kind}/${specOf(l).ratioPct}`).join(','),
        );
        check(
          `R1 触发价 = 锚点 ×(1 ∓ 收益率 ÷ ${L})：止损 −3%、止盈 +6%`,
          withinTicks(Number(specOf(sl).trigger?.price), a * 0.97, 1) &&
            withinTicks(Number(specOf(tp).trigger?.price), a * 1.06, 1),
          `anchor=${a} sl=${specOf(sl).trigger?.price} tp=${specOf(tp).trigger?.price}`,
        );
        if (sl && tp) {
          await activate([sl.id, tp.id]);
          const slAfter = await legRow(sl.id);
          const slPrice = Number(specOf(slAfter).trigger?.price);
          await feed(sl.id, slPrice - tick * 5);
          await expectFired('R1 止损（平 50%）', sl.id, 'sell', qty - half);
          check(
            'R1 止盈腿仍在（分档腿各是独立切片，不被收割）',
            (await legRow(tp.id))?.status === 'active',
            String((await legRow(tp.id))?.status),
          );
        }
      }
      await settleLegs(createdConditionals);
      await flatten();
    }
  }

  // ================= R2: PnL amount (#934) =================
  if (runs('r2')) {
    console.log('\n[R2] 盈亏额口径：随单按本单数量');
    // Amounts set by "this half position moving 4% / 3%": templates span
    // contracts; the smoke test computes by this contract's current price
    const halfNotional = half * mark;
    const tpPnl = (halfNotional * 0.04).toFixed(4);
    const slPnl = (halfNotional * 0.03).toFixed(4);
    const tpl = await rulesTemplate(`smoke #930 R2 盈亏额 ${tpPnl}/${slPnl}`, [
      fixed('tp', 'pnl', tpPnl, '50'),
      fixed('sl', 'pnl', slPnl, '50'),
    ]);
    // —— Order-attached ——
    const src = await open('buy', tpl.id);
    if (src) {
      const legs = await legsOf(src.id);
      const a = anchorOf(src);
      const tp = legs.find((l) => l.kind === 'tp');
      const sl = legs.find((l) => l.kind === 'sl');
      const slice = Number(src.quantity) * a * 0.5;
      const tpWant = a * (1 + Number(tpPnl) / slice);
      const slWant = a * (1 - Number(slPnl) / slice);
      check(
        'R2 随单触发价 = 锚点 ×(1 ± 金额 ÷ (数量 × 锚点 × 50%))',
        withinTicks(Number(specOf(tp).trigger?.price), tpWant, 1) &&
          withinTicks(Number(specOf(sl).trigger?.price), slWant, 1),
        `anchor=${a} tp=${specOf(tp).trigger?.price}≈${tpWant.toFixed(4)} sl=${specOf(sl).trigger?.price}≈${slWant.toFixed(4)}`,
      );
      if (tp && sl) {
        await activate([tp.id, sl.id]);
        const tpPrice = Number(specOf(await legRow(tp.id)).trigger?.price);
        await feed(tp.id, tpPrice + tick * 5);
        await expectFired('R2 止盈（平 50%）', tp.id, 'sell', qty - half);
      }
    }
    await settleLegs(createdConditionals);
    await flatten();
    // Removed in #1489: the attached-later half of R2 (whole-position PnL
    // basis) and R2b (the same across two lots) placed their legs through the
    // per-lot attach (POST /perps/positions/tpsl), which is gone. The
    // protection set takes absolute trigger prices, so there is no PnL-amount
    // conversion left on that path to verify.
  }

  // ================ R3: single trailing partial close (#932) ================
  if (runs('r3')) {
    console.log('\n[R3] 单条移动规则只平 50%');
    const tpl = await rulesTemplate('smoke #930 R3 移动止盈平 50%', [
      trail('tp', '1', { act: '3', ratio: '50' }),
      fixed('sl', 'change', '5', '100'),
    ]);
    const src = await open('buy', tpl.id);
    if (src) {
      const legs = await legsOf(src.id);
      const tp = legs.find((l) => l.kind === 'tp');
      const sl = legs.find((l) => l.kind === 'sl');
      check(
        'R3 止盈移动腿：ratioPct 50、编成第 0 档；止损整腿 100',
        specOf(tp).trailing !== undefined &&
          specOf(tp).ratioPct === '50' &&
          specOf(tp).stageIndex === 0 &&
          specOf(sl).ratioPct === '100',
        `tp=${specOf(tp).ratioPct}/${specOf(tp).stageIndex} sl=${specOf(sl).ratioPct}`,
      );
      if (tp && sl) {
        await activate([tp.id, sl.id]);
        const act = Number(
          specOf(await legRow(tp.id)).trailing?.activationPrice,
        );
        const peak = act * 1.01;
        await feed(tp.id, peak);
        const t = m.tracked.get(tp.id);
        check(
          'R3 越过激活价 → 激活',
          stateOf({ state: t?.state }).trailingActivated === true,
          JSON.stringify(t?.state),
        );
        await feed(tp.id, peak * 0.995);
        check(
          'R3 回撤不足 1%：不触发',
          (await legRow(tp.id))?.status === 'active',
        );
        await feed(tp.id, peak * 0.985);
        await expectFired(
          'R3 回撤 1% 触发（平 50%）',
          tp.id,
          'sell',
          qty - half,
        );
        check(
          'R3 止损腿仍在（只平了一半，不是 OCO 收割）',
          (await legRow(sl.id))?.status === 'active',
          String((await legRow(sl.id))?.status),
        );
        const slPrice = Number(specOf(await legRow(sl.id)).trigger?.price);
        await feed(sl.id, slPrice - tick * 5);
        await expectFired('R3 止损平掉剩余', sl.id, 'sell', 0);
      }
    }
    await settleLegs(createdConditionals);
    await flatten();
  }

  // ================= R4: spread callback (#933) =================
  if (runs('r4')) {
    console.log('\n[R4] 价差回撤：止盈 / 止损两条移动都用绝对价差');
    const tpCb = spreadOf(1);
    const slCb = spreadOf(3);
    const tpl = await rulesTemplate(`smoke #930 R4 价差回撤 ${tpCb}/${slCb}`, [
      trail('tp', tpCb, { act: '3', cbMode: 'spread' }),
      trail('sl', slCb, { cbMode: 'spread' }),
    ]);
    const src = await open('buy', tpl.id);
    if (src) {
      const legs = await legsOf(src.id);
      const a = anchorOf(src);
      const tp = legs.find((l) => l.kind === 'tp');
      const sl = legs.find((l) => l.kind === 'sl');
      check(
        'R4 两条腿都是 callbackAbs（不是 callbackPct）',
        specOf(tp).trailing?.callbackAbs === tpCb &&
          specOf(sl).trailing?.callbackAbs === slCb &&
          specOf(tp).trailing?.callbackPct === undefined &&
          specOf(sl).trailing?.callbackPct === undefined,
        `tp=${JSON.stringify(specOf(tp).trailing)} sl=${JSON.stringify(specOf(sl).trailing)}`,
      );
      check(
        'R4 止损硬止损线 = 锚点 − 价差（向下对齐）',
        withinTicks(
          Number(specOf(sl).trailing?.hardStopPrice),
          a - Number(slCb),
          1,
        ),
        `anchor=${a} hs=${specOf(sl).trailing?.hardStopPrice} want=${a - Number(slCb)}`,
      );
      if (tp && sl) {
        await activate([tp.id, sl.id]);
        const srcAfter = await db.query.orders.findFirst({
          where: eq(orders.id, src.id),
        });
        const avg = Number(srcAfter?.avgFillPrice);
        const slActive = await legRow(sl.id);
        check(
          'R4 成交重锚：硬止损 = 均价 − 价差（不是等比缩放）',
          slActive?.status === 'active' &&
            withinTicks(
              Number(specOf(slActive).trailing?.hardStopPrice),
              avg - Number(slCb),
              1,
            ),
          `avg=${avg} anchor=${specOf(slActive).anchorPremium} hs=${specOf(slActive).trailing?.hardStopPrice}`,
        );
        const newCb = spreadOf(4);
        const amended = await amendConditionalOrder(userId, sl.id, {
          expectedRevision: slActive?.revision ?? 0,
          trailing: { callbackAbs: newCb },
        });
        const slAmended = await legRow(sl.id);
        check(
          `R4 改价差 ${slCb} → ${newCb}：硬止损线跟着重算`,
          amended.ok &&
            specOf(slAmended).trailing?.callbackAbs === newCb &&
            withinTicks(
              Number(specOf(slAmended).trailing?.hardStopPrice),
              Number(specOf(slAmended).anchorPremium) - Number(newCb),
              1,
            ),
          `${amended.ok ? '' : JSON.stringify(amended)} hs=${specOf(slAmended).trailing?.hardStopPrice}`,
        );
        const act = Number(
          specOf(await legRow(tp.id)).trailing?.activationPrice,
        );
        const peak = act + Number(tpCb) * 2;
        await feed(tp.id, peak);
        await feed(tp.id, peak - Number(tpCb) + tick * 5);
        check(
          'R4 回撤不足一个价差：不触发',
          (await legRow(tp.id))?.status === 'active',
        );
        await feed(tp.id, peak - Number(tpCb) - tick * 5);
        await expectFired('R4 止盈回撤一个价差触发', tp.id, 'sell', 0);
        // OCO reaping goes through monitor's async wrap-up: give it a few
        // seconds
        let slFinal = await legRow(sl.id);
        for (let i = 0; i < 10 && slFinal?.status === 'active'; i++) {
          await sleep(1_000);
          slFinal = await legRow(sl.id);
        }
        check(
          'R4 平光后止损腿被 OCO 收割',
          slFinal?.status !== 'active' && slFinal?.status !== 'pending',
          `${slFinal?.status}/${slFinal?.error ?? ''}`,
        );
      }
    }
    await settleLegs(createdConditionals);
    await flatten();
  }
}

try {
  if (FILL) await phase2();
  else console.log('\n（未加 --fill：跳过真实开仓的阶段 2）');
} catch (e) {
  failed++;
  console.error('  ❌ 未捕获异常：', e instanceof Error ? e.message : e);
} finally {
  if (FILL) await cleanup();
  console.log(`\n=== ${pass} pass / ${failed} fail ===`);
  process.exit(failed > 0 ? 1 : 0);
}
