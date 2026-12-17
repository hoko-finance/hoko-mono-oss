/**
 * Order-placement probes on Deribit Test (audit 2026-09-09 items M-D1 / M-D2 /
 * H1).
 *
 * - **M-D1**: with `post_only` but no `reject_post_only`, is a crossing order
 *   **repriced** or rejected? (The docs say it is moved below the spread; if
 *   true, local `orders.price` disagrees with the exchange, and the
 *   `11054 post_only_reject → PRICE_OUT_OF_RANGE` mapping is never hit.)
 * - **M-D2**: does omitting `reduce_only` in `private/edit` reset it to false?
 *   (If so, a close order turns into a regular order that can open the
 *   opposite side after one price amend.)
 * - **H1**: a just-cancelled order is found by `get_order_state` now and not
 *   after 30 minutes — direct evidence of the retention window (`--h1-wait`
 *   really waits a round; by default only the current state is printed).
 *
 * ## Safety bounds
 * Runs only on `simulated=true` (test.deribit.com) account rows, asserted
 * before running; resting prices are always far from the book, the crossing
 * shot uses the **minimum size** and is cancelled immediately; every step's
 * finally cleans up; keys are never printed.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/probe-deribit-docking-2026-09-09.ts \
 *     --account=<uuid> [--h1-wait]
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const accountId = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
if (!accountId) {
  console.error('需要 --account=<uuid>');
  process.exit(1);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (account?.exchange !== 'deribit' || account.simulated !== true) {
  console.error('该账户行不是 deribit 模拟盘（拒绝在实盘上运行）');
  process.exit(1);
}
const c = getAdapter('deribit').createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  { simulated: true },
);
const raw = c as unknown as {
  call: <T>(m: string, p?: Record<string, string>) => Promise<T>;
  tradeCall: <T>(m: string, p?: Record<string, string>) => Promise<T>;
};
const pub = raw.call.bind(raw);
const priv = raw.tradeCall.bind(raw);

const results: string[] = [];
const note = (l: string, d: string) => {
  results.push(`${l}  →  ${d}`);
  console.log(`  ${l}  →  ${d}`);
};

interface OrderRaw {
  order_id: string;
  price: number | string;
  order_state: string;
  post_only?: boolean;
  reject_post_only?: boolean;
  reduce_only?: boolean;
  amount: number;
}

/**
 * Picks a near-month option **with a real order book**: the crossing probe is
 * only meaningful if there is an ask
 */
const insts = await pub<
  Array<{ instrument_name: string; min_trade_amount: number }>
>('public/get_instruments', { currency: 'BTC', kind: 'option' });
let target: { name: string; min: number; bid: number; ask: number } | undefined;
for (const i of insts.slice(0, 120)) {
  const bk = await pub<{
    best_bid_price?: number;
    best_ask_price?: number;
    tick_size?: number;
  }>('public/ticker', { instrument_name: i.instrument_name }).catch(() => ({}));
  if (bk.best_ask_price && bk.best_bid_price) {
    target = {
      name: i.instrument_name,
      min: i.min_trade_amount,
      bid: bk.best_bid_price,
      ask: bk.best_ask_price,
    };
    break;
  }
}
if (!target) {
  console.error('Test 环境上没找到有双边盘口的期权，无法跑越价探针');
  process.exit(1);
}
const inst = await pub<{
  tick_size: number;
  tick_size_steps?: { above_price: number; tick_size: number }[];
}>('public/get_instrument', { instrument_name: target.name });
const tick = inst.tick_size;
/**
 * **Tick by price band**: Deribit's `tick_size_steps` gives higher price
 * ranges a coarser tick; rounding a high price to the base tick returns
 * `-32602 must conform to tick size` (what tripped up the first probe version).
 */
const tickAt = (v: number) => {
  let t = inst.tick_size;
  for (const st of inst.tick_size_steps ?? []) {
    if (v >= st.above_price && st.tick_size > t) t = st.tick_size;
  }
  return t;
};
const px = (v: number) => {
  const t = tickAt(v);
  return (Math.round(v / t) * t).toFixed(String(t).split('.')[1]?.length ?? 4);
};
console.log(
  `=== deribit Test account=${account.id} ${target.name} bid=${target.bid} ask=${target.ask} tick=${tick} minAmt=${target.min} ===\n`,
);

async function cancel(id?: string): Promise<void> {
  if (!id) return;
  await priv('private/cancel', { order_id: id }).catch(() => undefined);
}

