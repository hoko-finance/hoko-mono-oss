/**
 * Smoke test: Deribit fill mapping (when there are no fills in the last 30
 * minutes, it **really places and fills an order on the Test environment**).
 *
 * Why it must really fill: the field mapping in `mapDeribitTrade` previously
 * had only the docs as evidence — the Test account had zero fills in 90 days,
 * so the endpoint contract (auth / params / empty response) could be verified
 * but the field names couldn't. A smoke test on an empty response is idling,
 * not verification.
 *
 * **Look for existing fills first; place an order only if none**: what's being
 * checked is the mapping, not the order path; leave the account alone if
 * possible. If the window already has fills, the whole place/cleanup section
 * is skipped.
 *
 * Safety prerequisites (abort on any failure, never place an order):
 *  - account `simulated === true`;
 *  - client baseUrl must be `test.deribit.com`;
 *  - size is the contract's minimum unit, buy side (max loss when buying an
 *    option is the premium).
 * Fallback in `finally`: cancel any unfilled leftover order, close any
 * position opened, and print positions before and after the run.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-deribit-fills.ts --account=<deribit demo row id>
 */
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { decryptCredentials } from '../src/lib/crypto';
import { getPublicClient } from '../src/lib/market';
import { requireScriptAccounts } from './lib/script-accounts';

const TEST_HOST = 'https://test.deribit.com';
const SYMBOL = 'BTC-04SEP26-78000-C';

function cid(tag: string): string {
  return `smoke${tag}${Date.now().toString(36)}`;
}

// Explicitly named (#679): previously took "the first active Deribit row",
// so which row it hit depended on row order
const [row] = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/smoke-deribit-fills.ts --account=<deribit 模拟盘行 id>',
  exchanges: ['deribit'],
});
if (!row) throw new Error('未指认账户');
if (row.simulated !== true)
  throw new Error(`✗ 账户不是模拟盘（simulated=${row.simulated}），中止`);

const adapter = getAdapter('deribit');
const client = adapter.createPrivateClient(
  decryptCredentials<ExchangeCredentials>(row),
) as any;
if (client.baseUrl !== TEST_HOST) {
  throw new Error(`✗ baseUrl=${client.baseUrl} 不是 Test 环境，中止`);
}
console.log(`✓ 前置断言通过：simulated=true baseUrl=${client.baseUrl}`);

const ref = {
  exchange: 'deribit' as const,
  marketType: 'option' as const,
  symbol: SYMBOL,
};
// Same as smoke-option-tick-bands: `{ simulated: true }` is **not** an
// AdapterConfig field, so passing it is the same as passing nothing — Deribit's
// demo is a different host (test.deribit.com), so public reads would land on
// **live** while orders run on Test, and the two sides don't even share
// contracts or order books. Use the product path
// (getPublicClient → publicEnvConfig).
const pub = getPublicClient('deribit', { simulated: true });

const posBefore = await client.getPositions('option');
const mine = (list: any[]) => list.filter((p) => p.ref.symbol === SYMBOL);
console.log(`跑前仓位（${SYMBOL}）:`, JSON.stringify(mine(posBefore)) || '[]');

let openOrderId: string | undefined;
let boughtQty = 0;
const t0 = Date.now();
const WINDOW_MS = 30 * 60_000;

/**
 * Upstream raw trades are paired by `trade_id`, **not by instrument name**:
 * upstream `instrument_name` is `BTC-4SEP26-…` (date not zero-padded), our
 * unified symbol is `BTC-04SEP26-…` — zero-padding is exactly what
 * `deribitDateToUnified` does. Using the instrument name as the pairing key
 * would never match, and would look like "upstream didn't return this trade".
 */
function compare(mapped: any[], rawTrades: any[]): number {
  let bad = 0;
  for (const rt of rawTrades) {
    const ft = mapped.find((f) => f.fillId === rt.trade_id);
    if (!ft) {
      console.log(`  ✗ trade_id=${rt.trade_id} 没被 getFills 拉回来`);
      bad++;
      continue;
    }
    const checks: [string, unknown, unknown][] = [
      ['orderId ← order_id', ft.orderId, rt.order_id],
      ['side ← direction', ft.side, rt.direction],
      ['price ← price', Number(ft.price), Number(rt.price)],
      ['quantity ← amount', Number(ft.quantity), Number(rt.amount)],
      ['fee ← fee（支出为正，不取反）', Number(ft.fee), Number(rt.fee)],
      ['feeCurrency ← fee_currency', ft.feeCurrency, rt.fee_currency],
      [
        'liquidity ← liquidity',
        ft.liquidity,
        rt.liquidity === 'M' ? 'maker' : 'taker',
      ],
      ['ts ← timestamp', ft.ts, rt.timestamp],
      [
        'clientOrderId ← label',
        ft.clientOrderId ?? '(缺省)',
        rt.label || '(空)',
      ],
      [
        'symbol 日期段补零',
        ft.ref.symbol,
        rt.instrument_name.replace(/-(\d)([A-Z])/, '-0$1$2'),
      ],
    ];
    console.log(`  trade_id=${rt.trade_id} (${rt.instrument_name}):`);
    for (const [label, got, want] of checks) {
      const ok = String(got) === String(want);
      if (!ok) bad++;
      console.log(
        `    ${ok ? '✓' : '✗'} ${label}: ${JSON.stringify(got)} ${ok ? '==' : '!='} ${JSON.stringify(want)}`,
      );
    }
  }
  return bad;
}

