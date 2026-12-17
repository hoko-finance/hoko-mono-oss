/**
 * Smoke test (#2041): amending a **reduce-only limit plan order** may not
 * leave its limit on the side of the trigger that cannot fill
 * (`planAmendLimitSide` in `amendPerpPlanOrder`).
 *
 * The unit tests pin the judgement; this runs our half against a real demo
 * exchange, where the things a pure function can't show live: the values the
 * check reads come from the exchange's live read (`current`), a refused amend
 * must leave the exchange's order byte for byte as it was, and an accepted
 * one must still reach it.
 *
 * Opens a small market long, rests a reduce-only sell stop-limit 20% below
 * the market (never triggers), then amends it:
 *   A. trigger moved below the kept limit           → 422, exchange unchanged
 *   B. limit moved above the kept trigger           → 422, exchange unchanged
 *   C. trigger and limit moved together, limit below → accepted, read back
 *   D. limit = trigger                               → accepted (the boundary)
 *   E. an **opening** stop-limit whose limit is below its trigger (buy the
 *      pullback) has its trigger amended             → accepted, not judged
 *   F. a reduce-only order already on the wrong side (placing doesn't judge)
 *      has only its size amended → accepted; its trigger amended → 422.
 *      Skipped with a note when the exchange refuses to rest such an order.
 * Then cancels its own plan orders and closes the position.
 *
 * On an OKX account in net mode only E runs: reduce-only trigger orders are
 * refused there (51205), so A–D and F have no order to amend and are skipped
 * with a note. Bitget runs all of it.
 *
 * Demo accounts only; `--account` is required (scripts/lib/script-accounts).
 * Refuses to run when the symbol already holds a position: the cleanup
 * closes the whole position. Plan orders that aren't this run's are never
 * touched.
 *
 *   bun --env-file=../../.env run scripts/smoke-perp-plan-amend-limit-side-2041.ts \
 *     --account=<id> [--symbol=ETH-USDT-PERP]
 */
import {
  type AccountRow,
  privateClientFor,
} from '../../engine/src/lib/clients';
import { getPublicClient } from '../src/lib/market';
import { syncPerpActivity } from '../src/lib/perp-activity';
import {
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import {
  amendPerpPlanOrder,
  cancelPerpPlanOrder,
  placePerpPlanOrder,
} from '../src/lib/perp-plan';
import { requireScriptAccounts } from './lib/script-accounts';

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1];
const SYMBOL = arg('symbol') ?? 'ETH-USDT-PERP';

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
    'bun --env-file=../../.env run scripts/smoke-perp-plan-amend-limit-side-2041.ts --account=<id> [--symbol=ETH-USDT-PERP]',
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
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker({
  exchange: EXCHANGE,
  marketType: 'perp',
  symbol: SYMBOL,
});
const mark = Number(ticker.markPrice ?? ticker.last);
const dp = (step: number) => String(step).split('.')[1]?.length ?? 0;
const px = (v: number) =>
  (Math.round(v / meta.tickSize) * meta.tickSize).toFixed(dp(meta.tickSize));
const lot = meta.lotSize || meta.minTradeSize;
/** One unit ≈ 20 USDT, on the lot grid and at least the minimum size */
const unit = Math.max(meta.minTradeSize, Math.ceil(20 / mark / lot) * lot);
const qty = (units: number) => (unit * units + Number.EPSILON).toFixed(dp(lot));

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
const livePosition = () =>
  withClient(async (c) =>
    (await c.getPositions('perp')).find(
      (x) => x.ref.symbol === SYMBOL && Number(x.quantity) > 0,
    ),
  );
/** The exchange's own view of one plan order (acceptance trusts only this) */
const readPlan = (planOrderId: string) =>
  withClient(async (c) => {
    const row = (await c.getOpenConditionalOrders('perp')).find(
      (r) => r.conditionalOrderId === planOrderId,
    );
    return row
      ? {
          trigger: row.request.trigger.price,
          price: row.request.execution.price,
          quantity: row.request.quantity,
        }
      : undefined;
  });
const same = (a: string | undefined, b: string | undefined) =>
  Number(a) === Number(b);

const mine: string[] = [];
let opened = false;
/** Error code of the last refused placement (see the net-mode skip) */
let lastPlaceError: string | undefined;

