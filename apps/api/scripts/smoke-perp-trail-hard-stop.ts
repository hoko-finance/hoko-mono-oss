/**
 * Smoke test (#225 / audit P-L4): the **hard stop line** of trailing TP/SL,
 * run on real demo trading.
 *
 * ## What part it verifies
 * Before activation, engine used to honour only the breakeven ratchet's
 * floor: long at 100, activation price 110, price drops straight to 80 and
 * the leg does nothing. #225 added a user-settable hard stop line
 * (`spec.trailing.hardStopPrice`), which engine checks both before and after
 * activation.
 *
 * - Phase 1 (no position opened): the schema accepts / rejects as expected;
 * - Phase 2 (`--fill`, really opens a minimum position):
 *   H1 create endpoint: hard stop on the wrong side of the current price →
 *      422 hard_stop_crossed, and no row persisted;
 *   H2 create endpoint: a valid hard stop is persisted (snapped to the tick
 *      grid, farther from the current price, echoed in the ack, not
 *      pre-activated);
 *   H3 amend: crossing → hard_stop_crossed; change / remove (null) / set again
 *      are all persisted faithfully;
 *   H4 close by the hard stop **before activation**: a control leg (no hard
 *      stop) fed the same price below the hard stop **doesn't move**; the
 *      hard-stop leg triggers → market IOC reduceOnly close long → position
 *      flat, and still not activated at trigger time;
 *   H5 **after activation**, when the hard stop is above the drawdown line,
 *      close by the hard stop (whichever exits earlier).
 *
 * ## Why drive the monitor ourselves (same as smoke-perp-staged-trailing)
 * `poll()` scans the whole DB, evaluates every user's legs against real market
 * data and really closes on reaching price. This script builds its own
 * Tracked, swaps PriceBus for a stub with injectable prices, and calls
 * `evaluate` only on **rows it created**. The whole path after triggering
 * (CAS → real market close order → settle) is real.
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
 * - Activation price at +10%, hard stop below −5%: real market data won't
 *   reach them in these few minutes; only fed prices trigger;
 * - Cleanup: every conditional order that appeared this run is finalized
 *   (scanning the "account + contract" cell only if the snapshot was taken) +
 *   the position is closed, then self-verified after a dozen-odd seconds.
 *   Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-trail-hard-stop.ts \
 *         <okx|bitget> --account=<uuid> [--symbol=ETH-USDT-PERP] [--fill]
 */
import { schema } from '@hoko/db';
import {
  type ConditionalSpec,
  conditionalAmendRequest,
  perpTrailOrderRequest,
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
import { decimalString } from '../src/lib/decimal';
import { getPublicClient } from '../src/lib/market';
import { syncPerpActivity } from '../src/lib/perp-activity';
import {
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { placePerpTrailOrder } from '../src/lib/perp-trail-order';
import { amendConditionalOrder } from '../src/lib/tpsl-amend';

const { conditionalOrders, exchangeAccounts, orders } = schema;

const EXCHANGE = (process.argv[2] ?? 'okx') as 'okx' | 'bitget';
const SYMBOL =
  process.argv.find((a) => a.startsWith('--symbol='))?.split('=')[1] ??
  'ETH-USDT-PERP';
const FILL = process.argv.includes('--fill');
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
if (!ACCOUNT_ID) {
  console.error(
    '必须用 --account=<exchange_accounts.id> 指认账户行（阶段 2 会真开仓）',
  );
  process.exit(1);
}

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) pass++;
  else failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.status, 'active'),
    eq(exchangeAccounts.id, ACCOUNT_ID),
  ),
});
if (account?.simulated !== true) {
  console.error(
    `没有 ${EXCHANGE} 模拟盘账户 ${ACCOUNT_ID}（拒绝在实盘上运行）`,
  );
  process.exit(1);
}
const userId = account.userId;
console.log(
  `=== ${EXCHANGE} 模拟盘 ${SYMBOL} account=${account.id} fill=${FILL} ===\n`,
);

