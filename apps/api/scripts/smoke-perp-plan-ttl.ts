/**
 * Smoke test: TTL of perp plan orders (lib/perp-plan-ttl.ts) on real **demo
 * trading**.
 *
 * Usage: bun apps/api/scripts/smoke-perp-plan-ttl.ts --account=<uuid> [--symbol=ETH-USDT-PERP]
 *
 * ① untriggered: a stop far from the market, past its TTL → canceled on the
 *   exchange, off the snapshot, one "订单有效期已到" notification;
 * ② triggered stop limit: a stop one step from the market whose limit rests
 *   out of reach → once it triggers, the limit order the exchange placed is
 *   found and canceled. On Bitget that child has no link to the plan, so this
 *   is the case only a real exchange can answer.
 *
 * Expiry is moved up by shifting the ledger row's `created_at` rather than
 * waited for (same trick as smoke-perp-order-ttl.ts). The scan covers every
 * expired row in the DB, so point DATABASE_URL at a throwaway DB holding only
 * the demo account. The limits can't fill; the script opens no position.
 */
import { schema } from '@hoko/db';
import { getAdapter } from '@hoko/exchange-adapters';
import { and, eq, sql } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { optionAdapterConfig } from '../src/lib/option-order';
import { isPerpTradeExchange, perpInstrumentMeta } from '../src/lib/perp-order';
import {
  cancelPerpPlanOrder,
  perpRef,
  placePerpPlanOrder,
} from '../src/lib/perp-plan';
import { scanExpiredPlans } from '../src/lib/perp-plan-ttl';
import { requireScriptAccounts } from './lib/script-accounts';

const { notifications, perpPlanOrderRequests, perpPlanOrders } = schema;
const TRIGGER_WAIT_MS = 45_000;

const [account] = await requireScriptAccounts({
  usage: 'bun apps/api/scripts/smoke-perp-plan-ttl.ts --account=<uuid>',
  exchanges: ['okx', 'bitget'],
});
if (!account?.simulated || !isPerpTradeExchange(account.exchange)) {
  console.error('只在模拟盘账户上跑');
  process.exit(2);
}
const exchange = account.exchange;
const symbol =
  process.argv.find((a) => a.startsWith('--symbol='))?.slice(9) ??
  'ETH-USDT-PERP';
const ref = perpRef(exchange, symbol);
const client = getAdapter(exchange).createPrivateClient(
  decryptCredentials(account),
  optionAdapterConfig(exchange),
);

let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (!ok) failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const meta = await perpInstrumentMeta(exchange, symbol, true);
const dp = (n: number) => String(n).split('.')[1]?.length ?? 0;
const px = (v: number) =>
  (Math.round(v / meta.tickSize) * meta.tickSize).toFixed(dp(meta.tickSize));
const last = async () =>
  Number(
    (await getPublicClient(exchange, { simulated: true }).getTicker(ref)).last,
  );
const lot = meta.lotSize || meta.minTradeSize;
const p0 = await last();
// Bitget's minimum notional is 5 USDT: leave headroom
const quantity = Math.max(
  meta.minTradeSize,
  Math.ceil(8 / p0 / lot) * lot,
).toFixed(dp(lot));
console.log(`=== ${exchange} ${symbol} last=${p0} qty=${quantity} ===`);

const placed: string[] = [];
async function place(args: {
  side: 'buy' | 'sell';
  trigger: number;
  limit?: number;
}): Promise<string> {
  const r = await placePerpPlanOrder(account?.userId ?? '', {
    exchange,
    accountId: account?.id,
    symbol,
    side: args.side,
    quantity,
    triggerPrice: px(args.trigger),
    triggerSource: 'last',
    marginMode: 'cross',
    ttlMinutes: 1,
    ...(args.limit
      ? { execution: 'limit' as const, price: px(args.limit) }
      : { execution: 'market' as const }),
  });
  if (!r.ok) throw new Error(`place failed: ${r.error}`);
  placed.push(r.result.planOrderId);
  return r.result.planOrderId;
}
const ledgerOf = (planOrderId: string) =>
  db.query.perpPlanOrderRequests.findFirst({
    where: and(
      eq(perpPlanOrderRequests.exchangeAccountId, account.id),
      eq(perpPlanOrderRequests.planOrderId, planOrderId),
    ),
  });
