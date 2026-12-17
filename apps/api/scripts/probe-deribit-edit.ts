/**
 * Probe: which parameters `private/edit` actually requires (really places
 * orders on the Test environment, designed never to fill).
 *
 * ## Background
 * In the `probe-deribit-post-only.ts` run (2026-09-09), `private/edit` sending
 * only `{order_id, amount, price}` was rejected with `-32602 Invalid params` —
 * **and those are exactly the three parameters `amendOrder` sends**
 * (`amendOrder` in `rest-private.ts`). The order was still `open`, the new
 * price `0.1505 → 0.1506` was on the tick grid and within the price band, the
 * quantity equaled `min_trade_amount`, and it was still rejected. Only one
 * sample; the reject reason was undetermined.
 *
 * ## What this probe settles
 * 1. Which parameter combinations amend successfully? (Does `amendOrder`'s
 *    shape work at all?)
 * 2. What is the reject reason? — **`error.data.reason` must be captured**.
 *    The business client's `call()` only takes `code`/`message` and drops
 *    `data.reason`, which is exactly why the last run couldn't tell the cause.
 *    So this uses a **raw fetch** against `private/edit` and prints the whole
 *    response envelope verbatim.
 *
 * Each combination uses **its own freshly placed order**, so an earlier amend
 * can't change a later one's preconditions.
 *
 * ## Safety preconditions (abort if any fails)
 *  - baseUrl must be `test.deribit.com`; quantity is `min_trade_amount`; buy
 *    side only;
 *  - the order price is the contract's lowest legal price, asserted strictly
 *    below the best ask — abort immediately if it could ever take liquidity;
 *  - amends only move the price **lower** (even less likely to fill).
 * `finally` cancels every order placed in this run as a fallback.
 *
 * Usage: bun run apps/api/scripts/probe-deribit-edit.ts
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
  throw new Error('need DERIBIT_API_KEY + DERIBIT_API_SECRET');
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

const { token } = await client.auth();
console.log(`✓ 前置断言：baseUrl=${client.baseUrl}，已取得 token`);

const pubCall = <T>(m: string, p: Record<string, string>): Promise<T> =>
  client.call(m, p);

/**
 * Raw fetch: the business client swallows error.data.reason; here we need the
 * full envelope
 */
