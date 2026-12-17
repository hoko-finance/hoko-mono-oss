/**
 * Smoke test: the server-side path behind trading on the candlestick chart
 * (#942), run on real demo trading.
 *
 * The chart only "picks the price": right-click prefill then order as usual,
 * releasing a dragged line opens the existing amend dialog, × opens the
 * existing cancel confirmation — submits all go through existing endpoints.
 * This replays the requests those chart steps would send, with the same
 * parameters, to verify two facts the chart relies on:
 *
 * 1. Place a limit buy far from market (70%) → it shows up in the open-orders
 *    list (the data source for the chart's lines);
 * 2. Amend to another price **aligned to tickSize** (what snapToStep yields
 *    when the line is released) → accepted; both the exchange read-back and
 *    the open-orders list show the new price (the chart's "amending" state
 *    finishes by reading back the new price);
 * 3. Amend to an absurd price (buy amended to 3× market, beyond both
 *    exchanges' buy price cap) → **rejected**, and the exchange read-back is
 *    still the previous price (the premise of the chart's "amend rejected →
 *    snap back to the actual price": rejected means it really didn't move).
 *    Going out of bounds downward doesn't work: OKX demo trading accepts a buy
 *    amended to 1% of market (the price band only caps buys from above,
 *    measured); if the upward one were ever accepted it would fill
 *    immediately, and the script closes the filled quantity at market on the
 *    spot;
 * 4. Cancel → accepted; gone from the open-orders list (the chart's
 *    "cancelling" state finishes when the order disappears).
 *
 * finally cancels only this one order. Same safety boundaries as the other
 * smoke tests: runs only on demo trading accounts, prints no keys.
 *
 * Usage (`--account` required, see the repo-root AGENTS.md):
 *   bun --env-file=../../.env run scripts/smoke-perp-chart-trading-942.ts --account=<uuid>
 *   bun --env-file=../../.env run scripts/smoke-perp-chart-trading-942.ts --account=<uuid> --symbol=ETH-USDT-PERP
 */
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { listActivityOpenOrders } from '../src/lib/activity';
import { decryptCredentials } from '../src/lib/crypto';
import { getPublicClient } from '../src/lib/market';
import {
  amendPerpOrder,
  cancelPerpOrder,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { requireScriptAccounts } from './lib/script-accounts';

const USAGE =
  'bun --env-file=../../.env run scripts/smoke-perp-chart-trading-942.ts --account=<uuid> [--symbol=BTC-USDT-PERP]';
const SYMBOL =
  process.argv.find((a) => a.startsWith('--symbol='))?.split('=')[1] ??
  'BTC-USDT-PERP';

const [account] = await requireScriptAccounts({
  usage: USAGE,
  exchanges: ['okx', 'bitget'],
});
if (!account) process.exit(2);
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(2);
}
const EXCHANGE = account.exchange as 'okx' | 'bitget';
const userId = account.userId;
console.log(
  `=== ${EXCHANGE} 模拟盘 account=${account.id} symbol=${SYMBOL} ===\n`,
);

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) pass++;
  else failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ref = { exchange: EXCHANGE, marketType: 'perp' as const, symbol: SYMBOL };
const pub = getPublicClient(EXCHANGE, { simulated: true });
const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const priceDp = String(meta.tickSize).split('.')[1]?.length ?? 0;
const lot = meta.lotSize || meta.minTradeSize;
const lotDp = String(lot).split('.')[1]?.length ?? 0;
/** Same basis as the frontend's line release: round to the nearest tick */
const px = (v: number) =>
  (Math.round(v / meta.tickSize) * meta.tickSize).toFixed(priceDp);
const client = getAdapter(EXCHANGE).createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  { simulated: true },
);
const scoped = { exchange: EXCHANGE, accountId: account.id, symbol: SYMBOL };

/**
 * This order's price in the open-orders list (what the frontend chart draws
 * lines from); not in the list = undefined
 */
async function listedPrice(exOrdId: string): Promise<string | undefined> {
  const r = await listActivityOpenOrders(userId, {
    marketType: 'perp',
    symbol: SYMBOL,
    limit: 100,
  });
  return r.orders.find((o) => o.orderId === exOrdId)?.price;
}

