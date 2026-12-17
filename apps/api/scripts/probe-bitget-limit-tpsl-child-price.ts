/**
 * Probe (#423, Bitget): after a **limit-execution** preset TP/SL attached to
 * an order triggers, what does the child order the exchange places look like —
 * is its order price `tpLimitPrice` / `slLimitPrice`, where does the fill price
 * land, what is `delegateType`, and what are the fields while it rests among
 * current orders.
 *
 * Why test it: claiming exchange-placed child orders uses "fill price vs
 * trigger price" as a fingerprint (tolerance 0.5%). If a limit leg's child
 * order rests at the order price, then when the order price is far from the
 * trigger price (trigger 0.4085 / order 0.42 is legal) the child rests on the
 * book and eventually fills **at the order price**, so the fingerprint can't
 * match; whereas when the order price "crosses" (TP limit below the trigger)
 * the child fills immediately at market, and the trigger-price fingerprint
 * does match. Both need measuring.
 *
 * Three cases, one contract each (contracts with a position before the run are
 * skipped):
 * - TPREST: open long + preset TP, trigger = last×(1+off),
 *   order price = trigger×(1+gap) → after triggering, the child should rest on
 *   the book unfilled (also verifies #421's kind/triggerLeg criteria);
 * - TPTAKE: open long + preset TP, order price = trigger×(1−gap) → fills by
 *   crossing as soon as it triggers;
 * - SLTAKE: open long + preset SL, trigger = last×(1−off),
 *   order price = trigger×(1−gap) → fills by crossing as soon as it triggers.
 * Triggering relies on the market naturally moving past off (default 0.03%);
 * polls up to `--max-min` (default 20 minutes).
 *
 * Cleanup touches only its own stuff: cancels resting child orders, and market-
 * closes the positions this probe opened by "position delta before vs after
 * the run" (preset protection is auto-canceled when the position goes to zero,
 * see probe-bitget-tpsl-trigger-behavior T4).
 *
 * ## Measured results (2026-09-24, demo hedge_mode, gap 0.3% / 1%)
 * | Case | Trigger | Order | Child price | Avg fill | delegateType |
 * | --- | --- | --- | --- | --- | --- |
 * | TPREST ETH | 2674.69 | 2682.72 | 2682.72 | resting, unfilled | pos_profit_limit |
 * | TPREST XRP | 1.4915 | 1.5065 | 1.5065 | resting, unfilled | pos_profit_limit |
 * | TPTAKE SOL | 115.191 | 114.845 | 114.845 | 115.175 (−0.014%) | pos_profit_limit |
 * | SLTAKE XRP | 1.4905 | 1.4860 | 1.486 | 1.4893 (−0.081%) | pos_loss_limit |
 * Conclusion: the child's price **always equals** the limit leg's order price;
 * when crossing, the fill ≈ trigger price; when not crossing it rests on the
 * book (can only fill at the order price). In hedge mode `reduceOnly` returns
 * `NO`, so reduce-only has to be inferred from posSide×side
 * (bitgetIsReduceOnly already does this); kind=trigger and triggerLeg are
 * complete, so #421's criteria hold.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/probe-bitget-limit-tpsl-child-price.ts \
 *     --account=<uuid> [--off=0.0003] [--gap=0.01] [--max-min=20] \
 *     [--symbols=BTCUSDT,ETHUSDT,SOLUSDT]
 */
import { createHmac } from 'node:crypto';
import { schema } from '@hoko/db';
import { bitgetOrderKind, bitgetTriggerLeg } from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const accountId = arg('account');
if (!accountId) {
  console.error('需要 --account=<uuid>');
  process.exit(1);
}
const OFF = Number(arg('off') ?? 0.0003);
const GAP = Number(arg('gap') ?? 0.01);
const MAX_MS = Number(arg('max-min') ?? 20) * 60_000;
const SYMBOLS = (arg('symbols') ?? 'BTCUSDT,ETHUSDT,SOLUSDT').split(',');
const CATEGORY = 'USDT-FUTURES';

const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (account?.exchange !== 'bitget' || account.simulated !== true) {
  console.error('不是 bitget 模拟盘账户行');
  process.exit(1);
}
const cred = decryptCredentials<{
  apiKey: string;
  apiSecret: string;
  passphrase: string;
}>(account);

