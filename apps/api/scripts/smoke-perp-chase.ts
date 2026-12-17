/**
 * Smoke test: the whole perp "chase" path (api `chasePerpOrder` /
 * `stopChasePerpOrder` + engine `OrderChaser(PERP_BOOK_CHASE)`), run on real
 * demo trading.
 *
 * 1. Place a limit buy far from market (60%) → won't fill;
 * 2. Chase → ack amended=true, price equal to the current best bid; exchange
 *    read-back at the same price; local row has `raw.chase` and `price`
 *    synced; that row in the open-orders list has `chasing=true`;
 * 3. Chase again → ok (amended=false when already at the top of book; no
 *    amend sent);
 * 4. Run engine's perp chaser for `--engine-seconds` (default 40s), recording
 *    the best bid every 2s. If the bid ever rose above the starting chase
 *    price, the exchange-side price must follow (≥ starting chase price, ≤
 *    current bid, and matching the local row);
 * 5. Stop chasing → flag gone; chase again → manual price amend
 *    (amendPerpOrder newPrice) → flag gone (a manual price change by the user
 *    = chase ends); stopping an order that isn't being chased → also accepted
 *    as ok;
 * 6. Fake orderId → order_not_local;
 * 7. finally cancels (**only this one order**); if it filled meanwhile, close
 *    the filled quantity at market.
 *
 * Chasing puts the order at the best bid — on an active demo market it **may
 * fill**, so the quantity is the minimum and it's cancelled at the end. Same
 * safety boundaries as the other smoke tests: runs only on simulated=true
 * accounts, prints no keys.
 *
 * `--account` is **required** (repo convention, see the file header of
 * smoke-perp-order-tpsl.ts).
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/smoke-perp-chase.ts --exchange=bitget --account=<uuid>
 *   bun --env-file=../../.env run scripts/smoke-perp-chase.ts --exchange=okx --account=<uuid>
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { readPerpChase } from '@hoko/schemas';
import { and, eq, sql } from 'drizzle-orm';
import { PriceBus } from '../../engine/src/market-data/price-bus';
import { OrderChaser } from '../../engine/src/order-chasing/chaser';
import { PERP_BOOK_CHASE } from '../../engine/src/order-chasing/policies';
import { listActivityOpenOrders } from '../src/lib/activity';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import {
  amendPerpOrder,
  cancelPerpOrder,
  chasePerpOrder,
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
  stopChasePerpOrder,
} from '../src/lib/perp-order';

const EXCHANGE = (process.argv
  .find((a) => a.startsWith('--exchange='))
  ?.split('=')[1] ?? 'bitget') as 'okx' | 'bitget';
const SYMBOL =
  process.argv.find((a) => a.startsWith('--symbol='))?.split('=')[1] ??
  'BTC-USDT-PERP';
const ENGINE_SECONDS = Number(
  process.argv.find((a) => a.startsWith('--engine-seconds='))?.split('=')[1] ??
    '40',
);
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
if (!ACCOUNT_ID) {
  console.error(
    '必须指认账户行：--account=<exchange_accounts.id>（见文件头的说明）',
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
    eq(schema.exchangeAccounts.exchange, EXCHANGE),
    eq(schema.exchangeAccounts.status, 'active'),
    eq(schema.exchangeAccounts.simulated, true),
    eq(schema.exchangeAccounts.id, ACCOUNT_ID),
  ),
});
if (!account) {
  console.error(`没有绑定的 ${EXCHANGE} 模拟盘账户`);
  process.exit(1);
}
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(1);
}
const userId = account.userId;
console.log(
  `=== ${EXCHANGE} 模拟盘 account=${account.id} symbol=${SYMBOL} ===\n`,
);

const ref = { exchange: EXCHANGE, marketType: 'perp' as const, symbol: SYMBOL };
const pub = getPublicClient(EXCHANGE, { simulated: true });
const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const priceDp = String(meta.tickSize).split('.')[1]?.length ?? 0;
const lot = meta.lotSize || meta.minTradeSize;
const lotDp = String(lot).split('.')[1]?.length ?? 0;
const px = (v: number) =>
  (Math.round(v / meta.tickSize) * meta.tickSize).toFixed(priceDp);
const qtyFor = (notionalUsd: number, price: number) => {
  const steps = Math.max(1, Math.ceil(notionalUsd / price / lot));
  return (Math.max(meta.minTradeSize, steps * lot) + Number.EPSILON).toFixed(
    lotDp,
  );
};
const client = getAdapter(EXCHANGE).createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  { simulated: true },
);
const readLocal = async (exOrdId: string) =>
  db.query.orders.findFirst({
    where: and(
      eq(schema.orders.userId, userId),
      eq(schema.orders.exchange, EXCHANGE),
      eq(schema.orders.marketType, 'perp'),
      eq(schema.orders.exchangeOrderId, exOrdId),
    ),
  });
const req = (orderId: string) => ({
  exchange: EXCHANGE,
  symbol: SYMBOL,
  orderId,
});

const t0 = await pub.getTicker(ref);
const mark = Number(t0.markPrice ?? t0.last);
const orderPx = Number(px(mark * 0.6));
// Minimum orderable quantity: chasing puts it at the best bid; if it fills it's
// just a speck of dust, closed in finally. The minimum notional is computed at
// the **order price** (Bitget's 5 USDT threshold checks order price × qty);
// after chasing to the bid the notional only grows
const qty = qtyFor(6, orderPx);
let exOrdId: string | undefined;
let filledBase = 0;
const bus = new PriceBus();
const chaser = new OrderChaser(bus, PERP_BOOK_CHASE);
try {
  console.log(`挂单 buy ${qty} @ ${orderPx}（mark ${mark}，买一 ${t0.bid}）`);
  const placed = await placePerpOrder(userId, {
    idempotencyKey: `smoke-chase-${Date.now()}`,
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    type: 'limit',
    price: String(orderPx),
    quantity: qty,
    marginMode: 'cross',
  });
  if (!placed.ok) throw new Error(`下单失败 ${JSON.stringify(placed)}`);
  exOrdId = placed.result.exchangeOrderId;
  console.log(`  exOrdId=${exOrdId}\n`);

  // —— 2. Chase: align to the best bid immediately ——
  const bidBefore = Number((await pub.getTicker(ref)).bid);
  const r1 = await chasePerpOrder(userId, req(exOrdId));
  check('追单受理', r1.ok, r1.ok ? '' : JSON.stringify(r1));
  if (!r1.ok) throw new Error('追单被拒，后续无从验证');
  const bidAfter = Number((await pub.getTicker(ref)).bid);
  check(
    '回执 amended=true、price 落在前后两次读到的买一之间（盘口这一秒会动）',
    r1.amended &&
      Number(r1.price) >= Math.min(bidBefore, bidAfter) - meta.tickSize &&
      Number(r1.price) <= Math.max(bidBefore, bidAfter) + meta.tickSize,
    `price=${r1.price} bid=${bidBefore}→${bidAfter}`,
  );
  const ex1 = await client.getOrder(ref, { orderId: exOrdId });
  check(
    '交易所回读：委托价 = 回执 price',
    Number(ex1.price) === Number(r1.price),
    `exchange=${ex1.price} status=${ex1.status}`,
  );
  const l1 = await readLocal(exOrdId);
  const flag1 = readPerpChase(l1?.raw);
  check(
    '本地行：raw.chase 在（fromPrice=起追前的价）、price 已同步',
    !!flag1 &&
      flag1.fromPrice === String(orderPx) &&
      Number(l1?.price) === Number(r1.price),
    JSON.stringify({ flag: flag1, price: l1?.price }),
  );
  const list1 = await listActivityOpenOrders(userId, { marketType: 'perp' });
  const row1 = list1.orders.find((o) => o.orderId === exOrdId);
  check('当前委托列表：该行 chasing=true', row1?.chasing === true);

  // —— 3. Chase again: no amend when already at the top of book ——
  const r2 = await chasePerpOrder(userId, req(exOrdId));
  check(
    '重复追单 ok（价未动则 amended=false）',
    r2.ok,
    r2.ok ? `amended=${r2.amended} price=${r2.price}` : JSON.stringify(r2),
  );
  const chaseStart = r2.ok ? Number(r2.price) : Number(r1.price);

  // —— 4. engine follows ——
  // The demo best bid may not budge for minutes (Bitget measured: not one tick
  // in 40s), so waiting on the market alone can't verify following. First
  // manufacture "bid already 2% above the order price": manually amend to
  // bid×0.98 (this removes the flag, which is exactly the product semantics),
  // then write the flag straight back — once engine starts, its first hop
  // should chase it back to the bid, and 2% is within the 5% cap. Only the
  // observation window after that waits on the natural market.
  const bidPre = Number((await pub.getTicker(ref)).bid);
  const lowered = px(bidPre * 0.98);
  const a0 = await amendPerpOrder(userId, {
    ...req(exOrdId),
    newPrice: lowered,
  });
  if (!a0.ok) throw new Error(`预置手改价失败 ${JSON.stringify(a0)}`);
  await db
    .update(schema.orders)
    .set({
      raw: sql`coalesce(${schema.orders.raw}, '{}'::jsonb) || ${JSON.stringify({
        chase: { mode: 'book', startedAt: Date.now(), fromPrice: lowered },
      })}::jsonb`,
    })
    .where(eq(schema.orders.exchangeOrderId, exOrdId));
  console.log(
    `\n预置：挂价压到 ${lowered}（买一 ${bidPre}），起 engine 追价器，观察 ${ENGINE_SECONDS}s…`,
  );
  await chaser.start();
  let caughtUp: string | undefined;
  for (let i = 0; i < 10 && !caughtUp; i++) {
    await sleep(2_000);
    const ex = await client.getOrder(ref, { orderId: exOrdId });
    if (Number(ex.price) > Number(lowered)) caughtUp = ex.price;
  }
  const bidCaught = Number((await pub.getTicker(ref)).bid);
  check(
    'engine 第一跳：交易所侧价从压低价追回买一（20s 内）',
    !!caughtUp && Math.abs(Number(caughtUp) - bidCaught) <= meta.tickSize * 2,
    `lowered=${lowered} exchange=${caughtUp ?? '未动'} bid=${bidCaught}`,
  );
  let maxBid = 0;
  const localPrices = new Set<string>();
  for (let i = 0; i < ENGINE_SECONDS / 2; i++) {
    await sleep(2_000);
    const t = await pub.getTicker(ref).catch(() => undefined);
    if (t) maxBid = Math.max(maxBid, Number(t.bid));
    const l = await readLocal(exOrdId);
    if (l?.price) localPrices.add(l.price);
    if (
      l &&
      l.status !== 'open' &&
      l.status !== 'partiallyFilled' &&
      l.status !== 'pending'
    ) {
      console.log(`  本地行已终态 status=${l.status}，提前结束观察`);
      break;
    }
  }
  await chaser.stop();
  bus.close();
  const exAfter = await client.getOrder(ref, { orderId: exOrdId });
  const lAfter = await readLocal(exOrdId);
  const bidNow = Number((await pub.getTicker(ref)).bid);
  console.log(
    `  观察结束：起追价 ${chaseStart}，期间买一最高 ${maxBid}，此刻买一 ${bidNow}，` +
      `交易所侧价 ${exAfter.price} status=${exAfter.status}，本地价序列 ${[...localPrices].join(' → ')}`,
  );
  filledBase = Number(exAfter.filledQuantity ?? 0);
  const resting =
    exAfter.status === 'open' || exAfter.status === 'partiallyFilled';
  if (resting) {
    check(
      '交易所侧价与本地行一致',
      Number(exAfter.price) === Number(lAfter?.price),
      `exchange=${exAfter.price} local=${lAfter?.price}`,
    );
    check(
      '在途买单永远不高于此刻买一（没越过盘口）',
      Number(exAfter.price) <= bidNow + meta.tickSize / 2,
      `exchange=${exAfter.price} bid=${bidNow}`,
    );
    if (maxBid > chaseStart + meta.tickSize / 2) {
      check(
        '买一曾高过起追价 → engine 跟上去了（交易所侧价 > 起追价）',
        Number(exAfter.price) > chaseStart,
        `exchange=${exAfter.price} start=${chaseStart} maxBid=${maxBid}`,
      );
    } else {
      console.log(
        '  （买一全程没高过起追价，本轮无从验证跟随；可加长 --engine-seconds）',
      );
    }
  } else {
    console.log(
      `  （观察期间单已 ${exAfter.status}，成交 ${filledBase}，跳过跟随断言）`,
    );
  }

  // —— 5. Stop / manual price amend ——
  const s1 = await stopChasePerpOrder(userId, req(exOrdId));
  check('停止追单 ok', s1.ok, s1.ok ? '' : JSON.stringify(s1));
  check(
    '停止后 raw.chase 没了',
    !readPerpChase((await readLocal(exOrdId))?.raw),
  );
  const s2 = await stopChasePerpOrder(userId, req(exOrdId));
  check('对没在追的单再停一次也按 ok 收', s2.ok);
  if (resting) {
    const r3 = await chasePerpOrder(userId, req(exOrdId));
    check('重新追单 ok', r3.ok, r3.ok ? '' : JSON.stringify(r3));
    const lowPx = px(Number((await pub.getTicker(ref)).bid) * 0.7);
    const a1 = await amendPerpOrder(userId, {
      ...req(exOrdId),
      newPrice: lowPx,
    });
    check('手改价 ok', a1.ok, a1.ok ? '' : JSON.stringify(a1));
    check(
      '手改价 = 追单结束：raw.chase 没了、price 是手改的价',
      !readPerpChase((await readLocal(exOrdId))?.raw) &&
        Number((await readLocal(exOrdId))?.price) === Number(lowPx),
    );
  }

  // —— 6. Rejection reasons ——
  const bad = await chasePerpOrder(userId, req('0000000000'));
  check(
    '假 orderId → order_not_local',
    !bad.ok && bad.error === 'order_not_local',
    JSON.stringify(bad),
  );
} finally {
  await chaser.stop().catch(() => {});
  bus.close();
  if (exOrdId) {
    const c = await cancelPerpOrder(userId, req(exOrdId));
    console.log(`\n撤单 ${exOrdId}: ${c.ok ? 'ok' : JSON.stringify(c)}`);
    const fin = await client
      .getOrder(ref, { orderId: exOrdId })
      .catch(() => undefined);
    const filled = Number(fin?.filledQuantity ?? filledBase);
    if (filled > 0) {
      const closed = await closePerpPosition(userId, {
        exchange: EXCHANGE,
        symbol: SYMBOL,
        positionSide: 'long',
        marginMode: 'cross',
        execution: 'market',
        quantity: String(filled),
      });
      console.log(
        `成交了 ${filled}，市价平掉: ${closed.ok ? 'ok' : JSON.stringify(closed)}`,
      );
    }
  }
  await client.close().catch(() => {});
}
console.log(`\n=== ${pass} pass / ${failed} fail ===`);
process.exit(failed ? 1 : 0);
