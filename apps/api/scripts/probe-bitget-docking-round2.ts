/**
 * Round-two Bitget probe for audit 2026-09-09 (demo trading).
 *
 * Round one ran T-B2 (heartbeat) / T-B3 (omitted fields when amending algo
 * orders) / T-B4 (first books delta) / T-B8 (permType). This round adds:
 *
 * - **M-B2 end to end**: actually let a plan order trigger (trigger price
 *   ±0.02% from last, market execution, minimum size), then read it through
 *   the adapter's `getConditionalOrderState`; it should return `triggered`
 *   rather than `unknown`; also prints the real payload of `status=success`
 *   rows in history.
 * - **T-B5**: place a limit order far from the book without `stpMode`, and
 *   read back `stpMode` from order-info.
 * - **T-B1**: isolated + net mode `set-leverage` without `posSide` — is it
 *   rejected or not (two doc pages contradict each other). The account is in
 *   hedge mode: first confirm no position and no resting orders → switch to
 *   `one_way_mode` → one shot each → **switch back to `hedge_mode`** (the
 *   smoke scripts all rely on hedge mode).
 * - **T-B7**: when amending a `tpslMode=full` position TP/SL, what should
 *   `qty` be: open a minimal position → place full tpsl → amend the TP price
 *   with qty omitted / `"0"` / position size / half position size → check
 *   each code and read back → cancel legs and close.
 * - **M-B4 local**: `BTC-USDC-PERP` via `placeOrder` should be explicitly
 *   rejected locally (no network call).
 *
 * ## Safety boundary
 * Runs only on account rows with `simulated=true` (asserted before running),
 * credentials from `exchange_accounts`; positions always opened at minimum
 * size (BTCUSDT 0.0001) and closed in each section's finally; position mode
 * read back to confirm both before and after switching; never prints keys.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/probe-bitget-docking-round2.ts --account=<uuid> \
 *     [--sections=mb2,tb5,tb1,tb7,mb4] [--wait=4]
 */
import { schema } from '@hoko/db';
import {
  type ExchangeCredentials,
  getAdapter,
  InvalidOrderError,
} from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const arg = (n: string) =>
  process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const accountId = arg('account');
if (!accountId) {
  console.error('需要 --account=<uuid>');
  process.exit(1);
}
const sections = new Set((arg('sections') ?? 'mb4,tb5,tb1,tb7,mb2').split(','));
const WAIT_MIN = Number(arg('wait') ?? 4);
const CATEGORY = 'USDT-FUTURES';
const SYMBOL = 'BTCUSDT';
const MIN_QTY = '0.0001';
const REF = {
  exchange: 'bitget',
  marketType: 'perp',
  symbol: 'BTC-USDT-PERP',
} as const;

const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (account?.exchange !== 'bitget' || account.simulated !== true) {
  console.error('该账户行不是 bitget 模拟盘（拒绝在实盘上运行）');
  process.exit(1);
}
const c = getAdapter('bitget').createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  { simulated: true },
);
const raw = c as unknown as {
  get: <T>(p: string, q?: Record<string, string>) => Promise<T>;
  post: <T>(p: string, b: unknown) => Promise<T>;
};
const get = raw.get.bind(raw);
const post = raw.post.bind(raw);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errInfo = (e: unknown) =>
  e instanceof InvalidOrderError
    ? `${e.constructor.name} reason=${e.reason} raw=${JSON.stringify(e.raw ?? null)}`
    : e instanceof Error
      ? `${e.constructor.name}: ${e.message}`
      : String(e);
/**
 * Extract code/msg when a post fails (the adapter already turns non-00000
 * into an Error)
 */
const tryPost = async (path: string, body: unknown) => {
  try {
    const r = await post<unknown>(path, body);
    return { ok: true as const, data: r };
  } catch (e) {
    return { ok: false as const, err: errInfo(e) };
  }
};
const lastPrice = async () => {
  const t = await get<
    Array<{ lastPrice: string }> | { list?: Array<{ lastPrice: string }> }
  >('/api/v3/market/tickers', { category: CATEGORY, symbol: SYMBOL });
  const row = Array.isArray(t) ? t[0] : t.list?.[0];
  if (!row) throw new Error('no ticker');
  return Number(row.lastPrice);
};
const settings = () =>
  get<{
    holdMode: string;
    stpMode: string;
    symbolConfigList?: Array<{
      symbol: string;
      marginMode: string;
      leverage: string;
      longLeverage: string | null;
      shortLeverage: string | null;
    }>;
  }>('/api/v3/account/settings');
