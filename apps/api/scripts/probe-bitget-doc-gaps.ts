/**
 * Probe: checks two discrepancies between Bitget's official docs and actual
 * behavior (runs on demo trading only).
 *
 * TS  What `tradeSide` actually returns on open/historical orders. The official
 *     tradeSide enum has 30-odd close variants (close_long /
 *     reduce_close_long / burst_close_short …), while the adapter's bitgetIsReduceOnly matches
 *     only `close` exactly — in hedge mode this check decides whether the order
 *     shows as open or close in the order list.
 * H1  Whether `/api/v3/trade/unfilled-strategy-orders` paginates at all.
 *     Per the docs this endpoint's query has only category + type and returns
 *     a bare array with no cursor; the adapter was written to page with
 *     limit+cursor, making the pagination guard dead code.
 * M2  clientOid character set. Regular-order docs say
 *     `^[0-9A-Za-z_:#\-+\s]{1,32}$` (has # + space, no . /), strategy-order
 *     docs say `^[\.A-Z\:/a-z0-9_-]{1,32}$` (has . /, no # + space); the
 *     adapter uses the latter in both places.
 *
 * Every verdict comes from "invalid-value probe + read-back", not from the
 * docs' wording.
 *
 * Usage:
 *   cd apps/api
 *   bun --env-file=../../.env run scripts/probe-bitget-doc-gaps.ts --account=<id> [--only=m2|h1|tradeside] [--plan-target=110]
 *
 * The tradeside branch **really opens a minimum position and closes it**
 * (notional ~8 USDT); the account is back to its original state afterwards.
 */
import { createHash } from 'node:crypto';
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { and, eq } from 'drizzle-orm';
import { bitgetAuthHeaders } from '../../../packages/exchange-adapters/src/adapters/bitget/rest-private';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const { exchangeAccounts } = schema;
const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const ACCOUNT_ID = arg('account');
const ONLY = arg('only');
const SYMBOL = arg('symbol') ?? 'BTCUSDT';
/**
 * For H1 round 2: whether the 200-order cap is "per symbol" or "per account"
 * can only be answered across symbols
 */
const SYMBOLS = (arg('symbols') ?? SYMBOL).split(',').filter(Boolean);
const CATEGORY = 'USDT-FUTURES';
const PLAN_TARGET = Number(arg('plan-target') ?? '110');

const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.exchange, 'bitget'),
    eq(exchangeAccounts.status, 'active'),
    eq(exchangeAccounts.simulated, true),
    ...(ACCOUNT_ID ? [eq(exchangeAccounts.id, ACCOUNT_ID)] : []),
  ),
});
if (!account) {
  console.error('没有绑定的 bitget 模拟盘账户（用 --account=<id> 指认）');
  process.exit(1);
}
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(1);
}
const credentials = decryptCredentials<ExchangeCredentials>(account) as Extract<
  ExchangeCredentials,
  { passphrase: string }
>;
console.log(`=== bitget 模拟盘文档探针 account=${account.id} ===\n`);

const BASE = 'https://api.bitget.com';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Resp = { code: string; msg: string; data: unknown };

async function call(
  method: 'GET' | 'POST',
  path: string,
  params?: Record<string, string>,
  body?: unknown,
): Promise<Resp> {
  const qs = params ? new URLSearchParams(params).toString() : '';
  const pathWithQuery = qs ? `${path}?${qs}` : path;
  const payload = body === undefined ? '' : JSON.stringify(body);
  const headers = bitgetAuthHeaders(
    credentials,
    method,
    pathWithQuery,
    payload,
  );
  const res = await fetch(BASE + pathWithQuery, {
    method,
    headers,
    ...(payload ? { body: payload } : {}),
  });
  const json = (await res.json()) as Resp;
  return json;
}

/**
 * Row count and shape: accepts both a bare array and {list,cursor}, also
 * surfacing the cursor
 */
function shapeOf(data: unknown): {
  rows: Record<string, unknown>[];
  shape: string;
  cursor?: string;
} {
  if (Array.isArray(data)) {
    return { rows: data as Record<string, unknown>[], shape: 'array' };
  }
  const o = (data ?? {}) as { list?: unknown[]; cursor?: string };
  if (Array.isArray(o.list)) {
    return {
      rows: o.list as Record<string, unknown>[],
      shape: '{list,cursor}',
      ...(o.cursor ? { cursor: o.cursor } : {}),
    };
  }
  return { rows: [], shape: data === null ? 'null' : typeof data };
}