type Row = Record<string, any>;
type Envelope = { code: string; msg: string; data?: any };
async function call(
  method: 'GET' | 'POST',
  path: string,
  query?: Record<string, string>,
  body?: unknown,
): Promise<Envelope> {
  const qs = query ? `?${new URLSearchParams(query)}` : '';
  const bodyText = body === undefined ? '' : JSON.stringify(body);
  const ts = Date.now().toString();
  const sign = createHmac('sha256', cred.apiSecret)
    .update(ts + method + path + qs + bodyText)
    .digest('base64');
  const res = await fetch(`https://api.bitget.com${path}${qs}`, {
    method,
    headers: {
      'ACCESS-KEY': cred.apiKey,
      'ACCESS-SIGN': sign,
      'ACCESS-TIMESTAMP': ts,
      'ACCESS-PASSPHRASE': cred.passphrase,
      'Content-Type': 'application/json',
      locale: 'en-US',
      paptrading: '1',
    },
    body: method === 'POST' ? bodyText : undefined,
  });
  return (
    ((await res.json().catch(() => null)) as Envelope | null) ?? {
      code: `http${res.status}`,
      msg: 'no json',
    }
  );
}
const get = (p: string, q?: Record<string, string>) => call('GET', p, q);
const post = (p: string, b: unknown) => call('POST', p, undefined, b);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ok = (e: Envelope) => e.code === '00000';
const fmt = (e: Envelope) => `${e.code} ${e.msg}`;
const now = () => new Date().toISOString().slice(11, 19);
const rowsOf = (d: unknown): Row[] => {
  if (Array.isArray(d)) return d as Row[];
  if (d && typeof d === 'object') {
    if ('list' in (d as Row))
      return Array.isArray((d as Row).list) ? (d as Row).list : [];
    return [d as Row];
  }
  return [];
};

const settings = rowsOf((await get('/api/v3/account/settings')).data)[0] ?? {};
const hedge = settings.holdMode === 'hedge_mode';
console.log(
  `=== Bitget 限价止盈止损子单探针 account=${accountId} holdMode=${settings.holdMode} off=${OFF} gap=${GAP} ===`,
);

async function longQty(symbol: string): Promise<number> {
  const rows = rowsOf(
    (
      await get('/api/v3/position/current-position', {
        category: CATEGORY,
        symbol,
      })
    ).data,
  ).filter((p) => p.symbol === symbol && Number(p.total) > 0);
  return rows.reduce(
    (s, p) => s + (p.posSide === 'short' ? 0 : Number(p.total)),
    0,
  );
}
async function inst(symbol: string) {
  const m =
    rowsOf(
      (await get('/api/v3/market/instruments', { category: CATEGORY, symbol }))
        .data,
    )[0] ?? {};
  const t =
    rowsOf(
      (await get('/api/v3/market/tickers', { category: CATEGORY, symbol }))
        .data,
    )[0] ?? {};
  const last = Number(t.lastPrice);
  const tick = Number(m.priceMultiplier ?? 0.01);
  const step = Number(m.quantityMultiplier ?? 0.01);
  const minQty = Number(m.minOrderQty ?? step);
  const minAmt = Number(m.minOrderAmount ?? 5);
  const unit = Math.ceil(Math.max(minQty, (minAmt * 1.2) / last) / step) * step;
  return { symbol, last, tick, step, unit };
}
const dp = (s: number) => String(s).split('.')[1]?.length ?? 0;

/**
 * Key fields of an exchange-placed child order (raw values + this repo's
 * adapter classification; #421's criteria rely on the last two)
 */
const childView = (r: Row) => ({
  orderId: r.orderId,
  clientOid: r.clientOid,
  delegateType: r.delegateType,
  orderType: r.orderType,
  side: r.side,
  posSide: r.posSide,
  reduceOnly: r.reduceOnly,
  price: r.price,
  avgPrice: r.avgPrice,
  qty: r.qty,
  cumExecQty: r.cumExecQty,
  orderStatus: r.orderStatus,
  createdTime: r.createdTime,
  updatedTime: r.updatedTime,
  kind: bitgetOrderKind(r),
  triggerLeg: bitgetTriggerLeg(r),
});
/**
 * Exchange-placed child = an order the exchange marks as trigger kind. Must
 * **not** be judged by "delegateType ≠ normal": this probe's own market open
 * order has delegateType `market` (the first version mistook the open order
 * for a filled child exactly this way).
 */
const isChild = (r: Row) => bitgetOrderKind(r) === 'trigger';

interface Case {
  id: 'TPREST' | 'TPTAKE' | 'SLTAKE';
  symbol: string;
  qty: string;
  openedAt: number;
  trigger: string;
  limit: string;
  before: number;
  done: boolean;
  resting?: ReturnType<typeof childView>;
  filled?: ReturnType<typeof childView>;
  note?: string;
}
const cases: Case[] = [];