const positions = async () => {
  const r = await get<
    | {
        list?: Array<{
          symbol: string;
          posSide: string;
          qty: string;
          total?: string;
          size?: string;
        }>;
      }
    | Array<unknown>
  >('/api/v3/position/current-position', { category: CATEGORY });
  return (Array.isArray(r) ? r : (r.list ?? [])) as Array<{
    symbol: string;
    posSide: string;
    qty?: string;
    total?: string;
    size?: string;
  }>;
};
const closeAll = async () => {
  for (const p of await positions()) {
    const qty = p.qty ?? p.total ?? p.size;
    if (!qty || Number(qty) === 0) continue;
    const r = await tryPost('/api/v3/trade/place-order', {
      category: CATEGORY,
      symbol: p.symbol,
      side: p.posSide === 'long' ? 'sell' : 'buy',
      posSide: p.posSide,
      orderType: 'market',
      qty,
      marginMode: 'crossed',
    });
    console.log(
      `        收尾平仓 ${p.symbol} ${p.posSide} ${qty} → ${r.ok ? 'ok' : r.err}`,
    );
  }
};

console.log('=== Bitget 模拟盘第二轮探针 ===\n');
const s0 = await settings();
console.log(`账户：holdMode=${s0.holdMode} stpMode(账户级)=${s0.stpMode}`);
const pos0 = await positions();
if (pos0.length)
  console.log(
    `⚠️ 当前已有 ${pos0.length} 个仓位：${pos0.map((p) => `${p.symbol}/${p.posSide}`).join(',')}`,
  );

// ---------------- M-B4: USDC-margined rejected locally ----------------
if (sections.has('mb4')) {
  try {
    const o = await c.placeOrder({
      ref: { exchange: 'bitget', marketType: 'perp', symbol: 'BTC-USDC-PERP' },
      side: 'buy',
      type: 'limit',
      quantity: MIN_QTY,
      price: '10000',
      positionSide: 'long',
      clientOrderId: `probe-mb4-${Date.now()}`,
    });
    console.log(`[M-B4]  ❌ BTC-USDC-PERP 竟然下出去了：${o.orderId}，撤`);
    await c
      .cancelOrder(
        { exchange: 'bitget', marketType: 'perp', symbol: 'BTC-USDC-PERP' },
        { orderId: o.orderId },
      )
      .catch(() => {});
  } catch (e) {
    console.log(
      `[M-B4]  ${e instanceof InvalidOrderError ? '✅' : '⚠️'} BTC-USDC-PERP 经 placeOrder → ${errInfo(e)}`,
    );
  }
}

// ---------------- T-B5: read back an order placed without stpMode ----------
if (sections.has('tb5')) {
  const px = Math.floor((await lastPrice()) * 0.96);
  const clientOid = `probe-tb5-${Date.now()}`;
  const r = await tryPost('/api/v3/trade/place-order', {
    category: CATEGORY,
    symbol: SYMBOL,
    side: 'buy',
    posSide: 'long',
    orderType: 'limit',
    price: String(px),
    qty: MIN_QTY,
    marginMode: 'crossed',
    clientOid,
  });
  if (!r.ok) console.log(`[T-B5]  下单失败 ${r.err}`);
  else {
    const orderId = (r.data as { orderId?: string })?.orderId;
    try {
      await sleep(500);
      const info = await get<
        Record<string, unknown> | { list?: Array<Record<string, unknown>> }
      >('/api/v3/trade/order-info', { orderId: String(orderId) });
      const row = (
        Array.isArray(info)
          ? info[0]
          : ((info as { list?: unknown[] }).list?.[0] ?? info)
      ) as Record<string, unknown>;
      console.log(
        `[T-B5]  不传 stpMode 的单 ${orderId} 回读：stpMode=${JSON.stringify(row.stpMode ?? '(无该字段)')}（账户级 settings.stpMode=${s0.stpMode}）`,
      );
      const keys = Object.keys(row).filter((k) => /stp|selfTrade/i.test(k));
      console.log(
        `        order-info 里与 STP 有关的键：${keys.length ? keys.join(',') : '(没有)'}`,
      );
    } finally {
      await tryPost('/api/v3/trade/cancel-order', {
        category: CATEGORY,
        orderId,
      });
    }
  }
}

