/**
 * Smoke test (Issue #1497): a perp platform **limit** stop whose concession
 * lands outside the exchange price band is clamped to the band edge on
 * trigger, and the exchange accepts it. Real demo trading only.
 *
 * ## What part it verifies
 * For each of long / short: open a small position with a template whose
 * SL leg has `exec: 'limit'` and a 30% concession (order price =
 * trigger × 0.7 for a long, × 1.3 for a short — outside any band either
 * exchange runs), then:
 *
 *   C (control): place the **unclamped** price directly as a reduceOnly GTC
 *      limit through the private client and record what the exchange says —
 *      this is the reject engine used to get (expected PRICE_OUT_OF_RANGE:
 *      OKX 51006 / Bitget 25205-25206, an InvalidOrderError →
 *      `retriable: false` → the leg goes `failed`). If it is unexpectedly
 *      accepted, the script cancels it and fails the check;
 *   T (trigger): feed the monitor a price past the SL trigger → the real
 *      executor path places the close. The child order must be a GTC limit
 *      reduceOnly whose price sits on the band edge (inward of it), not
 *      rejected; the leg closes out `done`; the position goes flat (the
 *      band edge is on the marketable side, so it fills).
 *
 * ## Why drive the monitor ourselves (same as smoke-perp-staged-tp-limit)
 * `poll()` scans the whole DB and would act on every user's legs. This
 * script builds its own Tracked, stubs PriceBus with an injectable price,
 * and calls `checkActivation` / `evaluate` only on **rows it created**.
 * Everything after the trigger (CAS → band read → real order → settle) is
 * real.
 *
 * ## Safety boundaries
 * - `--account` required, prod DB refused, live rows refused — this script
 *   offers no `--allow-live` (scripts/lib/script-accounts);
 * - **Stop any external engine before running**: its poll would race this
 *   script into double execution;
 * - **The contract must have no position at startup**: cleanup closes the
 *   contract's whole position, and this gate ensures it only closes what we
 *   opened;
 * - Cleanup: the control order is cancelled if it was accepted; every
 *   conditional order created this run is finalized; the position is
 *   closed and self-verified flat. Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-limit-close-price-band.ts \
 *         --account=<uuid> [--symbol=BTC-USDT-PERP] [--fill]
 */
import { schema } from '@hoko/db';
import {
  generateClientOrderId,
  InvalidOrderError,
} from '@hoko/exchange-adapters';
import { deriveTemplateFlags, type PerpTpslRule } from '@hoko/schemas';
import { and, eq, inArray } from 'drizzle-orm';
import { ConditionalExecutor } from '../../engine/src/conditional-orders/executor';
import { ConditionalOrderMonitor } from '../../engine/src/conditional-orders/monitor';
import {
  type AccountRow,
  getPublicClient as enginePublicClient,
  marketEnvFor,
  privateClientFor,
} from '../../engine/src/lib/clients';
import { PriceBus } from '../../engine/src/market-data/price-bus';
import { db } from '../src/lib/db';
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
  'BTC-USDT-PERP';
const FILL = process.argv.includes('--fill');
/** Concession %: far outside either exchange's band */
const OFFSET_PCT = '30';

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
    'bun --env-file=../../.env run scripts/smoke-perp-limit-close-price-band.ts --account=<id> [--symbol=BTC-USDT-PERP] [--fill]',
  exchanges: ['okx', 'bitget'],
});
if (account?.simulated !== true || account.status !== 'active') {
  console.error('只在状态正常的模拟盘账户上运行');
  process.exit(1);
}
const EXCHANGE = account.exchange as 'okx' | 'bitget';
const userId = account.userId;
const REF = { exchange: EXCHANGE, marketType: 'perp' as const, symbol: SYMBOL };
const pub = enginePublicClient(EXCHANGE, marketEnvFor(EXCHANGE, true));
console.log(
  `=== ${EXCHANGE} 模拟盘 ${SYMBOL} account=${account.id} fill=${FILL} ===\n`,
);

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const tick = Number(meta.tickSize);
const lot = Number(meta.lotSize);
const ticker = await pub.getTicker(REF);
const mark = Number(ticker.markPrice ?? ticker.last);
if (!(mark > 0)) {
  console.error('取不到标记价');
  process.exit(1);
}
console.log(`  tick=${tick} lot=${lot} 标记价=${mark}`);

