/**
 * Smoke test: three perp paths — "write amends back locally" + "close out
 * order_gone to a local terminal state" + "close out the snapshot after
 * cancelling a plan order" — run on **real demo trading** (Bitget by default
 * — the OKX dev account is in spot mode acctLv=1 and can't trade perps).
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-gone-settle.ts [exchange]
 *
 * Only ever places **limit / trigger orders far from market** (buy at 60% of
 * the current price) that can't fill; every step cancels what it placed when
 * done. Prints no key material.
 *
 * Why manually flip local rows back to open: the close-out logic only runs in
 * the window "terminal on the exchange, still in flight locally". A normal
 * successful cancel writes the local row as canceled along the way, so a
 * second cancel, though certain to hit order_gone, has no row left to close
 * out — that would test a no-op, not the close-out.
 */

import { schema } from '@hoko/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { syncPerpActivity } from '../src/lib/perp-activity';
import {
  amendPerpOrder,
  cancelPerpOrder,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { cancelPerpPlanOrder, placePerpPlanOrder } from '../src/lib/perp-plan';

const { exchangeAccounts, orders, perpPlanOrderRequests, perpPlanOrders } =
  schema;

const EXCHANGE = (process.argv[2] ?? 'bitget') as 'bitget' | 'okx';
const SYMBOL = 'BTC-USDT-PERP';

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    pass++;
    console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

/**
 * The same exchange may have several demo trading account rows bound
 * (different users / master vs sub-account); just taking the first one may
 * hit an account you didn't mean to test. Name it with `--account=<uuid>`.
 */
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.status, 'active'),
    eq(exchangeAccounts.simulated, true),
    ...(ACCOUNT_ID ? [eq(exchangeAccounts.id, ACCOUNT_ID)] : []),
  ),
});
if (!account) {
  console.error(`没有绑定的 ${EXCHANGE} 模拟盘账户，先去绑定页绑一个`);
  process.exit(1);
}
const userId = account.userId;
console.log(
  `=== ${EXCHANGE} 模拟盘 account=${account.id} user=${userId} ===\n`,
);

// —— Order params: limit buy at 60% of the current price, can't fill ——
const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker({
  exchange: EXCHANGE,
  marketType: 'perp',
  symbol: SYMBOL,
});
const mark = Number(ticker.markPrice ?? ticker.last);
const align = (px: number) =>
  (Math.floor(px / meta.tickSize) * meta.tickSize).toFixed(
    String(meta.tickSize).split('.')[1]?.length ?? 0,
  );
const price = align(mark * 0.6);
const amended = align(mark * 0.55);
// Scenario 3 amends down to this price; sizing the notional on it keeps it
// from dropping below the minimum midway
const lowest = align(mark * 0.5);
/**
 * Bitget has a 5 USDT minimum notional (45110); just taking minTradeSize gets
 * rejected. Size a 7 USDT notional on **the lowest price used throughout**, so
 * amending the price downward never drops below the minimum.
 */
const MIN_NOTIONAL_USDT = 7;
const lot = meta.lotSize || meta.minTradeSize;
const lotDp = String(lot).split('.')[1]?.length ?? 0;
const qty = (
  Math.max(
    meta.minTradeSize,
    Math.ceil(MIN_NOTIONAL_USDT / Number(lowest) / lot) * lot,
  ) + Number.EPSILON
).toFixed(lotDp);
console.log(
  `合约 ${SYMBOL} mark=${mark} tick=${meta.tickSize} lot=${lot} minQty=${meta.minTradeSize} → 挂 buy ${qty} @${price}（名义额约 ${(Number(qty) * Number(price)).toFixed(2)} USDT）\n`,
);

function localRow(exOrdId: string) {
  return db.query.orders.findFirst({
    where: and(
      eq(orders.userId, userId),
      eq(orders.exchange, EXCHANGE),
      eq(orders.marketType, 'perp'),
      eq(orders.exchangeOrderId, exOrdId),
    ),
  });
}
/**
 * Force the local row back to open, recreating the close-out window
 * "terminal on the exchange, still in flight locally"
 */
async function reopenLocal(exOrdId: string): Promise<void> {
  await db
    .update(orders)
    .set({ status: 'open', updatedAt: new Date() })
    .where(
      and(
        eq(orders.userId, userId),
        eq(orders.exchange, EXCHANGE),
        eq(orders.marketType, 'perp'),
        eq(orders.exchangeOrderId, exOrdId),
      ),
    );
}