// ---------- Market price and instrument rules (for probe orders) ----------
const tickerRes = await call('GET', '/api/v3/market/tickers', {
  category: CATEGORY,
  symbol: SYMBOL,
});
const tick = shapeOf(tickerRes.data).rows[0] as
  | { lastPrice?: string }
  | undefined;
const LAST = Number(tick?.lastPrice ?? 0);
if (!(LAST > 0)) {
  console.error(`拿不到 ${SYMBOL} 最新价：${JSON.stringify(tickerRes)}`);
  process.exit(1);
}
const instRes = await call('GET', '/api/v3/market/instruments', {
  category: CATEGORY,
  symbol: SYMBOL,
});
const inst = shapeOf(instRes.data).rows[0] as Record<string, string>;
const priceStep = Number(inst.priceMultiplier) || 0.1;
const qtyStep = Number(inst.quantityMultiplier) || 0.0001;
/**
 * A price far from market: buys rest at 50%, almost impossible to fill; then
 * aligned to the price step
 */
const FAR_PX = Number(
  (Math.floor((LAST * 0.5) / priceStep) * priceStep).toFixed(8),
);
/**
 * Size must clear two gates: minOrderQty (in base) and minOrderAmount (in
 * quote). The latter is exactly what the adapter's validateBitgetQty does
 * **not** check — the first probe version placed with minOrderQty and all
 * eight shots were bounced with 45110 / 25613 "低于最小下单额" (below minimum
 * order amount). Computed here at the probe price (half the market), times 1.3
 * for headroom.
 */
const minAmount = Number(inst.minOrderAmount) || 5;
const byAmount = Math.ceil((minAmount * 1.3) / FAR_PX / qtyStep) * qtyStep;
const QTY = Number(
  Math.max(Number(inst.minOrderQty) || qtyStep, byAmount).toFixed(8),
);
const minQty = String(QTY);
console.log(
  `${SYMBOL} last=${LAST} priceStep=${priceStep} qtyStep=${qtyStep} ` +
    `minOrderQty=${inst.minOrderQty} minOrderAmount=${minAmount}\n` +
    `探针价=${FAR_PX} 探针量=${QTY}（名义 ${(QTY * FAR_PX).toFixed(2)} USDT）\n`,
);

// =====================================================================
// M2: clientOid character set
// =====================================================================
const M2_CASES: [string, string][] = [
  ['纯字母数字（对照组）', 'hkprobe0'],
  ['含点 .', 'hk.probe1'],
  ['含斜杠 /', 'hk/probe2'],
  ['含井号 #', 'hk#probe3'],
  ['含加号 +', 'hk+probe4'],
  ['含空格', 'hk probe5'],
  ['含冒号 :', 'hk:probe6'],
  ['含下划线与连字符 _-', 'hk_probe-7'],
];

