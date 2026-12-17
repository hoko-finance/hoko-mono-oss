/**
 * Probe: the **actual default** of Deribit `post_only` (really sends orders on
 * the Test environment, but designed so they can't fill).
 *
 * ## What to settle
 * The official spec for `private/buy` says `post_only` has
 * `"schema": {"default": true}`, and so does `private/edit`
 * (`post_only_edit`). But `buildDeribitOrderParams` only passes `true`
 * explicitly when `timeInForce === 'postOnly'` and otherwise **doesn't pass it
 * at all** — if the documented default holds on the matching side, a GTC limit
 * order meant to take liquidity would be silently repriced to rest outside the
 * spread, and the chase-order path would be hit first.
 *
 * **Documented is not the same as measured**, so settle it with a probe before
 * changing code.
 *
 * ## Why no real fill is needed
 * The `private/buy` response includes `order.post_only` (the spec's `order`
 * schema has this field), echoing the order params as-is. So placing a limit
 * buy **far from the book that can't possibly fill** and reading back this
 * field is enough — no fill needed, so positions are untouched.
 *
 * ## Safety prerequisites (abort on any failure, never send an order)
 *  - baseUrl must be `test.deribit.com`;
 *  - size is the contract's `min_trade_amount`;
 *  - **buy** side only (max loss when buying an option is the premium), price
 *    at the contract's **lowest legal price**, asserted to be strictly below
 *    best ask — abort as soon as it could take liquidity.
 * Fallback cancel in `finally`, printing resting orders and positions before
 * and after the run.
 *
 * ## Credentials
 * From environment variables (`DERIBIT_API_KEY` / `DERIBIT_API_SECRET`, i.e.
 * Deribit's client_id / client_secret). Note that `public/auth`'s
 * `client_credentials` needs **both** values; configuring only API_KEY isn't
 * enough.
 *
 * Usage: bun run apps/api/scripts/probe-deribit-post-only.ts
 */
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import {
  type DeribitInstMeta,
  deribitTickFor,
} from '../../../packages/exchange-adapters/src/adapters/deribit/map';

const TEST_HOST = 'https://test.deribit.com';

const apiKey = process.env.DERIBIT_API_KEY ?? process.env.DERIBIT_CLIENT_ID;
const apiSecret =
  process.env.DERIBIT_API_SECRET ?? process.env.DERIBIT_CLIENT_SECRET;
if (!apiKey || !apiSecret) {
  throw new Error(
    'need DERIBIT_API_KEY + DERIBIT_API_SECRET (Deribit 的 client_id / client_secret)。\n' +
      'client_credentials 鉴权需要两个值，只配 API_KEY 换不到 access_token。',
  );
}

const adapter = getAdapter('deribit');
const client = adapter.createPrivateClient({
  exchange: 'deribit',
  apiKey,
  apiSecret,
  simulated: true,
} as ExchangeCredentials) as any;

if (client.baseUrl !== TEST_HOST) {
  throw new Error(`✗ baseUrl=${client.baseUrl} 不是 Test 环境，中止`);
}
console.log(`✓ 前置断言：baseUrl=${client.baseUrl}`);

/** Public queries go through the same client's call (no token needed) */
const pubCall = <T>(
  method: string,
  params: Record<string, string>,
): Promise<T> => client.call(method, params);

// ---------- Pick a contract: an active BTC coin-margined option, expiry as far out as possible (avoid near-expiry swings) ----------

type Instrument = {
  instrument_name: string;
  base_currency: string;
  settlement_currency?: string;
  is_active: boolean;
  expiration_timestamp: number;
  tick_size: number;
  tick_size_steps?: { above_price: number; tick_size: number }[];
  min_trade_amount: number;
};

const instruments = await pubCall<Instrument[]>('public/get_instruments', {
  currency: 'any',
  kind: 'option',
  expired: 'false',
});
const candidates = instruments
  .filter(
    (i) =>
      i.is_active &&
      i.base_currency === 'BTC' &&
      i.settlement_currency === 'BTC' && // coin-margined; premium in BTC
      i.expiration_timestamp > Date.now() + 7 * 86_400_000,
  )
  .sort((a, b) => a.expiration_timestamp - b.expiration_timestamp);
