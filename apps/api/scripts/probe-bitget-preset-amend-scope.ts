/**
 * Probe (#1015): for Bitget UTA perps, "adding a preset TP/SL to a resting
 * order by amending it afterwards" — how much size does the tpsl created on
 * fill cover: this order's filled size, or the whole position? Decides whether
 * `nativeAttachIsOrderScoped` (apps/api/src/lib/perp-tpsl-carrier-gate.ts) can
 * be opened up for the amend path (perp-order-tpsl.ts). The cell for presets
 * attached at placement (#1012) is in probe-bitget-preset-add-on-scope.ts.
 *
 * Each margin mode (`--modes=crossed,isolated`) runs two shapes on the same
 * symbol, both first opening a `--base` position at market (no preset) to
 * simulate "existing position":
 *   - `amend_add`: a limit buy (far from last, unfilled) placed with only
 *     takeProfit → modify-order adds stopLoss;
 *   - `amend_new`: a limit buy without preset → modify-order adds takeProfit +
 *     stopLoss.
 * The amend body follows the product path (adapter `amendAttachedTpsl` →
 * `buildBitgetModifyPresetTpsl`): only category + orderId + preset fields,
 * **no symbol / price / qty** (sending them makes it judged as a price/size
 * amend and hits 25571). After the amend, read back the preset from
 * order-info, then modify-order only the price to above last so it fills as
 * taker, and read back the newly appeared tpsl strategy orders: compare qty
 * with this order's size and the position size.
 *
 * finally cancels only this run's own limit orders and newly appeared strategy
 * orders (ids not in the pre-run snapshot), and closes only the size opened
 * this run.
 *
 * Safety bounds: the account row comes via scripts/lib/script-accounts.ts
 * (--account required, production DB refused); only simulated=true bitget rows
 * are accepted; a mode is skipped if the symbol already has a position in it
 * before the run (attribution would be unclear); does not switch position
 * mode, does not print keys.
 *
 * Usage:
 *   cd apps/api
 *   bun --env-file=../../.env run scripts/probe-bitget-preset-amend-scope.ts \
 *     --account=<exchange_accounts.id> [--symbol=SOLUSDT] [--modes=crossed,isolated] [--json=out.json]
 */
import { createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { decryptCredentials } from '../src/lib/crypto';
import { requireScriptAccounts } from './lib/script-accounts';

const USAGE =
  'bun --env-file=../../.env run scripts/probe-bitget-preset-amend-scope.ts --account=<id> [--symbol=SOLUSDT] [--modes=crossed,isolated] [--json=out.json]';
const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);

const [account] = await requireScriptAccounts({
  usage: USAGE,
  exchanges: ['bitget'],
});
if (account?.simulated !== true) {
  console.error('只在 bitget 模拟盘行上运行（本探针会真下单）');
  process.exit(2);
}
const SYMBOL = arg('symbol') ?? 'SOLUSDT';
const CATEGORY = 'USDT-FUTURES';
const MODES = (arg('modes') ?? 'crossed,isolated').split(',');
const JSON_OUT = arg('json');

const cred = decryptCredentials<{
  apiKey: string;
  apiSecret: string;
  passphrase: string;
}>(account);

// ------ Minimal signed client (conclusions trust raw exchange output) ------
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
    signal: AbortSignal.timeout(10_000),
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
const rowsOf = (d: unknown): Row[] => {
  if (Array.isArray(d)) return d as Row[];
  if (d && typeof d === 'object') {
    const v = (d as Row).list;
    if (Array.isArray(v)) return v as Row[];
    return [d as Row];
  }
  return [];
};

// ---------------- Instrument / account ----------------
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
const pxDp = String(tickSz).split('.')[1]?.length ?? 0;
const qtyDp = String(qtyStep).split('.')[1]?.length ?? 0;
const px = (v: number) => (Math.round(v / tickSz) * tickSz).toFixed(pxDp);
const qtyFmt = (v: number) => v.toFixed(qtyDp);
const lastPx = async () =>
  Number(
    rowsOf(
      (
        await get('/api/v3/market/tickers', {
          category: CATEGORY,
          symbol: SYMBOL,
        })
      ).data,
    )[0]?.lastPrice,
  );
const last0 = await lastPx();
if (!(last0 > 0)) throw new Error(`拿不到 ${SYMBOL} 现价`);
/**
 * One unit: clears both minOrderQty and minOrderAmount (15% headroom; still
 * enough for a limit resting at 0.97)
 */
const UNIT =
  Math.ceil(Math.max(minQty, (minAmount * 1.2) / last0) / qtyStep) * qtyStep;
