/**
 * Smoke test: the whole perp "order time-in-force (TTL)" path, run on **real
 * demo trading** (Bitget by default — the OKX dev account is in spot mode
 * acctLv=1 and can't trade perps).
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-order-ttl.ts [exchange] [--account=<uuid>]
 *
 * Covers four segments:
 *   ① the order is persisted with ttl_minutes (api side, the single insert of
 *      `placePerpOrder`'s idempotency placeholder);
 *   ② engine's ttlScan cancels expired in-flight orders and closes them out
 *      as `expired`;
 *   ③ after cancelling, one "订单有效期已到" (Order validity period reached)
 *      notification is produced (zero-fill wording);
 *   ④ protection child orders issued by engine **don't** send this
 *      notification (the criterion is conditional_order_id);
 *   ⑤ advanced limit: `time_in_force` is persisted (the badge's data source),
 *      and IOC/FOK **terminal states** are written back at order time (no
 *      waiting for reconciliation).
 *
 * ## Why drive only ttlScan instead of starting the whole engine
 * Starting engine also spins up market data publishing, chasing, copy
 * trading, liquidation alerts and the conditional order poll — the dev DB has
 * active legs left by other sessions, and one poll round could really execute
 * them against live market data. Here we call `ttlScan` directly (a private
 * method, fetched by name in the script): it carries the full query and
 * account gate, exactly the part to verify, and touches not one row of anyone
 * else's data.
 *
 * ## Why move created_at back
 * Expiry is `created_at ≤ now() − ttl_minutes minutes`, and the minimum TTL is
 * 1 minute. Waiting 60 seconds just runs the same thing slower, while moving
 * the clock tests the same predicate.
 *
 * Only ever places **limit orders far from market** (buy at 60% of the
 * current price) that can't fill; everything is cancelled after the run.
 * Prints no key material.
 */

import { schema } from '@hoko/db';
import { and, eq, sql } from 'drizzle-orm';
// engine isn't a dependency of api (the two processes deploy separately), so
// take it by relative path — this script is the only place that needs to
// drive both sides
import { ConditionalExecutor } from '../../engine/src/conditional-orders/executor';
import { ConditionalOrderMonitor } from '../../engine/src/conditional-orders/monitor';
import { notifyOrderTtlExpired } from '../../engine/src/lib/notify-events';
import { PriceBus } from '../../engine/src/market-data/price-bus';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import {
  cancelPerpOrder,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';

const { exchangeAccounts, notifications, orders } = schema;

const EXCHANGE = (
  process.argv[2]?.startsWith('--') ? 'bitget' : (process.argv[2] ?? 'bitget')
) as 'bitget' | 'okx';
const SYMBOL = 'BTC-USDT-PERP';
const TTL_MINUTES = 1;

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
 * Credentials come from exchange_accounts, not .env; without naming one it
 * lands on another account row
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
const tickDp = String(meta.tickSize).split('.')[1]?.length ?? 0;
const price = (
  Math.floor((mark * 0.6) / meta.tickSize) * meta.tickSize
).toFixed(tickDp);
// Bitget has a 5 USDT minimum notional (45110): size 7 USDT at the placed
// price, leaving headroom
const lot = meta.lotSize || meta.minTradeSize;
const lotDp = String(lot).split('.')[1]?.length ?? 0;
const qty = (
  Math.max(meta.minTradeSize, Math.ceil(7 / Number(price) / lot) * lot) +
  Number.EPSILON
).toFixed(lotDp);
console.log(
  `合约 ${SYMBOL} mark=${mark} → 挂 buy ${qty} @${price}，有效期 ${TTL_MINUTES} 分钟\n`,
);

const monitor = new ConditionalOrderMonitor(
  new PriceBus(),
  new ConditionalExecutor(),
);
/**
 * ttlScan sits on the monitor's private TTL sweeper (#1482): its built-in
 * query and account gate are exactly what's being verified; bypassing it
 * leaves only a no-op
 */
const ttlScan = (): Promise<void> =>
  (
    monitor as unknown as { ttlSweeper: { ttlScan(): Promise<void> } }
  ).ttlSweeper.ttlScan();

const ttlNotification = (orderId: string) =>
  db.query.notifications.findFirst({
    where: and(
      eq(notifications.userId, userId),
      eq(notifications.dedupeKey, `ttl:${orderId}`),
    ),
  });

// ══════════ Scenario 1: persisted + cancelled on expiry + closed out +
// notification ══════════
console.log('【场景 1】带有效期下单 → 到期撤单 → 收口 expired → 通知');
const placed = await placePerpOrder(userId, {
  exchange: EXCHANGE,
  symbol: SYMBOL,
  side: 'buy',
  type: 'limit',
  price,
  quantity: qty,
  marginMode: 'cross',
  ttlMinutes: TTL_MINUTES,
});
if (!placed.ok) {
  console.error(`  下单失败：${placed.error}（status=${placed.status}）`);
  process.exit(1);
}
const orderId = placed.result.orderId;
const exOrdId = placed.result.exchangeOrderId;
console.log(`  已挂出 order=${orderId} exOrdId=${exOrdId}`);

check(
  '回执带上有效期（面板据它写「N 分钟未成交自动撤销」）',
  placed.result.ttlMinutes === TTL_MINUTES,
  `ttlMinutes=${placed.result.ttlMinutes}`,
);
const row = await db.query.orders.findFirst({ where: eq(orders.id, orderId) });
check(
  '落库带上 ttl_minutes（engine 的扫描读的就是这一列）',
  row?.ttlMinutes === TTL_MINUTES,
  `ttl_minutes=${row?.ttlMinutes}`,
);

// Before expiry a scan round must **do nothing**: the most typical result of a
// wrong predicate (e.g. missing the ttl interval part) is cancelling an order
// right after it's placed
await ttlScan();
const notYet = await db.query.orders.findFirst({
  where: eq(orders.id, orderId),
});
check(
  '未到期的单不会被扫描撤掉',
  notYet?.status !== 'expired',
  `status=${notYet?.status}`,
);

// Move the clock: expiry is created_at ≤ now() − ttl; waiting 60s tests the
// same predicate
await db
  .update(orders)
  .set({ createdAt: sql`now() - interval '2 minutes'` })
  .where(eq(orders.id, orderId));

await ttlScan();
const swept = await db.query.orders.findFirst({
  where: eq(orders.id, orderId),
});
check(
  '到期后收口成 expired',
  swept?.status === 'expired',
  `status=${swept?.status}`,
);
check(
  '成交量如实保留（部分成交时撤的只是剩余那部分）',
  Number(swept?.filledQuantity ?? 0) === 0,
  `filled=${swept?.filledQuantity}`,
);

// Really gone on the exchange: checking only local status only verifies the
// row we wrote ourselves
const remote = await db.query.orders.findFirst({
  where: eq(orders.id, orderId),
});
let goneOnExchange = false;
try {
  const again = await cancelPerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    orderId: remote?.exchangeOrderId ?? exOrdId,
  });
  // A second cancel is bound to hit "this order no longer exists" — only if
  // it can still be cancelled did the first one not really cancel
  goneOnExchange = !again.ok;
} catch {
  goneOnExchange = true;
}
check('交易所侧该单已不存在（重复撤单被拒）', goneOnExchange);

