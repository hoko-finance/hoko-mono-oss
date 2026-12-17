/**
 * Probe: on Bitget UTA (v3) perps, can each of the three "TP/SL strategy
 * template" forms (single-level TP/SL / staged TP/SL / trailing TP/SL) be
 * placed on each of the two carriers, **order** and **position**, can they
 * coexist, and can they be amended. **Bypasses every existing implementation in
 * api/engine** — signs on its own and hits the REST endpoints directly;
 * conclusions trust only exchange acks + read-back.
 *
 * Carrier mapping (Bitget):
 * - Order: the preset fields takeProfit/stopLoss of `POST /trade/place-order`
 *          (only one set; structurally no room for a second level, and no
 *          callback/activation fields); `modify-order` amends presets
 * - Position: the `tpsl` (full/partial) and `trailing_stop` variants of
 *          `POST /trade/place-strategy-order`; amended via
 *          `modify-strategy-order`
 *
 * Criteria: ack code/msg + read-back (order-info / unfilled-strategy-orders).
 * Each key field gets one invalid-value shot to prove it's actually parsed.
 * For "undocumented" behavior (e.g. whether modify can change trailing,
 * whether takeProfit=0 deletes a leg), only measurement counts.
 *
 * Safety boundary: runs only on bitget account rows with `simulated=true`
 * (asserted before running); credentials from `exchange_accounts`; order
 * prices 40% from current, trigger prices 30%+ from current; really opens a
 * minimal position (default ETHUSDT, notional about 3×6 USDT) and in finally
 * **closes only the size it opened** and cancels only orderIds it placed;
 * never prints keys.
 *
 * ## Conclusions (2026-09-10 demo; details in the internal plan "Perp Tpsl Template Exchange Probe 2026-09-10")
 * - Order presets: only one tp/sl set; extra fields (second level / callback /
 *   activation price) are silently ignored → staged/trailing have no carrier at
 *   the order stage.
 * - **modify-order can amend/add/delete ("0") sending only preset fields
 *   (without price/qty)** — the earlier conclusion "must also change the
 *   price" was wrong: 25571 was hit only because unchanged price/qty were
 *   echoed back.
 * - Position tpsl: full is unique per position; placing again overwrites in
 *   place (the ack gives a new id, the real id is the first one's); multiple
 *   partial tp/sl work (staged SL is possible); a single qty above the position
 *   gets 25225, multiple summing above the position aren't blocked; strategy
 *   orders don't take frozen.
 *   modify: takeProfit="0" deletes the leg, "" = no change (25600).
 * - trailing_stop: `trailingStopParams` is an **object** (docs say array;
 *   arrays always get 400172); trailVariance is in percent, range about
 *   [0.1, 30]; ratio only (distance → 40020); activationType accepts
 *   market/mark/index; activationPrice can be omitted (activates immediately);
 *   **not bound to the position** (can be placed with no position, qty can
 *   exceed the position, posSide reads back null); clientOid is ignored;
 *   **not amendable** (modify always 40020 type error); cancelable, multiple
 *   allowed, coexists with tpsl.
 * - trigger with takeProfit/stopLoss isn't parsed (bogus is accepted too); the
 *   oco variant isn't available on contracts.
 *
 * Usage:
 *   cd apps/api
 *   bun --env-file=../../.env run scripts/probe-bitget-tpsl-template-matrix.ts \
 *     --account=<exchange_accounts.id> [--symbol=ETHUSDT] [--sections=order,amend,nopos,position,round2,round3,range]
 *     [--json=/path/out.json]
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
  console.error(
    '需要 --account=<uuid>（凭据取自 exchange_accounts，不是 .env）',
  );
  process.exit(1);
}
const SYMBOL = arg('symbol') ?? 'ETHUSDT';
const CATEGORY = 'USDT-FUTURES';
const SECTIONS = new Set(
  (arg('sections') ?? 'order,amend,nopos,position').split(','),
);
const JSON_OUT = arg('json');

const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (account?.exchange !== 'bitget' || account.simulated !== true) {
  console.error('该账户行不是 bitget 模拟盘（拒绝在实盘上运行）');
  process.exit(1);
}
const cred = decryptCredentials<{
  apiKey: string;
  apiSecret: string;
  passphrase: string;
}>(account);

// ---------------- Minimal signing client (no adapter dependency) ----------------
const BASE = 'https://api.bitget.com';
type Row = Record<string, any>;
type Envelope = { code: string; msg: string; data?: any; requestTime?: number };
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
  const res = await fetch(`${BASE}${path}${qs}`, {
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
  const json = (await res.json().catch(() => null)) as Envelope | null;
  if (!json) return { code: `http${res.status}`, msg: 'no json' };
  return json;
}
const get = (p: string, q?: Record<string, string>) => call('GET', p, q);
const post = (p: string, b: unknown) => call('POST', p, undefined, b);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ok = (e: Envelope) => e.code === '00000';
const fmt = (e: Envelope) => `${e.code} ${e.msg}`;
/** data may be an array / {list} / bare object; all three accepted */
const rowsOf = (d: unknown): Row[] => {
  if (Array.isArray(d)) return d as Row[];
  if (d && typeof d === 'object') {
    const v = (d as Row).list;
    if (Array.isArray(v)) return v as Row[];
    return [d as Row];
  }
  return [];
};

interface Result {
  id: string;
  name: string;
  verdict: '✅' | '❌' | '⚠️' | '❓';
  detail: string;
  raw?: unknown;
}
const results: Result[] = [];
const record = (r: Result) => {
  results.push(r);
  console.log(`${r.verdict} [${r.id}] ${r.name}\n      ${r.detail}`);
};

// ---------------- Cleanup ledger ----------------
const myOrders: string[] = [];
const myStrategies: string[] = [];
let openedQty = 0;
const cancelOrder = async (orderId: string) => {
  const e = await post('/api/v3/trade/cancel-order', {
    category: CATEGORY,
    orderId,
  });
  if (!ok(e)) console.log(`    ⚠️ 撤单 ${orderId}：${fmt(e)}`);
};
const cancelStrategy = async (orderId: string) => {
  const e = await post('/api/v3/trade/cancel-strategy-order', { orderId });
  if (!ok(e)) console.log(`    ⚠️ 撤策略 ${orderId}：${fmt(e)}`);
};

// ---------------- Contract params / market data / account ----------------
const meta =
  rowsOf(
    (
      await get('/api/v3/market/instruments', {
        category: CATEGORY,
        symbol: SYMBOL,
      })
    ).data,
  )[0] ?? {};
const tickSz = Number(meta.priceMultiplier ?? 0.01);
const qtyStep = Number(meta.quantityMultiplier ?? 0.01);
const minQty = Number(meta.minOrderQty ?? 0.01);
const minAmount = Number(meta.minOrderAmount ?? 5);
const tk =
  rowsOf(
    (
      await get('/api/v3/market/tickers', {
        category: CATEGORY,
        symbol: SYMBOL,
      })
    ).data,
  )[0] ?? {};
const last = Number(tk.lastPrice);
const mark = Number(tk.markPrice ?? tk.lastPrice);
if (!(last > 0)) throw new Error(`拿不到 ${SYMBOL} 现价`);
const pxDp = String(tickSz).split('.')[1]?.length ?? 0;
const qtyDp = String(qtyStep).split('.')[1]?.length ?? 0;
const px = (v: number) => (Math.round(v / tickSz) * tickSz).toFixed(pxDp);
const qtyFmt = (v: number) => v.toFixed(qtyDp);
/**
 * One "unit": passes both minOrderQty and minOrderAmount (with 15% margin)
 */
const unitFor = (price: number) => {
  const need = Math.max(minQty, (minAmount * 1.15) / price);
  return Math.ceil(need / qtyStep) * qtyStep;
};
const settings = rowsOf((await get('/api/v3/account/settings')).data)[0] ?? {};
const hedge = settings.holdMode === 'hedge_mode';
const posLong = hedge ? { posSide: 'long' } : {};
const posBefore = rowsOf(
  (
    await get('/api/v3/position/current-position', {
      category: CATEGORY,
      symbol: SYMBOL,
    })
  ).data,
);
console.log(
  `=== Bitget 模拟盘 account=${account.id} holdMode=${settings.holdMode} accountMode=${settings.accountMode}\n` +
    `    ${SYMBOL} last=${last} mark=${mark} tick=${tickSz} qtyStep=${qtyStep} minQty=${minQty} minAmount=${minAmount}\n` +
    `    既有仓位：${posBefore.map((p) => `${p.posSide} ${p.total}@${p.avgPrice}`).join(', ') || '无'} ===\n`,
);