// =====================================================================
// Phase 1: band read through the same adapter call the executor uses
// =====================================================================
console.log('\n--- 阶段 1：价格带读取（与 executor 同一个 getPriceLimit）---');
const band0 = pub.getPriceLimit ? await pub.getPriceLimit(REF) : undefined;
check(
  'P1 能读到价格带（两边都有）',
  Number(band0?.maxBuy) > mark && Number(band0?.minSell) < mark,
  JSON.stringify(band0),
);
check(
  `P2 让价 ${OFFSET_PCT}% 落在带外（否则本冒烟测不到压价）`,
  mark * 0.97 * 0.7 < Number(band0?.minSell) &&
    mark * 1.03 * 1.3 > Number(band0?.maxBuy),
  `平多 ≈${(mark * 0.97 * 0.7).toFixed(2)} vs minSell=${band0?.minSell}；平空 ≈${(mark * 1.03 * 1.3).toFixed(2)} vs maxBuy=${band0?.maxBuy}`,
);

// =====================================================================
// Phase 2: real path
// =====================================================================
const createdConditionals = new Set<string>();
const controlOrders: string[] = [];

async function withClient<T>(
  fn: (c: ReturnType<typeof privateClientFor>) => Promise<T>,
): Promise<T> {
  const client = privateClientFor(account as AccountRow);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}
async function livePosition(): Promise<
  { side: string; qty: number } | undefined
> {
  return withClient(async (client) => {
    const positions = await client.getPositions('perp');
    const p = positions.find(
      (x) => x.ref.symbol === SYMBOL && Number(x.quantity) > 0,
    );
    return p ? { side: p.side, qty: Number(p.quantity) } : undefined;
  });
}
async function waitPosition(
  want: 'open' | 'flat',
  timeoutMs = 30_000,
): Promise<{ side: string; qty: number } | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const p = await livePosition();
    if ((want === 'open') === (p !== undefined) || Date.now() > deadline)
      return p;
    await sleep(2_000);
  }
}
async function legRow(id: string) {
  return db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, id),
  });
}

async function cleanup(): Promise<void> {
  console.log('\n--- 收尾 ---');
  for (const exOrdId of controlOrders) {
    await withClient((c) => c.cancelOrder(REF, { orderId: exOrdId })).catch(
      (e) => console.log(`  撤对照单 ${exOrdId} 失败：${String(e)}`),
    );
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
  const pos = await livePosition();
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
  // Child orders that filled are still `open` locally until activity sync
  // writes the fill back (no engine / api scheduler runs during the smoke)
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account?.id,
  }).catch((e) => console.log(`  同步成交失败：${String(e)}`));
  const openKids = createdConditionals.size
    ? await db.query.orders.findMany({
        where: and(
          inArray(orders.conditionalOrderId, [...createdConditionals]),
          inArray(orders.status, ['pending', 'open', 'partiallyFilled']),
        ),
      })
    : [];
  check(
    '收尾自查：本轮代发的子单无在途',
    openKids.length === 0,
    openKids.map((o) => `${o.id}:${o.status}`).join(','),
  );
}