const BASE_QTY = qtyFmt(UNIT * 2);
const ADD_QTY = qtyFmt(UNIT);

const settings = rowsOf((await get('/api/v3/account/settings')).data)[0] ?? {};
const hedge = settings.holdMode === 'hedge_mode';
const posLong = hedge ? { posSide: 'long' } : {};

const position = async (mgnMode: string) => {
  const rows = rowsOf(
    (
      await get('/api/v3/position/current-position', {
        category: CATEGORY,
        symbol: SYMBOL,
      })
    ).data,
  );
  const p = rows.find(
    (r) =>
      (r.posSide === 'long' || !hedge) &&
      (r.marginMode ?? 'crossed') === mgnMode &&
      Number(r.total) > 0,
  );
  return p ? Number(p.total) : 0;
};
async function strategies(): Promise<Row[]> {
  const e = await get('/api/v3/trade/unfilled-strategy-orders', {
    category: CATEGORY,
  });
  if (!ok(e)) console.log(`    ⚠️ 读策略单失败：${fmt(e)}`);
  return rowsOf(e.data).filter((r) => r.symbol === SYMBOL);
}
const orderInfo = async (orderId: string) =>
  rowsOf((await get('/api/v3/trade/order-info', { orderId })).data)[0];
const presetBrief = (o: Row | undefined) =>
  `{status=${o?.orderStatus} px=${o?.price} cumExecQty=${o?.cumExecQty} tp=${o?.takeProfit || '-'}(${o?.tpTriggerBy || '-'}/${o?.tpOrderType || '-'}) sl=${o?.stopLoss || '-'}(${o?.slTriggerBy || '-'}/${o?.slOrderType || '-'})}`;
const brief = (r: Row) =>
  `{id=${r.orderId} type=${r.type ?? '-'} mode=${r.tpslMode ?? '-'} qty=${r.qty || '-'} posSide=${r.posSide} marginMode=${r.marginMode ?? '-'} tp=${r.takeProfit || '-'} sl=${r.stopLoss || '-'} status=${r.status}}`;
const clid = (t: string) =>
  `p1015${t}${Date.now().toString(36)}`.replace(/[^A-Za-z0-9]/g, '');

async function market(side: 'buy' | 'sell', qty: string, mgnMode: string) {
  return post('/api/v3/trade/place-order', {
    category: CATEGORY,
    symbol: SYMBOL,
    side,
    ...(hedge ? posLong : side === 'sell' ? { reduceOnly: 'yes' } : {}),
    orderType: 'market',
    qty,
    marginMode: mgnMode,
    clientOid: clid(side),
  });
}

console.log(
  `=== Bitget 模拟盘 account=${account.id} holdMode=${settings.holdMode} accountMode=${settings.accountMode} ` +
    `${SYMBOL} tick=${tickSz} step=${qtyStep} base=${BASE_QTY} add=${ADD_QTY} ===`,
);

interface CellResult {
  holdMode: string;
  marginMode: string;
  cell: 'amend_add' | 'amend_new';
  steps: string[];
  position?: number;
  created?: Row[];
  verdict: string;
}
const results: CellResult[] = [];