async function place(
  label: string,
  over: {
    side: 'buy' | 'sell';
    quantity: string;
    triggerPrice: string;
    price: string;
    reduceOnly?: boolean;
  },
): Promise<string | undefined> {
  const placed = await placePerpPlanOrder(userId, {
    exchange: EXCHANGE,
    accountId: ACC,
    symbol: SYMBOL,
    triggerSource: 'mark',
    execution: 'limit',
    marginMode: 'cross',
    ...over,
  });
  if (!('ok' in placed) || !placed.ok) {
    console.log(`    ${label} 挂单被拒：${JSON.stringify(placed)}`);
    lastPlaceError = 'error' in placed ? String(placed.error) : undefined;
    return undefined;
  }
  mine.push(placed.result.planOrderId);
  console.log(
    `    ${label} planOrderId=${placed.result.planOrderId} trigger=${placed.result.triggerPrice} px=${placed.result.price} qty=${placed.result.quantity}`,
  );
  // The amend backfills unchanged fields from the local snapshot / ledger
  await syncPerpActivity(userId, EXCHANGE, { force: true, accountId: ACC });
  return placed.result.planOrderId;
}

async function amend(
  planOrderId: string,
  patch: { triggerPrice?: string; price?: string; quantity?: string },
) {
  return amendPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    accountId: ACC,
    symbol: SYMBOL,
    planOrderId,
    ...patch,
  });
}

async function expectRefused(
  label: string,
  planOrderId: string,
  patch: { triggerPrice?: string; price?: string },
): Promise<void> {
  const before = await readPlan(planOrderId);
  const r = await amend(planOrderId, patch);
  check(
    `${label} → 422 limit_price_beyond_trigger`,
    !r.ok && r.status === 422 && r.error === 'limit_price_beyond_trigger',
    JSON.stringify(r),
  );
  const after = await readPlan(planOrderId);
  check(
    `${label}：交易所侧原样未动`,
    Boolean(after) &&
      same(after?.trigger, before?.trigger) &&
      same(after?.price, before?.price) &&
      same(after?.quantity, before?.quantity),
    `前 ${JSON.stringify(before)} 后 ${JSON.stringify(after)}`,
  );
}

async function run(): Promise<void> {
  if (await livePosition()) {
    console.error(`${SYMBOL} 已有持仓：先平掉再跑（收尾平的是整仓）`);
    process.exit(1);
  }
  console.log(`--- 市价开多 ${qty(2)}（mark ≈ ${mark}）---`);
  const open = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    accountId: ACC,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: qty(2),
    marginMode: 'cross',
  });
  check('开仓受理', open.ok, open.ok ? '' : JSON.stringify(open));
  if (!open.ok) return;
  opened = true;
  let pos = await livePosition();
  // OKX demo reads positions a few seconds late (memory: demo-e2e-runbook)
  for (let i = 0; i < 8 && !pos; i++) {
    await sleep(2_000);
    pos = await livePosition();
  }
  check('读到多仓', pos?.side === 'long', JSON.stringify(pos?.quantity));
  if (!pos) return;

  const id = await reduceOnlyCases();
  await entryCase();
  if (id) await wrongSideCase(id);
}

async function reduceOnlyCases(): Promise<string | undefined> {
  console.log('\n--- 挂 reduce-only 卖出限价计划委托（平多止损，不会触发）---');
  const t0 = px(mark * 0.8);
  const p0 = px(mark * 0.79);
  const id = await place('平多止损', {
    side: 'sell',
    quantity: qty(2),
    triggerPrice: t0,
    price: p0,
    reduceOnly: true,
  });
  if (!id && lastPlaceError === 'REDUCE_ONLY_UNSUPPORTED') {
    /**
     * OKX in net mode takes no reduce-only trigger orders at all (51205, the
     * adapter refuses before going out), so a position leg never sits on the
     * plan carrier there and the reduce-only half has nothing to amend. It is
     * reachable on OKX only in long/short mode.
     */
    console.log(
      '    该账户挂不了 reduce-only 计划委托（OKX 单向持仓）：A–D、F 跳过（不计失败）',
    );
    return undefined;
  }
  check('计划委托已挂', Boolean(id));
  if (!id) return undefined;
  const rested = await readPlan(id);
  check(
    '交易所回读：触发价 / 限价如所挂',
    same(rested?.trigger, t0) && same(rested?.price, p0),
    JSON.stringify(rested),
  );

  console.log('\n--- A / B：改完限价落在难成交一侧 → 拒，交易所不动 ---');
  await expectRefused('A 只把触发价改到限价之下', id, {
    triggerPrice: px(mark * 0.78),
  });
  await expectRefused('B 只把限价改到触发价之上', id, {
    price: px(mark * 0.81),
  });

  console.log('\n--- C / D：限价在可成交一侧 → 放行并到交易所 ---');
  const t1 = px(mark * 0.78);
  const p1 = px(mark * 0.77);
  const c = await amend(id, { triggerPrice: t1, price: p1 });
  check('C 触发价与限价一起下移 → 受理', c.ok, JSON.stringify(c));
  const afterC = await readPlan(id);
  check(
    'C 交易所回读已变',
    same(afterC?.trigger, t1) && same(afterC?.price, p1),
    `期望 ${t1} / ${p1}，读到 ${JSON.stringify(afterC)}`,
  );
  const d = await amend(id, { price: t1 });
  check('D 限价 = 触发价（边界）→ 受理', d.ok, JSON.stringify(d));
  const afterD = await readPlan(id);
  check(
    'D 交易所回读限价 = 触发价',
    same(afterD?.price, t1) && same(afterD?.trigger, t1),
    JSON.stringify(afterD),
  );
  return id;
}