async function probeClientOid(): Promise<void> {
  console.log('--- M2 clientOid 字符集 ---');
  const placed: string[] = [];

  console.log('\n[普通单 POST /api/v3/trade/place-order]');
  for (const [label, oid] of M2_CASES) {
    const r = await call('POST', '/api/v3/trade/place-order', undefined, {
      category: CATEGORY,
      symbol: SYMBOL,
      side: 'buy',
      orderType: 'limit',
      price: String(FAR_PX),
      qty: minQty,
      timeInForce: 'gtc',
      marginMode: 'crossed',
      posSide: 'long',
      clientOid: oid,
    });
    const ok = r.code === '00000';
    const id = (r.data as { orderId?: string } | null)?.orderId;
    if (ok && id) placed.push(id);
    console.log(
      `  ${ok ? '✅ 收' : '❌ 拒'}  ${label.padEnd(22)} "${oid}" → ${r.code} ${r.msg}`,
    );
    await sleep(150);
  }

  // Read back: what the exchange actually stored as clientOid
  if (placed.length > 0) {
    console.log('\n  回读 clientOid（看是否原样保存）：');
    for (const id of placed) {
      const r = await call('GET', '/api/v3/trade/order-info', {
        category: CATEGORY,
        orderId: id,
      });
      const row =
        shapeOf(r.data).rows[0] ?? (r.data as Record<string, unknown>);
      console.log(
        `    orderId=${id} clientOid=${JSON.stringify(row?.clientOid)}`,
      );
      await sleep(120);
    }
    console.log('\n  收尾：撤掉本次探针下的单（只撤自己下的 orderId）');
    for (const id of placed) {
      const r = await call('POST', '/api/v3/trade/cancel-order', undefined, {
        category: CATEGORY,
        orderId: id,
      });
      console.log(`    cancel ${id} → ${r.code} ${r.msg}`);
      await sleep(150);
    }
  }

  console.log(
    '\n[策略单 POST /api/v3/trade/place-strategy-order type=trigger]',
  );
  const planned: string[] = [];
  for (const [label, oid] of M2_CASES) {
    const r = await call(
      'POST',
      '/api/v3/trade/place-strategy-order',
      undefined,
      {
        category: CATEGORY,
        symbol: SYMBOL,
        type: 'trigger',
        side: 'buy',
        posSide: 'long',
        qty: minQty,
        marginMode: 'crossed',
        clientOid: oid,
        triggerBy: 'market',
        triggerPrice: String(FAR_PX),
        triggerOrderType: 'market',
      },
    );
    const ok = r.code === '00000';
    const id = (r.data as { orderId?: string } | null)?.orderId;
    if (ok && id) planned.push(id);
    console.log(
      `  ${ok ? '✅ 收' : '❌ 拒'}  ${label.padEnd(22)} "${oid}" → ${r.code} ${r.msg}`,
    );
    await sleep(150);
  }
  for (const id of planned) {
    await call('POST', '/api/v3/trade/cancel-strategy-order', undefined, {
      orderId: id,
    });
    await sleep(150);
  }
  console.log(`  收尾：撤掉 ${planned.length} 张探针计划委托\n`);
}

// =====================================================================
// H1: does unfilled-strategy-orders paginate
// =====================================================================
async function readPlans(params: Record<string, string>): Promise<{
  n: number;
  shape: string;
  cursor?: string;
  code: string;
  sample?: Record<string, unknown>;
}> {
  const r = await call('GET', '/api/v3/trade/unfilled-strategy-orders', {
    category: CATEGORY,
    type: 'trigger',
    ...params,
  });
  const s = shapeOf(r.data);
  return {
    n: s.rows.length,
    shape: s.shape,
    ...(s.cursor ? { cursor: s.cursor } : {}),
    code: r.code,
    ...(s.rows[0] ? { sample: s.rows[0] } : {}),
  };
}