const ENTRY = px(last * 0.6);
const TP1 = px(last * 1.3);
const TP2 = px(last * 1.4);
const SL1 = px(last * 0.5);
const P_TP1 = px(mark * 1.3);
const P_TP2 = px(mark * 1.4);
const P_SL1 = px(mark * 0.7);
const P_SL2 = px(mark * 0.65);
const P_ACT = px(mark * 1.2);
const clid = (t: string) => `pm${t}${Date.now().toString(36)}`.slice(0, 32);

async function placeLimit(tag: string, qty: string, extra: Row) {
  const e = await post('/api/v3/trade/place-order', {
    category: CATEGORY,
    symbol: SYMBOL,
    side: 'buy',
    ...posLong,
    orderType: 'limit',
    timeInForce: 'gtc',
    price: ENTRY,
    qty,
    marginMode: 'crossed',
    clientOid: clid(tag),
    ...extra,
  });
  const orderId = e.data?.orderId as string | undefined;
  if (ok(e) && orderId) myOrders.push(orderId);
  return { e, orderId };
}
async function readOrder(orderId: string): Promise<Row | undefined> {
  const e = await get('/api/v3/trade/order-info', {
    category: CATEGORY,
    orderId,
  });
  return rowsOf(e.data)[0];
}
const presetOf = (o: Row | undefined) =>
  o
    ? `{tp=${o.takeProfit || '-'}(${o.tpTriggerBy || '-'},${o.tpOrderType || '-'},${o.tpLimitPrice || '-'}) sl=${o.stopLoss || '-'}(${o.slTriggerBy || '-'},${o.slOrderType || '-'},${o.slLimitPrice || '-'}) price=${o.price} qty=${o.qty}}`
    : '（读不到）';

async function listStrategies(type?: string): Promise<Row[]> {
  const q: Record<string, string> = { category: CATEGORY };
  if (type) q.type = type;
  let e = await get('/api/v3/trade/unfilled-strategy-orders', q);
  if (!ok(e)) {
    q.category = CATEGORY.toLowerCase();
    e = await get('/api/v3/trade/unfilled-strategy-orders', q);
  }
  if (!ok(e)) console.log(`    ⚠️ 读策略单列表失败：${fmt(e)}`);
  return rowsOf(e.data).filter((r) => r.symbol === SYMBOL);
}
const stratOf = (r: Row) => {
  const ts = r.trailingStopParams?.[0];
  return `{id=${r.orderId} type=${r.type ?? '-'} status=${r.status} qty=${r.qty} posSide=${r.posSide} mode=${r.tpslMode ?? '-'} tp=${r.takeProfit || '-'}(${r.tpTriggerBy || '-'}) sl=${r.stopLoss || '-'}(${r.slTriggerBy || '-'})${ts ? ` trail={act=${ts.activationPrice}(${ts.activationType}) ${ts.trailType}=${ts.trailVariance} pre=${ts.preOrderType}}` : ''}}`;
};
async function placeStrategy(body: Row) {
  const e = await post('/api/v3/trade/place-strategy-order', {
    category: CATEGORY,
    symbol: SYMBOL,
    marginMode: 'crossed',
    side: 'sell',
    ...posLong,
    ...body,
  });
  const orderId = e.data?.orderId as string | undefined;
  if (ok(e) && orderId) myStrategies.push(orderId);
  return { e, orderId };
}
async function findStrategy(orderId: string, type?: string) {
  for (const t of type ? [type] : ['tpsl', 'trailing_stop', 'trigger', 'oco']) {
    const rows = await listStrategies(t);
    const hit = rows.find((r) => r.orderId === orderId);
    if (hit) return { ...hit, type: t };
  }
  return undefined;
}

const unit = unitFor(last);
const UNIT = qtyFmt(unit);