// =====================================================================
// Phase 1: input layer (no position opened, no side effects)
// =====================================================================
console.log('--- 阶段 1：schema ---');
{
  const base = {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    triggerSource: 'mark' as const,
    callback: { type: 'pct' as const, value: '3' },
    execution: 'market' as const,
  };
  const parse = (extra: Record<string, unknown>) =>
    perpTrailOrderRequest.safeParse({ ...base, ...extra });
  check(
    '跟踪委托收得下 hardStopPrice',
    parse({ hardStopPrice: '2300' }).success,
  );
  check('hardStopPrice 可缺省（存量调用不受影响）', parse({}).success);
  check('hardStopPrice 拒 0 / 负数', !parse({ hardStopPrice: '0' }).success);
  const amend = (trailing: Record<string, unknown>) =>
    conditionalAmendRequest.safeParse({ expectedRevision: 0, trailing });
  check(
    '改单收 hardStopPrice（设 / 改）',
    amend({ hardStopPrice: '2300' }).success,
  );
  check(
    '改单收 hardStopPrice: null（去掉）',
    amend({ hardStopPrice: null }).success,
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
 * Wait for the exchange's position endpoint to reflect the expected state.
 * **On OKX demo trading the position endpoint lags after open / close**
 * (measured 2026-09-28: queried right after an ok open ack it was still
 * empty; it appeared a dozen-odd seconds later). Querying only once breaks
 * both ends: not found after opening → attaching legs returns no_position;
 * not found at cleanup → no close, leaving the script's own position on the
 * account (the second run left a 0.008 ETH position that way).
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
  // Cleanup can't query just once: a freshly opened position may not yet show
  // on the position endpoint (see waitPosition). Only failing to see open
  // means there's really no position; the startup gate guarantees that what's
  // closed here can only be the script's own position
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

  const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
  const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker(
    { exchange: EXCHANGE, marketType: 'perp', symbol: SYMBOL },
  );
  const mark = Number(ticker.markPrice ?? ticker.last);
  if (!(mark > 0)) {
    check('取标记价', false);
    return;
  }
  const tick = meta.tickSize;
  const onGrid = (v: string) =>
    Math.abs(Number(v) / tick - Math.round(Number(v) / tick)) < 1e-6;
  const snapPx = (v: number) => decimalString(Math.round(v / tick) * tick);
  console.log(`  tick=${tick} lot=${meta.lotSize} 标记价=${mark}`);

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
  async function feed(t: Tracked, price: number): Promise<void> {
    stubPrice = price;
    m.evaluate(t, account as AccountRow);
    await Promise.allSettled([...m.inflight]);
    await sleep(300);
  }

  async function open(): Promise<boolean> {
    const lots = Math.max(1, Math.ceil(20 / (mark * meta.lotSize)));
    const qty = Number((lots * meta.lotSize).toFixed(8));
    const placed = await placePerpOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side: 'buy',
      type: 'market',
      quantity: String(qty),
      marginMode: 'cross',
    });
    if (!placed.ok) {
      check('开仓', false, JSON.stringify(placed));
      return false;
    }
    // Both the exchange's position endpoint and the local snapshot must see
    // the position before moving on: the trailing order reads the local
    // snapshot (see placePerpTrailOrder); a lagging snapshot returns
    // no_position
    if (!(await waitPosition('open'))) {
      check('开仓后持仓可见', false, '30s 内交易所持仓接口仍看不到');
      return false;
    }
    const deadline = Date.now() + 30_000;
    for (;;) {
      await syncPerpActivity(userId, EXCHANGE, {
        force: true,
        accountId: account?.id,
      });
      const snap = await db.query.perpPositions.findMany({
        where: and(
          eq(schema.perpPositions.exchangeAccountId, account?.id ?? ''),
          eq(schema.perpPositions.symbol, SYMBOL),
        ),
      });
      if (snap.some((s) => Number(s.data.quantity ?? 0) > 0)) break;
      if (Date.now() > deadline) {
        check('开仓后本地快照可见', false, '30s 内快照仍没有这笔仓位');
        return false;
      }
      await sleep(2_000);
    }
    check('开仓成交', true, `${qty}`);
    return true;
  }

  if (!(await open())) return;
  const activation = snapPx(mark * 1.1);
  const trailReq = {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    triggerSource: 'mark' as const,
    activationPrice: activation,
    callback: { type: 'pct' as const, value: '3' },
    execution: 'market' as const,
  };

  // ---- H1: wrong side rejected, no row persisted ----
  const countRows = async () =>
    (
      await db.query.conditionalOrders.findMany({
        where: and(
          eq(conditionalOrders.exchangeAccountId, account?.id ?? ''),
          eq(conditionalOrders.symbol, SYMBOL),
        ),
        columns: { id: true },
      })
    ).length;
  const n0 = await countRows();
  const bad = await placePerpTrailOrder(userId, {
    ...trailReq,
    hardStopPrice: snapPx(mark * 1.01),
  });
  check(
    'H1 硬止损在现价上方（多头）→ 422 hard_stop_crossed',
    !bad.ok && bad.error === 'hard_stop_crossed',
    JSON.stringify(bad.ok ? bad.result : bad),
  );
  check('H1 拒掉时不落行', (await countRows()) === n0);

  // ---- H2: valid hard stop persisted ----
  const rawStop = mark * 0.95 + tick * 0.4; // deliberately off the grid
  const ok = await placePerpTrailOrder(userId, {
    ...trailReq,
    hardStopPrice: decimalString(rawStop),
  });
  if (!ok.ok) {
    check('H2 挂带硬止损的跟踪腿', false, JSON.stringify(ok));
    return;
  }
  const legId = ok.result.conditionalId;
  createdConditionals.add(legId);
  const row = await legRow(legId);
  const spec = row?.spec as ConditionalSpec | undefined;
  const stored =
    spec && (spec.kind === 'tp' || spec.kind === 'sl')
      ? spec.trailing?.hardStopPrice
      : undefined;
  check(
    'H2 回执与落库一致',
    ok.result.hardStopPrice !== undefined && ok.result.hardStopPrice === stored,
    `receipt=${ok.result.hardStopPrice} stored=${stored}`,
  );
  check(
    'H2 落 tick 网格、且按离现价更远的方向（多头向下）对齐',
    stored !== undefined && onGrid(stored) && Number(stored) <= rawStop,
    `raw=${rawStop} stored=${stored}`,
  );
  check(
    'H2 不预激活（激活价在 +10%）',
    ok.result.immediateActivation === false &&
      (row?.state as { trailingActivated?: boolean } | null)
        ?.trailingActivated !== true,
  );

  // ---- H3: amend ----
  const rev = async () => (await legRow(legId))?.revision ?? 0;
  const crossed = await amendConditionalOrder(userId, legId, {
    expectedRevision: await rev(),
    trailing: { hardStopPrice: snapPx(mark * 1.01) },
  });
  check(
    'H3 改到现价上方 → hard_stop_crossed',
    !crossed.ok && crossed.error === 'hard_stop_crossed',
    JSON.stringify(crossed),
  );
  const moved = snapPx(mark * 0.96);
  const a1 = await amendConditionalOrder(userId, legId, {
    expectedRevision: await rev(),
    trailing: { hardStopPrice: moved },
  });
  const r1 = await legRow(legId);
  const s1 = r1?.spec as
    | { trailing?: { hardStopPrice?: string; activationPrice?: string } }
    | undefined;
  check(
    'H3 改硬止损：落库新值，激活价不动',
    a1.ok &&
      s1?.trailing?.hardStopPrice === moved &&
      s1?.trailing?.activationPrice === activation,
    `hardStop=${s1?.trailing?.hardStopPrice}`,
  );
  const a2 = await amendConditionalOrder(userId, legId, {
    expectedRevision: await rev(),
    trailing: { hardStopPrice: null },
  });
  const s2 = (await legRow(legId))?.spec as {
    trailing?: Record<string, string>;
  };
  check(
    'H3 null 去掉硬止损',
    a2.ok && s2.trailing !== undefined && !('hardStopPrice' in s2.trailing),
    JSON.stringify(s2.trailing),
  );
  const hardStop = snapPx(mark * 0.95);
  const a3 = await amendConditionalOrder(userId, legId, {
    expectedRevision: await rev(),
    trailing: { hardStopPrice: hardStop },
  });
  check('H3 再设上', a3.ok, JSON.stringify(a3));

  // ---- H4: close by hard stop before activation; control leg unmoved ----
  const control = await placePerpTrailOrder(userId, trailReq);
  if (!control.ok) {
    check('H4 挂对照腿（无硬止损）', false, JSON.stringify(control));
    return;
  }
  createdConditionals.add(control.result.conditionalId);
  const tc = await track(control.result.conditionalId);
  const th = await track(legId);
  const below = Number(hardStop) - tick * 5;

  await feed(th, mark * 0.97);
  check(
    'H4 价格在硬止损之上：不触发',
    (await legRow(legId))?.status === 'active',
  );
  await feed(tc, below);
  const ctrl = await legRow(control.result.conditionalId);
  check(
    'H4 对照：没有硬止损的腿跌破同一价位**不动**（P-L4 的原形状）',
    ctrl?.status === 'active' &&
      (ctrl.state as { trailingActivated?: boolean } | null)
        ?.trailingActivated !== true,
    String(ctrl?.status),
  );
  await feed(th, below);
  const fired = await legRow(legId);
  check(
    'H4 跌破硬止损：触发并执行（激活前）',
    fired?.status === 'done',
    `${fired?.status}/${fired?.error ?? ''}`,
  );
  check(
    'H4 触发时仍未激活（证明走的是激活前那一支）',
    (fired?.state as { trailingActivated?: boolean } | null)
      ?.trailingActivated !== true,
    JSON.stringify(fired?.state),
  );
  const child = await db.query.orders.findMany({
    where: eq(orders.conditionalOrderId, legId),
  });
  const c = child[0];
  check(
    'H4 子单：市价 IOC reduceOnly 平多',
    c?.type === 'market' &&
      c?.timeInForce === 'ioc' &&
      c?.reduceOnly === true &&
      c?.side === 'sell',
    `${c?.type}/${c?.timeInForce}/${c?.side}/${c?.status}`,
  );
  const flat = await waitPosition('flat');
  check(
    'H4 仓位已清空',
    flat === undefined,
    flat ? `${flat.side} ${flat.qty}` : '',
  );
  // The control leg is pointless once flat; finalize it so it isn't still
  // resting after H5 opens
  await db
    .update(conditionalOrders)
    .set({ status: 'canceled', error: 'smoke_cleanup' })
    .where(eq(conditionalOrders.id, control.result.conditionalId));

  // ---- H5: after activation, hard stop above drawdown line → by hard stop
  // (exits earlier) ----
  if (!(await open())) return;
  const stop5 = snapPx(mark * 0.98);
  const post = await placePerpTrailOrder(userId, {
    ...trailReq,
    activationPrice: snapPx(mark * 1.001),
    // Callback 10%: drawdown line ≈ extreme × 0.9, well below the hard stop
    // (−2%)
    callback: { type: 'pct', value: '10' },
    hardStopPrice: stop5,
  });
  if (!post.ok) {
    check('H5 挂腿', false, JSON.stringify(post));
    return;
  }
  createdConditionals.add(post.result.conditionalId);
  const tp5 = await track(post.result.conditionalId);
  await feed(tp5, mark * 1.005);
  check(
    'H5 激活',
    (tp5.state as { trailingActivated?: boolean }).trailingActivated === true,
  );
  await feed(tp5, Number(stop5) + tick * 5);
  check(
    'H5 回撤到硬止损之上：不触发（回撤线还远）',
    (await legRow(post.result.conditionalId))?.status === 'active',
  );
  await feed(tp5, Number(stop5) - tick * 5);
  const fired5 = await legRow(post.result.conditionalId);
  check(
    'H5 跌破硬止损：按硬止损触发（回撤线 ≈ 极值 × 0.9 还没到）',
    fired5?.status === 'done',
    `${fired5?.status}/${fired5?.error ?? ''}`,
  );
  const flat5 = await waitPosition('flat');
  check(
    'H5 仓位已清空',
    flat5 === undefined,
    flat5 ? `${flat5.side} ${flat5.qty}` : '',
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
