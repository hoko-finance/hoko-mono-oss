/**
 * Smoke test: end-to-end re-verification of the 2026-09-09 round of Deribit
 * fixes (**Deribit Test demo trading**).
 *
 * Covers these changes, each through the real adapter, no stubs:
 *  1. `getOptionSettlements` now uses `private/get_transaction_log` — the old
 *     implementation pulled `get_settlement_history_by_currency` with
 *     `type=delivery`, which always returned 0 rows for option expiries (the
 *     real category is `exercise`), and `profit_loss` was a platform-wide
 *     aggregate. This script asserts: **expiry records are returned**, and pnl
 *     matches the log's change.
 *  2. `getInstruments` now includes `tickSizeSteps` (previously only the base
 *     tick was mapped).
 *  3. `amendOrder` no longer reads back price when only quantity changes
 *     (price is optional in `private/edit`).
 *  4. Fields and greeks of `getPriceLimit` / `getOptionChain`.
 *
 * Safety preconditions (abort if any fails, never place an order):
 *  - credentials `simulated: true`, and the client baseUrl must be
 *    `test.deribit.com`;
 *  - buy side only, quantity `min_trade_amount` (max loss when buying an
 *    option is the premium);
 *  - order price is the **lower edge of the price band**, asserted strictly
 *    below the best bid, so it rests without filling;
 *  - `finally` unconditionally cancels by label and prints the leftover open
 *    order count.
 *
 * Credentials come from environment variables (no DATABASE_URL needed):
 *   DERIBIT_API_KEY / DERIBIT_API_SECRET
 * Usage: bun run apps/api/scripts/smoke-deribit-settlement.ts
 */
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';

const TEST_HOST = 'https://test.deribit.com';
// Expires 2026-09-25, strike 80000, call
const SYMBOL = 'BTC-25SEP26-80000-C';

const apiKey = process.env.DERIBIT_API_KEY;
const apiSecret = process.env.DERIBIT_API_SECRET;
if (!apiKey || !apiSecret) {
  throw new Error('need DERIBIT_API_KEY + DERIBIT_API_SECRET');
}

const credentials: ExchangeCredentials = {
  exchange: 'deribit',
  apiKey,
  apiSecret,
  simulated: true,
};

const adapter = getAdapter('deribit');
// as any: the smoke test reads the private baseUrl field for a safety
// assertion (same approach as smoke-deribit-fills.ts)
const client = adapter.createPrivateClient(credentials) as any;
if (client.baseUrl !== TEST_HOST) {
  throw new Error(`✗ baseUrl=${client.baseUrl} 不是 Test 环境，中止`);
}
const pub = adapter.createPublicClient({
  endpoints: { rest: TEST_HOST },
});
console.log(`✓ 前置断言通过：simulated=true baseUrl=${client.baseUrl}`);

const ref = {
  exchange: 'deribit' as const,
  marketType: 'option' as const,
  symbol: SYMBOL,
};
const label = `smokestl${Date.now().toString(36)}`;
let failures = 0;
const check = (ok: boolean, msg: string) => {
  console.log(`  ${ok ? '✓' : '✗'} ${msg}`);
  if (!ok) failures++;
};

