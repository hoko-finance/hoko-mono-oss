/**
 * Probe: Issue #578 — after a perp order hits a duplicate clOrdId and is
 * recovered via read-back, the platform-carrier TP/SL legs were never created,
 * yet the ack lists the legs.
 *
 * Runs on **real demo trading** (OKX / Bitget), via the product path
 * `placePerpOrder`:
 *
 *   A (control) normal order with a fresh idempotency key: platform-carrier
 *     template → main order accepted → legs should be persisted.
 *   B (collision) first use the adapter to place **directly** on the exchange
 *     an order with the same params and clOrdId = derivedClientOrderId
 *     (user, K) (simulating "first attempt accepted, api unaware" — the first
 *     send of a network-layer replay / double click), then call placePerpOrder
 *     with the same K: no local row → insert placeholder → POST hits duplicate
 *     clOrdId → reconcileDuplicateOrder recovers via read-back →
 *     replayPerpOrder ack. Check how many legs the ack lists, what
 *     `registered` is, and how many conditional_orders rows actually exist.
 *
 * Both groups only place **limit buys at 60% of the current price**, which
 * can't fill, and are canceled when done; platform legs stay pending because
 * the main order has zero fill, so the engine won't activate them. Cleanup
 * finalizes every leg this script created and cancels the resting orders.
 *
 * Before the fix (main): B returns ok:true + lists N legs (registered
 * omitted), 0 conditional_orders rows.
 * After the fix: B persists the same number of legs as A, or each leg is
 * registered:false (the gap is visible).
 *
 * Usage: cd apps/api && bun --env-file=../../.env run scripts/probe-578-dup-clordid-platform-legs.ts \
 *         <okx|bitget> --account=<exchange_accounts.id> [--symbol=BTC-USDT-PERP]
 */
import { schema } from '@hoko/db';
import { derivedClientOrderId } from '@hoko/exchange-adapters';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import {
  type AccountRow,
  privateClientFor,
} from '../../engine/src/lib/clients';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { perpInstrumentMeta, placePerpOrder } from '../src/lib/perp-order';
import { perpRuleListColumns } from './lib/rule-list-template';

const { conditionalOrders, exchangeAccounts, orders, tpslTemplates } = schema;

const EXCHANGE = (process.argv.slice(2).find((a) => !a.startsWith('--')) ??
  'bitget') as 'bitget' | 'okx';
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
const SYMBOL =
  process.argv.find((a) => a.startsWith('--symbol='))?.slice(9) ??
  'BTC-USDT-PERP';

if (!ACCOUNT_ID) {
  console.error(
    '必须 --account=<uuid> 指认账户行（见 smoke-account-must-be-named）',
  );
  process.exit(1);
}

let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (!ok) failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}

const account = (await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.id, ACCOUNT_ID),
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.status, 'active'),
  ),
})) as AccountRow | undefined;
if (!account) {
  console.error(`账户 ${ACCOUNT_ID} 不是 active 的 ${EXCHANGE} 行`);
  process.exit(1);
}
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(1);
}
const userId = account.userId;
console.log(
  `=== #578 ${EXCHANGE} 模拟盘 account=${account.id} ${SYMBOL} ===\n`,
);

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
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
const px = Math.floor((mark * 0.6) / meta.tickSize) * meta.tickSize;
const pxStr = px.toFixed(Math.max(0, -Math.floor(Math.log10(meta.tickSize))));
const qty = (() => {
  const raw = Math.max(8 / px, meta.minTradeSize);
  return String(
    Number((Math.ceil(raw / meta.lotSize) * meta.lotSize).toFixed(8)),
  );
})();
console.log(`标记价=${mark} 挂单价=${pxStr} 数量=${qty}\n`);