// ---------------- T-B1: isolated + net mode set-leverage without posSide ----
if (sections.has('tb1')) {
  const SYM = 'XRPUSDT';
  const before = s0.symbolConfigList?.find((x) => x.symbol === SYM);
  console.log(
    `[T-B1]  ${SYM} 原配置：${before ? `${before.marginMode} lev=${before.leverage} long=${before.longLeverage} short=${before.shortLeverage}` : '(无)'}`,
  );
  const open = await get<{ list?: unknown[] } | unknown[]>(
    '/api/v3/trade/unfilled-orders',
    { category: CATEGORY },
  ).catch(() => ({ list: [] }));
  const openN = (Array.isArray(open) ? open : (open.list ?? [])).length;
  const posN = (await positions()).length;
  if (openN || posN) {
    console.log(
      `[T-B1]  账户有 ${posN} 个仓位 / ${openN} 张挂单，切不了持仓模式，跳过`,
    );
  } else {
    const probeLeverage = async (tag: string) => {
      for (const body of [
        { marginMode: 'isolated', leverage: '5' },
        { marginMode: 'isolated', leverage: '5', posSide: 'long' },
        { marginMode: 'crossed', leverage: '5' },
      ]) {
        const r = await tryPost('/api/v3/account/set-leverage', {
          category: CATEGORY,
          symbol: SYM,
          ...body,
        });
        console.log(
          `[T-B1]  ${tag} set-leverage ${JSON.stringify(body)} → ${r.ok ? `✅ ok ${JSON.stringify(r.data)}` : `❌ ${r.err}`}`,
        );
      }
    };
    await probeLeverage(`hedge_mode 下`);
    const sw = await tryPost('/api/v3/account/set-hold-mode', {
      holdMode: 'one_way_mode',
    });
    console.log(`[T-B1]  切 one_way_mode → ${sw.ok ? 'ok' : sw.err}`);
    try {
      if (sw.ok) {
        console.log(`        回读 holdMode=${(await settings()).holdMode}`);
        await probeLeverage(`one_way_mode 下`);
      }
    } finally {
      const back = await tryPost('/api/v3/account/set-hold-mode', {
        holdMode: 'hedge_mode',
      });
      const now = await settings();
      console.log(
        `[T-B1]  切回 hedge_mode → ${back.ok ? 'ok' : back.err}；回读 holdMode=${now.holdMode} ${now.holdMode === 'hedge_mode' ? '✅' : '❌ 没切回来！'}`,
      );
      if (before) {
        const restore = await tryPost('/api/v3/account/set-leverage', {
          category: CATEGORY,
          symbol: SYM,
          marginMode: before.marginMode,
          leverage: before.leverage,
          ...(before.marginMode === 'isolated' ? { posSide: 'long' } : {}),
        });
        console.log(
          `        恢复 ${SYM} 杠杆 → ${restore.ok ? 'ok' : restore.err}`,
        );
      }
    }
  }
}

// ---------------- T-B7: qty when amending tpslMode=full ----------------
if (sections.has('tb7')) {
  const px = await lastPrice();
  const o = await tryPost('/api/v3/trade/place-order', {
    category: CATEGORY,
    symbol: SYMBOL,
    side: 'buy',
    posSide: 'long',
    orderType: 'market',
    qty: MIN_QTY,
    marginMode: 'crossed',
    clientOid: `probe-tb7-${Date.now()}`,
  });
  if (!o.ok) console.log(`[T-B7]  开仓失败 ${o.err}`);
  else {
    await sleep(1500);
    const pos = (await positions()).find(
      (p) => p.symbol === SYMBOL && p.posSide === 'long',
    );
    const posQty = pos?.qty ?? pos?.total ?? pos?.size ?? MIN_QTY;
    console.log(`[T-B7]  开多 ${SYMBOL} 成功，仓位 qty=${posQty}`);
    let tpslId: string | undefined;
    try {
      const tp = await tryPost('/api/v3/trade/place-strategy-order', {
        category: CATEGORY,
        symbol: SYMBOL,
        type: 'tpsl',
        tpslMode: 'full',
        posSide: 'long',
        side: 'sell',
        takeProfit: String(Math.floor(px * 1.3)),
        stopLoss: String(Math.floor(px * 0.7)),
        tpTriggerBy: 'mark',
        slTriggerBy: 'mark',
      });
      if (!tp.ok) console.log(`[T-B7]  挂 full tpsl 失败 ${tp.err}`);
      else {
        tpslId = (tp.data as { orderId?: string })?.orderId;
        const readBack = async () => {
          const r = await get<
            | { list?: Array<Record<string, unknown>> }
            | Array<Record<string, unknown>>
          >('/api/v3/trade/unfilled-strategy-orders', {
            category: CATEGORY,
            type: 'tpsl',
          });
          const rows = Array.isArray(r) ? r : (r.list ?? []);
          return rows.find((x) => x.orderId === tpslId);
        };
        const row0 = await readBack();
        console.log(
          `[T-B7]  full tpsl ${tpslId} 回读：qty=${JSON.stringify(row0?.qty)} tpslMode=${JSON.stringify(row0?.tpslMode ?? '(无该字段)')} takeProfit=${row0?.takeProfit}`,
        );
        let k = 0;
        for (const variant of [
          { tag: '不传 qty', body: {} },
          { tag: 'qty="0"', body: { qty: '0' } },
          { tag: 'qty=仓位量', body: { qty: String(posQty) } },
          { tag: 'qty=半仓量', body: { qty: String(Number(posQty) / 2) } },
        ]) {
          k++;
          const newTp = String(Math.floor(px * (1.3 + k * 0.01)));
          const r = await tryPost('/api/v3/trade/modify-strategy-order', {
            orderId: tpslId,
            takeProfit: newTp,
            ...variant.body,
          });
          await sleep(400);
          const row = await readBack();
          console.log(
            `[T-B7]  改单 ${variant.tag} takeProfit=${newTp} → ${r.ok ? '✅ ok' : `❌ ${r.err}`}；回读 takeProfit=${row?.takeProfit} qty=${JSON.stringify(row?.qty)}`,
          );
        }
      }
    } finally {
      if (tpslId) {
        const cx = await tryPost('/api/v3/trade/cancel-strategy-order', {
          category: CATEGORY,
          orderId: tpslId,
        });
        console.log(`        撤 tpsl → ${cx.ok ? 'ok' : cx.err}`);
      }
      await closeAll();
    }
  }
}