async function probePaging(): Promise<void> {
  console.log('--- H1 unfilled-strategy-orders 分页 ---');
  const before = await readPlans({});
  console.log(
    `  起始：${before.n} 行，形状=${before.shape}${before.cursor ? ` cursor=${before.cursor}` : ' 无 cursor'}`,
  );
  if (before.sample) {
    // Also answers two other questions: is the returned category upper- or
    // lowercase (the H2 criterion), and does a trigger order's clientOid
    // really "only take effect for tpsl" as the docs say
    console.log(
      `  样本行 category=${JSON.stringify(before.sample.category)} ` +
        `clientOid=${JSON.stringify(before.sample.clientOid)}`,
    );
  }

  const mine: string[] = [];
  /** Rules differ per symbol; compute probe price and size for each */
  const specs = new Map<string, { px: number; qty: string; step: number }>();
  for (const sym of SYMBOLS) {
    const t = shapeOf(
      (
        await call('GET', '/api/v3/market/tickers', {
          category: CATEGORY,
          symbol: sym,
        })
      ).data,
    ).rows[0] as { lastPrice?: string } | undefined;
    const im = shapeOf(
      (
        await call('GET', '/api/v3/market/instruments', {
          category: CATEGORY,
          symbol: sym,
        })
      ).data,
    ).rows[0] as Record<string, string> | undefined;
    const last = Number(t?.lastPrice ?? 0);
    if (!(last > 0) || !im) {
      console.log(`  跳过 ${sym}：拿不到行情或合约规则`);
      continue;
    }
    const step = Number(im.priceMultiplier) || 0.1;
    const qStep = Number(im.quantityMultiplier) || 0.0001;
    const px = Number((Math.floor((last * 0.5) / step) * step).toFixed(8));
    const amt = Number(im.minOrderAmount) || 5;
    const q = Number(
      Math.max(
        Number(im.minOrderQty) || qStep,
        Math.ceil((amt * 1.3) / px / qStep) * qStep,
      ).toFixed(8),
    );
    specs.set(sym, { px, qty: String(q), step });
    console.log(
      `  ${sym}: 探针价=${px} 探针量=${q}（名义 ${(q * px).toFixed(2)} USDT）`,
    );
  }
  const need = Math.max(0, PLAN_TARGET - before.n);
  if (need > 0) {
    console.log(
      `  挂满到 ${PLAN_TARGET} 条：需再下 ${need} 张（限频 10 次/秒/UID，节流 120ms）`,
    );
    let consecutiveFail = 0;
    for (let i = 0; i < need; i++) {
      // Rotate through symbols (probing whether the 200 cap is per symbol or
      // per account); trigger prices offset by one step to avoid duplicates
      const sym = SYMBOLS[i % SYMBOLS.length] ?? SYMBOL;
      const spec = specs.get(sym);
      if (!spec) continue;
      const px = String(
        Number(
          (spec.px - Math.floor(i / SYMBOLS.length) * spec.step).toFixed(8),
        ),
      );
      const r = await call(
        'POST',
        '/api/v3/trade/place-strategy-order',
        undefined,
        {
          category: CATEGORY,
          symbol: sym,
          type: 'trigger',
          side: 'buy',
          posSide: 'long',
          qty: spec.qty,
          marginMode: 'crossed',
          clientOid: `hkprobe${createHash('sha256').update(String(i)).digest('hex').slice(0, 8)}`,
          triggerBy: 'market',
          triggerPrice: px,
          triggerOrderType: 'market',
        },
      );
      const id = (r.data as { orderId?: string } | null)?.orderId;
      if (r.code === '00000' && id) {
        mine.push(id);
        consecutiveFail = 0;
      } else {
        consecutiveFail++;
        console.log(`    第 ${i} 张失败（${sym}）：${r.code} ${r.msg}`);
        // Stop on consecutive failures: most likely the account-level order
        // cap was hit, which is itself the answer
        if (consecutiveFail >= 5) {
          console.log(
            `    连续 5 张失败，停止铺单（已下 ${mine.length} 张）——这多半就是上限`,
          );
          break;
        }
      }
      await sleep(120);
    }
    console.log(`  本次下了 ${mine.length} 张（orderId 已记账，收尾只撤这些）`);
  }

  try {
    console.log('\n  各种读法：');
    const variants: [string, Record<string, string>][] = [
      ['不带任何分页参数', {}],
      ['limit=100', { limit: '100' }],
      ['limit=500', { limit: '500' }],
      ['limit=10（探 limit 到底认不认）', { limit: '10' }],
    ];
    let cursorSeen: string | undefined;
    for (const [label, p] of variants) {
      const r = await readPlans(p);
      cursorSeen ??= r.cursor;
      console.log(
        `    ${label.padEnd(28)} → ${String(r.n).padStart(4)} 行  形状=${r.shape}  ${
          r.cursor ? `cursor=${r.cursor}` : '无 cursor'
        }  code=${r.code}`,
      );
      await sleep(120);
    }
    if (cursorSeen) {
      const p2 = await readPlans({ limit: '100', cursor: cursorSeen });
      console.log(
        `    带 cursor 翻第二页              → ${p2.n} 行  ${p2.cursor ? `cursor=${p2.cursor}` : '无 cursor'}`,
      );
    } else {
      console.log(
        '    （返回里没有 cursor —— adapter 的 cursor 翻页在这个端点上是空转）',
      );
    }
  } finally {
    if (mine.length > 0) {
      console.log(`\n  收尾：撤掉本次下的 ${mine.length} 张（逐个按 orderId）`);
      let done = 0;
      for (const id of mine) {
        const r = await call(
          'POST',
          '/api/v3/trade/cancel-strategy-order',
          undefined,
          { orderId: id },
        );
        if (r.code === '00000') done++;
        else console.log(`    撤 ${id} 失败：${r.code} ${r.msg}`);
        await sleep(120);
      }
      console.log(`  已撤 ${done}/${mine.length}`);
      const after = await readPlans({});
      console.log(`  收尾后剩余：${after.n} 行（起始是 ${before.n} 行）`);
    }
  }
}

// =====================================================================
// TS: actual tradeSide values in hedge mode
// =====================================================================
async function orderRow(orderId: string): Promise<Record<string, unknown>> {
  const r = await call('GET', '/api/v3/trade/order-info', {
    category: CATEGORY,
    orderId,
  });
  const s = shapeOf(r.data);
  return s.rows[0] ?? ((r.data ?? {}) as Record<string, unknown>);
}