const inst = candidates[0];
if (!inst) throw new Error('Test 环境没有满足条件的 BTC 币本位期权');
console.log(
  `✓ 选中合约 ${inst.instrument_name}（tick=${inst.tick_size} min=${inst.min_trade_amount}）`,
);

// ---------- Pick a price that can never fill ----------

type Ticker = {
  best_bid_price: number | null;
  best_ask_price: number | null;
  mark_price: number;
  min_price: number;
  max_price: number;
};
const t = await pubCall<Ticker>('public/ticker', {
  instrument_name: inst.instrument_name,
});
/**
 * **The price step isn't the single `tick_size` number**: BTC options have
 * `tick_size_steps`, with larger steps at higher price levels (measured: the
 * 0.15 band steps 0.0005, not the base 0.0001). Aligning to the base tick gets
 * `-32602 must conform to tick size` from the exchange. Reuse production's
 * `deribitTickFor`.
 */
const meta: DeribitInstMeta = {
  tickSize: inst.tick_size,
  tickSizeSteps: inst.tick_size_steps ?? [],
  minTradeAmount: inst.min_trade_amount,
};
/** Align up to the step applicable at that price; recompute once on crossing a band */
function alignUp(price: number): number {
  const step = (p: number, tk: number) =>
    Math.ceil(Number((p / tk).toFixed(9))) * tk;
  const tick1 = deribitTickFor(meta, price);
  const first = step(price, tick1);
  const tick2 = deribitTickFor(meta, first);
  return tick2 === tick1 ? first : step(first, tick2);
}
// The lowest price this contract allows right now, aligned up to the step
// **applicable at that price level**
const restingPrice = alignUp(
  Math.max(t.min_price ?? inst.tick_size, inst.tick_size),
);
const tick = deribitTickFor(meta, restingPrice);
const priceStr = restingPrice.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
console.log(
  `  盘口 bid=${t.best_bid_price} ask=${t.best_ask_price} mark=${t.mark_price} ` +
    `band=[${t.min_price}, ${t.max_price}]`,
);
console.log(
  `  tick_size_steps=${JSON.stringify(inst.tick_size_steps ?? [])}` +
    ` → 该价位适用步进=${tick}（基础 tick=${inst.tick_size}）`,
);
console.log(`  探针挂单价=${priceStr}（该合约最低合法价，按适用步进向上对齐）`);

// Don't send if it could possibly take best ask — this probe's entire premise
// is "no fill"
if (t.best_ask_price != null && restingPrice >= t.best_ask_price) {
  throw new Error(
    `✗ 挂单价 ${restingPrice} >= 卖一 ${t.best_ask_price}，可能立即成交，中止`,
  );
}
console.log('✓ 挂单价严格低于卖一，不会成交');

// ---------- Probe ----------

const amount = String(inst.min_trade_amount);
const placed: string[] = [];
const results: [string, string][] = [];

async function buy(
  tag: string,
  extra: Record<string, string>,
): Promise<any | undefined> {
  const params = {
    instrument_name: inst!.instrument_name,
    amount,
    type: 'limit',
    price: priceStr,
    time_in_force: 'good_til_cancelled',
    label: `probe${tag}${Date.now().toString(36)}`,
    ...extra,
  };
  console.log(`\n[${tag}] private/buy ${JSON.stringify(params)}`);
  try {
    const { order } = await client.tradeCall<{ order: any }>(
      'private/buy',
      params,
      { placement: true },
    );
    placed.push(order.order_id);
    console.log(
      `  ← order_id=${order.order_id} post_only=${JSON.stringify(order.post_only)} ` +
        `price=${order.price} state=${order.order_state} tif=${order.time_in_force}`,
    );
    return order;
  } catch (err) {
    console.log(`  ← 被拒：${err instanceof Error ? err.message : err}`);
    return undefined;
  }
}