// ---------------- M-B2: actually trigger a plan order, then read its state
// via the adapter ----------------
if (sections.has('mb2')) {
  const hist = await get<
    { list?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>
  >('/api/v3/trade/history-strategy-orders', {
    category: CATEGORY,
    type: 'trigger',
    limit: '100',
  });
  const rows = Array.isArray(hist) ? hist : (hist.list ?? []);
  const cnt: Record<string, number> = {};
  for (const r of rows)
    cnt[String(r.status)] = (cnt[String(r.status)] ?? 0) + 1;
  console.log(
    `[M-B2]  历史计划委托（type=trigger）${rows.length} 张，按 status：${JSON.stringify(cnt)}`,
  );
  const px = await lastPrice();
  const trig = Math.floor(px * 1.0002);
  const p = await tryPost('/api/v3/trade/place-strategy-order', {
    category: CATEGORY,
    symbol: SYMBOL,
    type: 'trigger',
    side: 'buy',
    posSide: 'long',
    qty: MIN_QTY,
    triggerBy: 'market',
    triggerPrice: String(trig),
    triggerOrderType: 'market',
  });
  if (!p.ok) console.log(`[M-B2]  挂计划委托失败 ${p.err}`);
  else {
    const id = String((p.data as { orderId?: string })?.orderId);
    console.log(
      `[M-B2]  挂买入计划委托 ${id}：触发价 ${trig}（现价 ${px}，+0.02%），最多等 ${WAIT_MIN} 分钟触发`,
    );
    const deadline = Date.now() + WAIT_MIN * 60_000;
    let triggered = false;
    try {
      while (Date.now() < deadline) {
        await sleep(4000);
        const open = await get<
          | { list?: Array<Record<string, unknown>> }
          | Array<Record<string, unknown>>
        >('/api/v3/trade/unfilled-strategy-orders', {
          category: CATEGORY,
          type: 'trigger',
        });
        const list = Array.isArray(open) ? open : (open.list ?? []);
        if (!list.some((r) => r.orderId === id)) {
          triggered = true;
          break;
        }
      }
      if (!triggered) {
        console.log(
          `[M-B2]  ${WAIT_MIN} 分钟内没触发（现价 ${await lastPrice()}），撤掉`,
        );
      } else {
        await sleep(1500);
        const h2 = await get<
          | { list?: Array<Record<string, unknown>> }
          | Array<Record<string, unknown>>
        >('/api/v3/trade/history-strategy-orders', {
          category: CATEGORY,
          type: 'trigger',
          limit: '100',
        });
        const mine = (Array.isArray(h2) ? h2 : (h2.list ?? [])).find(
          (r) => r.orderId === id,
        );
        console.log(
          `[M-B2]  已离开在途；历史里该单 status=${JSON.stringify(mine?.status)} triggerOrderId/orderId 字段：${JSON.stringify(Object.fromEntries(Object.entries(mine ?? {}).filter(([k]) => /order|status|trigger/i.test(k))))}`,
        );
        const state = await c.getConditionalOrderState?.(REF, id);
        console.log(
          `[M-B2]  adapter.getConditionalOrderState → ${state} ${state === 'triggered' ? '✅' : '❌'}`,
        );
      }
    } finally {
      if (!triggered)
        await tryPost('/api/v3/trade/cancel-strategy-order', {
          category: CATEGORY,
          orderId: id,
        });
      await sleep(1000);
      await closeAll();
    }
  }
}

const posEnd = await positions();
console.log(
  `\n收尾：仓位 ${posEnd.length} 个；holdMode=${(await settings()).holdMode}`,
);
await c.close().catch(() => {});
process.exit(0);