// ══════════ Scenario 1: amend succeeds → new price/qty written back locally
console.log('【场景 1】改单成功后本地行是否跟着改价');
const placed = await placePerpOrder(userId, {
  exchange: EXCHANGE,
  symbol: SYMBOL,
  side: 'buy',
  type: 'limit',
  price,
  quantity: qty,
  marginMode: 'cross',
});
if (!placed.ok) {
  console.error(`  下单失败：${placed.error}（status=${placed.status}）`);
  process.exit(1);
}
const exOrdId = placed.result.exchangeOrderId;
console.log(`  已挂出 exOrdId=${exOrdId}`);
const before = await localRow(exOrdId);
check('下单落库', !!before, `price=${before?.price} qty=${before?.quantity}`);

const am = await amendPerpOrder(userId, {
  exchange: EXCHANGE,
  symbol: SYMBOL,
  orderId: exOrdId,
  newPrice: amended,
});
check('改单受理', am.ok, am.ok ? '' : `${am.status} ${am.error}`);
const afterAmend = await localRow(exOrdId);
check(
  '本地行价格已回写（修复前：停在旧价，要等下轮对账）',
  Number(afterAmend?.price) === Number(amended),
  `本地=${afterAmend?.price} 期望=${amended}`,
);
check(
  '成交进度未被改单覆盖',
  afterAmend?.filledQuantity === before?.filledQuantity,
  `filled=${afterAmend?.filledQuantity}`,
);

// ══════════ Scenario 2: cancel hits order_gone → local terminal close-out
console.log('\n【场景 2】撤单撞 order_gone 之后本地行是否收口');
const c1 = await cancelPerpOrder(userId, {
  exchange: EXCHANGE,
  symbol: SYMBOL,
  orderId: exOrdId,
});
check('首次撤单成功', c1.ok, c1.ok ? '' : `${c1.status} ${c1.error}`);
check(
  '撤单成功后本地已是 canceled',
  (await localRow(exOrdId))?.status === 'canceled',
);

await reopenLocal(exOrdId);
check(
  '（构造）本地行强行改回 open',
  (await localRow(exOrdId))?.status === 'open',
);
const c2 = await cancelPerpOrder(userId, {
  exchange: EXCHANGE,
  symbol: SYMBOL,
  orderId: exOrdId,
});
check(
  '二次撤单如实回 order_gone',
  !c2.ok && c2.status === 422 && c2.error === 'order_gone',
  c2.ok ? 'ok=true' : `${c2.status} ${c2.error}`,
);
const settled = await localRow(exOrdId);
check(
  '撤单路径收口：本地行已脱离在途（修复前：永远挂 open）',
  !['pending', 'open', 'partiallyFilled'].includes(settled?.status ?? ''),
  `status=${settled?.status} filled=${settled?.filledQuantity}`,
);

// ══════════ Scenario 3: amend hits order_gone → local terminal close-out
console.log('\n【场景 3】改单撞 order_gone 之后本地行是否收口');
await reopenLocal(exOrdId);
const am2 = await amendPerpOrder(userId, {
  exchange: EXCHANGE,
  symbol: SYMBOL,
  orderId: exOrdId,
  newPrice: lowest,
});
check(
  '改一张已撤的单如实回 order_gone',
  !am2.ok && am2.status === 422 && am2.error === 'order_gone',
  am2.ok ? 'ok=true' : `${am2.status} ${am2.error}`,
);
const settled2 = await localRow(exOrdId);
check(
  '改单路径收口：本地行已脱离在途',
  !['pending', 'open', 'partiallyFilled'].includes(settled2?.status ?? ''),
  `status=${settled2?.status}`,
);
check(
  '收口没把已撤的单编成新价（改单失败不回写）',
  Number(settled2?.price) === Number(amended),
  `price=${settled2?.price}`,
);