try {
  // A: don't pass post_only at all — this is buildDeribitOrderParams' current
  // behavior
  const a = await buy('A 不传 post_only（＝线上现状）', {});
  results.push([
    'A 不传 post_only → 回读值',
    a ? JSON.stringify(a.post_only) : '(下单失败)',
  ]);

  // B: explicitly pass false — if A returns true and B returns false, "default
  // true" is confirmed
  const b = await buy('B 显式 post_only=false', { post_only: 'false' });
  results.push([
    'B 显式 false → 回读值',
    b ? JSON.stringify(b.post_only) : '(下单失败)',
  ]);

  // C: explicitly pass true — control group, confirming the field is actually
  // echoed rather than constant
  const c = await buy('C 显式 post_only=true', { post_only: 'true' });
  results.push([
    'C 显式 true → 回读值',
    c ? JSON.stringify(c.post_only) : '(下单失败)',
  ]);

  // D: private/edit changing price only, without post_only — the path
  // amendOrder takes
  if (b) {
    const newPrice = (restingPrice + tick)
      .toFixed(8)
      .replace(/0+$/, '')
      .replace(/\.$/, '');
    console.log(
      `\n[D private/edit 只改价、不传 post_only] order_id=${b.order_id} price ${priceStr} → ${newPrice}`,
    );
    try {
      const { order } = await client.tradeCall<{ order: any }>('private/edit', {
        order_id: b.order_id,
        amount,
        price: newPrice,
      });
      console.log(
        `  ← post_only=${JSON.stringify(order.post_only)} price=${order.price}`,
      );
      results.push([
        'D edit 前 post_only=false，改价后回读',
        JSON.stringify(order.post_only),
      ]);
    } catch (err) {
      console.log(`  ← 失败：${err instanceof Error ? err.message : err}`);
      results.push(['D edit 只改价', '(失败)']);
    }
  }

  // ---------- Interpretation ----------
  console.log('\n================ 结果 ================');
  for (const [k, v] of results) console.log(`  ${k.padEnd(34)} ${v}`);
  console.log('\n判读：');
  const aVal = results[0]?.[1];
  if (aVal === 'true') {
    console.log(
      '  ✗ 文档的 default:true 成立 —— 不传 post_only 的 GTC 限价单会被当成只挂单。\n' +
        '    → buildDeribitOrderParams 必须显式送 post_only=false（private/edit 同理），\n' +
        '      并把这条连同判据补进 .claude/skills/deribit-api/gotchas.md。',
    );
  } else if (aVal === 'false' || aVal === 'undefined') {
    console.log(
      `  ✓ 不传时回读为 ${aVal} —— 撮合侧并未套用文档写的 default:true。\n` +
        '    → 代码不用改，但要把「文档写 default:true、实测不成立」记进 gotchas.md，\n' +
        '      免得下一个人照文档又改一遍。',
    );
  } else {
    console.log(
      `  ? 回读值为 ${aVal}，与预期的 true/false 都不符，需人工看上面的原文。`,
    );
  }
} finally {
  // ---------- Fallback cleanup ----------
  console.log('\n---- 清理 ----');
  for (const id of placed) {
    try {
      await client.tradeCall('private/cancel', { order_id: id });
      console.log(`  ✓ 已撤 ${id}`);
    } catch (err) {
      console.log(
        `  ! 撤单失败 ${id}：${err instanceof Error ? err.message : err}（可能已自行结束）`,
      );
    }
  }
  const open = await client.getOpenOrders('option');
  const mine = open.filter((o: any) => o.ref.symbol.startsWith('BTC-'));
  console.log(`  收尾时本合约族残单：${mine.length} 条`);
  const pos = await client.getPositions('option');
  console.log(
    `  收尾时期权仓位：${pos.length} 条${pos.length ? '（探针不该产生仓位，请核对）' : ''}`,
  );
}