const notified = await ttlNotification(orderId);
check(
  '产出一条到期通知（去重键 ttl:<orderId>）',
  !!notified,
  notified ? `title=${notified.title}` : '',
);
check(
  '通知分类走 expiry',
  notified?.category === 'expiry',
  `category=${notified?.category}`,
);
check(
  '零成交的措辞是「未成交」而不是「已成交 0」',
  Boolean(notified?.body?.includes('未成交')),
  notified?.body?.split('\n')[0] ?? '',
);
check(
  '归组到这一笔订单自己那条线',
  notified?.threadKey === `order:${orderId}`,
  `threadKey=${notified?.threadKey}`,
);

// Scan another round: terminal rows must not be reprocessed, let alone
// re-notified
await ttlScan();
const dupes = await db
  .select({ n: sql<number>`count(*)::int` })
  .from(notifications)
  .where(
    and(
      eq(notifications.userId, userId),
      eq(notifications.dedupeKey, `ttl:${orderId}`),
    ),
  );
check('重复扫描不重复通知', dupes[0]?.n === 1, `n=${dupes[0]?.n}`);

// ══════════ Scenario 2: engine-issued protection child orders don't send this
// notification ══════════
console.log('\n【场景 2】engine 代发的保护子单到期不打扰用户');
const legOrder = await placePerpOrder(userId, {
  exchange: EXCHANGE,
  symbol: SYMBOL,
  side: 'buy',
  type: 'limit',
  price,
  quantity: qty,
  marginMode: 'cross',
  ttlMinutes: TTL_MINUTES,
});
if (!legOrder.ok) {
  console.error(`  下单失败：${legOrder.error}`);
  process.exit(1);
}
const legId = legOrder.result.orderId;
/**
 * Disguised as "a close order issued by some tp/sl leg": in reality such rows
 * are inserted by engine itself; they carry conditional_order_id while
 * **origin stays the default 'user'** (none of engine's inserts write
 * origin) — which is exactly why the filter criterion can only be
 * conditional_order_id. A nonexistent conditional order id is used here: the
 * column is a logical foreign key with no FK constraint.
 */
await db
  .update(orders)
  .set({
    conditionalOrderId: crypto.randomUUID(),
    createdAt: sql`now() - interval '2 minutes'`,
  })
  .where(eq(orders.id, legId));

await ttlScan();
const legSwept = await db.query.orders.findFirst({
  where: eq(orders.id, legId),
});
check(
  '代发子单同样被撤掉并收口（内部有效期照旧生效）',
  legSwept?.status === 'expired',
  `status=${legSwept?.status}`,
);
check(
  '但**不**产出用户通知',
  !(await ttlNotification(legId)),
  'conditional_order_id 非空即视为内部腿',
);