try {
  // ---------- 1) Settlement log: the main target of this fix ----------
  console.log('\n=== 1) getOptionSettlements（改走 transaction_log）===');
  const settlements = await client.getOptionSettlements({ since: 0 });
  console.log(`  返回 ${settlements.length} 条`);
  for (const s of settlements) {
    console.log(
      `    ${s.symbol} pnl=${s.pnl} ${s.pnlCurrency} qty=${s.quantity ?? '—'} ` +
        `side=${s.side ?? '—'} price=${s.settlementPrice ?? '—'} id=${s.exchangeRecordId}`,
    );
  }
  check(
    settlements.length > 0,
    `拿到期权到期记录（旧实现在这个账户上恒为 0 条 —— 那正是本次修的 bug）`,
  );
  for (const s of settlements) {
    // pnl must be the exchange's raw booked value: matches the raw log's
    // change row by row
    const raw = s.raw as { change?: number; type?: string; amount?: number };
    check(
      String(raw?.change) === String(Number(s.pnl)),
      `${s.symbol}: pnl(${s.pnl}) === 流水 change(${raw?.change})`,
    );
    check(
      raw?.type === 'expiry' || raw?.type === 'delivery',
      `${s.symbol}: 类目 ${raw?.type} 属于交割类`,
    );
    check(
      s.pnlCurrency === 'BTC' || s.pnlCurrency === 'USDC',
      `${s.symbol}: 计价币 ${s.pnlCurrency}`,
    );
  }

  // ---------- 2) instruments: tickSizeSteps ----------
  console.log('\n=== 2) getInstruments 的 tickSizeSteps ===');
  const instruments = await pub.getInstruments('option');
  const meta = instruments.find((m) => m.ref.symbol === SYMBOL);
  if (!meta) throw new Error(`✗ ${SYMBOL} 不在 instruments 里`);
  console.log(
    `  ${SYMBOL} tickSize=${meta.tickSize} steps=${JSON.stringify(meta.tickSizeSteps)} ` +
      `minTradeSize=${meta.minTradeSize} 乘数=${meta.contractMultiplier}`,
  );
  check(
    (meta.tickSizeSteps?.length ?? 0) > 0,
    'tickSizeSteps 已带出（此前被丢弃）',
  );
  check(
    meta.tickSizeSteps?.[0]?.abovePrice === '0.005' &&
      meta.tickSizeSteps?.[0]?.tickSize === '0.0005',
    '分档值与 public/get_instrument 原文一致（>0.005 时 tick 0.0005）',
  );
  const withSteps = instruments.filter((m) => m.tickSizeSteps?.length).length;
  check(
    withSteps === instruments.length,
    `全部 ${instruments.length} 个合约都带分档（实测应为全量）`,
  );

  // ---------- 3) Price band ----------
  console.log('\n=== 3) getPriceLimit ===');
  const limit = await pub.getPriceLimit(ref);
  console.log(`  maxBuy=${limit.maxBuy} minSell=${limit.minSell}`);
  check(!!limit.maxBuy && !!limit.minSell, '限价带两侧都拿到了');

  // ---------- 4) Option chain greeks ----------
  console.log('\n=== 4) getOptionChain 的 greeks / markIv ===');
  const chain = await pub.getOptionChain('BTC', meta.option?.expiryTs ?? 0);
  const quote = chain.quotes.find((q) => q.ref.symbol === SYMBOL);
  console.log(
    `  ${SYMBOL} markIv=${quote?.markIv} delta=${quote?.greeks?.delta} ` +
      `gamma=${quote?.greeks?.gamma} bid=${quote?.bid?.price} ask=${quote?.ask?.price}`,
  );
  check(!!quote, '该到期日的链里能找到这个合约');
  check(Number(quote?.markIv) > 0, 'markIv 非 0（说明没走进兜底分支）');
  check(!!quote?.greeks, 'greeks 已算出（IV 有效时必须有）');

  // ------ 5) amendOrder: quantity-only amend doesn't read back price ------
  console.log('\n=== 5) 下单 → 只改数量 → 只改价 → 撤单 ===');
  const book = await pub.getOrderBook(ref, 5);
  const bestBid = Number(book.bids[0]?.[0] ?? 0);
  // Lower edge of the price band: the lowest legal order price
  const floor = Number(limit.minSell);
  if (!(floor > 0) || !(bestBid > 0) || !(floor < bestBid)) {
    throw new Error(
      `✗ 安全前置不成立：下沿 ${floor} 必须 >0 且严格低于买一 ${bestBid}，中止`,
    );
  }
  const qty = meta.minTradeSize;
  console.log(
    `  挂单价 ${floor}（买一 ${bestBid}，挂不上）数量 ${qty} label=${label}`,
  );
  const placed = await client.placeOrder({
    ref,
    side: 'buy',
    type: 'limit',
    quantity: qty,
    price: String(floor),
    timeInForce: 'gtc',
    clientOrderId: label,
  });
  console.log(
    `  已挂：orderId=${placed.orderId} status=${placed.status} price=${placed.price} qty=${placed.quantity}`,
  );
  check(placed.status === 'open', '订单处于挂单状态（没有意外成交）');
  check(placed.price === String(floor), '委托价原样落地（未被服务端改价）');

  // Quantity only: the new implementation no longer reads back the order to
  // fill in price, so the price should stay unchanged
  const newQty = String(Number(qty) * 2);
  await client.amendOrder({
    ref,
    orderId: placed.orderId,
    newQuantity: newQty,
  });
  const afterQty = await client.getOrder(ref, { orderId: placed.orderId });
  console.log(
    `  只改数量后：qty=${afterQty.quantity} price=${afterQty.price}（应与 ${floor} 相同）`,
  );
  check(afterQty.quantity === newQty, `数量已改为 ${newQty}`);
  check(
    afterQty.price === String(floor),
    '价格保持原值 —— private/edit 不传 price 即保留（这正是省掉那发回读的依据）',
  );

  // Price only (still needs a read-back to fill in amount; a different branch).
  // The price increment must use **the band that applies at this price**, not
  // the base tickSize — this script's first version added 0.0001, but 0.0076
  // sits above `above_price 0.005` where the applicable tick is 0.0005, so
  // roundToDeribitTick snapped it back to 0.0075, the price didn't move, and
  // the assertion failed.
  // That is exactly why the tickSizeSteps field exists, and why it was added
  // to InstrumentMeta this time.
  const stepAt = (price: number): number =>
    (meta.tickSizeSteps ?? []).reduce(
      (tick, s) =>
        price >= Number(s.abovePrice) && Number(s.tickSize) > tick
          ? Number(s.tickSize)
          : tick,
      Number(meta.tickSize),
    );
  const newPrice = String(Number(floor) + stepAt(Number(floor)));
  await client.amendOrder({ ref, orderId: placed.orderId, newPrice });
  const afterPrice = await client.getOrder(ref, { orderId: placed.orderId });
  console.log(
    `  只改价后：price=${afterPrice.price} qty=${afterPrice.quantity}（数量应仍为 ${newQty}）`,
  );
  check(afterPrice.price === newPrice, `价格已改为 ${newPrice}`);
  check(afterPrice.quantity === newQty, '数量保持上一步的值（回读补齐正确）');
} finally {
  // ---------- Cleanup: unconditionally cancel everything ----------
  console.log('\n=== 收尾 ===');
  try {
    await client.cancelOrder(ref, { clientOrderId: label });
    console.log('  已按 label 撤单');
  } catch (e) {
    console.log(`  撤单：${e instanceof Error ? e.message : e}`);
  }
  const open = await client.getOpenOrders('option');
  const mine = open.filter(
    (o: { clientOrderId?: string }) => o.clientOrderId === label,
  );
  console.log(
    `  本脚本残留挂单：${mine.length} 单${mine.length ? ' ⚠️ 需人工确认' : '（干净）'}`,
  );
  if (mine.length) failures++;
  await client.close();
}

console.log(
  failures === 0 ? '\n✅ 全部通过' : `\n❌ ${failures} 项未通过（见上面的 ✗）`,
);
if (failures > 0) process.exit(1);