async function raw(
  method: string,
  params: Record<string, string>,
): Promise<{ ok: boolean; body: any }> {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`${TEST_HOST}/api/v2/${method}?${qs}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await res.json().catch(() => null);
  return { ok: !!body && body.error === undefined, body };
}

// ---------- Pick a contract + a price that can never fill ----------

type Instrument = {
  instrument_name: string;
  base_currency: string;
  settlement_currency?: string;
  is_active: boolean;
  expiration_timestamp: number;
  tick_size: number;
  tick_size_steps?: { above_price: number; tick_size: number }[];
  min_trade_amount: number;
  contract_size: number;
};
const insts = await pubCall<Instrument[]>('public/get_instruments', {
  currency: 'any',
  kind: 'option',
  expired: 'false',
});
// --instrument <name> picks the contract; by default the nearest BTC
// coin-margined option expiring more than 7 days out.
// Note indexOf returns -1 when not found, and a plain +1 picks argv[0] (bun's
// executable path) — a non-empty string not starting with `--`, which would
// be taken as the contract name, so the contract would never be found.
const flagAt = process.argv.indexOf('--instrument');
const next = flagAt >= 0 ? process.argv[flagAt + 1] : undefined;
const want = next && !next.startsWith('--') ? next : undefined;
if (flagAt >= 0 && !want) {
  throw new Error('--instrument 后面要跟合约名，例如 BTC-25SEP26-80000-C');
}
const inst = want
  ? insts.find((i) => i.instrument_name === want)
  : insts
      .filter(
        (i) =>
          i.is_active &&
          i.base_currency === 'BTC' &&
          i.settlement_currency === 'BTC' &&
          i.expiration_timestamp > Date.now() + 7 * 86_400_000,
      )
      .sort((a, b) => a.expiration_timestamp - b.expiration_timestamp)[0];
if (!inst) {
  // "Not found" alone can't be debugged: also print what upstream actually
  // returned
  const btc = insts.filter((i) => i.base_currency === 'BTC' && i.is_active);
  const coin = btc.filter((i) => i.settlement_currency === 'BTC');
  throw new Error(
    `找不到合约：${want ?? '(默认筛选无结果)'}\n` +
      `  上游共回 ${insts.length} 个期权，其中活跃 BTC ${btc.length} 个、` +
      `币本位 ${coin.length} 个\n` +
      `  最近的几个币本位：${coin
        .sort((a, b) => a.expiration_timestamp - b.expiration_timestamp)
        .slice(0, 5)
        .map((i) => i.instrument_name)
        .join(', ')}`,
  );
}

/**
 * **The price step is not the single `tick_size` number**: BTC options have
 * `tick_size_steps`, with larger steps in higher price bands (measured: 0.0001
 * applies only to the low band; the 0.15 band is 0.0005). Aligning to the base
 * tick gets `-32602 must conform to tick size` back from the exchange — the
 * real reason this probe's first version couldn't place any order all run, and
 * of the earlier `private/edit` "failure".
 * Reuses production's `deribitTickFor`, verifying it along the way.
 */
const meta: DeribitInstMeta = {
  tickSize: inst.tick_size,
  tickSizeSteps: inst.tick_size_steps ?? [],
  minTradeAmount: inst.min_trade_amount,
};

type Ticker = {
  best_ask_price: number | null;
  min_price: number;
  max_price: number;
};
const t = await pubCall<Ticker>('public/ticker', {
  instrument_name: inst.instrument_name,
});
const fmt = (n: number) => n.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
/**
 * Align up to the step that applies at this price; when crossing a band,
 * recompute once with the new band
 */
function alignUp(price: number): number {
  const step = (p: number, tk: number) =>
    Math.ceil(Number((p / tk).toFixed(9))) * tk;
  const tick1 = deribitTickFor(meta, price);
  const first = step(price, tick1);
  const tick2 = deribitTickFor(meta, first);
  return tick2 === tick1 ? first : step(first, tick2);
}
const base = alignUp(Math.max(t.min_price ?? inst.tick_size, inst.tick_size));
// The step that actually applies at this price
const tick = deribitTickFor(meta, base);
// Start 4 ticks up: amends always move down (even less likely to fill), and
// the deepest one (E6, -3 ticks) must still land above base, otherwise it hits
// the price band's lower edge and pollutes the "parameter combination" reading
// with "out of band"
const startPrice = base + 4 * tick;
if (t.best_ask_price != null && startPrice >= t.best_ask_price) {
  throw new Error(`✗ 挂单价 ${startPrice} >= 卖一 ${t.best_ask_price}，中止`);
}
console.log(
  `✓ 合约 ${inst.instrument_name} 基础 tick=${inst.tick_size} ` +
    `min=${inst.min_trade_amount} contract_size=${inst.contract_size}`,
);
console.log(
  `  tick_size_steps=${JSON.stringify(inst.tick_size_steps ?? [])} ` +
    `→ ${fmt(base)} 这一档适用步进=${tick}`,
);
console.log(
  `  band=[${t.min_price}, ${t.max_price}] ask=${t.best_ask_price} ` +
    `挂单价=${fmt(startPrice)} 改价目标=${fmt(base)}（更低，更不可能成交）`,
);

// ---------- Probe each combination ----------

const amount = String(inst.min_trade_amount);
const placed: string[] = [];
const verdicts: [string, string][] = [];

/**
 * Place a fresh order; return the raw order after placement (with each
 * field's initial value)
 */
async function freshOrder(
  tag: string,
  extra: Record<string, string> = {},
): Promise<any | undefined> {
  const r = await raw('private/buy', {
    instrument_name: inst!.instrument_name,
    amount,
    type: 'limit',
    price: fmt(startPrice),
    time_in_force: 'good_til_cancelled',
    label: `edit${Date.now().toString(36)}`,
    ...extra,
  });
  if (!r.ok) {
    console.log(`  [${tag}] 挂单失败：${JSON.stringify(r.body?.error)}`);
    return undefined;
  }
  const order = r.body.result.order;
  placed.push(order.order_id);
  return order;
}

async function probe(
  tag: string,
  build: (id: string) => Record<string, string>,
) {
  const order = await freshOrder(tag);
  if (!order) {
    verdicts.push([tag, '(挂单失败，未探)']);
    return;
  }
  const id = order.order_id as string;
  const params = build(id);
  console.log(`\n[${tag}] private/edit ${JSON.stringify(params)}`);
  const r = await raw('private/edit', params);
  if (r.ok) {
    const o = r.body.result.order;
    console.log(
      `  ✓ 成功 price=${o.price} amount=${o.amount} post_only=${JSON.stringify(o.post_only)} state=${o.order_state}`,
    );
    verdicts.push([tag, `✓ 成功（price→${o.price}）`]);
  } else {
    // Key: print the whole error object verbatim; data.reason is inside it
    console.log(`  ✗ 被拒 ${JSON.stringify(r.body?.error)}`);
    const e = r.body?.error ?? {};
    verdicts.push([
      tag,
      `✗ ${e.code} ${e.message}${e.data?.reason ? ` / reason=${e.data.reason}` : ''}`,
    ]);
  }
}

try {
  // Reproduce the earlier call: this is amendOrder's shape
  await probe('E1 {order_id, amount, price}（＝amendOrder 现状）', (id) => ({
    order_id: id,
    amount,
    price: fmt(base),
  }));

  // Price only, no amount — the spec marks amount as "No" (not required)
  await probe('E2 {order_id, price}', (id) => ({
    order_id: id,
    price: fmt(base),
  }));

  // Amount only, no price change
  await probe('E3 {order_id, amount}', (id) => ({ order_id: id, amount }));

  // contracts instead of amount (the spec says one of the two)
  await probe('E4 {order_id, contracts, price}', (id) => ({
    order_id: id,
    contracts: String(inst!.min_trade_amount / inst!.contract_size),
    price: fmt(base),
  }));

  // With post_only (the docs default edit's post_only_edit to true; measured
  // false on the place side)
  await probe('E5 {order_id, amount, price, post_only=false}', (id) => ({
    order_id: id,
    amount,
    price: fmt(base),
    post_only: 'false',
  }));

  // Widen the price change to rule out "change too small, treated as no-op"
  await probe('E6 {order_id, amount, price} 但价差 3 个 tick', (id) => ({
    order_id: id,
    amount,
    price: fmt(startPrice - 3 * tick),
  }));

  /**
   * F/G: **are omitted fields "kept" or "reset"?**
   *
   * This is the costliest question in the amend path — Bitget bit us with
   * "thought we only amended the take-profit, and the stop-loss was gone"
   * (see the measured notes in .claude/skills/bitget-api). E3 only proves one
   * sample of "price unchanged when price isn't sent"; here post_only /
   * time_in_force / label are verified together: place an order **with
   * non-default values** (post_only=true), amend only one field, and read back
   * the rest.
   *
   * This decides whether amendOrder can drop "the read-back done to fill in
   * price when only quantity changes": if omitted means kept, it can; if
   * omitted fields reset to defaults, that read-back is necessary, and the
   * current implementation is actually right.
   */
  const preserve = async (
    tag: string,
    edit: (id: string) => Record<string, string>,
  ) => {
    const before = await freshOrder(tag, { post_only: 'true' });
    if (!before) {
      verdicts.push([tag, '(挂单失败，未探)']);
      return;
    }
    const params = edit(before.order_id);
    console.log(`\n[${tag}] private/edit ${JSON.stringify(params)}`);
    console.log(
      `  改前 price=${before.price} amount=${before.amount} ` +
        `post_only=${JSON.stringify(before.post_only)} tif=${before.time_in_force} label=${before.label}`,
    );
    const r = await raw('private/edit', params);
    if (!r.ok) {
      console.log(`  ✗ 被拒 ${JSON.stringify(r.body?.error)}`);
      verdicts.push([
        tag,
        `✗ ${r.body?.error?.code} ${r.body?.error?.message}`,
      ]);
      return;
    }
    const a = r.body.result.order;
    console.log(
      `  改后 price=${a.price} amount=${a.amount} ` +
        `post_only=${JSON.stringify(a.post_only)} tif=${a.time_in_force} label=${a.label}`,
    );
    const kept: string[] = [];
    const lost: string[] = [];
    for (const [k, was, now] of [
      ['price', before.price, a.price],
      ['post_only', before.post_only, a.post_only],
      ['time_in_force', before.time_in_force, a.time_in_force],
      ['label', before.label, a.label],
    ] as [string, unknown, unknown][]) {
      // Sent explicitly this round; doesn't count as "omitted"
      if (k in params) continue;
      (String(was) === String(now) ? kept : lost).push(
        `${k}${String(was) === String(now) ? '' : `(${was}→${now})`}`,
      );
    }
    console.log(
      `  省略字段：保留 [${kept.join(', ')}]${lost.length ? ` / **被改** [${lost.join(', ')}]` : ''}`,
    );
    verdicts.push([
      tag,
      lost.length ? `⚠ 省略即被改：${lost.join(', ')}` : '✓ 省略即保留',
    ]);
  };

  await preserve('F 只改数量（省略 price/post_only/tif）', (id) => ({
    order_id: id,
    amount: String(inst!.min_trade_amount * 2),
  }));

  await preserve('G 改数量+价格（省略 post_only/tif）', (id) => ({
    order_id: id,
    amount: String(inst!.min_trade_amount * 2),
    price: fmt(base),
  }));

  console.log('\n================ 结果 ================');
  for (const [k, v] of verdicts) console.log(`  ${k.padEnd(46)} ${v}`);
  console.log(
    '\n已定的结论（2026-09-09 首轮，详见 .claude/skills/deribit-api/gotchas.md）：\n' +
      '  · E1 成功 —— amendOrder 的 {order_id, amount, price} 形状没问题；\n' +
      '  · E2 被 -32000 拒 —— amount/contracts 二选一**必填**，而 spec 两个都标「否」；\n' +
      '  · E3 成功且价格保持原值 —— price 才是真可选的，省略即保留；\n' +
      '  · E4 成功 —— contracts 可替代 amount；\n' +
      '  · 没传 post_only 的几组回读全是 false —— edit 侧同样不套用 spec 的 default:true。\n' +
      '  F/G 待定：省略的字段是保留还是被重置。\n' +
      '    · 都「✓ 省略即保留」→ amendOrder 只改数量时可以不送 price，省掉那一次回读；\n' +
      '    · 任何一项「⚠ 省略即被改」→ 那次回读是必要的，现实现是对的，别动。\n' +
      '  本轮若与上述不符，说明上游改了行为：更新 gotchas.md，别直接改代码。',
  );
} finally {
  console.log('\n---- 清理 ----');
  for (const id of placed) {
    const r = await raw('private/cancel', { order_id: id });
    console.log(`  ${r.ok ? '✓ 已撤' : '! 撤单失败'} ${id}`);
  }
  const open = await client.getOpenOrders('option');
  const mine = open.filter(
    (o: any) =>
      o.ref.symbol === inst!.instrument_name.replace(/-(\d)([A-Z])/, '-0$1$2'),
  );
  console.log(`  收尾时本合约残单：${mine.length} 条`);
  const pos = await client.getPositions('option');
  console.log(
    `  收尾时期权仓位：${pos.length} 条${pos.length ? '（探针不该产生仓位，请核对）' : ''}`,
  );
}