// ══════════ Scenario 4: plan order cancel → snapshot row deleted, ledger
// untouched
console.log('\n【场景 4】计划委托撤单后的快照收口');
const plan = await placePerpPlanOrder(userId, {
  exchange: EXCHANGE,
  symbol: SYMBOL,
  side: 'buy',
  quantity: qty,
  triggerPrice: align(mark * 0.6),
  triggerSource: 'last',
  execution: 'market',
  marginMode: 'cross',
});
if (!plan.ok) {
  console.error(`  计划委托下单失败：${plan.error}（status=${plan.status}）`);
} else {
  const planOrderId = plan.result.planOrderId;
  console.log(`  已挂出 planOrderId=${planOrderId}`);
  // If reading the plan order list fails, the whole round leaves snapshots
  // untouched (buildPlanRows' fail-closed basis), so one upstream hiccup and
  // this step gets no row — retry a few rounds; don't record a flake as a
  // regression
  let snapBefore: Awaited<ReturnType<typeof db.query.perpPlanOrders.findFirst>>;
  for (let i = 0; i < 4; i++) {
    await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account.id,
    });
    snapBefore = await db.query.perpPlanOrders.findFirst({
      where: and(
        eq(perpPlanOrders.exchangeAccountId, account.id),
        eq(perpPlanOrders.planOrderId, planOrderId),
      ),
    });
    if (snapBefore) break;
    console.log(`  （同步没拿到计划委托列表，第 ${i + 1} 次重试）`);
    await Bun.sleep(2_000);
  }
  check('同步后快照表有这一行', !!snapBefore, `id=${snapBefore?.id ?? '-'}`);
  const ledgerBefore = await db.query.perpPlanOrderRequests.findFirst({
    where: eq(perpPlanOrderRequests.planOrderId, planOrderId),
  });
  check('台账有这一行', !!ledgerBefore, `status=${ledgerBefore?.status}`);

  const pc1 = await cancelPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
  });
  check('撤计划委托成功', pc1.ok, pc1.ok ? '' : `${pc1.status} ${pc1.error}`);
  const snapAfter = await db.query.perpPlanOrders.findFirst({
    where: and(
      eq(perpPlanOrders.exchangeAccountId, account.id),
      eq(perpPlanOrders.planOrderId, planOrderId),
    ),
  });
  check(
    '快照行已删（修复前：撤完刷新，条件单页签那一行原样还在）',
    !snapAfter,
    snapAfter ? `残留 id=${snapAfter.id}` : '',
  );
  const ledgerAfter = await db.query.perpPlanOrderRequests.findFirst({
    where: eq(perpPlanOrderRequests.planOrderId, planOrderId),
  });
  check(
    '幂等台账原封未动（删了同 key 重放会再挂一张单）',
    !!ledgerAfter && ledgerAfter.status === ledgerBefore?.status,
    `status=${ledgerAfter?.status}`,
  );

  // order_gone branch: manually insert the snapshot row back, then cancel
  // again
  if (snapBefore) {
    await db.insert(perpPlanOrders).values({
      userId: snapBefore.userId,
      exchangeAccountId: snapBefore.exchangeAccountId,
      exchange: snapBefore.exchange,
      symbol: snapBefore.symbol,
      planOrderId: snapBefore.planOrderId,
      clientOrderId: snapBefore.clientOrderId,
      simulated: snapBefore.simulated,
      data: snapBefore.data,
      exchangeCreatedAt: snapBefore.exchangeCreatedAt,
    });
    check('（构造）快照行插回', true);
    const pc2 = await cancelPerpPlanOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      planOrderId,
    });
    check(
      '二次撤单如实回 order_gone',
      !pc2.ok && pc2.status === 422 && pc2.error === 'order_gone',
      pc2.ok ? 'ok=true' : `${pc2.status} ${pc2.error}`,
    );
    const snapGone = await db.query.perpPlanOrders.findFirst({
      where: and(
        eq(perpPlanOrders.exchangeAccountId, account.id),
        eq(perpPlanOrders.planOrderId, planOrderId),
      ),
    });
    check('order_gone 分支同样删行', !snapGone);
  }
}

// —— Cleanup: cancel any orders that may still be resting ——
console.log('\n【收尾】清理残留在途单');
await syncPerpActivity(userId, EXCHANGE, {
  force: true,
  accountId: account.id,
});
const leftovers = await db.query.orders.findMany({
  where: and(
    eq(orders.exchangeAccountId, account.id),
    eq(orders.marketType, 'perp'),
  ),
});
const stillOpen = leftovers.filter((o) =>
  ['pending', 'open', 'partiallyFilled'].includes(o.status),
);
console.log(`  同步后本地在途单=${stillOpen.length}`);
for (const o of stillOpen) {
  if (!o.exchangeOrderId) continue;
  const r = await cancelPerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: o.symbol,
    orderId: o.exchangeOrderId,
  });
  console.log(`  撤 ${o.exchangeOrderId}: ${r.ok ? 'ok' : r.error}`);
}

console.log(`\n=== ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed ? 1 : 0);