// ══════════ Scenario 3: partial-fill wording ══════════
/**
 * **This section is not a real partial fill**: an order far from market can't
 * produce a partial fill, and placing one near market to fake it would really
 * open a position with no guarantee of how much fills. So this drives the
 * event source directly, verifying the **wording branch** — the branch on
 * this path easiest to get wrong and costliest when wrong: telling a user who
 * already holds half a position "该委托未成交" (This order was not filled)
 * makes them think they're flat right now.
 *
 * The other half of the real partial-fill path is covered by scenario 1:
 * after cancelling, `cancelLocalOrder` reads back the filled qty before
 * writing the terminal state, and the notification reads that read-back
 * result (see notifyTtlExpired).
 */
console.log('\n【场景 3】部分成交的措辞（直接驱动事件源，非真实部分成交）');
const fakeOrderId = crypto.randomUUID();
await notifyOrderTtlExpired({
  userId,
  orderId: fakeOrderId,
  symbol: SYMBOL,
  marketType: 'perp',
  ttlMinutes: TTL_MINUTES,
  filledBase: '0.0001',
  quantity: '0.0003',
  exchangeAccountId: account.id,
  account: {
    exchange: EXCHANGE,
    apiKeyMasked: account.apiKeyMasked,
    simulated: true,
  },
});
const partial = await ttlNotification(fakeOrderId);
check('产出通知', !!partial);
check(
  '说清已成交多少、撤掉多少，绝不说成「未成交」',
  Boolean(
    partial?.body?.includes('已成交 0.0001') &&
      partial?.body?.includes('剩余 0.0002') &&
      !partial?.body?.includes('该委托未成交'),
  ),
  partial?.body?.split('\n')[0] ?? '',
);
// This row left in the dev DB is synthetic data; clear it after the run so it
// isn't taken for a real event
await db
  .delete(notifications)
  .where(
    and(
      eq(notifications.userId, userId),
      eq(notifications.dedupeKey, `ttl:${fakeOrderId}`),
    ),
  );

// ══════════ Scenario 4: advanced limit persisted + IOC/FOK terminal state
// written back on the spot ══════════
/**
 * The two are verified together because they share one origin: "will this
 * order rest on the book":
 *
 * - `time_in_force` persisted — the panel's Post Only / IOC / FOK badges read
 *   it. Previously the perp order path didn't write this column at all (only
 *   `raw.timeInForce`), so the three advanced limit types looked identical to
 *   a plain limit in open orders.
 * - IOC/FOK terminal state written back **on the spot** — the terminal-state
 *   read-back used to run only for `type === 'market'`, while IOC/FOK is
 *   `limit + timeInForce`. Measured (OKX demo trading): an IOC order far from
 *   market was already `canceled / accFillSz=0` on the exchange, yet the local
 *   row stayed `open` until the next reconciliation round (about 20–30s)
 *   corrected it — the very reason a user picks IOC is to know immediately
 *   whether it filled.
 */
console.log('\n【场景 4】高级限价落库 + IOC/FOK 终态当场回写');
const postOnly = await placePerpOrder(userId, {
  exchange: EXCHANGE,
  symbol: SYMBOL,
  side: 'buy',
  type: 'limit',
  price,
  quantity: qty,
  marginMode: 'cross',
  timeInForce: 'postOnly',
});
if (!postOnly.ok) {
  console.error(`  postOnly 下单失败：${postOnly.error}`);
  process.exit(1);
}
const poRow = await db.query.orders.findFirst({
  where: eq(orders.id, postOnly.result.orderId),
});
check(
  'Post Only 落库进 time_in_force（徽标的数据源）',
  poRow?.timeInForce === 'postOnly',
  `time_in_force=${poRow?.timeInForce}`,
);
check(
  'Post Only 是会驻留的单，不做终态回查、仍在途',
  poRow?.status === 'open' || poRow?.status === 'pending',
  `status=${poRow?.status}`,
);
await cancelPerpOrder(userId, {
  exchange: EXCHANGE,
  symbol: SYMBOL,
  orderId: postOnly.result.exchangeOrderId,
}).catch(() => {});

for (const tif of ['ioc', 'fok'] as const) {
  const r = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    type: 'limit',
    // 60% of the current price, can't reach the opposing side → certain to
    // fill zero and then be cancelled by the exchange
    price,
    quantity: qty,
    marginMode: 'cross',
    timeInForce: tif,
  });
  if (!r.ok) {
    check(`${tif} 下单`, false, r.error);
    continue;
  }
  const row = await db.query.orders.findFirst({
    where: eq(orders.id, r.result.orderId),
  });
  check(
    `${tif} 落库进 time_in_force`,
    row?.timeInForce === tif,
    `time_in_force=${row?.timeInForce}`,
  );
  // The terminal state is settled **at order time**, leaving no "挂单中"
  // (Resting) for the user to see
  check(
    `${tif} 零成交后当场收口成终态（不等对账）`,
    row?.status === 'canceled' ||
      row?.status === 'expired' ||
      row?.status === 'rejected',
    `status=${row?.status}`,
  );
  check(
    `${tif} 回执与落库同口径`,
    r.result.status === row?.status,
    `回执=${r.result.status} 落库=${row?.status}`,
  );
}

console.log(`\n=== ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed > 0 ? 1 : 0);