// Platform-carrier template: two staged TP levels + one SL level (same shape
// as smoke-perp-staged-trailing)
const TPL_NAME = 'probe-578 分批止盈（平台载体）';
const tpl =
  (await db.query.tpslTemplates.findFirst({
    where: and(
      eq(tpslTemplates.userId, userId),
      eq(tpslTemplates.scope, 'perp'),
      eq(tpslTemplates.name, TPL_NAME),
      // A row from before #1491 phase ④ (single legs) is refused at
      // placement: create a rule-list one beside it
      isNotNull(tpslTemplates.rules),
    ),
  })) ??
  (
    await db
      .insert(tpslTemplates)
      .values({
        userId,
        name: TPL_NAME,
        scope: 'perp',
        mode: 'all',
        // The rule list (#1491 phase ④), the same strategy
        ...perpRuleListColumns({
          takeProfit: {
            triggerType: 'market_trigger',
            execution: 'staged',
            stages: [
              { value: '5', ratio: '40' },
              { value: '10', ratio: '60' },
            ],
          },
          stopLoss: {
            triggerType: 'market_trigger',
            execution: 'market',
            value: '5',
          },
        }),
      })
      .returning()
  )[0];
if (!tpl) throw new Error('模板创建失败');

const req = {
  exchange: EXCHANGE,
  symbol: SYMBOL,
  side: 'buy' as const,
  type: 'limit' as const,
  price: pxStr,
  quantity: qty,
  marginMode: 'cross' as const,
  templateId: tpl.id,
};

const createdOrders = new Set<string>();
const createdLegs = new Set<string>();
/**
 * clOrdIds placed directly on the exchange by this script (there may be no
 * local order id)
 */
const directClOrdIds = new Set<string>();

async function legsOf(orderId: string) {
  const rows = await db.query.conditionalOrders.findMany({
    where: eq(conditionalOrders.groupId, orderId),
  });
  for (const r of rows) createdLegs.add(r.id);
  return rows;
}

type Attached = { leg?: string; registered?: boolean }[] | undefined;

async function main(): Promise<void> {
  // —— A: control ——
  console.log('--- A 对照组：新键正常下单 ---');
  const a = await placePerpOrder(userId, req, {
    idempotencyKey: crypto.randomUUID(),
  });
  if (!a.ok) {
    check('A 受理', false, JSON.stringify(a));
    return;
  }
  createdOrders.add(a.result.orderId);
  const aLegs = await legsOf(a.result.orderId);
  const aAttached = a.result.tpsl?.attached as Attached;
  check('A 受理', true, `order=${a.result.orderId}`);
  check(
    'A 平台腿落库',
    aLegs.length > 0,
    `conditional_orders=${aLegs.length} 回执腿=${aAttached?.length ?? 0} registered=${aAttached?.map((l) => l.registered).join(',')}`,
  );

  // —— B: collision ——
  console.log('\n--- B 撞键组：交易所上已有同 clOrdId 的单 ---');
  const key = crypto.randomUUID();
  const clOrdId = derivedClientOrderId(userId, key);
  const client = privateClientFor(account as AccountRow);
  let directExchangeId: string | undefined;
  try {
    const direct = await client.placeOrder({
      ref: { exchange: EXCHANGE, marketType: 'perp', symbol: SYMBOL },
      side: 'buy',
      type: 'limit',
      price: pxStr,
      priceRounding: 'down',
      quantity: qty,
      marginMode: 'cross',
      clientOrderId: clOrdId,
    });
    directClOrdIds.add(clOrdId);
    directExchangeId = direct.orderId;
    console.log(
      `  首发（绕过 api）受理 exchangeOrderId=${direct.orderId} clOrdId=${clOrdId}`,
    );
  } finally {
    await client.close().catch(() => {});
  }

  const b = await placePerpOrder(userId, req, { idempotencyKey: key });
  const bRow = await db.query.orders.findFirst({
    where: eq(orders.clientOrderId, clOrdId),
  });
  if (bRow) createdOrders.add(bRow.id);
  console.log(
    `  回执 ok=${b.ok} ${b.ok ? '' : JSON.stringify(b)}\n  本地行 status=${bRow?.status} rejectReason=${bRow?.rejectReason} exchangeOrderId=${bRow?.exchangeOrderId}`,
  );
  check(
    'B 撞键走的是「回查认回」分支（本地行认到首发的单号）',
    Boolean(bRow?.exchangeOrderId) &&
      bRow?.exchangeOrderId === directExchangeId,
    `${bRow?.exchangeOrderId} vs ${directExchangeId}`,
  );
  if (!b.ok || !bRow) return;
  const bLegs = await legsOf(bRow.id);
  const bAttached = b.result.tpsl?.attached as Attached;
  console.log(
    `  回执列出腿=${bAttached?.length ?? 0} registered=[${bAttached?.map((l) => String(l.registered)).join(',')}] conditional_orders=${bLegs.length}`,
  );
  const listed = bAttached?.length ?? 0;
  const flaggedMissing =
    listed > 0 && bAttached?.every((l) => l.registered === false) === true;
  check(
    'B 回执列出的腿要么真的落库、要么逐腿标 registered:false（不许「列着腿、实际没有」）',
    listed === 0 || bLegs.length === aLegs.length || flaggedMissing,
    `回执腿=${listed} 落库=${bLegs.length} 对照组=${aLegs.length}`,
  );
  check(
    'B 平台腿与对照组同样落库',
    bLegs.length === aLegs.length,
    `${bLegs.length} vs ${aLegs.length}`,
  );
}