function showSide(label: string, row: Record<string, unknown>): void {
  console.log(
    `  ${label.padEnd(26)} tradeSide=${JSON.stringify(row.tradeSide)} ` +
      `reduceOnly=${JSON.stringify(row.reduceOnly)} posSide=${JSON.stringify(row.posSide)} ` +
      `holdMode=${JSON.stringify(row.holdMode)} status=${JSON.stringify(row.orderStatus)}`,
  );
}

async function probeTradeSide(): Promise<void> {
  console.log('--- TS tradeSide 在双向持仓下的真实取值 ---');
  const hold = await call('GET', '/api/v3/account/settings');
  const holdMode = (hold.data as { holdMode?: string } | null)?.holdMode;
  console.log(`  账户持仓模式：${holdMode}`);
  if (holdMode !== 'hedge_mode') {
    console.log('  ⚠️ 不是双向持仓，这一支测不出要测的东西，跳过');
    return;
  }

  // 1) Open a minimum long at market
  const open = await call('POST', '/api/v3/trade/place-order', undefined, {
    category: CATEGORY,
    symbol: SYMBOL,
    side: 'buy',
    orderType: 'market',
    qty: minQty,
    marginMode: 'crossed',
    posSide: 'long',
    clientOid: `hkts${Date.now().toString(36)}o`,
  });
  const openId = (open.data as { orderId?: string } | null)?.orderId;
  console.log(`  开多（市价）→ ${open.code} ${open.msg} orderId=${openId}`);
  if (open.code !== '00000' || !openId) return;
  await sleep(1200);
  showSide('开仓单', await orderRow(openId));

  // 2) Rest a limit close far from market (will not fill), check the
  // tradeSide of a resting close order
  const farUp = Number(
    (Math.ceil((LAST * 1.5) / priceStep) * priceStep).toFixed(8),
  );
  const closeLimit = await call(
    'POST',
    '/api/v3/trade/place-order',
    undefined,
    {
      category: CATEGORY,
      symbol: SYMBOL,
      side: 'sell',
      orderType: 'limit',
      price: String(farUp),
      qty: minQty,
      timeInForce: 'gtc',
      marginMode: 'crossed',
      posSide: 'long',
      clientOid: `hkts${Date.now().toString(36)}c`,
    },
  );
  const closeLimitId = (closeLimit.data as { orderId?: string } | null)
    ?.orderId;
  console.log(
    `  挂平多限价单（远离市价）→ ${closeLimit.code} ${closeLimit.msg} orderId=${closeLimitId}`,
  );
  if (closeLimitId) {
    await sleep(800);
    showSide('在途平仓单', await orderRow(closeLimitId));
    // What the same order looks like in the "current orders" list (the path
    // the adapter uses)
    const openList = await call('GET', '/api/v3/trade/unfilled-orders', {
      category: CATEGORY,
      limit: '100',
    });
    const mine = shapeOf(openList.data).rows.find(
      (r) => r.orderId === closeLimitId,
    );
    if (mine) showSide('在途平仓单(列表里)', mine);
    await call('POST', '/api/v3/trade/cancel-order', undefined, {
      category: CATEGORY,
      orderId: closeLimitId,
    });
    await sleep(500);
  }

  // 3) Close at market, check the tradeSide of a filled close order
  const close = await call('POST', '/api/v3/trade/place-order', undefined, {
    category: CATEGORY,
    symbol: SYMBOL,
    side: 'sell',
    orderType: 'market',
    qty: minQty,
    marginMode: 'crossed',
    posSide: 'long',
    clientOid: `hkts${Date.now().toString(36)}x`,
  });
  const closeId = (close.data as { orderId?: string } | null)?.orderId;
  console.log(`  平多（市价）→ ${close.code} ${close.msg} orderId=${closeId}`);
  if (closeId) {
    await sleep(1200);
    showSide('已成交平仓单', await orderRow(closeId));
  }

  // 4) tradeSide in fill details (another read path, also used by
  // mapBitgetFill)
  const fills = await call('GET', '/api/v3/trade/fills', {
    category: CATEGORY,
    limit: '10',
  });
  for (const f of shapeOf(fills.data).rows.slice(0, 4)) {
    console.log(
      `    fill orderId=${f.orderId} tradeSide=${JSON.stringify(f.tradeSide)} side=${JSON.stringify(f.side)}`,
    );
  }

  // 5) Final assertion: the position should be back to zero
  const pos = await call('GET', '/api/v3/position/current-position', {
    category: CATEGORY,
  });
  const rows = shapeOf(pos.data).rows.filter(
    (r) => r.symbol === SYMBOL && Number(r.total) > 0,
  );
  console.log(
    rows.length === 0
      ? '  ✅ 收尾：仓位已归零'
      : `  ⚠️ 收尾：${SYMBOL} 还剩 ${JSON.stringify(rows.map((r) => [r.posSide, r.total]))}`,
  );
}