async function rawTradesSince(since: number): Promise<any[]> {
  const raw = await client.tradeCall(
    'private/get_user_trades_by_currency_and_time',
    {
      currency: 'BTC',
      kind: 'option',
      start_timestamp: String(since),
      end_timestamp: String(Date.now()),
      count: '50',
      sorting: 'desc',
    },
  );
  return raw?.trades ?? [];
}

// Window already has fills → verify directly, place nothing
{
  const existing = await rawTradesSince(t0 - WINDOW_MS);
  if (existing.length > 0) {
    console.log(
      `\n近 30 分钟已有 ${existing.length} 笔成交，复用它们核对（不下单）`,
    );
    const fills = await client.getFills({
      since: t0 - WINDOW_MS,
      type: 'option',
    });
    console.log(`getFills 返回 ${fills.length} 条`);
    for (const f of fills) console.log('  mapped:', JSON.stringify(f));
    console.log('\n=== 逐字段核对上游原文 ===');
    const bad = compare(fills, existing);
    console.log(
      bad === 0 ? '\n✓ 映射逐字段对上上游原文' : `\n✗ ${bad} 处对不上`,
    );
    process.exit(bad === 0 ? 0 : 1);
  }
  console.log('\n近 30 分钟没有成交 → 下一笔最小单来制造成交');
}

try {
  const book = await pub.getOrderBook(ref, 5);
  const ask = book.asks?.[0];
  if (!ask) throw new Error('无卖盘，换合约再试');
  const [askPx, askQty] = ask as unknown as [string, string];
  console.log(`盘口卖一 ${askPx} x${askQty}`);

  // Take best ask: limit price at best ask, fills immediately. Size is the
  // minimum unit, 0.1
  const qty = '0.1';
  if (Number(askQty) < Number(qty)) throw new Error('卖一量不足最小单位');

  const order = await client.placeOrder({
    ref,
    side: 'buy',
    type: 'limit',
    quantity: qty,
    price: askPx,
    clientOrderId: cid('b'),
    // Platform-derived counter price, intended to "be fillable"; keep nearest
    // (see the priceRounding comment)
  });
  openOrderId = order.orderId;
  console.log(
    `已下买单 id=${order.orderId} status=${order.status} filled=${order.filledQuantity} avg=${order.avgFillPrice ?? '-'}`,
  );

  for (let i = 0; i < 10 && Number(boughtQty) === 0; i++) {
    const st = await client.getOrder(ref, { orderId: order.orderId });
    if (st.status === 'filled' || Number(st.filledQuantity) > 0) {
      boughtQty = Number(st.filledQuantity);
      console.log(`✓ 已成交 ${st.filledQuantity} @ ${st.avgFillPrice}`);
      if (st.status === 'filled') openOrderId = undefined;
      break;
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  if (boughtQty === 0)
    throw new Error('未在 7s 内成交，放弃（finally 会撤单）');

  // ---------- Core: field-by-field mapping check ----------
  console.log('\n=== getFills 映射核对 ===');
  const fills = await client.getFills({ since: t0 - 60_000, type: 'option' });
  console.log(`getFills 返回 ${fills.length} 条`);
  for (const f of fills) console.log('  mapped:', JSON.stringify(f));
  const rawOurs = await rawTradesSince(t0 - 60_000);
  console.log(`\n上游原文 ${rawOurs.length} 条:`);
  for (const r of rawOurs) console.log('  raw:', JSON.stringify(r));
  const bad = compare(fills, rawOurs);
  console.log(bad === 0 ? '\n✓ 映射逐字段对上上游原文' : `\n✗ ${bad} 处对不上`);
} finally {
  console.log('\n=== 清理 ===');
  if (openOrderId) {
    await client.cancelOrder(ref, { orderId: openOrderId }).then(
      () => console.log(`  已撤残单 ${openOrderId}`),
      (e: Error) => console.log(`  撤单失败（可能已成交）: ${e.message}`),
    );
  }
  const pos = mine(await client.getPositions('option'));
  const held = Number(pos[0]?.quantity ?? 0);
  if (held > 0) {
    const book = await pub.getOrderBook(ref, 5);
    const bid = (book.bids?.[0] as unknown as [string, string]) ?? undefined;
    if (bid) {
      await client
        .placeOrder({
          ref,
          side: 'sell',
          type: 'limit',
          quantity: String(held),
          price: bid[0],
          clientOrderId: cid('s'),
        })
        .then(
          (o: any) =>
            console.log(
              `  已平仓卖单 ${o.orderId} status=${o.status} filled=${o.filledQuantity}`,
            ),
          (e: Error) =>
            console.log(
              `  ✗ 平仓失败: ${e.message}（请手工处理 ${SYMBOL} ${held}）`,
            ),
        );
    }
  }
  await new Promise((r) => setTimeout(r, 1200));
  console.log(
    '  跑后仓位:',
    JSON.stringify(mine(await client.getPositions('option'))) || '[]',
  );
}
process.exit(0);
