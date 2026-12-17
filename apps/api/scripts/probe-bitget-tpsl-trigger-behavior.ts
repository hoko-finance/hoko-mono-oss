/**
 * Probe (the second one, Bitget): make trailing_stop **actually trigger**,
 * and see what happens after the trigger.
 * Covers the unverified items in §5 of the internal plan "Perp Tpsl Template
 * Exchange Probe 2026-09-10":
 *
 * - T1 (ETHUSDT) no position, side=sell posSide=long, trailing_stop without
 *   reduceOnly, after trigger: reports failure, or opens a reverse short?
 * - T1b (LTCUSDT) same but without posSide
 * - T2 (SOLUSDT) no position + reduceOnly=yes: blocked after trigger?
 * - T3 (XRPUSDT) long 1u, trailing qty=2u + reduceOnly=yes: after trigger is
 *   the position 0 (reduce-only takes effect) or -1u?
 * - T5 (ADAUSDT) long 1u, trailing qty=1u (baseline): after trigger the
 *   position goes to zero; what does the child order look like?
 * - T4 (DOGEUSDT, no trigger wait) after the position is fully market-closed,
 *   are tpsl full / partial / trailing_stop auto-canceled?
 * - T0 (ETHUSDT, no trigger wait) preset direction validation on the short
 *   side
 *
 * Triggering: trailing_stop without an activation price (activates
 * immediately), trailVariance at the minimum 0.1%, so a 0.1% pullback from
 * the peak triggers it; poll until it disappears from the open list
 * (`--max-min`, default 15 minutes). One contract per case; contracts with a
 * position before the run are skipped; cleanup only cancels our own strategy
 * orders and only closes "the position delta relative to before the run"
 * (including positions opened in reverse by a trigger). Signs requests
 * itself.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/probe-bitget-tpsl-trigger-behavior.ts --account=<uuid> [--var=0.1] [--max-min=15] [--only=t0,t1,t1b,t2,t3,t4,t5] [--json=...]
 */
import { createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { schema } from '@hoko/db';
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
const VAR = arg('var') ?? '0.1';
const MAX_MS = Number(arg('max-min') ?? 15) * 60_000;
const ONLY = new Set((arg('only') ?? 't0,t1,t1b,t2,t3,t4,t5').split(','));
const JSON_OUT = arg('json');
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
interface Result {
  id: string;
  name: string;
  verdict: '✅' | '❌' | '⚠️' | '❓' | '⏳';
  detail: string;
  raw?: unknown;
}
const results: Result[] = [];
const record = (r: Result) => {
  results.push(r);
  console.log(`${now()} ${r.verdict} [${r.id}] ${r.name}\n      ${r.detail}`);
};

const settings = rowsOf((await get('/api/v3/account/settings')).data)[0] ?? {};
const hedge = settings.holdMode === 'hedge_mode';
console.log(
  `=== Bitget 触发行为探针 account=${accountId} holdMode=${settings.holdMode} var=${VAR}% max=${MAX_MS / 60000}min ===`,
);
if (!hedge) {
  console.error('本探针按双向持仓写');
  process.exit(1);
}

interface Inst {
  symbol: string;
  tick: number;
  step: number;
  minQty: number;
  minAmt: number;
  last: number;
  mark: number;
  posBefore: Record<string, number>;
  unit: number;
}
const insts = new Map<string, Inst>();
async function positions(symbol: string): Promise<Row[]> {
  return rowsOf(
    (
      await get('/api/v3/position/current-position', {
        category: CATEGORY,
        symbol,
      })
    ).data,
  ).filter((p) => p.symbol === symbol && Number(p.total) > 0);
}
async function loadInst(symbol: string): Promise<Inst> {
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
  const mark = Number(t.markPrice ?? t.lastPrice);
  if (!(last > 0)) throw new Error(`no price ${symbol}`);
  const step = Number(m.quantityMultiplier ?? 0.01);
  const minQty = Number(m.minOrderQty ?? step);
  const minAmt = Number(m.minOrderAmount ?? 5);
  const unit = Math.ceil(Math.max(minQty, (minAmt * 1.2) / last) / step) * step;
  const posBefore: Record<string, number> = {};
  for (const p of await positions(symbol))
    posBefore[p.posSide] = Number(p.total);
  const i: Inst = {
    symbol,
    tick: Number(m.priceMultiplier ?? 0.01),
    step,
    minQty,
    minAmt,
    last,
    mark,
    posBefore,
    unit,
  };
  insts.set(symbol, i);
  return i;
}
const dp = (s: number) => String(s).split('.')[1]?.length ?? 0;
const px = (i: Inst, v: number) =>
  (Math.round(v / i.tick) * i.tick).toFixed(dp(i.tick));
const q = (i: Inst, n: number) => (i.unit * n).toFixed(dp(i.step));
const clid = (t: string) => `tb${t}${Date.now().toString(36)}`.slice(0, 32);
const myStrategies = new Set<string>();
const myOrders: Array<{ symbol: string; orderId: string }> = [];
async function listStrat(type: string): Promise<Row[]> {
  return rowsOf(
    (
      await get('/api/v3/trade/unfilled-strategy-orders', {
        category: CATEGORY,
        type,
      })
    ).data,
  );
}
async function histStrat(
  orderId: string,
  type: string,
): Promise<Row | undefined> {
  return rowsOf(
    (
      await get('/api/v3/trade/history-strategy-orders', {
        category: CATEGORY,
        type,
        limit: '100',
      })
    ).data,
  ).find((r) => r.orderId === orderId);
}
async function subOrders(orderId: string): Promise<Row[]> {
  const e = await get('/api/v3/trade/strategy-sub-orders', {
    category: CATEGORY,
    orderId,
  });
  return ok(e) ? rowsOf(e.data) : [{ error: fmt(e) }];
}
const sumTrail = (r: Row) =>
  `{${r.orderId} status=${r.status} qty=${r.qty} posSide=${r.posSide} params=${JSON.stringify(r.trailingStopParams)}}`;
const skipIfPos = (i: Inst, id: string) => {
  if (Object.keys(i.posBefore).length) {
    record({
      id,
      name: `${i.symbol} 开跑前已有仓位 ${JSON.stringify(i.posBefore)}，跳过`,
      verdict: '❓',
      detail: '',
    });
    return true;
  }
  return false;
};
async function openLong(i: Inst, n: number) {
  const e = await post('/api/v3/trade/place-order', {
    category: CATEGORY,
    symbol: i.symbol,
    side: 'buy',
    posSide: 'long',
    orderType: 'market',
    qty: q(i, n),
    marginMode: 'crossed',
    clientOid: clid('op'),
  });
  return e;
}
async function trailing(i: Inst, body: Row) {
  const e = await post('/api/v3/trade/place-strategy-order', {
    category: CATEGORY,
    symbol: i.symbol,
    marginMode: 'crossed',
    type: 'trailing_stop',
    side: 'sell',
    ...body,
    trailingStopParams: {
      activationType: 'market',
      trailType: 'ratio',
      trailVariance: VAR,
      preOrderType: 'market',
      ...(body.trailingStopParams ?? {}),
    },
  });
  const orderId = e.data?.orderId as string | undefined;
  if (ok(e) && orderId) myStrategies.add(orderId);
  return { e, orderId };
}
interface Waiter {
  id: string;
  check: () => Promise<boolean>;
  onDone: () => Promise<void>;
  onTimeout: () => Promise<void>;
}
const waiters: Waiter[] = [];
const posSummary = (rows: Row[]) =>
  rows.map((p) => `${p.posSide} ${p.total}@${p.avgPrice}`).join(', ') || '无';

/**
 * Generic: place an immediately activated trailing, wait for the trigger,
 * report position change + history row + child order
 */
async function trailCase(
  id: string,
  symbol: string,
  name: string,
  prep: (i: Inst) => Promise<string>,
  body: (i: Inst) => Row,
  expect: string,
) {
  const i = await loadInst(symbol);
  if (skipIfPos(i, id)) return;
  const prepNote = await prep(i);
  const { e, orderId } = await trailing(i, body(i));
  if (!ok(e) || !orderId) {
    record({
      id,
      name: `${name}：trailing 没挂上`,
      verdict: '❌',
      detail: `${prepNote} ${fmt(e)}`,
    });
    return;
  }
  await sleep(800);
  const row = (await listStrat('trailing_stop')).find(
    (r) => r.orderId === orderId,
  );
  const p0 = await positions(symbol);
  record({
    id: `${id}-setup`,
    name: `${name}：已挂，等触发（last=${i.last}）`,
    verdict: row ? '✅' : '❓',
    detail: `${prepNote}仓位 ${posSummary(p0)}；${row ? sumTrail(row) : '列表里没有'}`,
  });
  waiters.push({
    id,
    check: async () =>
      !(await listStrat('trailing_stop')).some((r) => r.orderId === orderId),
    onDone: async () => {
      await sleep(3000);
      const h = await histStrat(orderId, 'trailing_stop');
      const subs = await subOrders(orderId);
      const p = await positions(symbol);
      record({
        id,
        name: `${name}：触发后`,
        verdict:
          h?.status === 'success' ? '✅' : h?.status === 'failed' ? '⚠️' : '❓',
        detail: `期望：${expect}\n      历史行 status=${h?.status} ${h ? JSON.stringify({ qty: h.qty, posSide: h.posSide, params: h.trailingStopParams }) : '(没找到)'}\n      子订单 ${JSON.stringify(subs.map((s) => ({ id: s.subOrderId, side: s.side, posSide: s.posSide, qty: s.qty, exec: s.cumExecQty, avg: s.avgPrice, status: s.status, error: s.error })))}\n      仓位 ${posSummary(p)}（开跑前 ${JSON.stringify(i.posBefore)}）`,
        raw: { h, subs, p },
      });
    },
    onTimeout: async () => {
      const r = (await listStrat('trailing_stop')).find(
        (x) => x.orderId === orderId,
      );
      record({
        id,
        name: `${name}：等触发超时`,
        verdict: '⏳',
        detail: r ? sumTrail(r) : '?',
      });
    },
  });
}

try {
  if (ONLY.has('t0')) {
    const i = await loadInst('ETHUSDT');
    const sell = async (tag: string, extra: Row) => {
      const e = await post('/api/v3/trade/place-order', {
        category: CATEGORY,
        symbol: i.symbol,
        side: 'sell',
        posSide: 'short',
        orderType: 'limit',
        timeInForce: 'gtc',
        price: px(i, i.last * 1.4),
        qty: q(i, 1),
        marginMode: 'crossed',
        clientOid: clid(tag),
        ...extra,
      });
      if (ok(e) && e.data?.orderId)
        myOrders.push({ symbol: i.symbol, orderId: e.data.orderId });
      return e;
    };
    let e = await sell('t0a', {
      takeProfit: px(i, i.last * 0.7),
      tpOrderType: 'market',
      stopLoss: px(i, i.last * 1.6),
      slOrderType: 'market',
    });
    record({
      id: 'T0a',
      name: '空头卖单预设：tp 在下 / sl 在上',
      verdict: ok(e) ? '✅' : '❌',
      detail: fmt(e),
    });
    e = await sell('t0b', {
      takeProfit: px(i, i.last * 1.6),
      tpOrderType: 'market',
    });
    record({
      id: 'T0b',
      name: '空头卖单预设：tp 在委托价上方（方向错，应拒）',
      verdict: ok(e) ? '⚠️' : '✅',
      detail: fmt(e),
    });
    e = await sell('t0c', {
      stopLoss: px(i, i.last * 0.7),
      slOrderType: 'market',
    });
    record({
      id: 'T0c',
      name: '空头卖单预设：sl 在委托价下方（方向错，应拒）',
      verdict: ok(e) ? '⚠️' : '✅',
      detail: fmt(e),
    });
    for (const o of myOrders.splice(0))
      await post('/api/v3/trade/cancel-order', {
        category: CATEGORY,
        orderId: o.orderId,
      });
  }
  if (ONLY.has('t4')) {
    const i = await loadInst('DOGEUSDT');
    if (!skipIfPos(i, 'T4')) {
      const o = await openLong(i, 2);
      if (!ok(o))
        record({ id: 'T4', name: '开仓失败', verdict: '❓', detail: fmt(o) });
      else {
        await sleep(1500);
        const mk = async (body: Row) => {
          const e = await post('/api/v3/trade/place-strategy-order', {
            category: CATEGORY,
            symbol: i.symbol,
            marginMode: 'crossed',
            side: 'sell',
            posSide: 'long',
            ...body,
          });
          if (ok(e) && e.data?.orderId) myStrategies.add(e.data.orderId);
          return e;
        };
        const a = await mk({
          type: 'tpsl',
          qty: q(i, 2),
          takeProfit: px(i, i.mark * 1.3),
          tpOrderType: 'market',
          stopLoss: px(i, i.mark * 0.7),
          slOrderType: 'market',
        });
        const b = await mk({
          type: 'tpsl',
          tpslMode: 'partial',
          qty: q(i, 1),
          takeProfit: px(i, i.mark * 1.31),
          tpOrderType: 'market',
        });
        const c = await mk({
          type: 'trailing_stop',
          qty: q(i, 2),
          trailingStopParams: {
            activationPrice: px(i, i.mark * 1.2),
            activationType: 'market',
            trailType: 'ratio',
            trailVariance: '30',
            preOrderType: 'market',
          },
        });
        const d = await mk({
          type: 'trailing_stop',
          qty: q(i, 2),
          reduceOnly: 'yes',
          trailingStopParams: {
            activationPrice: px(i, i.mark * 1.2),
            activationType: 'market',
            trailType: 'ratio',
            trailVariance: '30',
            preOrderType: 'market',
          },
        });
        record({
          id: 'T4-setup',
          name: '仓位 2u 上挂：tpsl full / tpsl partial / trailing / trailing+reduceOnly',
          verdict: [a, b, c, d].every(ok) ? '✅' : '⚠️',
          detail: [a, b, c, d].map(fmt).join(' | '),
        });
        const ids = [a, b, c, d].map(
          (x) => x.data?.orderId as string | undefined,
        );
        const close = await post('/api/v3/trade/place-order', {
          category: CATEGORY,
          symbol: i.symbol,
          side: 'sell',
          posSide: 'long',
          orderType: 'market',
          qty: q(i, 2),
          marginMode: 'crossed',
          clientOid: clid('t4c'),
        });
        await sleep(3500);
        const left = [
          ...(await listStrat('tpsl')),
          ...(await listStrat('trailing_stop')),
        ].filter((r) => r.symbol === i.symbol && ids.includes(r.orderId));
        const gone = ids.filter(
          (id) => id && !left.some((l) => l.orderId === id),
        );
        const hist = await Promise.all(
          gone.map(async (id) => {
            const h =
              (await histStrat(id as string, 'tpsl')) ??
              (await histStrat(id as string, 'trailing_stop'));
            return `${id}:${h?.status ?? '?'}`;
          }),
        );
        record({
          id: 'T4',
          name: '市价全平后：哪些策略单还在、哪些被自动撤了',
          verdict: '✅',
          detail: `平仓 ${fmt(close)}\n      仍在途：${left.map((r) => `${r.orderId}(${r.type ?? (r.trailingStopParams ? 'trailing' : 'tpsl')} qty=${r.qty})`).join(' ') || '无'}\n      已消失（历史状态）：${hist.join(' ') || '无'}`,
          raw: { left, hist },
        });
        for (const r of left)
          await post('/api/v3/trade/cancel-strategy-order', {
            orderId: r.orderId,
          });
      }
    }
  }
  if (ONLY.has('t5'))
    await trailCase(
      'T5',
      'ADAUSDT',
      '基线：多仓 1u + trailing qty=1u posSide=long',
      async (i) => {
        const o = await openLong(i, 1);
        await sleep(1500);
        return `开仓 ${fmt(o)}；`;
      },
      (i) => ({ posSide: 'long', qty: q(i, 1) }),
      '仓位归零，子订单 sell/long 成交 1u',
    );
  if (ONLY.has('t3'))
    await trailCase(
      'T3',
      arg('sym-t3') ?? 'XRPUSDT',
      '多仓 1u + trailing qty=2u + reduceOnly=yes',
      async (i) => {
        const o = await openLong(i, 1);
        await sleep(1500);
        return `开仓 ${fmt(o)}；`;
      },
      (i) => ({ posSide: 'long', qty: q(i, 2), reduceOnly: 'yes' }),
      '若 reduceOnly 生效：仓位 0；否则出现 short 1u 或子订单失败',
    );
  if (ONLY.has('t1'))
    await trailCase(
      'T1',
      'ETHUSDT',
      '无仓位 + trailing sell posSide=long（不带 reduceOnly）',
      async () => '',
      (i) => ({ posSide: 'long', qty: q(i, 1) }),
      '子订单失败（没有多仓可平）或反向开出 short 1u',
    );
  if (ONLY.has('t1b'))
    await trailCase(
      'T1b',
      'LTCUSDT',
      '无仓位 + trailing sell 不送 posSide',
      async () => '',
      (i) => ({ qty: q(i, 1) }),
      '看它把 sell 当开空还是平多',
    );
  if (ONLY.has('t2'))
    await trailCase(
      'T2',
      'SOLUSDT',
      '无仓位 + trailing sell posSide=long + reduceOnly=yes',
      async () => '',
      (i) => ({ posSide: 'long', qty: q(i, 1), reduceOnly: 'yes' }),
      '子订单被 reduceOnly 挡住 / 失败',
    );

  const t0 = Date.now();
  let open = waiters.slice();
  while (open.length && Date.now() - t0 < MAX_MS) {
    await sleep(5000);
    const still: Waiter[] = [];
    for (const w of open) {
      let done = false;
      try {
        done = await w.check();
      } catch (e) {
        console.log(`${now()} check ${w.id} 出错 ${e}`);
      }
      if (done) {
        console.log(`${now()} ${w.id} 触发了`);
        await w.onDone();
      } else still.push(w);
    }
    open = still;
    if (open.length && Math.floor((Date.now() - t0) / 5000) % 12 === 0)
      console.log(
        `${now()} 仍在等：${open.map((w) => w.id).join(',')}（${Math.round((Date.now() - t0) / 60000)} 分钟）`,
      );
  }
  for (const w of open) await w.onTimeout();
} catch (e) {
  console.error('探针异常：', e);
} finally {
  console.log(`\n${now()} --- 清理 ---`);
  for (const id of myStrategies) {
    const e = await post('/api/v3/trade/cancel-strategy-order', {
      orderId: id,
    });
    if (!ok(e) && e.code !== '25575') console.log(`  撤策略 ${id}：${fmt(e)}`);
  }
  for (const o of myOrders)
    await post('/api/v3/trade/cancel-order', {
      category: CATEGORY,
      orderId: o.orderId,
    });
  await sleep(800);
  for (const i of insts.values()) {
    const pos = await positions(i.symbol);
    for (const side of ['long', 'short'] as const) {
      const nowQ = Number(pos.find((p) => p.posSide === side)?.total ?? 0);
      const delta = nowQ - (i.posBefore[side] ?? 0);
      if (Math.abs(delta) >= i.step / 2) {
        const e = await post('/api/v3/trade/place-order', {
          category: CATEGORY,
          symbol: i.symbol,
          side: side === 'long' ? 'sell' : 'buy',
          posSide: side,
          orderType: 'market',
          qty: Math.abs(delta).toFixed(dp(i.step)),
          marginMode: 'crossed',
          clientOid: clid('cl'),
        });
        console.log(
          `  ${i.symbol} ${side} 平掉探针造成的 ${delta.toFixed(dp(i.step))}：${fmt(e)}`,
        );
      }
    }
    await sleep(500);
    console.log(
      `  ${i.symbol} 收尾仓位 ${posSummary(await positions(i.symbol))}`,
    );
  }
  const left = [
    ...(await listStrat('tpsl')),
    ...(await listStrat('trailing_stop')),
  ].filter((r) => myStrategies.has(r.orderId));
  console.log(`  自己的策略单仍在途：${left.length} 张`);
  console.log('\n=== 汇总 ===');
  for (const r of results)
    console.log(
      `  ${r.verdict} [${r.id}] ${r.name}\n        ${r.detail.replace(/\n\s+/g, ' | ')}`,
    );
  if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(results, null, 2));
  process.exit(0);
}
