/**
 * Probe: when a Bitget UTA perpetual order with "preset takeProfit/stopLoss"
 * **adds to an existing position**, how much size does the TP/SL strategy
 * order generated after the fill cover — only this order's filled quantity,
 * or is it merged into / does it overwrite the whole-position tpsl?
 * Decides whether the open order's carrier mutual-exclusion gate
 * (apps/api/src/lib/perp-tpsl-carrier-gate.ts `nativeAttachIsOrderScoped`)
 * can be relaxed for Bitget (#1012).
 *
 * Background: §2 of the 09-10 probe report says "after the fill the exchange
 * turns it into a whole-position tpsl", but #556's measurement (TPSL Review
 * Findings 2026-09-25) found that after a partial fill the attached stop-loss
 * survives as a tpsl with `qty=<filled quantity>`; both were **opens from a
 * flat position**, which can't distinguish "per-order" from "whole-position".
 * This probe fills in the "existing position" cell.
 *
 * One round per margin mode (`--modes=crossed,isolated`), on the same
 * contract:
 *   A. market-open a base position `--base` (no presets) → market-add `--add`
 *      with preset tp(+30%)/sl(−30%), read back the newly appeared tpsl
 *      strategy orders: qty / tpslMode / tp / sl, against the position size;
 *   B. place a whole-position tpsl on the position (place-strategy-order,
 *      without tpslMode = full), then market-add `--add` with another set of
 *      preset prices, and read back: is the whole-position one still there,
 *      did its id change, were its prices altered; is the new one again a
 *      partial with qty=<added quantity>.
 * finally cancels only the strategy orders that appeared in this run (ids
 * outside the pre-run snapshot) and closes only the quantity this run opened.
 *
 * Safety boundaries: the account row is fetched via
 * scripts/lib/script-accounts.ts (--account required, refuses the production
 * DB); only simulated=true bitget rows are accepted; exits if the contract
 * already has a position in this mode before the run (attribution would be
 * ambiguous); doesn't switch position mode; never prints keys.
 *
 * ## Conclusion (2026-10-15, demo trading, one_way_mode; details in docs
 * "Perp Tpsl Template Exchange Probe 2026-09-10" §8.2)
 * - Cross / isolated: after the preset fills it is a tpsl with
 *   `qty=<added quantity>`, not whole-position; adding again creates another
 *   one.
 * - A whole-position tpsl already resting is not merged into / overwritten:
 *   id and prices unchanged, qty grows with the position (0.03 → 0.04).
 * - `place-strategy-order` requires posSide even in one-way (net) mode
 *   (omitting it gives 40019).
 * - hedge_mode: supplementary run on 2026-10-16 (#1015, `--symbol=SOLUSDT`),
 *   likewise per-order size; see §9.3 of the same report.
 *
 * Usage:
 *   cd apps/api
 *   bun --env-file=../../.env run scripts/probe-bitget-preset-add-on-scope.ts \
 *     --account=<exchange_accounts.id> [--symbol=ETHUSDT] [--modes=crossed,isolated] [--json=out.json]
 */
import { createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { decryptCredentials } from '../src/lib/crypto';
import { requireScriptAccounts } from './lib/script-accounts';

const USAGE =
  'bun --env-file=../../.env run scripts/probe-bitget-preset-add-on-scope.ts --account=<id> [--symbol=ETHUSDT] [--modes=crossed,isolated] [--json=out.json]';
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
const SYMBOL = arg('symbol') ?? 'ETHUSDT';
const CATEGORY = 'USDT-FUTURES';
const MODES = (arg('modes') ?? 'crossed,isolated').split(',') as (
  | 'crossed'
  | 'isolated'
)[];
const JSON_OUT = arg('json');

const cred = decryptCredentials<{
  apiKey: string;
  apiSecret: string;
  passphrase: string;
}>(account);

// ---- Minimal signing client (conclusions trust only raw exchange output) ----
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

// ---------------- Contract / account ----------------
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
 * One unit: clears both minOrderQty and minOrderAmount (with 15% headroom)
 */
const UNIT =
  Math.ceil(Math.max(minQty, (minAmount * 1.15) / last0) / qtyStep) * qtyStep;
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
const brief = (r: Row) =>
  `{id=${r.orderId} type=${r.type ?? '-'} mode=${r.tpslMode ?? '-'} qty=${r.qty || '-'} posSide=${r.posSide} marginMode=${r.marginMode ?? '-'} tp=${r.takeProfit || '-'} sl=${r.stopLoss || '-'} status=${r.status}}`;
const clid = (t: string) =>
  `p1012${t}${Date.now().toString(36)}`.replace(/[^A-Za-z0-9]/g, '');

async function market(
  side: 'buy' | 'sell',
  qty: string,
  mgnMode: string,
  extra: Row = {},
) {
  return post('/api/v3/trade/place-order', {
    category: CATEGORY,
    symbol: SYMBOL,
    side,
    ...(hedge ? posLong : side === 'sell' ? { reduceOnly: 'yes' } : {}),
    orderType: 'market',
    qty,
    marginMode: mgnMode,
    clientOid: clid(side),
    ...extra,
  });
}

console.log(
  `=== Bitget 模拟盘 account=${account.id} holdMode=${settings.holdMode} accountMode=${settings.accountMode} ` +
    `${SYMBOL} tick=${tickSz} step=${qtyStep} base=${BASE_QTY} add=${ADD_QTY} ===`,
);

interface ModeResult {
  holdMode: string;
  marginMode: string;
  a?: { position: number; created: Row[] };
  b?: {
    position: number;
    fullBefore?: Row;
    fullAfter?: Row;
    created: Row[];
  };
  error?: string;
}
const results: ModeResult[] = [];

for (const mgnMode of MODES) {
  const res: ModeResult = { holdMode: settings.holdMode, marginMode: mgnMode };
  results.push(res);
  console.log(`\n--- ${settings.holdMode} / ${mgnMode} ---`);
  if ((await position(mgnMode)) > 0) {
    res.error = '跑前已有本模式仓位，跳过（归属判不清）';
    console.log(`  ${res.error}`);
    continue;
  }
  const before = new Set((await strategies()).map((r) => r.orderId as string));
  let opened = 0;
  try {
    // A. Base position + add with presets
    const base = await market('buy', BASE_QTY, mgnMode);
    if (!ok(base)) throw new Error(`底仓下单失败 ${fmt(base)}`);
    opened += Number(BASE_QTY);
    await sleep(2000);
    let last = await lastPx();
    const addA = await market('buy', ADD_QTY, mgnMode, {
      takeProfit: px(last * 1.3),
      tpTriggerBy: 'mark',
      stopLoss: px(last * 0.7),
      slTriggerBy: 'mark',
    });
    if (!ok(addA)) throw new Error(`加仓 A 失败 ${fmt(addA)}`);
    opened += Number(ADD_QTY);
    await sleep(3000);
    const afterA = await strategies();
    const createdA = afterA.filter((r) => !before.has(r.orderId));
    res.a = { position: await position(mgnMode), created: createdA };
    console.log(
      `  A 底仓 ${BASE_QTY} + 加仓 ${ADD_QTY}（带预设）→ 仓位 ${res.a.position}`,
    );
    for (const r of createdA) console.log(`    新增 ${brief(r)}`);
    if (!createdA.length) console.log('    没回读到新增策略单');

    // B. Add with presets while a whole-position tpsl is resting
    last = await lastPx();
    const full = await post('/api/v3/trade/place-strategy-order', {
      category: CATEGORY,
      symbol: SYMBOL,
      marginMode: mgnMode,
      side: 'sell',
      // Strategy orders need posSide even in one-way mode (omitting it gives
      // 40019), the opposite of the place-order API's "leave empty in one-way"
      posSide: 'long',
      type: 'tpsl',
      takeProfit: px(last * 1.4),
      tpTriggerBy: 'mark',
      tpOrderType: 'market',
      stopLoss: px(last * 0.6),
      slTriggerBy: 'mark',
      slOrderType: 'market',
    });
    console.log(`  B 挂整仓 tpsl：${fmt(full)}`);
    await sleep(2000);
    const known = new Set([
      ...before,
      ...createdA.map((r) => r.orderId as string),
    ]);
    const fullBefore = (await strategies()).find((r) => !known.has(r.orderId));
    if (fullBefore) known.add(fullBefore.orderId);
    console.log(`    整仓那张：${fullBefore ? brief(fullBefore) : '读不到'}`);
    last = await lastPx();
    const addB = await market('buy', ADD_QTY, mgnMode, {
      takeProfit: px(last * 1.35),
      tpTriggerBy: 'mark',
      stopLoss: px(last * 0.65),
      slTriggerBy: 'mark',
    });
    if (!ok(addB)) throw new Error(`加仓 B 失败 ${fmt(addB)}`);
    opened += Number(ADD_QTY);
    await sleep(3000);
    const afterB = await strategies();
    const fullAfter = fullBefore
      ? afterB.find((r) => r.orderId === fullBefore.orderId)
      : undefined;
    const createdB = afterB.filter((r) => !known.has(r.orderId));
    res.b = {
      position: await position(mgnMode),
      fullBefore,
      fullAfter,
      created: createdB,
    };
    console.log(`  B 再加仓 ${ADD_QTY}（带预设）→ 仓位 ${res.b.position}`);
    console.log(
      `    整仓那张此刻：${fullAfter ? brief(fullAfter) : '不在了（被覆盖 / 撤）'}`,
    );
    for (const r of createdB) console.log(`    新增 ${brief(r)}`);
    if (!createdB.length) console.log('    没回读到新增策略单');
    console.log(
      `    A 生成的那张此刻：${
        createdA
          .map((a) => afterB.find((r) => r.orderId === a.orderId))
          .map((r) => (r ? brief(r) : '不在了'))
          .join(' ') || '-'
      }`,
    );
  } catch (e) {
    res.error = e instanceof Error ? e.message : String(e);
    console.log(`  ❌ ${res.error}`);
  } finally {
    // Cancel only the strategy orders that appeared in this run
    for (const r of await strategies()) {
      if (before.has(r.orderId)) continue;
      const e = await post('/api/v3/trade/cancel-strategy-order', {
        orderId: r.orderId,
      });
      if (!ok(e)) console.log(`  ⚠️ 撤策略 ${r.orderId}：${fmt(e)}`);
    }
    const remaining = Math.min(opened, await position(mgnMode));
    if (remaining > 0) {
      const c = await market('sell', qtyFmt(remaining), mgnMode);
      console.log(`  清理：平 ${qtyFmt(remaining)} → ${fmt(c)}`);
    }
  }
}

if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(results, null, 2));
process.exit(0);