async function phase2(): Promise<void> {
  console.log('\n--- 阶段 2：真实链路 ---');
  const before = await livePosition();
  if (before) {
    console.error(
      `启动闸：${SYMBOL} 已有持仓（${before.side} ${before.qty}），拒跑——收尾平的是整仓`,
    );
    process.exit(1);
  }
  // A lone fixed SL would go to the exchange natively (perpTpslCarrier);
  // the two-tier TP forces the platform carrier, so the SL becomes an
  // engine leg. The TPs sit 1–2% away and are never fed a price here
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
      ratio: '100',
      exec: 'limit',
      offsetPct: OFFSET_PCT,
    },
  ];
  const name = `smoke #1497 限价止损超带（让价 ${OFFSET_PCT}）`;
  // Reused by name across runs, so rewrite its rules to this script's
  const flags = deriveTemplateFlags({ rules });
  const existing = await db.query.tpslTemplates.findFirst({
    where: and(
      eq(tpslTemplates.userId, userId),
      eq(tpslTemplates.scope, 'perp'),
      eq(tpslTemplates.name, name),
    ),
  });
  const template = existing
    ? (
        await db
          .update(tpslTemplates)
          .set({ rules, breakevenAfterTp: false, ...flags })
          .where(eq(tpslTemplates.id, existing.id))
          .returning()
      )[0]
    : (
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
            ...flags,
          })
          .returning()
      )[0];
  if (!template) throw new Error('模板创建失败');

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

  const qty = Number(
    (Math.max(1, Math.ceil(20 / (mark * lot))) * lot).toFixed(8),
  );
  console.log(`  每个场景开仓 ${qty}（${Math.round(qty / lot)} lot）`);

  for (const side of ['buy', 'sell'] as const) {
    const tag = side === 'buy' ? 'L 平多' : 'S 平空';
    const closeSide = side === 'buy' ? 'sell' : 'buy';
    console.log(`\n  ${tag}（开${side === 'buy' ? '多' : '空'} → 限价止损）`);
    const placed = await placePerpOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side,
      type: 'market',
      quantity: String(qty),
      marginMode: 'cross',
      templateId: template.id,
    });
    if (!placed.ok) {
      check(`${tag} 开仓`, false, JSON.stringify(placed));
      return;
    }
    const pos = await waitPosition('open');
    if (!pos) {
      check(`${tag} 开仓后持仓可见`, false, '30s 内交易所持仓接口仍看不到');
      return;
    }
    const legs = await db.query.conditionalOrders.findMany({
      where: eq(conditionalOrders.sourceOrderId, placed.result.orderId),
    });
    for (const l of legs) createdConditionals.add(l.id);
    for (const l of legs)
      await m.checkActivation(await track(l.id), account as AccountRow);
    const slId = legs.find((l) => l.kind === 'sl')?.id;
    if (!slId) {
      check(`${tag} 平台止损腿落地`, false, `legs=${legs.length}`);
      return;
    }
    const sl = await legRow(slId);
    const spec = sl?.spec as
      | { execution?: { type?: string; limitOffsetPct?: string } }
      | undefined;
    check(
      `${tag} 止损腿落地并激活，限价执行、让价 ${OFFSET_PCT}`,
      sl?.status === 'active' &&
        spec?.execution?.type === 'limit' &&
        spec.execution.limitOffsetPct === OFFSET_PCT,
      `${sl?.status} ${JSON.stringify(spec?.execution)}`,
    );
    if (!sl) return;
    const trig = Number(legShownLine(sl));
    const raw = closeSide === 'sell' ? trig * 0.7 : trig * 1.3;
    const rawPx = (
      closeSide === 'sell'
        ? Math.floor(raw / tick) * tick
        : Math.ceil(raw / tick) * tick
    ).toFixed(Math.max(0, -Math.floor(Math.log10(tick))));

    // -- C: the unclamped price, straight to the exchange --
    const control = await withClient((c) =>
      c.placeOrder({
        ref: REF,
        side: closeSide,
        type: 'limit',
        quantity: String(qty),
        price: rawPx,
        timeInForce: 'gtc',
        marginMode: 'cross',
        reduceOnly: true,
        clientOrderId: generateClientOrderId(),
      }),
    ).then(
      (r) => ({ ok: true as const, r }),
      (e: unknown) => ({ ok: false as const, e }),
    );
    if (control.ok) controlOrders.push(control.r.orderId);
    check(
      `${tag} 对照：未压价的 ${rawPx} 直接下单被交易所拒（PRICE_OUT_OF_RANGE）`,
      !control.ok &&
        control.e instanceof InvalidOrderError &&
        control.e.reason === 'PRICE_OUT_OF_RANGE',
      control.ok
        ? `意外受理 ${control.r.orderId} status=${control.r.status}`
        : `${(control.e as Error).name}: ${(control.e as Error).message}`,
    );
    if (control.ok) return;

    // -- T: real trigger through monitor → executor --
    const band = pub.getPriceLimit ? await pub.getPriceLimit(REF) : undefined;
    stubPrice = closeSide === 'sell' ? trig - tick : trig + tick;
    m.evaluate(await track(sl.id), account as AccountRow);
    await Promise.allSettled([...m.inflight]);
    // The execution can outlive the inflight snapshot (lock, band and
    // position reads); wait for the leg to leave `triggered`
    for (let i = 0; i < 30; i++) {
      await sleep(1_000);
      if ((await legRow(sl.id))?.status !== 'triggered') break;
    }
    const kids = await db.query.orders.findMany({
      where: eq(orders.conditionalOrderId, sl.id),
      orderBy: (o, { asc }) => [asc(o.createdAt)],
    });
    const kid = kids[0];
    // The local row keeps the pre-rounding price (the adapter snaps to tick
    // on the way out), so read the price the exchange actually holds
    const exOrder = kid?.exchangeOrderId
      ? await withClient((c) =>
          c.getOrder(REF, { orderId: kid.exchangeOrderId ?? '' }),
        ).catch(() => undefined)
      : undefined;
    const px = Number(exOrder?.price);
    const edge = Number(closeSide === 'sell' ? band?.minSell : band?.maxBuy);
    // The band rolls between our read and the executor's, so allow a small
    // drift; the point is "just inside the edge, not the raw 30% price"
    const nearEdge = Math.abs(px - edge) <= Math.max(edge * 0.003, tick * 2);
    const inward = closeSide === 'sell' ? px > edge : px < edge;
    const onGrid = Math.abs(px / tick - Math.round(px / tick)) < 1e-6;
    check(
      `${tag} 触发：子单 GTC 限价 reduceOnly ${closeSide}，价压到带边内侧（带边≈${edge}）、按 tick 对齐、未被拒`,
      kids.length === 1 &&
        kid?.type === 'limit' &&
        kid.timeInForce === 'gtc' &&
        kid.reduceOnly === true &&
        kid.side === closeSide &&
        nearEdge &&
        inward &&
        onGrid &&
        kid.status !== 'rejected' &&
        !!kid.exchangeOrderId,
      `本地 px=${kid?.price} 交易所 px=${exOrder?.price ?? '-'} raw=${rawPx} status=${kid?.status} reject=${kid?.rejectReason ?? '-'} exOrd=${kid?.exchangeOrderId ?? '-'}`,
    );
    const after = await legRow(sl.id);
    check(
      `${tag} 腿按受理收成 done（不是 failed）`,
      after?.status === 'done',
      `${after?.status}/${after?.error ?? ''}`,
    );
    const flat = await waitPosition('flat');
    check(
      `${tag} 带边价在可成交一侧：仓位平掉`,
      flat === undefined,
      JSON.stringify(flat),
    );
  }
}

try {
  if (FILL) await phase2();
  else console.log('\n（未加 --fill：跳过真实开仓的阶段 2）');
} catch (e) {
  // process.exit in finally would otherwise swallow it
  check('阶段 2 未抛错', false, e instanceof Error ? e.stack : String(e));
} finally {
  if (FILL) await cleanup();
  console.log(`\n=== ${pass} pass / ${failed} fail ===`);
  process.exit(failed > 0 ? 1 : 0);
}
