/**
 * Round-2 Deribit probes for audit 2026-09-09 (Test environment).
 *
 * Round 1 (probe-deribit-docking-2026-09-09 /
 * probe-docking-readonly-2026-09-09) established the M-D1 / M-D5 / H1 criteria with raw JSON-RPC; this round does
 * two things:
 *
 * 1. **End-to-end re-verification of the fixes through the adapter** (not raw
 *    calls):
 *    - M-D5: an expired instrument via `placeOrder` should be stopped at
 *      instMeta as `INSTRUMENT_SUSPENDED`;
 *    - M-D1: a crossing postOnly buy via `placeOrder` should be **rejected**
 *      (PRICE_OUT_OF_RANGE), leaving no resting order on the exchange, rather
 *      than being repriced and left open;
 *    - H1: an old order beyond the 30-minute retention window should be
 *      readable via `getOrder` (through the history-endpoint fallback) instead
 *      of throwing OrderGoneError.
 * 2. **The ⏳ items round 1 did not run**:
 *    - T-D1: is `user_trade.direction` from the user's or the taker's
 *      perspective (rest a post_only on BTC-PERPETUAL until it is taken as
 *      maker, compare direction with our own side);
 *    - T-D3: how many transaction_log rows an ITM expiry produces and of what
 *      type (first tally the account's existing settlement records;
 *      `--buy-itm` also buys a deep-ITM option expiring tomorrow for a
 *      next-day check);
 *    - T-D5: allowed group values of the linear-option
 *      `book.{inst}.{group}.{depth}.{interval}` channel (subscribe to each and
 *      check the subscribe result), also checking the L-D3 ack comparison;
 *    - T-D6: the HTTP status code of `10028 too_many_requests` (concurrent hits
 *      on a public endpoint).
 *
 * ## Safety bounds
 * Runs only on `simulated=true` (test.deribit.com) account rows, asserted
 * before running; option orders rest far from the book or use the minimum
 * size; the T-D1 perp order is the minimum size (10 USD) and is closed with a
 * reduce_only market order afterwards; every step's finally cleans up; keys
 * are never printed.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/probe-deribit-docking-round2.ts --account=<uuid> \
 *     [--sections=md5,md1,h1,td1,td3,td5,td6] [--wait=4] [--buy-itm] [--burst=300]
 */
import { schema } from '@hoko/db';
import {
  type ExchangeCredentials,
  getAdapter,
  InvalidOrderError,
  OrderGoneError,
} from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const arg = (n: string) =>
  process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const flag = (n: string) => process.argv.includes(`--${n}`);
const accountId = arg('account');
if (!accountId) {
  console.error('需要 --account=<uuid>');
  process.exit(1);
}
const sections = new Set(
  (arg('sections') ?? 'md5,md1,h1,td1,td3,td5,td6').split(','),
);
const WAIT_MIN = Number(arg('wait') ?? 4);
const BURST = Number(arg('burst') ?? 300);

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
const errInfo = (e: unknown) =>
  e instanceof InvalidOrderError
    ? `${e.constructor.name} reason=${e.reason} raw=${JSON.stringify(e.raw ?? null)} msg=${e.message}`
    : e instanceof Error
      ? `${e.constructor.name}: ${e.message}`
      : String(e);
const ref = (symbol: string) =>
  ({ exchange: 'deribit', marketType: 'option', symbol }) as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Inst = {
  instrument_name: string;
  is_active?: boolean;
  state?: string;
  min_trade_amount: number;
  strike?: number;
  option_type?: string;
  expiration_timestamp: number;
  settlement_currency?: string;
  tick_size?: number;
};

console.log('=== Deribit Test 第二轮探针 ===\n');

// ---------- M-D5: placing on an expired instrument via the adapter ----------
if (sections.has('md5')) {
  const expired = await pub<Inst[]>('public/get_instruments', {
    currency: 'BTC',
    kind: 'option',
    expired: 'true',
  }).catch(() => []);
  const one = expired[0];
  if (!one) console.log('[M-D5]  拿不到已到期合约列表，跳过');
  else {
    try {
      const o = await c.placeOrder({
        ref: ref(one.instrument_name),
        side: 'buy',
        type: 'limit',
        quantity: String(one.min_trade_amount),
        price: '0.0001',
        clientOrderId: `probe-md5-${Date.now()}`,
      });
      console.log(
        `[M-D5]  ❌ 到期合约 ${one.instrument_name} 竟然下成了：${o.orderId} ${o.status}，撤掉`,
      );
      await c.cancelOrder(ref(one.instrument_name), { orderId: o.orderId });
    } catch (e) {
      const ok =
        e instanceof InvalidOrderError && e.reason === 'INSTRUMENT_SUSPENDED';
      console.log(
        `[M-D5]  ${ok ? '✅' : '❌'} 到期合约 ${one.instrument_name}（交易所 state=${one.state} is_active=${one.is_active}）经 placeOrder → ${errInfo(e)}`,
      );
    }
  }
}