const plan: Array<Case['id']> = ['TPREST', 'TPTAKE', 'SLTAKE'];
for (const [idx, id] of plan.entries()) {
  const symbol = SYMBOLS[idx];
  if (!symbol) break;
  const before = await longQty(symbol);
  if (before > 0) {
    console.log(`${now()} ❓ [${id}] ${symbol} 开跑前已有多仓 ${before}，跳过`);
    continue;
  }
  const i = await inst(symbol);
  const p = (v: number) =>
    (Math.round(v / i.tick) * i.tick).toFixed(dp(i.tick));
  const isTp = id !== 'SLTAKE';
  const trig = isTp ? i.last * (1 + OFF) : i.last * (1 - OFF);
  // TPTAKE/SLTAKE both cross
  const lim = id === 'TPREST' ? trig * (1 + GAP) : trig * (1 - GAP);
  const trigger = p(trig);
  const limit = p(lim);
  const qty = i.unit.toFixed(dp(i.step));
  const body: Row = {
    category: CATEGORY,
    symbol,
    side: 'buy',
    orderType: 'market',
    qty,
    marginMode: 'crossed',
    clientOid: `lp${id}${Date.now().toString(36)}`.slice(0, 32),
    ...(hedge ? { posSide: 'long' } : {}),
    ...(isTp
      ? {
          takeProfit: trigger,
          tpTriggerBy: 'market',
          tpOrderType: 'limit',
          tpLimitPrice: limit,
        }
      : {
          stopLoss: trigger,
          slTriggerBy: 'market',
          slOrderType: 'limit',
          slLimitPrice: limit,
        }),
  };
  const e = await post('/api/v3/trade/place-order', body);
  console.log(
    `${now()} ${ok(e) ? '✅' : '❌'} [${id}] ${symbol} 开多 ${qty} last=${i.last} 触发=${trigger} 委托=${limit} → ${fmt(e)}`,
  );
  if (!ok(e)) continue;
  cases.push({
    id,
    symbol,
    qty,
    openedAt: Date.now() - 5_000,
    trigger,
    limit,
    before,
    done: false,
  });
}

const deadline = Date.now() + MAX_MS;
while (cases.some((c) => !c.done) && Date.now() < deadline) {
  await sleep(4_000);
  for (const c of cases.filter((x) => !x.done)) {
    const open = rowsOf(
      (
        await get('/api/v3/trade/unfilled-orders', {
          category: CATEGORY,
          symbol: c.symbol,
        })
      ).data,
    ).filter(isChild);
    const hist = rowsOf(
      (
        await get('/api/v3/trade/history-orders', {
          category: CATEGORY,
          symbol: c.symbol,
          startTime: String(c.openedAt),
        })
      ).data,
    ).filter(isChild);
    if (open[0] && !c.resting) {
      c.resting = childView(open[0]);
      console.log(
        `${now()} 👀 [${c.id}] 子单挂在当前委托里：${JSON.stringify(c.resting)}`,
      );
    }
    const filled = hist.find((r) => Number(r.cumExecQty) > 0);
    if (filled) {
      c.filled = childView(filled);
      c.done = true;
      console.log(
        `${now()} 💥 [${c.id}] 子单已成交：${JSON.stringify(c.filled)}`,
      );
    } else if (c.resting && c.id === 'TPREST') {
      // The resting one is already clear: wait 10 more seconds to confirm it
      // doesn't fill on the spot, then finish
      await sleep(10_000);
      const again = rowsOf(
        (
          await get('/api/v3/trade/unfilled-orders', {
            category: CATEGORY,
            symbol: c.symbol,
          })
        ).data,
      ).find((r) => r.orderId === c.resting?.orderId);
      c.note = again
        ? `10 秒后仍挂着 status=${again.orderStatus} exec=${again.cumExecQty}`
        : '10 秒内已不在当前委托';
      c.done = true;
    }
  }
}

// ---------- Cleanup: cancel our own child orders, close positions we opened ----------
for (const c of cases) {
  if (c.resting) {
    const e = await post('/api/v3/trade/cancel-order', {
      category: CATEGORY,
      orderId: c.resting.orderId,
    });
    console.log(
      `${now()} 🧹 [${c.id}] 撤子单 ${c.resting.orderId} → ${fmt(e)}`,
    );
  }
  await sleep(800);
  const extra = (await longQty(c.symbol)) - c.before;
  if (extra > 0) {
    const e = await post('/api/v3/trade/place-order', {
      category: CATEGORY,
      symbol: c.symbol,
      side: 'sell',
      orderType: 'market',
      qty: String(extra),
      marginMode: 'crossed',
      clientOid: `lpcl${Date.now().toString(36)}`.slice(0, 32),
      ...(hedge ? { posSide: 'long' } : { reduceOnly: 'yes' }),
    });
    console.log(`${now()} 🧹 [${c.id}] 平掉多出来的 ${extra} → ${fmt(e)}`);
  }
}

console.log('\n=== 结论 ===');
for (const c of cases) {
  const f = c.filled;
  const r = c.resting;
  const diff = (a?: string) =>
    a
      ? `${(((Number(a) - Number(c.trigger)) / Number(c.trigger)) * 100).toFixed(3)}%`
      : '—';
  console.log(
    `[${c.id}] ${c.symbol} 触发=${c.trigger} 委托=${c.limit}` +
      `\n   挂单: ${r ? `price=${r.price} delegateType=${r.delegateType} kind=${r.kind} leg=${r.triggerLeg} reduceOnly=${r.reduceOnly}` : '未观察到'}` +
      `\n   成交: ${f ? `price=${f.price} avg=${f.avgPrice}（相对触发价 ${diff(f.avgPrice)}） delegateType=${f.delegateType} kind=${f.kind} leg=${f.triggerLeg}` : '未成交'}` +
      (c.note ? `\n   备注: ${c.note}` : '') +
      (c.done ? '' : '\n   ⏳ 超时未触发'),
  );
}
process.exit(0);