async function cleanup(): Promise<void> {
  console.log('\n--- 收尾 ---');
  const client = privateClientFor(account as AccountRow);
  const ref = {
    exchange: EXCHANGE,
    marketType: 'perp' as const,
    symbol: SYMBOL,
  };
  try {
    const rows = createdOrders.size
      ? await db.query.orders.findMany({
          where: inArray(orders.id, [...createdOrders]),
        })
      : [];
    const handled = new Set<string>();
    for (const r of rows) {
      const id = r.exchangeOrderId
        ? { orderId: r.exchangeOrderId }
        : { clientOrderId: r.clientOrderId ?? undefined };
      await client
        .cancelOrder(ref, id)
        .then(() => console.log(`  撤单 ${r.id} ok`))
        .catch((e) =>
          console.log(`  撤单 ${r.id}: ${e instanceof Error ? e.message : e}`),
        );
      if (r.clientOrderId) handled.add(r.clientOrderId);
    }
    for (const c of directClOrdIds) {
      if (handled.has(c)) continue;
      await client
        .cancelOrder(ref, { clientOrderId: c })
        .then(() => console.log(`  撤单 clOrdId=${c} ok`))
        .catch((e) =>
          console.log(
            `  撤单 clOrdId=${c}: ${e instanceof Error ? e.message : e}`,
          ),
        );
    }
  } finally {
    await client.close().catch(() => {});
  }
  if (createdOrders.size) {
    await db
      .update(orders)
      .set({ status: 'canceled' })
      .where(
        and(
          inArray(orders.id, [...createdOrders]),
          inArray(orders.status, ['pending', 'open', 'partiallyFilled']),
        ),
      );
  }
  // Finalize every leg this script created; never leave rows that would
  // activate on their own once the engine starts
  if (createdLegs.size) {
    await db
      .update(conditionalOrders)
      .set({ status: 'canceled', error: 'probe_cleanup' })
      .where(
        and(
          inArray(conditionalOrders.id, [...createdLegs]),
          inArray(conditionalOrders.status, ['pending', 'active', 'triggered']),
        ),
      );
  }
  console.log(
    `  终态化腿 ${createdLegs.size} 条、订单 ${createdOrders.size} 行`,
  );
}

try {
  await main();
} catch (e) {
  failed++;
  console.error('探针异常', e);
} finally {
  await cleanup();
}
console.log(`\n${failed ? `❌ ${failed} 项不成立` : '✅ 全部成立'}`);
process.exit(failed ? 1 : 0);