// Pick a live BTC option with a best ask (shared by M-D1 / H1)
async function pickLiquidOption(): Promise<
  { name: string; ask: number; bid: number; min: number } | undefined
> {
  const book = await pub<
    Array<{
      instrument_name: string;
      ask_price: number | null;
      bid_price: number | null;
    }>
  >('public/get_book_summary_by_currency', { currency: 'BTC', kind: 'option' });
  const insts = await pub<Inst[]>('public/get_instruments', {
    currency: 'BTC',
    kind: 'option',
  });
  const minOf = new Map(
    insts.map((i) => [i.instrument_name, i.min_trade_amount]),
  );
  const cand = book
    .filter((b) => b.ask_price && b.bid_price && b.ask_price >= 0.002)
    .sort((a, b) => (b.bid_price ?? 0) - (a.bid_price ?? 0))[0];
  if (!cand) return undefined;
  return {
    name: cand.instrument_name,
    ask: cand.ask_price as number,
    bid: cand.bid_price as number,
    min: minOf.get(cand.instrument_name) ?? 0.1,
  };
}

// ---------------- M-D1: crossing postOnly via the adapter ----------------
if (sections.has('md1')) {
  const pick = await pickLiquidOption();
  if (!pick) console.log('[M-D1]  找不到有双边报价的期权，跳过');
  else {
    const label = `probe-md1-${Date.now()}`;
    const crossing = (pick.ask * 1.5).toFixed(4);
    try {
      const o = await c.placeOrder({
        ref: ref(pick.name),
        side: 'buy',
        type: 'limit',
        quantity: String(pick.min),
        price: crossing,
        timeInForce: 'postOnly',
        clientOrderId: label,
      });
      console.log(
        `[M-D1]  ❌ 越价 postOnly（${pick.name} ask=${pick.ask} 出价 ${crossing}）被受理：${o.orderId} status=${o.status} price=${o.price}`,
      );
      await c
        .cancelOrder(ref(pick.name), { orderId: o.orderId })
        .catch(() => {});
    } catch (e) {
      const ok =
        e instanceof InvalidOrderError && e.reason === 'PRICE_OUT_OF_RANGE';
      console.log(
        `[M-D1]  ${ok ? '✅' : '❌'} 越价 postOnly（${pick.name} ask=${pick.ask} 出价 ${crossing}）→ ${errInfo(e)}`,
      );
    }
    // Confirm no resting order remains on the exchange (the "repriced and
    // left open" shape)
    const open = await priv<
      Array<{ order_id: string; label: string; price: number }>
    >('private/get_open_orders_by_instrument', { instrument_name: pick.name });
    const mine = open.filter((o) => o.label === label);
    console.log(
      `[M-D1]  交易所侧该 label 残留挂单 ${mine.length} 张${mine.length ? ` ❌（${mine.map((m) => m.price).join(',')}），撤掉` : ' ✅'}`,
    );
    for (const m of mine)
      await priv('private/cancel', { order_id: m.order_id }).catch(() => {});
  }
}