async function entryCase(): Promise<void> {
  console.log('\n--- E：开仓的 stop-limit 不判 ---');
  const entry = await place('开仓买入（限价在触发价之下）', {
    side: 'buy',
    quantity: qty(1),
    triggerPrice: px(mark * 0.6),
    price: px(mark * 0.58),
  });
  check('开仓计划委托已挂', Boolean(entry));
  if (entry) {
    const t = px(mark * 0.62);
    const e = await amend(entry, { triggerPrice: t });
    check(
      'E 只改触发价 → 受理（非 reduce-only 不判）',
      e.ok,
      JSON.stringify(e),
    );
    const afterE = await readPlan(entry);
    check('E 交易所回读触发价已变', same(afterE?.trigger, t), afterE?.trigger);
  }
}

async function wrongSideCase(id: string): Promise<void> {
  console.log('\n--- F：本来就在难成交一侧的单，只改数量不判 ---');
  const gone = await cancelPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    accountId: ACC,
    symbol: SYMBOL,
    planOrderId: id,
  });
  check('先撤掉第一张（腾出 reduce-only 额度）', gone.ok, JSON.stringify(gone));
  const wrong = await place('平多止损（限价高于触发价）', {
    side: 'sell',
    quantity: qty(2),
    triggerPrice: px(mark * 0.8),
    price: px(mark * 0.82),
    reduceOnly: true,
  });
  if (!wrong) {
    console.log('    交易所不收这样的单：F 跳过（不计失败）');
    return;
  }
  const f1 = await amend(wrong, { quantity: qty(1) });
  check('F 只改数量 → 受理（没点名的价格不判）', f1.ok, JSON.stringify(f1));
  const afterF = await readPlan(wrong);
  check(
    'F 交易所回读数量已变',
    same(afterF?.quantity, qty(1)),
    JSON.stringify(afterF),
  );
  await expectRefused('F 再改触发价（限价仍在其上）', wrong, {
    triggerPrice: px(mark * 0.79),
  });
}

async function cleanup(): Promise<void> {
  console.log('\n--- 收尾 ---');
  for (const planOrderId of mine) {
    if (!(await readPlan(planOrderId))) continue;
    const r = await cancelPerpPlanOrder(userId, {
      exchange: EXCHANGE,
      accountId: ACC,
      symbol: SYMBOL,
      planOrderId,
    }).catch((e) => ({ ok: false, error: String(e) }));
    console.log(
      `  撤计划委托 ${planOrderId}: ${r.ok ? 'ok' : JSON.stringify(r)}`,
    );
  }
  if (opened) {
    for (let i = 0; i < 3; i++) {
      const pos = await livePosition();
      if (!pos) break;
      const r = await closePerpPosition(userId, {
        exchange: EXCHANGE,
        accountId: ACC,
        symbol: SYMBOL,
        positionSide: pos.side as 'long' | 'short',
        execution: 'market',
      }).catch((e) => ({ ok: false, error: String(e) }));
      console.log(
        `  平仓 ${pos.side} ${pos.quantity}: ${r.ok ? 'ok' : JSON.stringify(r)}`,
      );
      await sleep(5_000);
    }
  }
  check('收尾：无持仓', (await livePosition()) === undefined);
  const left: string[] = [];
  for (const planOrderId of mine) {
    if (await readPlan(planOrderId)) left.push(planOrderId);
  }
  check('收尾：本次挂的计划委托都已撤', left.length === 0, left.join(','));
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