for (const mgnMode of MODES) {
  for (const cell of ['amend_add', 'amend_new'] as const) {
    const res: CellResult = {
      holdMode: settings.holdMode,
      marginMode: mgnMode,
      cell,
      steps: [],
      verdict: '',
    };
    results.push(res);
    const step = (s: string) => {
      res.steps.push(s);
      console.log(`  ${s}`);
    };
    console.log(`\n--- ${settings.holdMode} / ${mgnMode} / ${cell} ---`);
    if ((await position(mgnMode)) > 0) {
      res.verdict = '跑前已有本模式仓位，跳过（归属判不清）';
      console.log(`  ${res.verdict}`);
      continue;
    }
    const before = new Set(
      (await strategies()).map((r) => r.orderId as string),
    );
    let opened = 0;
    let restingId: string | undefined;
    try {
      const base = await market('buy', BASE_QTY, mgnMode);
      if (!ok(base)) throw new Error(`底仓下单失败 ${fmt(base)}`);
      opened += Number(BASE_QTY);
      await sleep(2000);
      step(`底仓 ${BASE_QTY} 成交，仓位 ${await position(mgnMode)}`);

      const last = await lastPx();
      const tp = px(last * 1.3);
      const sl = px(last * 0.7);
      const placed = await post('/api/v3/trade/place-order', {
        category: CATEGORY,
        symbol: SYMBOL,
        side: 'buy',
        ...posLong,
        orderType: 'limit',
        price: px(last * 0.97),
        qty: ADD_QTY,
        marginMode: mgnMode,
        clientOid: clid('lim'),
        ...(cell === 'amend_add'
          ? { takeProfit: tp, tpTriggerBy: 'mark', tpOrderType: 'market' }
          : {}),
      });
      if (!ok(placed)) throw new Error(`限价单没挂上 ${fmt(placed)}`);
      restingId = rowsOf(placed.data)[0]?.orderId as string;
      await sleep(1000);
      step(
        `限价买 ${ADD_QTY}@${px(last * 0.97)} orderId=${restingId} ${presetBrief(await orderInfo(restingId))}`,
      );

      // Product-path amend body: only category + orderId + preset fields
      const amend = await post('/api/v3/trade/modify-order', {
        category: CATEGORY,
        orderId: restingId,
        ...(cell === 'amend_new'
          ? { takeProfit: tp, tpTriggerBy: 'mark', tpOrderType: 'market' }
          : {}),
        stopLoss: sl,
        slTriggerBy: 'mark',
        slOrderType: 'market',
      });
      if (!ok(amend)) throw new Error(`改单加腿被拒 ${fmt(amend)}`);
      const amendedId =
        (rowsOf(amend.data)[0]?.orderId as string | undefined) ?? restingId;
      await sleep(1500);
      step(
        `改单加腿受理（回执 orderId=${amendedId}${amendedId === restingId ? '，未换号' : '，换号了'}）${presetBrief(await orderInfo(amendedId))}`,
      );
      restingId = amendedId;

      // Change only the price so it fills as taker (preset untouched)
      const takePx = px((await lastPx()) * 1.005);
      const fill = await post('/api/v3/trade/modify-order', {
        category: CATEGORY,
        symbol: SYMBOL,
        orderId: restingId,
        price: takePx,
      });
      if (!ok(fill)) throw new Error(`改价成交被拒 ${fmt(fill)}`);
      const filledId =
        (rowsOf(fill.data)[0]?.orderId as string | undefined) ?? restingId;
      let info: Row | undefined;
      for (let i = 0; i < 15 && info?.orderStatus !== 'filled'; i++) {
        await sleep(1000);
        info = await orderInfo(filledId);
      }
      step(`改价 ${takePx}（回执 orderId=${filledId}）→ ${presetBrief(info)}`);
      if (info?.orderStatus !== 'filled') {
        res.verdict = `❓ 改价后没成交（${info?.orderStatus}）`;
        restingId = filledId;
        continue;
      }
      opened += Number(ADD_QTY);
      restingId = undefined;
      await sleep(3000);
      const created = (await strategies()).filter(
        (r) => !before.has(r.orderId),
      );
      res.position = await position(mgnMode);
      res.created = created;
      for (const r of created) step(`新增 ${brief(r)}`);
      const qtys = created.map((r) => Number(r.qty));
      res.verdict = !created.length
        ? '❓ 没回读到新增策略单'
        : qtys.every((q) => q === Number(ADD_QTY))
          ? `按本单量（qty=${ADD_QTY}，仓位 ${res.position}）`
          : qtys.some((q) => q === res.position)
            ? `等于整仓量（仓位 ${res.position}）`
            : `其它（qty=${qtys}，本单 ${ADD_QTY}，仓位 ${res.position}）`;
      console.log(`  → ${res.verdict}`);
    } catch (e) {
      res.verdict = `❌ ${e instanceof Error ? e.message : e}`;
      console.log(`  ${res.verdict}`);
    } finally {
      if (restingId) {
        const c = await post('/api/v3/trade/cancel-order', {
          category: CATEGORY,
          symbol: SYMBOL,
          orderId: restingId,
        });
        if (!ok(c)) console.log(`  ⚠️ 撤限价单 ${restingId}：${fmt(c)}`);
      }
      // Cancel only strategy orders that appeared in this run
      for (const r of await strategies()) {
        if (before.has(r.orderId)) continue;
        const e = await post('/api/v3/trade/cancel-strategy-order', {
          orderId: r.orderId,
        });
        if (!ok(e)) console.log(`  ⚠️ 撤策略 ${r.orderId}：${fmt(e)}`);
      }
      await sleep(1000);
      const remaining = Math.min(opened, await position(mgnMode));
      if (remaining > 0) {
        const c = await market('sell', qtyFmt(remaining), mgnMode);
        console.log(`  清理：平 ${qtyFmt(remaining)} → ${fmt(c)}`);
      }
    }
  }
}

console.log('\n=== 汇总 ===');
for (const r of results)
  console.log(`${r.holdMode}/${r.marginMode}/${r.cell}: ${r.verdict}`);
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(results, null, 2));
process.exit(0);