// ---------------- H1: old order via adapter.getOrder ----------------
if (sections.has('h1')) {
  const hist = await priv<
    Array<{
      order_id: string;
      label?: string;
      instrument_name: string;
      order_state: string;
      last_update_timestamp: number;
      filled_amount: number;
    }>
  >('private/get_order_history_by_currency', {
    currency: 'BTC',
    kind: 'option',
    count: '100',
    include_old: 'true',
    historical: 'true',
  }).catch((e) => {
    console.log(`[H1]    历史端点失败 ${errInfo(e)}`);
    return [];
  });
  const olds = hist.filter(
    (o) => Date.now() - o.last_update_timestamp > 40 * 60_000,
  );
  const filledOld = olds.find((o) => o.filled_amount > 0);
  const targets = [filledOld, olds.find((o) => o !== filledOld)].filter(
    Boolean,
  ) as typeof olds;
  if (!targets.length)
    console.log('[H1]    历史里没有超过 40 分钟的老单，跳过');
  for (const t of targets) {
    const age = Math.round((Date.now() - t.last_update_timestamp) / 60_000);
    let direct: string;
    try {
      const r = await priv<{ order_state: string }>('private/get_order_state', {
        order_id: t.order_id,
      });
      direct = `查得到 ${r.order_state}`;
    } catch (e) {
      direct = `抛 ${e instanceof Error ? e.message.slice(0, 60) : e}`;
    }
    try {
      const o = await c.getOrder(ref(t.instrument_name), {
        orderId: t.order_id,
      });
      console.log(
        `[H1]    ✅ ${t.instrument_name} ${t.order_id}（${age} 分钟前 ${t.order_state}，成交 ${t.filled_amount}）：裸 get_order_state → ${direct}；adapter.getOrder → status=${o.status} filled=${o.filledQuantity ?? '-'}`,
      );
    } catch (e) {
      console.log(
        `[H1]    ${e instanceof OrderGoneError ? '❌' : '⚠️'} ${t.instrument_name} ${t.order_id}（${age} 分钟前 ${t.order_state}）：裸 get_order_state → ${direct}；adapter.getOrder → ${errInfo(e)}`,
      );
    }
    if (t.label) {
      try {
        const o = await c.getOrder(ref(t.instrument_name), {
          clientOrderId: t.label,
        });
        console.log(`[H1]    ✅ 按 label=${t.label} 回读 → status=${o.status}`);
      } catch (e) {
        console.log(
          `[H1]    ${e instanceof OrderGoneError ? '❌' : '⚠️'} 按 label=${t.label} 回读 → ${errInfo(e)}`,
        );
      }
    }
  }
}

// ---------------- T-D1: perspective of user_trade.direction ----------------
if (sections.has('td1')) {
  const INST = 'BTC-PERPETUAL';
  const label = `probe-td1-${Date.now()}`;
  const tick = 0.5;
  const ticker = async () =>
    pub<{ best_bid_price: number; best_ask_price: number }>('public/ticker', {
      instrument_name: INST,
    });
  let t = await ticker();
  const quote = (tk: typeof t) =>
    tk.best_bid_price + tick < tk.best_ask_price
      ? tk.best_bid_price + tick
      : tk.best_bid_price;
  let price = quote(t);
  let orderId: string | undefined;
  let filled = 0;
  try {
    const { order } = await priv<{
      order: { order_id: string; order_state: string; price: number };
    }>('private/buy', {
      instrument_name: INST,
      amount: '10',
      type: 'limit',
      price: String(price),
      post_only: 'true',
      reject_post_only: 'true',
      label,
    });
    orderId = order.order_id;
    console.log(
      `[T-D1]  挂 post_only 买单 ${INST} 10 USD @ ${order.price}（bid=${t.best_bid_price} ask=${t.best_ask_price}），等最多 ${WAIT_MIN} 分钟被吃成 maker`,
    );
    const deadline = Date.now() + WAIT_MIN * 60_000;
    let lastRequote = Date.now();
    while (Date.now() < deadline) {
      await sleep(3000);
      const s = await priv<{
        order_state: string;
        filled_amount: number;
        price: number;
      }>('private/get_order_state', { order_id: orderId });
      filled = s.filled_amount;
      if (s.order_state === 'filled' || filled > 0) break;
      if (Date.now() - lastRequote > 20_000) {
        t = await ticker();
        const np = quote(t);
        if (np !== s.price) {
          await priv('private/edit', {
            order_id: orderId,
            amount: '10',
            price: String(np),
            post_only: 'true',
          }).catch(() => {});
          price = np;
        }
        lastRequote = Date.now();
      }
    }
    if (filled > 0) {
      const trades = await priv<
        Array<{
          direction: string;
          liquidity: string;
          amount: number;
          price: number;
          trade_id: string;
        }>
      >('private/get_user_trades_by_order', { order_id: orderId });
      for (const tr of trades) {
        const verdict =
          tr.liquidity === 'M'
            ? tr.direction === 'buy'
              ? '✅ direction 是**用户视角**（我是 maker 买方，direction=buy）'
              : '⚠️ direction 是 **taker 视角**（我是 maker 买方，direction=sell）'
            : '（liquidity=T，本条不能判 —— 两种视角在 taker 上重合）';
        console.log(
          `[T-D1]  成交 trade_id=${tr.trade_id} direction=${tr.direction} liquidity=${tr.liquidity} amount=${tr.amount} @ ${tr.price} → ${verdict}`,
        );
      }
    } else {
      console.log(
        `[T-D1]  ${WAIT_MIN} 分钟内没被吃到（最后挂价 ${price}），本条未判定`,
      );
    }
  } finally {
    if (orderId)
      await priv('private/cancel', { order_id: orderId }).catch(() => {});
    const pos = await priv<{ size: number }>('private/get_position', {
      instrument_name: INST,
    }).catch(() => ({ size: 0 }));
    if (pos.size > 0) {
      await priv('private/sell', {
        instrument_name: INST,
        amount: String(pos.size),
        type: 'market',
        reduce_only: 'true',
      }).catch((e) => console.log(`[T-D1]  ⚠️ 平仓失败 ${errInfo(e)}`));
    } else if (pos.size < 0) {
      await priv('private/buy', {
        instrument_name: INST,
        amount: String(-pos.size),
        type: 'market',
        reduce_only: 'true',
      }).catch(() => {});
    }
    const after = await priv<{ size: number }>('private/get_position', {
      instrument_name: INST,
    }).catch(() => ({ size: 0 }));
    console.log(`[T-D1]  收尾：${INST} 仓位 size=${after.size}`);
  }
}