const t0 = await pub.getTicker(ref);
const mark = Number(t0.markPrice ?? t0.last);
const firstPx = px(mark * 0.7);
const steps = Math.max(1, Math.ceil(6 / Number(firstPx) / lot));
const qty = (Math.max(meta.minTradeSize, steps * lot) + Number.EPSILON).toFixed(
  lotDp,
);
let exOrdId: string | undefined;
try {
  // —— 1. Order as usual after the right-click prefill ——
  console.log(`1. 挂单 buy ${qty} @ ${firstPx}（mark ${mark}）`);
  const placed = await placePerpOrder(userId, {
    idempotencyKey: `smoke-942-${Date.now()}`,
    ...scoped,
    side: 'buy',
    type: 'limit',
    price: firstPx,
    quantity: qty,
    marginMode: 'cross',
  });
  check('下单受理', placed.ok, placed.ok ? '' : JSON.stringify(placed));
  if (!placed.ok) throw new Error('下单被拒，后续无从验证');
  exOrdId = placed.result.exchangeOrderId;
  await sleep(500);
  const l1 = await listedPrice(exOrdId);
  check(
    '当前委托列表里有它（图上画线的数据源）',
    l1 !== undefined && Number(l1) === Number(firstPx),
    `listed=${l1}`,
  );

  // —— 2. Release the dragged line → confirm in the amend dialog (price
  // already tick-aligned) ——
  const newPx = px(mark * 0.72);
  console.log(`\n2. 改单 ${firstPx} → ${newPx}`);
  const a1 = await amendPerpOrder(userId, {
    ...scoped,
    orderId: exOrdId,
    newPrice: newPx,
  });
  check('改单受理', a1.ok, a1.ok ? '' : JSON.stringify(a1));
  const ex2 = await client.getOrder(ref, { orderId: exOrdId });
  check(
    '交易所回读 = 新价（受理 ≠ 成交：以回读为准）',
    Number(ex2.price) === Number(newPx),
    `exchange=${ex2.price} status=${ex2.status}`,
  );
  await sleep(500);
  const l2 = await listedPrice(exOrdId);
  check(
    '当前委托列表 = 新价（图上「改单中」据此收尾）',
    Number(l2) === Number(newPx),
    `listed=${l2}`,
  );

  // —— 3. Amend to an absurd price → rejected, exchange side unmoved ——
  const badPx = px(mark * 3);
  console.log(`\n3. 改单 ${newPx} → ${badPx}（越出价格带，应被拒）`);
  const a2 = await amendPerpOrder(userId, {
    ...scoped,
    orderId: exOrdId,
    newPrice: badPx,
  });
  check(
    '越界改单被拒',
    !a2.ok,
    a2.ok ? '竟然受理了' : `${a2.status} ${JSON.stringify(a2.body ?? a2)}`,
  );
  const ex3 = await client.getOrder(ref, { orderId: exOrdId });
  check(
    '被拒后交易所回读仍是上一档（图上回弹的目标）',
    Number(ex3.price) === Number(newPx),
    `exchange=${ex3.price}`,
  );
  if (Number(ex3.filledQuantity) > 0) {
    // Accepted and it took the asks: close only this order's filled quantity
    const closed = await placePerpOrder(userId, {
      idempotencyKey: `smoke-942-close-${Date.now()}`,
      ...scoped,
      side: 'sell',
      type: 'market',
      quantity: ex3.filledQuantity,
      reduceOnly: true,
      marginMode: 'cross',
    });
    console.log(
      `  已按成交量平掉：${closed.ok ? 'ok' : JSON.stringify(closed)}`,
    );
  }

  // —— 4. × → cancel confirmation ——
  console.log('\n4. 撤单');
  const c1 = await cancelPerpOrder(userId, { ...scoped, orderId: exOrdId });
  check('撤单受理', c1.ok, c1.ok ? '' : JSON.stringify(c1));
  if (c1.ok) exOrdId = undefined;
  await sleep(800);
  const placedId = placed.result.exchangeOrderId;
  const ex4 = await client.getOrder(ref, { orderId: placedId });
  check('交易所回读：已撤', ex4.status === 'canceled', `status=${ex4.status}`);
  check(
    '当前委托列表里没了（图上「撤单中」据此收尾）',
    (await listedPrice(placedId)) === undefined,
  );
} catch (e) {
  failed++;
  console.error('中断：', e instanceof Error ? e.message : e);
} finally {
  if (exOrdId) {
    const c = await cancelPerpOrder(userId, { ...scoped, orderId: exOrdId });
    console.log(`\nfinally 撤单：${c.ok ? 'ok' : JSON.stringify(c)}`);
  }
}

console.log(`\n${pass} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