try {
  // =====================================================================
  // A. Order carrier: place-order presets
  // =====================================================================
  if (SECTIONS.has('order')) {
    console.log(
      '\n--- A. 委托载体（place-order 预设 takeProfit/stopLoss） ---',
    );
    {
      const { e, orderId } = await placeLimit('a1', UNIT, {
        takeProfit: TP1,
        tpTriggerBy: 'mark',
        tpOrderType: 'market',
        stopLoss: SL1,
        slTriggerBy: 'market',
        slOrderType: 'market',
      });
      const o = orderId ? await readOrder(orderId) : undefined;
      record({
        id: 'A1',
        name: '委托：预设止盈+止损（市价执行，tp 按 mark、sl 按 market）',
        verdict: ok(e) && o?.takeProfit ? '✅' : '❌',
        detail: `${fmt(e)} 回读 ${presetOf(o)}`,
      });
    }
    for (const [id, name, extra] of [
      ['A2a', '委托：只预设止盈', { takeProfit: TP1, tpOrderType: 'market' }],
      ['A2b', '委托：只预设止损', { stopLoss: SL1, slOrderType: 'market' }],
      [
        'A3',
        '委托：限价止盈（tpOrderType=limit + tpLimitPrice）+ 市价止损',
        {
          takeProfit: TP1,
          tpOrderType: 'limit',
          tpLimitPrice: px(last * 1.29),
          stopLoss: SL1,
          slOrderType: 'market',
        },
      ],
    ] as const) {
      const { e, orderId } = await placeLimit(id, UNIT, extra as Row);
      const o = orderId ? await readOrder(orderId) : undefined;
      record({
        id,
        name,
        verdict: ok(e) ? '✅' : '❌',
        detail: `${fmt(e)} 回读 ${presetOf(o)}`,
      });
    }
    // A4 structure probe: preset fields have no second level / callback /
    // activation — what happens if we stuff them in (ignored = inexpressible)
    {
      const { e, orderId } = await placeLimit('a4', UNIT, {
        takeProfit: TP1,
        tpOrderType: 'market',
        stopLoss: SL1,
        slOrderType: 'market',
        tpslMode: 'partial',
        trailVariance: '0.05',
        callbackRatio: '0.05',
        activationPrice: P_ACT,
        takeProfit2: TP2,
      });
      const o = orderId ? await readOrder(orderId) : undefined;
      record({
        id: 'A4',
        name: '委托：预设里塞入 tpslMode/trailVariance/callbackRatio/activationPrice/takeProfit2（未知字段）',
        verdict: ok(e) ? '⚠️' : '✅',
        detail: `${fmt(e)}${ok(e) ? '（照常受理：未知字段被静默忽略，委托载体上无法表达分批/移动）' : ''} 回读 ${presetOf(o)} keys=${
          Object.keys(o ?? {})
            .filter((k) =>
              /trail|callback|activation|tpsl|takeProfit2/i.test(k),
            )
            .join(',') || '无'
        }`,
      });
    }
    // A5 invalid-value control: tpTriggerBy=bogus
    {
      const { e } = await placeLimit('a5', UNIT, {
        takeProfit: TP1,
        tpTriggerBy: 'bogus_src',
      });
      record({
        id: 'A5',
        name: '委托：tpTriggerBy=bogus_src（非法对照）',
        verdict: ok(e) ? '⚠️' : '✅',
        detail: fmt(e),
      });
      const { e: e2 } = await placeLimit('a5b', UNIT, { takeProfit: SL1 });
      record({
        id: 'A5b',
        name: '委托：买单预设止盈价低于委托价（方向错，应拒）',
        verdict: ok(e2) ? '⚠️' : '✅',
        detail: fmt(e2),
      });
    }
  }

  // =====================================================================
  // B. Amend order presets (modify-order)
  // =====================================================================
  if (SECTIONS.has('amend')) {
    console.log('\n--- B. 改委托预设（modify-order） ---');
    const { e, orderId } = await placeLimit('b0', UNIT, {
      takeProfit: TP1,
      tpOrderType: 'market',
    });
    if (ok(e) && orderId) {
      const m1 = await post('/api/v3/trade/modify-order', {
        category: CATEGORY,
        orderId,
        takeProfit: TP2,
      });
      record({
        id: 'B1',
        name: '改委托：只改 takeProfit、不动价与量（已知 25571）',
        verdict: ok(m1) ? '⚠️' : '✅',
        detail: fmt(m1),
      });
      const m1b = await post('/api/v3/trade/modify-order', {
        category: CATEGORY,
        orderId,
        takeProfit: TP2,
        qty: UNIT,
        price: ENTRY,
      });
      record({
        id: 'B1b',
        name: '改委托：改 takeProfit 并原样回送 price/qty',
        verdict: ok(m1b) ? '⚠️' : '✅',
        detail: fmt(m1b),
      });
      const newPx = px(last * 0.61);
      const m2 = await post('/api/v3/trade/modify-order', {
        category: CATEGORY,
        orderId,
        takeProfit: TP2,
        price: newPx,
        qty: UNIT,
      });
      await sleep(500);
      let o = await readOrder(orderId);
      record({
        id: 'B2',
        name: '改委托：改 takeProfit 且真的改价',
        verdict: ok(m2) && o?.takeProfit === TP2 ? '✅' : '❌',
        detail: `${fmt(m2)} 回读 ${presetOf(o)}`,
      });
      const m3 = await post('/api/v3/trade/modify-order', {
        category: CATEGORY,
        orderId,
        stopLoss: SL1,
        slOrderType: 'market',
        price: px(last * 0.62),
        qty: UNIT,
      });
      await sleep(500);
      o = await readOrder(orderId);
      record({
        id: 'B3',
        name: '改委托：给只有止盈的委托加止损（连带改价）',
        verdict: ok(m3) && o?.stopLoss ? '✅' : '❌',
        detail: `${fmt(m3)} 回读 ${presetOf(o)}`,
      });
      const m4 = await post('/api/v3/trade/modify-order', {
        category: CATEGORY,
        orderId,
        takeProfit: '0',
        price: px(last * 0.63),
        qty: UNIT,
      });
      await sleep(500);
      o = await readOrder(orderId);
      record({
        id: 'B4',
        name: '改委托：takeProfit=0 删止盈（止损应保留，连带改价）',
        verdict: ok(m4) ? '✅' : '❌',
        detail: `${fmt(m4)} 回读 ${presetOf(o)}`,
      });
      const m5 = await post('/api/v3/trade/modify-order', {
        category: CATEGORY,
        orderId,
        tpTriggerBy: 'bogus_src',
        price: px(last * 0.64),
        qty: UNIT,
      });
      record({
        id: 'B5',
        name: '改委托：tpTriggerBy=bogus_src（非法对照）',
        verdict: ok(m5) ? '⚠️' : '✅',
        detail: fmt(m5),
      });
    } else {
      record({
        id: 'B0',
        name: '改委托：铺底单没挂上',
        verdict: '❓',
        detail: fmt(e),
      });
    }
    for (const id of myOrders.splice(0)) await cancelOrder(id);
  }

  // =====================================================================
  // C. Strategy orders with no position (simulating "order only, not yet
  //    filled")
  // =====================================================================
  if (SECTIONS.has('nopos')) {
    console.log('\n--- C. 无仓位时挂策略单（对应「委托未成交」阶段） ---');
    const hasLong = posBefore.some(
      (p) => p.posSide === 'long' && Number(p.total) > 0,
    );
    if (hasLong) {
      record({
        id: 'C0',
        name: '账户已有该合约多仓，本段结论不成立，跳过',
        verdict: '❓',
        detail: '',
      });
    } else {
      const c1 = await placeStrategy({
        type: 'tpsl',
        qty: UNIT,
        takeProfit: P_TP1,
        tpOrderType: 'market',
        stopLoss: P_SL1,
        slOrderType: 'market',
      });
      record({
        id: 'C1',
        name: '无仓位：tpsl（full）止盈+止损',
        verdict: ok(c1.e) ? '⚠️' : '✅',
        detail: `${fmt(c1.e)}${ok(c1.e) ? '（居然受理了）' : ''}`,
      });
      const c2 = await placeStrategy({
        type: 'tpsl',
        tpslMode: 'partial',
        qty: UNIT,
        takeProfit: P_TP1,
        tpOrderType: 'market',
      });
      record({
        id: 'C2',
        name: '无仓位：tpsl（partial）只止盈',
        verdict: ok(c2.e) ? '⚠️' : '✅',
        detail: fmt(c2.e),
      });
      const c3 = await placeStrategy({
        type: 'trailing_stop',
        qty: UNIT,
        trailingStopParams: [
          {
            activationPrice: P_ACT,
            activationType: 'mark',
            trailType: 'ratio',
            trailVariance: '0.05',
            preOrderType: 'market',
          },
        ],
      });
      record({
        id: 'C3',
        name: '无仓位：trailing_stop（卖出/平多方向）',
        verdict: ok(c3.e) ? '⚠️' : '✅',
        detail: `${fmt(c3.e)}${ok(c3.e) ? '（受理：无仓位也能挂移动止损？回读见下）' : ''}`,
      });
      if (c3.orderId) {
        await sleep(500);
        const row = await findStrategy(c3.orderId, 'trailing_stop');
        record({
          id: 'C3-read',
          name: '无仓位：trailing_stop 回读',
          verdict: row ? '✅' : '❓',
          detail: row ? stratOf(row) : '列表里没有',
        });
      }
      const c4 = await placeStrategy({
        type: 'trailing_stop',
        side: 'buy',
        qty: UNIT,
        trailingStopParams: [
          {
            activationPrice: px(mark * 1.2),
            activationType: 'mark',
            trailType: 'ratio',
            trailVariance: '0.05',
            preOrderType: 'market',
          },
        ],
      });
      record({
        id: 'C4',
        name: '无仓位：trailing_stop 开仓方向（buy/long，激活价在上方）',
        verdict: ok(c4.e) ? '✅' : '❌',
        detail: `${fmt(c4.e)}（能受理 = trailing_stop 本质是「带激活价的跟踪委托」，不绑定仓位）`,
      });
      // Can a plan order carry preset TP/SL?
      const c5 = await placeStrategy({
        type: 'trigger',
        side: 'buy',
        qty: UNIT,
        triggerBy: 'mark',
        triggerPrice: px(last * 0.7),
        triggerOrderType: 'market',
        takeProfit: TP1,
        tpTriggerBy: 'mark',
        tpOrderType: 'market',
        stopLoss: SL1,
        slOrderType: 'market',
      });
      let echo = '';
      if (c5.orderId) {
        await sleep(500);
        const row = await findStrategy(c5.orderId, 'trigger');
        echo = ` 回读 ${row ? stratOf(row) : '（列表里没有）'}`;
      }
      record({
        id: 'C5',
        name: '无仓位：计划委托（trigger）带 takeProfit/stopLoss 预设',
        verdict: ok(c5.e) ? '✅' : '❌',
        detail: `${fmt(c5.e)}${echo}`,
      });
      const c6 = await placeStrategy({
        type: 'trigger',
        side: 'buy',
        qty: UNIT,
        triggerBy: 'mark',
        triggerPrice: px(last * 0.7),
        triggerOrderType: 'market',
        takeProfit: TP1,
        tpTriggerBy: 'bogus_src',
      });
      record({
        id: 'C6',
        name: '无仓位：计划委托带 tpTriggerBy=bogus_src（校验对照）',
        verdict: ok(c6.e) ? '⚠️' : '✅',
        detail: `${fmt(c6.e)}${ok(c6.e) ? '（受理：说明 trigger 变体根本不解析 tp 字段，C5 的「受理」不算数）' : ''}`,
      });
      for (const id of myStrategies.splice(0)) await cancelStrategy(id);
    }
  }

  // =====================================================================
  // D. Position carrier: open a minimal long, then place tpsl / trailing_stop,
  //    and amend
  // =====================================================================
  if (SECTIONS.has('position')) {
    console.log(
      '\n--- D. 持仓载体（place-strategy-order tpsl / trailing_stop） ---',
    );
    const Q = qtyFmt(unit * 3);
    const openE = await post('/api/v3/trade/place-order', {
      category: CATEGORY,
      symbol: SYMBOL,
      side: 'buy',
      ...posLong,
      orderType: 'market',
      qty: Q,
      marginMode: 'crossed',
      clientOid: clid('open'),
    });
    if (!ok(openE)) throw new Error(`市价开仓失败：${fmt(openE)}`);
    openedQty = unit * 3;
    await sleep(2000);
    const pos = rowsOf(
      (
        await get('/api/v3/position/current-position', {
          category: CATEGORY,
          symbol: SYMBOL,
        })
      ).data,
    ).find((p) => p.posSide === 'long' || !hedge);
    console.log(
      `  已开多仓 ${Q}（仓位 total=${pos?.total} avg=${pos?.avgPrice} frozen=${pos?.frozen}）`,
    );

    const d1 = await placeStrategy({
      type: 'tpsl',
      qty: Q,
      takeProfit: P_TP1,
      tpTriggerBy: 'mark',
      tpOrderType: 'market',
      stopLoss: P_SL1,
      slTriggerBy: 'mark',
      slOrderType: 'market',
    });
    record({
      id: 'D1',
      name: '持仓：tpsl full 止盈+止损',
      verdict: ok(d1.e) ? '✅' : '❌',
      detail: fmt(d1.e),
    });
    const d1b = await placeStrategy({
      type: 'tpsl',
      qty: Q,
      takeProfit: P_TP2,
      tpOrderType: 'market',
      stopLoss: P_SL2,
      slOrderType: 'market',
    });
    record({
      id: 'D1b',
      name: '持仓：同仓第二张 tpsl full（价不同）',
      verdict: ok(d1b.e) ? '⚠️' : '✅',
      detail: `${fmt(d1b.e)}${ok(d1b.e) ? '（受理：全平止盈止损可叠多张）' : ''}`,
    });
    const d2a = await placeStrategy({
      type: 'tpsl',
      tpslMode: 'partial',
      qty: UNIT,
      takeProfit: P_TP1,
      tpOrderType: 'market',
    });
    record({
      id: 'D2a',
      name: '持仓：tpsl partial 第 1 档止盈 qty=1u',
      verdict: ok(d2a.e) ? '✅' : '❌',
      detail: fmt(d2a.e),
    });
    const d2b = await placeStrategy({
      type: 'tpsl',
      tpslMode: 'partial',
      qty: UNIT,
      takeProfit: P_TP2,
      tpOrderType: 'market',
    });
    record({
      id: 'D2b',
      name: '持仓：tpsl partial 第 2 档止盈 qty=1u（价不同）',
      verdict: ok(d2b.e) ? '✅' : '❌',
      detail: fmt(d2b.e),
    });
    const d2c = await placeStrategy({
      type: 'tpsl',
      tpslMode: 'partial',
      qty: UNIT,
      stopLoss: P_SL1,
      slOrderType: 'market',
    });
    record({
      id: 'D2c',
      name: '持仓：tpsl partial 分批止损第 1 档 qty=1u',
      verdict: ok(d2c.e) ? '✅' : '❌',
      detail: fmt(d2c.e),
    });
    const d2d = await placeStrategy({
      type: 'tpsl',
      tpslMode: 'partial',
      qty: UNIT,
      stopLoss: P_SL2,
      slOrderType: 'market',
    });
    record({
      id: 'D2d',
      name: '持仓：tpsl partial 分批止损第 2 档 qty=1u（价不同）',
      verdict: ok(d2d.e) ? '✅' : '❌',
      detail: fmt(d2d.e),
    });
    const d2e = await placeStrategy({
      type: 'tpsl',
      tpslMode: 'partial',
      qty: qtyFmt(unit * 6),
      takeProfit: P_TP2,
      tpOrderType: 'market',
    });
    record({
      id: 'D2e',
      name: '持仓：tpsl partial qty 超过持仓量（挡不挡超卖）',
      verdict: ok(d2e.e) ? '⚠️' : '✅',
      detail: fmt(d2e.e),
    });
    const d2f = await placeStrategy({
      type: 'tpsl',
      tpslMode: 'partial',
      qty: UNIT,
      takeProfit: P_TP1,
      tpOrderType: 'market',
      stopLoss: P_SL1,
      slOrderType: 'market',
    });
    record({
      id: 'D2f',
      name: '持仓：tpsl partial 一张里同时 tp+sl',
      verdict: ok(d2f.e) ? '✅' : '❌',
      detail: fmt(d2f.e),
    });
    // trailing
    const d3 = await placeStrategy({
      type: 'trailing_stop',
      qty: Q,
      trailingStopParams: [
        {
          activationPrice: P_ACT,
          activationType: 'mark',
          trailType: 'ratio',
          trailVariance: '0.05',
          preOrderType: 'market',
        },
      ],
    });
    record({
      id: 'D3',
      name: '持仓：trailing_stop 全量（ratio 0.05 + 激活价），与 tpsl 共存',
      verdict: ok(d3.e) ? '✅' : '❌',
      detail: fmt(d3.e),
    });
    const d3b = await placeStrategy({
      type: 'trailing_stop',
      qty: UNIT,
      trailingStopParams: [
        {
          activationPrice: px(mark * 1.25),
          activationType: 'market',
          trailType: 'ratio',
          trailVariance: '5',
          preOrderType: 'market',
        },
      ],
    });
    record({
      id: 'D3b',
      name: '持仓：trailing_stop trailVariance=5（单位探针：5 是 5% 还是 500%）',
      verdict: ok(d3b.e) ? '✅' : '❌',
      detail: fmt(d3b.e),
    });
    const d3c = await placeStrategy({
      type: 'trailing_stop',
      qty: UNIT,
      trailingStopParams: [
        {
          activationPrice: px(mark * 1.25),
          activationType: 'mark',
          trailType: 'distance',
          trailVariance: px(mark * 0.02),
          preOrderType: 'market',
        },
      ],
    });
    record({
      id: 'D3c',
      name: '持仓：trailing_stop 按价距（distance），第三张移动',
      verdict: ok(d3c.e) ? '✅' : '❌',
      detail: fmt(d3c.e),
    });
    const d3d = await placeStrategy({
      type: 'trailing_stop',
      qty: UNIT,
      trailingStopParams: [
        {
          activationType: 'mark',
          trailType: 'ratio',
          trailVariance: '0.05',
          preOrderType: 'market',
        },
      ],
    });
    record({
      id: 'D3d',
      name: '持仓：trailing_stop 不带激活价（文档必填）',
      verdict: ok(d3d.e) ? '⚠️' : '✅',
      detail: fmt(d3d.e),
    });
    const d3e = await placeStrategy({
      type: 'trailing_stop',
      qty: UNIT,
      trailingStopParams: [
        {
          activationPrice: P_ACT,
          activationType: 'mark',
          trailType: 'ratio',
          trailVariance: 'abc',
          preOrderType: 'market',
        },
      ],
    });
    record({
      id: 'D3e',
      name: '持仓：trailing_stop trailVariance=abc（非法对照）',
      verdict: ok(d3e.e) ? '⚠️' : '✅',
      detail: fmt(d3e.e),
    });
    const d3f = await placeStrategy({
      type: 'trailing_stop',
      qty: UNIT,
      trailingStopParams: [
        {
          activationPrice: P_ACT,
          activationType: 'index',
          trailType: 'ratio',
          trailVariance: '0.05',
          preOrderType: 'market',
        },
      ],
    });
    record({
      id: 'D3f',
      name: '持仓：trailing_stop activationType=index（文档只写两源）',
      verdict: ok(d3f.e) ? '✅' : '❌',
      detail: fmt(d3f.e),
    });
    const d3g = await placeStrategy({
      type: 'trailing_stop',
      qty: UNIT,
      trailingStopParams: [
        {
          activationPrice: px(mark * 0.8),
          activationType: 'mark',
          trailType: 'ratio',
          trailVariance: '0.3',
          preOrderType: 'market',
        },
      ],
    });
    record({
      id: 'D3g',
      name: '持仓：trailing_stop 激活价低于现价（卖出方向；回调 30% 不会触发）',
      verdict: ok(d3g.e) ? '✅' : '⚠️',
      detail: fmt(d3g.e),
    });
    const d3h = await placeStrategy({
      type: 'trailing_stop',
      qty: UNIT,
      trailingStopParams: [
        {
          activationPrice: P_ACT,
          activationType: 'mark',
          trailType: 'ratio',
          trailVariance: '0.05',
          preOrderType: 'limit',
          preOrderPrice: px(mark * 1.1),
        },
      ],
    });
    record({
      id: 'D3h',
      name: '持仓：trailing_stop 触发后限价（preOrderType=limit）',
      verdict: ok(d3h.e) ? '✅' : '❌',
      detail: fmt(d3h.e),
    });
    const d3i = await placeStrategy({
      type: 'trailing_stop',
      qty: UNIT,
      reduceOnly: 'yes',
      trailingStopParams: [
        {
          activationPrice: P_ACT,
          activationType: 'mark',
          trailType: 'ratio',
          trailVariance: '0.05',
          preOrderType: 'market',
        },
      ],
    });
    record({
      id: 'D3i',
      name: '持仓：trailing_stop 带 reduceOnly=yes（双向持仓下）',
      verdict: ok(d3i.e) ? '✅' : '⚠️',
      detail: fmt(d3i.e),
    });

    await sleep(800);
    const tpslRows = await listStrategies('tpsl');
    const trailRows = await listStrategies('trailing_stop');
    const mineT = tpslRows.filter((r) => myStrategies.includes(r.orderId));
    const mineR = trailRows.filter((r) => myStrategies.includes(r.orderId));
    record({
      id: 'D-read',
      name: `持仓：回读在途策略单（tpsl ${mineT.length} 张 / trailing_stop ${mineR.length} 张）`,
      verdict: '✅',
      detail: `\n      ${[...mineT.map(stratOf), ...mineR.map((r) => stratOf({ ...r, type: 'trailing_stop' }))].join('\n      ')}`,
      raw: { tpsl: mineT, trailing: mineR },
    });
    const posAfter = rowsOf(
      (
        await get('/api/v3/position/current-position', {
          category: CATEGORY,
          symbol: SYMBOL,
        })
      ).data,
    ).find((p) => p.posSide === 'long' || !hedge);
    record({
      id: 'D-pos',
      name: '持仓：挂满策略单后仓位的 available/frozen（策略单占不占仓位）',
      verdict: '✅',
      detail: `total=${posAfter?.total} available=${posAfter?.available} frozen=${posAfter?.frozen}`,
    });

    // Amend
    console.log('\n--- D4. 改策略单（modify-strategy-order） ---');
    if (d1.orderId) {
      const m = await post('/api/v3/trade/modify-strategy-order', {
        orderId: d1.orderId,
        qty: Q,
        takeProfit: P_TP2,
      });
      await sleep(500);
      let row = await findStrategy(d1.orderId, 'tpsl');
      record({
        id: 'D4a',
        name: '改策略：tpsl full 只改止盈价（止损应原样）',
        verdict:
          ok(m) && row?.takeProfit === P_TP2 && row?.stopLoss ? '✅' : '❌',
        detail: `${fmt(m)} 回读 ${row ? stratOf(row) : '（没了）'}`,
      });
      const m2 = await post('/api/v3/trade/modify-strategy-order', {
        orderId: d1.orderId,
        qty: Q,
        takeProfit: '0',
      });
      await sleep(500);
      row = await findStrategy(d1.orderId, 'tpsl');
      record({
        id: 'D4b',
        name: '改策略：tpsl full takeProfit=0 能不能删止盈腿',
        verdict: ok(m2) ? '✅' : '❌',
        detail: `${fmt(m2)} 回读 ${row ? stratOf(row) : '（没了）'}`,
      });
      const m2b = await post('/api/v3/trade/modify-strategy-order', {
        orderId: d1.orderId,
        qty: Q,
        takeProfit: '',
      });
      await sleep(500);
      row = await findStrategy(d1.orderId, 'tpsl');
      record({
        id: 'D4b2',
        name: '改策略：tpsl full takeProfit=""（空串）',
        verdict: ok(m2b) ? '✅' : '❌',
        detail: `${fmt(m2b)} 回读 ${row ? stratOf(row) : '（没了）'}`,
      });
      const m3 = await post('/api/v3/trade/modify-strategy-order', {
        orderId: d1.orderId,
        qty: Q,
        takeProfit: P_TP1,
        tpOrderType: 'market',
      });
      await sleep(500);
      row = await findStrategy(d1.orderId, 'tpsl');
      record({
        id: 'D4c',
        name: '改策略：tpsl full 给只剩止损的单加回止盈',
        verdict: ok(m3) ? '✅' : '❌',
        detail: `${fmt(m3)} 回读 ${row ? stratOf(row) : '（没了）'}`,
      });
    }
    if (d2a.orderId) {
      const m = await post('/api/v3/trade/modify-strategy-order', {
        orderId: d2a.orderId,
        qty: qtyFmt(unit * 2),
        takeProfit: px(mark * 1.32),
      });
      await sleep(500);
      const row = await findStrategy(d2a.orderId, 'tpsl');
      record({
        id: 'D4d',
        name: '改策略：tpsl partial 改 qty 与止盈价',
        verdict: ok(m) ? '✅' : '❌',
        detail: `${fmt(m)} 回读 ${row ? stratOf(row) : '（没了）'}`,
      });
    }
    if (d3.orderId) {
      const m1 = await post('/api/v3/trade/modify-strategy-order', {
        orderId: d3.orderId,
        qty: Q,
        trailingStopParams: [
          {
            activationPrice: px(mark * 1.22),
            activationType: 'mark',
            trailType: 'ratio',
            trailVariance: '0.08',
            preOrderType: 'market',
          },
        ],
      });
      await sleep(500);
      let row = await findStrategy(d3.orderId, 'trailing_stop');
      record({
        id: 'D4e',
        name: '改策略：trailing_stop 送 trailingStopParams 改激活价/回调',
        verdict: ok(m1) ? '✅' : '❌',
        detail: `${fmt(m1)} 回读 ${row ? stratOf(row) : '（没了）'}`,
      });
      const m2 = await post('/api/v3/trade/modify-strategy-order', {
        orderId: d3.orderId,
        qty: Q,
        triggerPrice: px(mark * 1.22),
      });
      await sleep(500);
      row = await findStrategy(d3.orderId, 'trailing_stop');
      record({
        id: 'D4f',
        name: '改策略：trailing_stop 送 triggerPrice（当激活价改）',
        verdict: ok(m2) ? '✅' : '❌',
        detail: `${fmt(m2)} 回读 ${row ? stratOf(row) : '（没了）'}`,
      });
      const m3 = await post('/api/v3/trade/modify-strategy-order', {
        orderId: d3.orderId,
        qty: qtyFmt(unit * 2),
      });
      await sleep(500);
      row = await findStrategy(d3.orderId, 'trailing_stop');
      record({
        id: 'D4g',
        name: '改策略：trailing_stop 只改 qty',
        verdict: ok(m3) ? '✅' : '❌',
        detail: `${fmt(m3)} 回读 ${row ? stratOf(row) : '（没了）'}`,
      });
      const m4 = await post('/api/v3/trade/modify-strategy-order', {
        orderId: d3.orderId,
        qty: Q,
        activationPrice: px(mark * 1.22),
        trailVariance: '0.08',
      });
      await sleep(500);
      row = await findStrategy(d3.orderId, 'trailing_stop');
      record({
        id: 'D4h',
        name: '改策略：trailing_stop 平铺 activationPrice/trailVariance',
        verdict: ok(m4) ? '✅' : '❌',
        detail: `${fmt(m4)} 回读 ${row ? stratOf(row) : '（没了）'}`,
      });
    }
  }

  // =====================================================================
  // E. Controls added after the first round: uniqueness and id behavior of
  //    full tpsl / modify-order sending only presets / diagnosing the payload
  //    shape behind trailing_stop's 400172
  // =====================================================================
  if (SECTIONS.has('round2')) {
    console.log('\n--- E1. modify-order 只送预设字段（不送 price/qty） ---');
    {
      const { e, orderId } = await placeLimit('e1', UNIT, {
        takeProfit: TP1,
        tpOrderType: 'market',
      });
      if (ok(e) && orderId) {
        const tpNew = px(last * 1.35);
        const m = await post('/api/v3/trade/modify-order', {
          category: CATEGORY,
          orderId,
          takeProfit: tpNew,
        });
        await sleep(600);
        let o = await readOrder(orderId);
        record({
          id: 'E1a',
          name: '改委托：只送 takeProfit（不送 price/qty）→ 回读价是否真变了',
          verdict:
            ok(m) && Number(o?.takeProfit) === Number(tpNew) ? '✅' : '❌',
          detail: `${fmt(m)} 期望 tp=${tpNew} 回读 ${presetOf(o)}`,
        });
        const m2 = await post('/api/v3/trade/modify-order', {
          category: CATEGORY,
          orderId,
          stopLoss: SL1,
          slOrderType: 'market',
          slTriggerBy: 'mark',
        });
        await sleep(600);
        o = await readOrder(orderId);
        record({
          id: 'E1b',
          name: '改委托：只送 stopLoss（新增止损，不送 price/qty）',
          verdict: ok(m2) && Number(o?.stopLoss) === Number(SL1) ? '✅' : '❌',
          detail: `${fmt(m2)} 回读 ${presetOf(o)}`,
        });
        const m3 = await post('/api/v3/trade/modify-order', {
          category: CATEGORY,
          orderId,
          tpTriggerBy: 'mark',
        });
        await sleep(600);
        o = await readOrder(orderId);
        record({
          id: 'E1c',
          name: '改委托：只送 tpTriggerBy=mark（换触发源）',
          verdict: ok(m3) && o?.tpTriggerBy === 'mark' ? '✅' : '❌',
          detail: `${fmt(m3)} 回读 ${presetOf(o)}`,
        });
        const m4 = await post('/api/v3/trade/modify-order', {
          category: CATEGORY,
          orderId,
          takeProfit: tpNew,
        });
        record({
          id: 'E1d',
          name: '改委托：只送 takeProfit 且值与当前相同（无变化）',
          verdict: ok(m4) ? '⚠️' : '✅',
          detail: fmt(m4),
        });
        const m5 = await post('/api/v3/trade/modify-order', {
          category: CATEGORY,
          orderId,
          stopLoss: '0',
        });
        await sleep(600);
        o = await readOrder(orderId);
        record({
          id: 'E1e',
          name: '改委托：只送 stopLoss=0 删止损',
          verdict: ok(m5) && !o?.stopLoss ? '✅' : '❌',
          detail: `${fmt(m5)} 回读 ${presetOf(o)}`,
        });
      } else
        record({
          id: 'E1',
          name: '铺底单没挂上',
          verdict: '❓',
          detail: fmt(e),
        });
      for (const id of myOrders.splice(0)) await cancelOrder(id);
    }

    console.log(
      '\n--- E2. 开仓后：full 型 tpsl 的唯一性、trailing_stop 报文形态 ---',
    );
    const Q = qtyFmt(unit * 2);
    const openE = await post('/api/v3/trade/place-order', {
      category: CATEGORY,
      symbol: SYMBOL,
      side: 'buy',
      ...posLong,
      orderType: 'market',
      qty: Q,
      marginMode: 'crossed',
      clientOid: clid('open2'),
    });
    if (!ok(openE)) throw new Error(`市价开仓失败：${fmt(openE)}`);
    openedQty += unit * 2;
    await sleep(2000);
    const ids = (rows: Row[]) =>
      rows
        .map(
          (r) =>
            `${r.orderId}(tp=${r.takeProfit || '-'} sl=${r.stopLoss || '-'} qty=${r.qty})`,
        )
        .join(' ');
    const a = await placeStrategy({
      type: 'tpsl',
      qty: Q,
      takeProfit: P_TP1,
      tpOrderType: 'market',
      stopLoss: P_SL1,
      slOrderType: 'market',
    });
    await sleep(600);
    let list = await listStrategies('tpsl');
    record({
      id: 'E2a',
      name: 'full A 挂上后列表',
      verdict: ok(a.e) ? '✅' : '❌',
      detail: `${fmt(a.e)} 回执 id=${a.orderId}；列表 ${ids(list)}`,
    });
    const b = await placeStrategy({
      type: 'tpsl',
      qty: Q,
      takeProfit: P_TP2,
      tpOrderType: 'market',
      stopLoss: P_SL2,
      slOrderType: 'market',
    });
    await sleep(600);
    list = await listStrategies('tpsl');
    record({
      id: 'E2b',
      name: 'full B 再挂（同仓）→ 列表里 A 还在吗、B 的 id 是新的吗',
      verdict: ok(b.e) ? '✅' : '❌',
      detail: `${fmt(b.e)} 回执 id=${b.orderId}；列表 ${ids(list)}`,
      raw: list,
    });
    if (a.orderId) {
      const c = await post('/api/v3/trade/cancel-strategy-order', {
        orderId: a.orderId,
      });
      await sleep(600);
      list = await listStrategies('tpsl');
      record({
        id: 'E2c',
        name: '按 A 的 id 撤',
        verdict: ok(c) ? '✅' : '❌',
        detail: `${fmt(c)}；列表 ${ids(list)}`,
      });
    }
    if (b.orderId) {
      const c = await post('/api/v3/trade/cancel-strategy-order', {
        orderId: b.orderId,
      });
      await sleep(600);
      list = await listStrategies('tpsl');
      record({
        id: 'E2d',
        name: '按 B 的 id 撤',
        verdict: ok(c) ? '✅' : '❌',
        detail: `${fmt(c)}；列表 ${ids(list)}`,
      });
    }
    myStrategies.splice(0);
    // full and partial coexisting, and whether a full SL can still be placed when
    // the partial staged-TP qty sums to the position size
    const p1 = await placeStrategy({
      type: 'tpsl',
      tpslMode: 'partial',
      qty: UNIT,
      takeProfit: P_TP1,
      tpOrderType: 'market',
    });
    const p2 = await placeStrategy({
      type: 'tpsl',
      tpslMode: 'partial',
      qty: UNIT,
      takeProfit: P_TP2,
      tpOrderType: 'market',
    });
    const f1 = await placeStrategy({
      type: 'tpsl',
      qty: Q,
      stopLoss: P_SL1,
      slOrderType: 'market',
    });
    record({
      id: 'E2e',
      name: 'partial 止盈两档合计=仓位量之后，再挂 full 止损',
      verdict: ok(p1.e) && ok(p2.e) && ok(f1.e) ? '✅' : '❌',
      detail: `p1 ${fmt(p1.e)} / p2 ${fmt(p2.e)} / full-sl ${fmt(f1.e)}`,
    });
    const p3 = await placeStrategy({
      type: 'tpsl',
      tpslMode: 'partial',
      qty: UNIT,
      stopLoss: P_SL2,
      slOrderType: 'market',
    });
    record({
      id: 'E2f',
      name: 'partial 止盈已占满仓位量，再挂 partial 止损 1u（25225？）',
      verdict: ok(p3.e) ? '✅' : '⚠️',
      detail: fmt(p3.e),
    });
    await sleep(500);
    const posNow = rowsOf(
      (
        await get('/api/v3/position/current-position', {
          category: CATEGORY,
          symbol: SYMBOL,
        })
      ).data,
    ).find((p) => p.posSide === 'long' || !hedge);
    record({
      id: 'E2-pos',
      name: '策略单挂满后的仓位 available/frozen',
      verdict: '✅',
      detail: `total=${posNow?.total} available=${posNow?.available} frozen=${posNow?.frozen}`,
    });
    for (const id of myStrategies.splice(0)) await cancelStrategy(id);

    console.log('\n--- E3. trailing_stop 报文形态排查 ---');
    const base = {
      activationPrice: P_ACT,
      activationType: 'mark',
      trailType: 'ratio',
      trailVariance: '0.05',
      preOrderType: 'market',
    };
    const variants: Array<[string, string, Row]> = [
      [
        'E3a',
        'params 为对象而非数组',
        { type: 'trailing_stop', qty: Q, trailingStopParams: base },
      ],
      [
        'E3b',
        '数组 + 不送 marginMode',
        {
          type: 'trailing_stop',
          qty: Q,
          trailingStopParams: [base],
          marginMode: undefined,
        },
      ],
      [
        'E3c',
        '对象 + 不送 marginMode/posSide',
        {
          type: 'trailing_stop',
          qty: Q,
          trailingStopParams: base,
          marginMode: undefined,
          posSide: undefined,
        },
      ],
      ['E3d', '字段平铺到顶层', { type: 'trailing_stop', qty: Q, ...base }],
      [
        'E3e',
        '对象 + reduceOnly=yes',
        {
          type: 'trailing_stop',
          qty: Q,
          reduceOnly: 'yes',
          trailingStopParams: base,
        },
      ],
      [
        'E3f',
        '对象 + activationType=market + trailVariance=5',
        {
          type: 'trailing_stop',
          qty: Q,
          trailingStopParams: {
            ...base,
            activationType: 'market',
            trailVariance: '5',
          },
        },
      ],
      [
        'E3g',
        '对象 + 不送 preOrderType',
        {
          type: 'trailing_stop',
          qty: Q,
          trailingStopParams: {
            activationPrice: P_ACT,
            activationType: 'mark',
            trailType: 'ratio',
            trailVariance: '0.05',
          },
        },
      ],
      [
        'E3h',
        '对象 + trailType=distance',
        {
          type: 'trailing_stop',
          qty: Q,
          trailingStopParams: {
            ...base,
            trailType: 'distance',
            trailVariance: px(mark * 0.02),
          },
        },
      ],
      [
        'E3i',
        'oco 变体（对照 oneOf 数组/对象的写法）ocoParams 数组',
        {
          type: 'oco',
          qty: Q,
          ocoParams: [
            {
              ocoLimitPrice: P_TP1,
              ocoTriggerPrice: P_SL1,
              ocoOrderType: 'market',
            },
          ],
        },
      ],
      [
        'E3j',
        'oco 变体 ocoParams 对象',
        {
          type: 'oco',
          qty: Q,
          ocoParams: {
            ocoLimitPrice: P_TP1,
            ocoTriggerPrice: P_SL1,
            ocoOrderType: 'market',
          },
        },
      ],
    ];
    for (const [id, name, body] of variants) {
      const clean: Row = {};
      for (const [k, v] of Object.entries(body))
        if (v !== undefined) clean[k] = v;
      const e = await post('/api/v3/trade/place-strategy-order', {
        category: CATEGORY,
        symbol: SYMBOL,
        marginMode: 'crossed',
        side: 'sell',
        ...posLong,
        ...clean,
        ...('marginMode' in body && body.marginMode === undefined
          ? { marginMode: undefined }
          : {}),
        ...('posSide' in body && body.posSide === undefined
          ? { posSide: undefined }
          : {}),
      });
      const orderId = e.data?.orderId as string | undefined;
      if (ok(e) && orderId) myStrategies.push(orderId);
      let echo = '';
      if (ok(e) && orderId) {
        await sleep(600);
        const row = await findStrategy(orderId, body.type as string);
        echo = ` 回读 ${row ? JSON.stringify(row) : '（列表里没有）'}`;
      }
      record({
        id,
        name: `trailing/oco 形态：${name}`,
        verdict: ok(e) ? '✅' : '❌',
        detail: `${fmt(e)}${echo}`,
      });
    }
    // If some trailing form got placed: try amend and cancel
    const trailing = myStrategies.slice();
    if (trailing.length) {
      const id0 = trailing[0];
      const m = await post('/api/v3/trade/modify-strategy-order', {
        orderId: id0,
        qty: Q,
        trailingStopParams: { ...base, trailVariance: '0.08' },
      });
      await sleep(600);
      const row = await findStrategy(id0, 'trailing_stop');
      record({
        id: 'E3-mod',
        name: 'trailing_stop 改（对象形态送 trailingStopParams）',
        verdict: ok(m) ? '✅' : '❌',
        detail: `${fmt(m)} 回读 ${row ? JSON.stringify(row.trailingStopParams ?? row) : '（没了）'}`,
      });
    }
    for (const id of myStrategies.splice(0)) await cancelStrategy(id);
  }

  // =====================================================================
  // F. Follow-up tests after trailing_stop's shape is settled (object form +
  //    percent units)
  // =====================================================================
  if (SECTIONS.has('round3')) {
    console.log(
      '\n--- F. trailing_stop 定形后：无仓位 / 触发源 / 幅度范围 / 附带字段 / 改撤 ---',
    );
    const T = (over: Row = {}) => ({
      activationPrice: P_ACT,
      activationType: 'market',
      trailType: 'ratio',
      trailVariance: '5',
      preOrderType: 'market',
      ...over,
    });
    const tryTrail = async (
      id: string,
      name: string,
      body: Row,
      expectOk = true,
    ) => {
      const r = await placeStrategy({
        type: 'trailing_stop',
        qty: UNIT,
        ...body,
      });
      let echo = '';
      if (ok(r.e) && r.orderId) {
        await sleep(600);
        const row = await findStrategy(r.orderId, 'trailing_stop');
        echo = ` 回读 ${row ? `status=${row.status} qty=${row.qty} posSide=${row.posSide} params=${JSON.stringify(row.trailingStopParams)}` : '（列表里没有）'}`;
      }
      record({
        id,
        name,
        verdict: expectOk ? (ok(r.e) ? '✅' : '❌') : ok(r.e) ? '⚠️' : '✅',
        detail: `${fmt(r.e)}${echo}`,
      });
      return r;
    };
    const hasLong = posBefore.some(
      (p) => p.posSide === 'long' && Number(p.total) > 0,
    );
    if (!hasLong) {
      await tryTrail(
        'F0a',
        '无仓位：trailing_stop 平多方向（对象形态，5%）',
        { trailingStopParams: T() },
        false,
      );
      await tryTrail('F0b', '无仓位：trailing_stop 开仓方向 buy', {
        side: 'buy',
        trailingStopParams: T({ activationPrice: px(mark * 0.8) }),
      });
      for (const id of myStrategies.splice(0)) await cancelStrategy(id);
    }
    const Q = qtyFmt(unit * 2);
    const openE = await post('/api/v3/trade/place-order', {
      category: CATEGORY,
      symbol: SYMBOL,
      side: 'buy',
      ...posLong,
      orderType: 'market',
      qty: Q,
      marginMode: 'crossed',
      clientOid: clid('open3'),
    });
    if (!ok(openE)) throw new Error(`市价开仓失败：${fmt(openE)}`);
    openedQty += unit * 2;
    await sleep(2000);
    await tryTrail('F1a', '持仓：activationType=mark（5%）', {
      trailingStopParams: T({ activationType: 'mark' }),
    });
    await tryTrail('F1b', '持仓：activationType=index', {
      trailingStopParams: T({ activationType: 'index' }),
    });
    await tryTrail(
      'F1c',
      '持仓：activationType=bogus（非法对照）',
      { trailingStopParams: T({ activationType: 'bogus' }) },
      false,
    );
    await tryTrail('F2a', '持仓：trailVariance=0.1（0.1%）', {
      trailingStopParams: T({ trailVariance: '0.1' }),
    });
    await tryTrail(
      'F2b',
      '持仓：trailVariance=0.09',
      { trailingStopParams: T({ trailVariance: '0.09' }) },
      false,
    );
    await tryTrail('F2c', '持仓：trailVariance=10', {
      trailingStopParams: T({ trailVariance: '10' }),
    });
    await tryTrail('F2d', '持仓：trailVariance=10.5（是否只收整数/一位小数）', {
      trailingStopParams: T({ trailVariance: '10.5' }),
    });
    await tryTrail(
      'F2e',
      '持仓：trailVariance=11',
      { trailingStopParams: T({ trailVariance: '11' }) },
      false,
    );
    await tryTrail(
      'F2f',
      '持仓：trailVariance=50',
      { trailingStopParams: T({ trailVariance: '50' }) },
      false,
    );
    await tryTrail(
      'F3a',
      '持仓：不带 activationPrice（文档必填）',
      {
        trailingStopParams: {
          activationType: 'market',
          trailType: 'ratio',
          trailVariance: '5',
          preOrderType: 'market',
        },
      },
      false,
    );
    await tryTrail(
      'F3b',
      '持仓：activationPrice 低于现价（卖出方向，30% 回调不会触发）',
      {
        trailingStopParams: T({
          activationPrice: px(mark * 0.8),
          trailVariance: '10',
        }),
      },
    );
    await tryTrail('F3c', '持仓：preOrderType=limit + preOrderPrice', {
      trailingStopParams: T({
        preOrderType: 'limit',
        preOrderPrice: px(mark * 1.1),
      }),
    });
    await tryTrail(
      'F3d',
      '持仓：params 里带 takeProfitPercent/stopLossPercent（回读里出现的隐藏字段）',
      {
        trailingStopParams: T({
          takeProfitPercent: '30',
          stopLossPercent: '20',
        }),
      },
    );
    await tryTrail(
      'F3e',
      '持仓：takeProfitPercent=bogus（隐藏字段是否被校验）',
      { trailingStopParams: T({ takeProfitPercent: 'bogus' }) },
      false,
    );
    await tryTrail(
      'F3f',
      '持仓：qty 超过持仓量（trailing 是否绑定仓位）',
      { qty: qtyFmt(unit * 9), trailingStopParams: T() },
      false,
    );
    await tryTrail('F3g', '持仓：reduceOnly=yes', {
      reduceOnly: 'yes',
      trailingStopParams: T(),
    });
    await tryTrail('F3h', '持仓：不送 posSide（双向持仓下）', {
      posSide: undefined,
      trailingStopParams: T(),
    });
    await tryTrail('F3i', '持仓：clientOid 自定义（文档说仅 tpsl 生效）', {
      clientOid: clid('trail'),
      trailingStopParams: T(),
    });
    // Coexisting with tpsl full/partial
    const f = await placeStrategy({
      type: 'tpsl',
      qty: Q,
      takeProfit: P_TP1,
      tpOrderType: 'market',
      stopLoss: P_SL1,
      slOrderType: 'market',
    });
    const p = await placeStrategy({
      type: 'tpsl',
      tpslMode: 'partial',
      qty: UNIT,
      takeProfit: P_TP2,
      tpOrderType: 'market',
    });
    record({
      id: 'F4',
      name: '持仓：多张 trailing 在挂时再挂 tpsl full + partial',
      verdict: ok(f.e) && ok(p.e) ? '✅' : '❌',
      detail: `full ${fmt(f.e)} / partial ${fmt(p.e)}`,
    });
    await sleep(600);
    const trails = (await listStrategies('trailing_stop')).filter((r) =>
      myStrategies.includes(r.orderId),
    );
    const tps = (await listStrategies('tpsl')).filter((r) =>
      myStrategies.includes(r.orderId),
    );
    record({
      id: 'F-read',
      name: `持仓：回读 trailing_stop ${trails.length} 张 / tpsl ${tps.length} 张`,
      verdict: '✅',
      detail: `\n      ${trails.map((r) => `{id=${r.orderId} status=${r.status} qty=${r.qty} act=${r.trailingStopParams?.activationPrice}(${r.trailingStopParams?.activationType}) var=${r.trailingStopParams?.trailVariance} pre=${r.trailingStopParams?.preOrderType}/${r.trailingStopParams?.preOrderPrice} tp%=${r.trailingStopParams?.takeProfitPercent} sl%=${r.trailingStopParams?.stopLossPercent} clientOid=${r.clientOid}}`).join('\n      ')}`,
      raw: { trails, tps },
    });
    // Amend trailing
    const t0 = trails[0]?.orderId;
    if (t0) {
      const variants: Array<[string, Row]> = [
        [
          'F5a',
          {
            orderId: t0,
            qty: UNIT,
            type: 'trailing_stop',
            trailingStopParams: T({ trailVariance: '8' }),
          },
        ],
        ['F5b', { orderId: t0, qty: UNIT, triggerPrice: px(mark * 1.22) }],
        ['F5c', { orderId: t0, qty: qtyFmt(unit * 2) }],
        [
          'F5d',
          {
            orderId: t0,
            qty: UNIT,
            activationPrice: px(mark * 1.22),
            trailVariance: '8',
          },
        ],
      ];
      for (const [id, body] of variants) {
        const m = await post('/api/v3/trade/modify-strategy-order', body);
        await sleep(500);
        const row = await findStrategy(t0, 'trailing_stop');
        record({
          id,
          name: `改 trailing_stop：${JSON.stringify(Object.keys(body).filter((k) => k !== 'orderId'))}`,
          verdict: ok(m) ? '✅' : '❌',
          detail: `${fmt(m)} 回读 ${row ? `qty=${row.qty} params=${JSON.stringify(row.trailingStopParams)}` : '（没了）'}`,
        });
      }
      const c = await post('/api/v3/trade/cancel-strategy-order', {
        orderId: t0,
      });
      await sleep(500);
      const row = await findStrategy(t0, 'trailing_stop');
      record({
        id: 'F6',
        name: '撤单张 trailing_stop',
        verdict: ok(c) && !row ? '✅' : '❌',
        detail: `${fmt(c)} 撤后列表里${row ? '还在' : '没了'}`,
      });
    }
    for (const id of myStrategies.splice(0)) await cancelStrategy(id);
  }

  // Narrow down trailVariance's upper bound (trailing_stop isn't bound to a
  // position, so it can be tested with no position)
  if (SECTIONS.has('range')) {
    console.log('\n--- G. trailVariance 上界 ---');
    for (const v of ['15', '20', '25', '30', '40']) {
      const r = await placeStrategy({
        type: 'trailing_stop',
        qty: UNIT,
        trailingStopParams: {
          activationPrice: P_ACT,
          activationType: 'market',
          trailType: 'ratio',
          trailVariance: v,
          preOrderType: 'market',
        },
      });
      record({
        id: `G-${v}`,
        name: `trailVariance=${v}`,
        verdict: ok(r.e) ? '✅' : '❌',
        detail: fmt(r.e),
      });
    }
    for (const id of myStrategies.splice(0)) await cancelStrategy(id);
  }
} catch (e) {
  console.error('探针异常：', e);
} finally {
  console.log('\n--- 清理 ---');
  for (const id of myStrategies.splice(0)) await cancelStrategy(id);
  for (const id of myOrders.splice(0)) await cancelOrder(id);
  if (openedQty > 0) {
    const e = await post('/api/v3/trade/place-order', {
      category: CATEGORY,
      symbol: SYMBOL,
      side: 'sell',
      ...(hedge ? posLong : { reduceOnly: 'yes' }),
      orderType: 'market',
      qty: qtyFmt(openedQty),
      marginMode: 'crossed',
      clientOid: clid('close'),
    });
    console.log(`  平掉自己开的 ${qtyFmt(openedQty)}：${fmt(e)}`);
  }
  await sleep(1000);
  const after = rowsOf(
    (
      await get('/api/v3/position/current-position', {
        category: CATEGORY,
        symbol: SYMBOL,
      })
    ).data,
  );
  console.log(
    `  收尾仓位：${after.map((p) => `${p.posSide} ${p.total}@${p.avgPrice}`).join(', ') || '无'}`,
  );
  const left = [
    ...(await listStrategies('tpsl')),
    ...(await listStrategies('trailing_stop')),
    ...(await listStrategies('trigger')),
  ];
  console.log(`  收尾该合约在途策略单（含他人/既有）：${left.length} 张`);
  console.log('\n=== 汇总 ===');
  for (const r of results)
    console.log(
      `  ${r.verdict} [${r.id}] ${r.name}\n        ${r.detail.split('\n')[0]}`,
    );
  if (JSON_OUT) {
    writeFileSync(
      JSON_OUT,
      JSON.stringify({ symbol: SYMBOL, last, mark, results }, null, 2),
    );
    console.log(`\n结果已写到 ${JSON_OUT}`);
  }
  process.exit(0);
}