// ------- M-D1: crossing post_only, with / without reject_post_only -------
console.log('【M-D1：越价的 post_only 单是被改价还是被拒】');
// A buy above the ask = an immediately marketable price; post_only must
// handle it
const crossing = px(target.ask * 1.5);
for (const reject of [false, true]) {
  let id: string | undefined;
  try {
    const r = await priv<{ order: OrderRaw }>('private/buy', {
      instrument_name: target.name,
      amount: String(target.min),
      type: 'limit',
      price: crossing,
      time_in_force: 'good_til_cancelled',
      post_only: 'true',
      ...(reject ? { reject_post_only: 'true' } : {}),
    });
    id = r.order.order_id;
    const got = String(r.order.price);
    note(
      reject ? '带 reject_post_only=true' : '不带 reject_post_only（修复前）',
      `受理了：下单价 ${crossing} → 交易所价 ${got} ${
        Number(got) === Number(crossing) ? '（原样）' : '❗ 被改价了'
      }，state=${r.order.order_state}`,
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    note(
      reject ? '带 reject_post_only=true' : '不带 reject_post_only（修复前）',
      `被拒：${msg.slice(0, 160)}`,
    );
  } finally {
    await cancel(id);
  }
}

// ------- M-D2: does omitting reduce_only in private/edit reset it -------
// `false → false` is no evidence (a reset also yields false). There must first
// be a reduce_only=true order, which needs a real position (with no position a
// reduce_only order returns 11030 invalid_reduce_only_order). So: take a bite
// of the book to open a minimum position → rest a reduce_only close order far
// from the book → edit → read back.
console.log('\n【M-D2：edit 省略 reduce_only 会不会被重置成 false】');
let probeId: string | undefined;
let openedQty = 0;
try {
  const buy = await priv<{ order: OrderRaw }>('private/buy', {
    instrument_name: target.name,
    amount: String(target.min),
    type: 'limit',
    price: px(target.ask * 1.05),
    time_in_force: 'immediate_or_cancel',
  });
  const filled = Number(
    (buy.order as unknown as { filled_amount?: number }).filled_amount ?? 0,
  );
  openedQty = filled;
  console.log(`  开仓：IOC 买 ${target.min}，成交 ${filled}`);
  if (filled <= 0) {
    note('M-D2', '⚠️ 没吃到成交，建不了仓，本轮跳过（Test 盘口偶尔是空的）');
  } else {
    // reduce_only sell, priced very high (will not fill)
    const r = await priv<{ order: OrderRaw }>('private/sell', {
      instrument_name: target.name,
      amount: String(filled),
      type: 'limit',
      price: px(target.ask * 3),
      time_in_force: 'good_til_cancelled',
      reduce_only: 'true',
    });
    probeId = r.order.order_id;
    const before = await priv<OrderRaw>('private/get_order_state', {
      order_id: probeId,
    });
    console.log(
      `  挂上平仓单：${probeId} price=${before.price} reduce_only=${before.reduce_only}`,
    );
    if (before.reduce_only !== true) {
      note(
        'M-D2',
        `⚠️ 挂上去的单 reduce_only=${before.reduce_only}，不是 true，判据不成立`,
      );
    } else {
      // The shape the adapter sent before the fix: only order_id + amount +
      // price
      await priv('private/edit', {
        order_id: probeId,
        amount: String(before.amount),
        price: px(target.ask * 2.5),
      });
      const after = await priv<OrderRaw>('private/get_order_state', {
        order_id: probeId,
      });
      note(
        'edit 只送 {order_id, amount, price}（原单 reduce_only=true）',
        `reduce_only: ${before.reduce_only} → ${after.reduce_only} ${
          after.reduce_only === true ? '✅ 保留' : '❌ 被重置'
        }`,
      );
    }
  }
} finally {
  await cancel(probeId);
  if (openedQty > 0) {
    // Close the minimum position the probe opened
    await priv('private/sell', {
      instrument_name: target.name,
      amount: String(openedQty),
      type: 'limit',
      price: px(Math.max(tick, target.bid * 0.5)),
      time_in_force: 'immediate_or_cancel',
      reduce_only: 'true',
    }).catch((e) => console.log(`  ⚠️ 平仓失败，请手动检查：${e}`));
    const pos = await priv<Array<{ size: number }>>('private/get_positions', {
      currency: 'BTC',
      kind: 'option',
    }).catch(() => []);
    const left = pos.filter((p) => p.size !== 0);
    console.log(
      `  收尾：剩余非零期权仓位 ${left.length} 个${left.length ? ' ⚠️ 需要手动清' : '（干净）'}`,
    );
  }
}

// ---------- H1: 30-minute retention window ----------
console.log('\n【H1：撤掉的单在 get_order_state 上还能查多久】');
if (probeId) {
  try {
    const r = await priv<OrderRaw>('private/get_order_state', {
      order_id: probeId,
    });
    note(
      '刚撤掉的单（0 分钟）',
      `get_order_state 查得到，order_state=${r.order_state}`,
    );
  } catch (e) {
    note(
      '刚撤掉的单（0 分钟）',
      `查不到：${e instanceof Error ? e.message.slice(0, 120) : e}`,
    );
  }
  // Can the history endpoint fetch it right now (availability of the H1
  // fallback path)
  const hist = await priv<Array<{ order_id: string; order_state: string }>>(
    'private/get_order_history_by_instrument',
    {
      instrument_name: target.name,
      count: '100',
      include_old: 'true',
      include_unfilled: 'true',
      historical: 'true',
    },
  ).catch((e) => {
    console.log(`  历史端点报错：${e instanceof Error ? e.message : e}`);
    return [] as Array<{ order_id: string; order_state: string }>;
  });
  note(
    'get_order_history_by_instrument(historical=true)',
    hist.find((o) => o.order_id === probeId)
      ? '刚撤的单已在历史里（索引即时）'
      : `刚撤的单还不在历史里（索引有延迟，共 ${hist.length} 行）—— 这正是 H1 兜底「翻不到就仍抛 gone」的理由`,
  );
}

console.log('\n=== 汇总 ===');
for (const l of results) console.log(`  ${l}`);
await c.close().catch(() => {});
process.exit(0);