// =====================================================================
// VERIFY: after the fix, is the reduceOnly the adapter reads really right
// =====================================================================
async function verifyReduceOnly(): Promise<void> {
  console.log('--- VERIFY 委托列表里的平仓单是否标成 reduceOnly ---');
  const client = getAdapter('bitget').createPrivateClient(credentials, {
    simulated: true,
  });
  const uni = `${SYMBOL.replace(/USDT$/, '')}-USDT-PERP`;
  try {
    const open = await call('POST', '/api/v3/trade/place-order', undefined, {
      category: CATEGORY,
      symbol: SYMBOL,
      side: 'buy',
      orderType: 'market',
      qty: minQty,
      marginMode: 'crossed',
      posSide: 'long',
      clientOid: `hkvf${Date.now().toString(36)}o`,
    });
    console.log(`  开多（市价）→ ${open.code} ${open.msg}`);
    if (open.code !== '00000') return;
    await sleep(1200);

    const farUp = Number(
      (Math.ceil((LAST * 1.5) / priceStep) * priceStep).toFixed(8),
    );
    const cl = await call('POST', '/api/v3/trade/place-order', undefined, {
      category: CATEGORY,
      symbol: SYMBOL,
      side: 'sell',
      orderType: 'limit',
      price: String(farUp),
      qty: minQty,
      timeInForce: 'gtc',
      marginMode: 'crossed',
      posSide: 'long',
      clientOid: `hkvf${Date.now().toString(36)}c`,
    });
    const clId = (cl.data as { orderId?: string } | null)?.orderId;
    console.log(`  挂平多限价单 → ${cl.code} ${cl.msg} orderId=${clId}`);
    await sleep(900);

    // This is the read path the panel uses
    const orders = (await client.getOpenOrders('perp')).filter(
      (o) => o.ref.symbol === uni,
    );
    for (const o of orders) {
      console.log(
        `  [getOpenOrders] ${o.orderId} side=${o.side} reduceOnly=${o.reduceOnly}` +
          `${o.orderId === clId ? '   ← 本次挂的平仓单' : ''}`,
      );
    }
    const mine = orders.find((o) => o.orderId === clId);
    console.log(
      mine?.reduceOnly === true
        ? '  ✅ 平仓单被正确标成 reduceOnly（修复生效）'
        : `  ❌ 平仓单的 reduceOnly=${mine?.reduceOnly}（期望 true）`,
    );

    // Also check the single-order lookup path (which has tradeSide)
    if (clId) {
      const one = await client.getOrder(
        { exchange: 'bitget', marketType: 'perp', symbol: uni },
        { orderId: clId },
      );
      console.log(
        `  [getOrder] reduceOnly=${one.reduceOnly}${one.reduceOnly ? ' ✅' : ' ❌'}`,
      );
      await call('POST', '/api/v3/trade/cancel-order', undefined, {
        category: CATEGORY,
        orderId: clId,
      });
    }
  } finally {
    // Clean up: close at market
    const close = await call('POST', '/api/v3/trade/place-order', undefined, {
      category: CATEGORY,
      symbol: SYMBOL,
      side: 'sell',
      orderType: 'market',
      qty: minQty,
      marginMode: 'crossed',
      posSide: 'long',
      clientOid: `hkvf${Date.now().toString(36)}x`,
    });
    console.log(`  收尾平仓 → ${close.code} ${close.msg}`);
    await client.close().catch(() => {});
  }
}

if (ONLY === 'verify') await verifyReduceOnly();
if (!ONLY || ONLY === 'm2') await probeClientOid();
if (ONLY === 'tradeside') await probeTradeSide();
if (!ONLY || ONLY === 'h1') await probePaging();
process.exit(0);