const expire = (planOrderId: string) =>
  db
    .update(perpPlanOrderRequests)
    .set({ createdAt: sql`created_at - interval '2 minutes'` })
    .where(eq(perpPlanOrderRequests.planOrderId, planOrderId));
const notified = async (ledgerId: string) =>
  (
    await db.query.notifications.findMany({
      where: eq(notifications.dedupeKey, `ttl:plan:${ledgerId}`),
    })
  ).length;
const restingPlans = async () =>
  (await client.getOpenConditionalOrders('perp')).map(
    (o) => o.conditionalOrderId,
  );

const before = new Set(
  (await client.getOpenOrders('perp')).map((o) => o.orderId),
);
/** Limit orders that appeared during this run */
const children = async () =>
  (await client.getOpenOrders('perp')).filter(
    (o) => !before.has(o.orderId) && o.ref.symbol === symbol,
  );

try {
  console.log('① 未触发');
  const far = await place({ side: 'buy', trigger: p0 * 1.1 });
  const row = await db.query.perpPlanOrders.findFirst({
    where: eq(perpPlanOrders.planOrderId, far),
  });
  check('快照带有效期', row?.data.ttlMinutes === 1 && !!row.data.expiresTs);
  await scanExpiredPlans();
  check('没到期不撤', (await restingPlans()).includes(far));
  await expire(far);
  await scanExpiredPlans();
  await sleep(1_000);
  check('到期已撤（交易所）', !(await restingPlans()).includes(far));
  check(
    '快照行已删',
    !(await db.query.perpPlanOrders.findFirst({
      where: eq(perpPlanOrders.planOrderId, far),
    })),
  );
  const l1 = await ledgerOf(far);
  check('已标记处理完', !!l1?.ttlSettledAt);
  check('发出一条通知', (await notified(l1?.id ?? '')) === 1);

  console.log('② 突破限价触发后没成交');
  const p = await last();
  // One stop each side, one tick away: whichever way it moves, one triggers.
  // The limits sit 1.5% out of reach (inside Bitget's 2% price band)
  const t = meta.tickSize;
  const pair = [
    await place({ side: 'buy', trigger: p + t, limit: p * 0.985 }),
    await place({ side: 'sell', trigger: p - t, limit: p * 1.015 }),
  ];
  const until = Date.now() + TRIGGER_WAIT_MS;
  while (Date.now() < until && (await children()).length === 0)
    await sleep(1_500);
  const resting = await children();
  check('触发出限价子单', resting.length > 0, `${resting.length} 笔`);
  for (const o of resting) {
    console.log(
      `     child side=${o.side} px=${o.price} qty=${o.quantity} kind=${o.kind ?? '-'} reduceOnly=${o.reduceOnly} clOrdId=${o.clientOrderId ? 'yes' : 'no'}`,
    );
  }
  for (const id of pair) await expire(id);
  await scanExpiredPlans();
  await sleep(1_500);
  check('子单已撤', (await children()).length === 0);
  const live = await restingPlans();
  check('另一侧未触发的也已撤', !pair.some((id) => live.includes(id)));
  for (const id of pair) {
    const l = await ledgerOf(id);
    check(
      `处理完且通知一条 ${id}`,
      !!l?.ttlSettledAt && (await notified(l.id)) === 1,
    );
  }
} catch (e) {
  failed++;
  console.error(e instanceof Error ? e.message : e);
} finally {
  // Only what this run placed
  const live = await restingPlans().catch(() => placed);
  for (const id of placed.filter((x) => live.includes(x))) {
    console.log(`收尾撤计划委托 ${id}`);
    await cancelPerpPlanOrder(account.userId, {
      exchange,
      accountId: account.id,
      symbol,
      planOrderId: id,
    });
  }
  for (const o of await children().catch(() => [])) {
    console.log(`收尾撤子单 ${o.orderId}`);
    await client.cancelOrder(ref, { orderId: o.orderId }).catch(console.warn);
  }
  await client.close().catch(() => {});
}
console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