// ---------------- T-D3: transaction_log rows of an ITM expiry ----------------
if (sections.has('td3')) {
  const since = Date.now() - 60 * 24 * 3600_000;
  const rows: Array<{
    type: string;
    instrument_name?: string;
    change: number;
    timestamp: number;
    info?: unknown;
    id: number;
  }> = [];
  let continuation: string | undefined;
  for (let i = 0; i < 20; i++) {
    const r = await priv<{ logs: typeof rows; continuation?: string }>(
      'private/get_transaction_log',
      {
        currency: 'BTC',
        start_timestamp: String(since),
        end_timestamp: String(Date.now()),
        count: '250',
        ...(continuation ? { continuation } : {}),
      },
    );
    rows.push(...r.logs);
    if (!r.continuation) break;
    continuation = r.continuation;
  }
  const byType: Record<string, number> = {};
  for (const r of rows) byType[r.type] = (byType[r.type] ?? 0) + 1;
  console.log(
    `[T-D3]  近 60 天 BTC transaction_log ${rows.length} 行，按 type：${JSON.stringify(byType)}`,
  );
  const settle = rows.filter((r) => /deliver|settle|expir/i.test(r.type));
  const byKey = new Map<string, typeof rows>();
  for (const r of settle) {
    const k = `${r.instrument_name}:${r.timestamp}`;
    byKey.set(k, [...(byKey.get(k) ?? []), r]);
  }
  for (const [k, v] of byKey) {
    console.log(
      `[T-D3]  ${k} → ${v.length} 行：${v.map((x) => `type=${x.type} change=${x.change}`).join(' | ')}${v.length > 1 ? '  ⚠️ 同键多行' : ''}`,
    );
  }
  const itm = settle.filter((r) => r.change !== 0);
  console.log(
    `[T-D3]  其中 change≠0（实值）的交割行 ${itm.length} 条${itm.length ? '' : ' —— 账户里仍只有虚值样本'}`,
  );
  if (flag('buy-itm')) {
    const idx = await pub<{ index_price: number }>('public/get_index_price', {
      index_name: 'btc_usd',
    });
    const insts = await pub<Inst[]>('public/get_instruments', {
      currency: 'BTC',
      kind: 'option',
    });
    const tomorrow = insts
      .filter(
        (i) =>
          i.option_type === 'call' && (i.strike ?? 0) <= idx.index_price * 0.85,
      )
      .filter(
        (i) =>
          i.expiration_timestamp - Date.now() < 36 * 3600_000 &&
          i.expiration_timestamp > Date.now(),
      )
      .sort((a, b) => (b.strike ?? 0) - (a.strike ?? 0));
    let bought = false;
    for (const i of tomorrow) {
      const tk = await pub<{
        best_ask_price: number | null;
        best_ask_amount: number;
      }>('public/ticker', { instrument_name: i.instrument_name });
      if (!tk.best_ask_price) continue;
      const { order } = await priv<{
        order: {
          order_id: string;
          order_state: string;
          filled_amount: number;
          average_price: number;
        };
      }>('private/buy', {
        instrument_name: i.instrument_name,
        amount: String(i.min_trade_amount),
        type: 'limit',
        price: String(tk.best_ask_price),
        time_in_force: 'immediate_or_cancel',
        label: `probe-td3-${Date.now()}`,
      }).catch((e) => {
        console.log(`[T-D3]  买 ${i.instrument_name} 失败 ${errInfo(e)}`);
        return { order: undefined };
      });
      if (!order) continue;
      console.log(
        `[T-D3]  买入深度实值 ${i.instrument_name}（strike=${i.strike} index=${idx.index_price}）ask=${tk.best_ask_price}：${order.order_state} filled=${order.filled_amount} avg=${order.average_price}；到期 ${new Date(i.expiration_timestamp).toISOString()}`,
      );
      if (order.filled_amount > 0) {
        bought = true;
        console.log(
          `[T-D3]  ⏰ 到期后复查：--sections=td3 看 ${i.instrument_name} 在 transaction_log 里的行数与 type`,
        );
        break;
      }
    }
    if (!bought)
      console.log('[T-D3]  明天到期的深度实值 call 没有卖一，没买到');
  }
}

// ------- T-D5: allowed group values of the linear-option book channel -------
if (sections.has('td5')) {
  const linear = await pub<Inst[]>('public/get_instruments', {
    currency: 'USDC',
    kind: 'option',
  });
  const pickLinear = (base: string) =>
    linear.find((i) => i.instrument_name.startsWith(`${base}_USDC-`))
      ?.instrument_name;
  const inverse = (
    await pub<Inst[]>('public/get_instruments', {
      currency: 'BTC',
      kind: 'option',
    })
  )[0]?.instrument_name;
  const targets = [
    ['BTC 币本位期权', inverse],
    ['BTC_USDC 线性期权', pickLinear('BTC')],
    ['ETH_USDC 线性期权', pickLinear('ETH')],
    ['SOL_USDC 线性期权', pickLinear('SOL')],
  ].filter((x): x is [string, string] => !!x[1]);
  const groups = ['none', '1', '2', '5', '10', '25', '100', '250', '3'];
  const ws = new WebSocket('wss://test.deribit.com/ws/api/v2');
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = (e) => rej(e);
  });
  let id = 0;
  const pending = new Map<number, (v: unknown) => void>();
  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data));
    if (m.id !== undefined && pending.has(m.id)) {
      pending.get(m.id)?.(m);
      pending.delete(m.id);
    }
  };
  const rpc = (method: string, params: unknown) =>
    new Promise<{ result?: unknown; error?: unknown }>((res) => {
      const i = ++id;
      pending.set(i, res as never);
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }));
    });
  for (const [label, inst] of targets) {
    const chans = groups.map((g) => `book.${inst}.${g}.20.100ms`);
    const r = await rpc('public/subscribe', { channels: chans });
    const accepted = new Set((r.result as string[] | undefined) ?? []);
    const okGroups = groups.filter((g) =>
      accepted.has(`book.${inst}.${g}.20.100ms`),
    );
    const rejGroups = groups.filter(
      (g) => !accepted.has(`book.${inst}.${g}.20.100ms`),
    );
    console.log(
      `[T-D5]  ${label} ${inst}：接受 group=[${okGroups.join(',')}]，被静默丢弃 [${rejGroups.join(',')}]${r.error ? ` error=${JSON.stringify(r.error)}` : ''}`,
    );
    await rpc('public/unsubscribe', { channels: chans });
  }
  ws.close();
}

// ---------------- T-D6: HTTP status code of 10028 ----------------
if (sections.has('td6')) {
  const url =
    'https://test.deribit.com/api/v2/public/get_index_price?index_name=btc_usd';
  const results = await Promise.all(
    Array.from({ length: BURST }, async () => {
      try {
        const res = await fetch(url);
        const body = (await res.json().catch(() => null)) as {
          error?: { code: number; message: string };
        } | null;
        return {
          status: res.status,
          code: body?.error?.code,
          msg: body?.error?.message,
          retry: res.headers.get('retry-after'),
        };
      } catch (e) {
        return {
          status: -1,
          code: undefined,
          msg: e instanceof Error ? e.message : String(e),
          retry: null,
        };
      }
    }),
  );
  const dist: Record<string, number> = {};
  for (const r of results) {
    const k = `http=${r.status} code=${r.code ?? '-'}`;
    dist[k] = (dist[k] ?? 0) + 1;
  }
  console.log(
    `[T-D6]  并发 ${BURST} 发 get_index_price：${JSON.stringify(dist)}`,
  );
  const hit = results.find((r) => r.code === 10028);
  if (hit)
    console.log(
      `[T-D6]  ✅ 10028 出现在 HTTP ${hit.status} 上（msg=${hit.msg} retry-after=${hit.retry}）`,
    );
  else console.log('[T-D6]  这一波没打出 10028（可加大 --burst）');
}

await c.close().catch(() => {});
process.exit(0);
