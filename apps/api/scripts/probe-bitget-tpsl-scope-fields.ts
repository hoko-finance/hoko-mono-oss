/**
 * Probe: in Bitget UTA perp tpsl algo-order read-back, can **full-position
 * (full)** and **size-based (partial / order preset)** orders be told apart —
 * this decides whether the platform carrier gate
 * (apps/api/src/lib/perp-tpsl-carrier-gate.ts `nativeProtectionLive`,
 * layer ①) can let the per-order kind through for Bitget (#1016).
 *
 * Background: #1012 §8.2 measured that "`tpslMode` is empty in read-back; the
 * only way to tell is `qty`" — the full-position one's qty grows with the
 * position, the per-order one is fixed at the fill size. But "only by qty"
 * has two unverified holes:
 *   1. when the position consists of a single order (or the partial's qty
 *      happens to equal the position), the two qtys are equal;
 *   2. whether the full-position order's qty changes **at the same time as**
 *      the position — if it lags, right after adding to the position the
 *      full-position order's qty is below the position, and it would be
 *      misjudged as per-order and let through, exactly the direction to
 *      guard against.
 * This probe prints **every field** of the read-back rows as is (looking for
 * an undocumented distinguishing field) and measures both holes.
 *
 * One round per instrument and one margin mode (`--mode`, default crossed);
 * in hedge mode (hedge_mode) C1–C3 run once on each of long and short, C4
 * touches only long and C5 only short, to see whether each side pairs up on
 * its own without affecting the other:
 *   C1. market-open a base position of 2u (no preset) → place full-position
 *       tpsl (no tpslMode = full) → read back raw;
 *   C2. place another tpsl with `tpslMode=partial`, `qty=position size` (same
 *       size as full-position) → read back raw;
 *   C3. market add 1u with preset tp/sl → read back the newly added one raw;
 *   C4. market add 1u (no preset), then **immediately** read at
 *       0/150/400/1000/2500ms: position total and the qty of the three orders;
 *   C5. market reduce-only 1u, then the same reads: does the full-position
 *       order shrink along, does the size-based one stay put.
 * Plus one raw current-position read (to see whether the position row has
 * undocumented TP/SL fields), and after C2 / C3 one `getPositionTpsl` read
 * each through the real adapter, printing each order's `scope` (end to end).
 * finally cancels only algo orders newly appearing this round (ids outside the
 * pre-run snapshot) and closes only the size opened this round.
 *
 * Safety boundary: the account row is fetched via
 * scripts/lib/script-accounts.ts (--account required, prod DB refused), and
 * only bitget rows with simulated=true are accepted; if the instrument already
 * has a position in this mode before the run, it exits (ownership unclear);
 * never switches position mode, never prints keys.
 *
 * ## Conclusions (2026-10-16 demo trading one_way_mode / hedge_mode; see docs
 * "Perp Tpsl Template Exchange Probe 2026-09-10" §8.4)
 * - No distinguishing field: the full-position order and the
 *   `partial qty=position size` order are identical field by field except id
 *   / price / time (tpslMode isn't in the read-back at all); the position row
 *   has no TP/SL fields either.
 * - The full-position order's qty changes in step with the position: the
 *   first read after an add or reduce-only (+100~250ms) already matches and
 *   doesn't change afterwards; the partial and preset ones have fixed qty.
 * - Hence the adapter's rule (`bitgetTpslScope`): qty ≠ current position size
 *   → per-order; equal → unknown.
 * - hedge_mode (XRPUSDT, cross / isolated): the full-position order only
 *   follows the same-side position (adding only long leaves the short one
 *   unchanged, reducing only short leaves the long one unchanged), partial /
 *   preset fixed; the adapter groups by direction and judges scope against
 *   the same-side position, no cross-side bleed.
 *
 * Usage:
 *   cd apps/api
 *   bun --env-file=../../.env run scripts/probe-bitget-tpsl-scope-fields.ts \
 *     --account=<exchange_accounts.id> [--symbol=ETHUSDT] [--mode=crossed] [--json=out.json]
 */
import { createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { decryptCredentials } from '../src/lib/crypto';
import { optionAdapterConfig } from '../src/lib/option-order';
import { requireScriptAccounts } from './lib/script-accounts';

const USAGE =
  'bun --env-file=../../.env run scripts/probe-bitget-tpsl-scope-fields.ts --account=<id> [--symbol=ETHUSDT] [--mode=crossed] [--json=out.json]';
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
const MODE = (arg('mode') ?? 'crossed') as 'crossed' | 'isolated';
const JSON_OUT = arg('json');

const cred = decryptCredentials<{
  apiKey: string;
  apiSecret: string;
  passphrase: string;
}>(account);

// ---------------- Minimal signing client (conclusions rest only on raw
// exchange payloads) ----------------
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
/** One unit: clears both minOrderQty and minOrderAmount (15% headroom) */
const UNIT =
  Math.ceil(Math.max(minQty, (minAmount * 1.15) / last0) / qtyStep) * qtyStep;

const settings = rowsOf((await get('/api/v3/account/settings')).data)[0] ?? {};
const hedge = settings.holdMode === 'hedge_mode';
type PosSide = 'long' | 'short';
/**
 * Hedge mode runs both long and short (to see each pairing); net mode has a
 * single position, run long
 */
const SIDES: PosSide[] = hedge ? ['long', 'short'] : ['long'];
const openSide = (ps: PosSide) => (ps === 'long' ? 'buy' : 'sell');
const closeSide = (ps: PosSide) => (ps === 'long' ? 'sell' : 'buy');
/**
 * TP / SL multiplier relative to last price: long TP above, short TP below
 */
const tpAt = (ps: PosSide, k: number) => (ps === 'long' ? 1 + k : 1 - k);
const slAt = (ps: PosSide, k: number) => (ps === 'long' ? 1 - k : 1 + k);

const positionRow = async (ps: PosSide): Promise<Row | undefined> =>
  rowsOf(
    (
      await get('/api/v3/position/current-position', {
        category: CATEGORY,
        symbol: SYMBOL,
      })
    ).data,
  ).find(
    (r) =>
      (!hedge || r.posSide === ps) &&
      (r.marginMode ?? 'crossed') === MODE &&
      Number(r.total) > 0,
  );
const position = async (ps: PosSide) =>
  Number((await positionRow(ps))?.total ?? 0);
const positions = async () =>
  Object.fromEntries(
    await Promise.all(SIDES.map(async (ps) => [ps, await position(ps)])),
  );
async function tpslRows(): Promise<Row[]> {
  const e = await get('/api/v3/trade/unfilled-strategy-orders', {
    category: CATEGORY,
    type: 'tpsl',
  });
  if (!ok(e)) console.log(`    ⚠️ 读策略单失败：${fmt(e)}`);
  return rowsOf(e.data).filter((r) => r.symbol === SYMBOL);
}
const clid = (t: string) =>
  `p1016${t}${Date.now().toString(36)}`.replace(/[^A-Za-z0-9]/g, '');

/**
 * Market open / close. Fields per trade-orders.md #place-order: in hedge mode
 * send posSide (open long buy+long, open short sell+short, close long
 * sell+long, close short buy+short), don't send reduceOnly (docs: net mode
 * only); in net mode don't send posSide (it errors), close with
 * reduceOnly=yes.
 */
async function market(
  ps: PosSide,
  action: 'open' | 'close',
  qty: string,
  extra: Row = {},
) {
  const side = action === 'open' ? openSide(ps) : closeSide(ps);
  return post('/api/v3/trade/place-order', {
    category: CATEGORY,
    symbol: SYMBOL,
    side,
    ...(hedge
      ? { posSide: ps }
      : action === 'close'
        ? { reduceOnly: 'yes' }
        : {}),
    orderType: 'market',
    qty,
    marginMode: MODE,
    clientOid: clid(side),
    ...extra,
  });
}
/**
 * Position TP/SL: side is the closing direction, posSide the protected side
 * (trade-strategy.md #place-strategy-order)
 */
async function placeTpsl(ps: PosSide, extra: Row) {
  const last = await lastPx();
  return post('/api/v3/trade/place-strategy-order', {
    category: CATEGORY,
    symbol: SYMBOL,
    marginMode: MODE,
    side: closeSide(ps),
    // Algo orders need posSide even in net mode (§8.2: omitting it gives 40019)
    posSide: ps,
    type: 'tpsl',
    takeProfit: px(last * tpAt(ps, 0.4)),
    tpTriggerBy: 'mark',
    tpOrderType: 'market',
    stopLoss: px(last * slAt(ps, 0.4)),
    slTriggerBy: 'mark',
    slOrderType: 'market',
    ...extra,
  });
}

/** Name of each order this round (`long.full` / `short.preset` …) → orderId */
const ids: Record<string, string | undefined> = {};

/**
 * End to end: scope and grouping direction of each of this round's orders as
 * read by the real adapter
 */
async function adapterScopes(label: string) {
  const client = getAdapter('bitget').createPrivateClient(
    decryptCredentials<ExchangeCredentials>(account),
    { simulated: true, ...optionAdapterConfig('bitget') },
  );
  try {
    const groups = (await client.getPositionTpsl?.('perp')) ?? [];
    const named = Object.fromEntries(
      Object.entries(ids).map(([k, id]) => [id, k]),
    );
    const res: Row[] = [];
    for (const g of groups) {
      for (const l of g.legs) {
        const name = named[l.orderId];
        if (!name || l.leg !== 'stopLoss') continue;
        res.push({
          name,
          group: g.positionSide ?? '-',
          quantity: l.quantity,
          scope: l.scope,
        });
      }
    }
    console.log(
      `    adapter@${label} 仓位 ${JSON.stringify(await positions())} ${JSON.stringify(res)}`,
    );
    return res;
  } finally {
    await client.close().catch(() => {});
  }
}

console.log(
  `=== Bitget 模拟盘 account=${account.id} holdMode=${settings.holdMode} ${SYMBOL} ${MODE} sides=${SIDES.join(',')} unit=${qtyFmt(UNIT)} ===`,
);

const out: Row = {
  holdMode: settings.holdMode,
  marginMode: MODE,
  symbol: SYMBOL,
};
for (const ps of SIDES) {
  if ((await position(ps)) > 0) {
    console.log(`跑前 ${ps} 已有本模式仓位，退出（归属判不清）`);
    process.exit(1);
  }
}
const before = new Set((await tpslRows()).map((r) => r.orderId as string));
const opened: Record<PosSide, number> = { long: 0, short: 0 };
const fresh = async () =>
  (await tpslRows()).filter((r) => !before.has(r.orderId));
/** The one newly appeared this round and not yet named (same side) */
const unnamed = async (ps: PosSide) => {
  const known = new Set(Object.values(ids));
  return (await fresh()).filter(
    (r) => !known.has(r.orderId) && (!hedge || r.posSide === ps),
  );
};
async function poll(label: string) {
  const series: Row[] = [];
  const t0 = Date.now();
  for (const at of [0, 150, 400, 1000, 2500]) {
    const wait = at - (Date.now() - t0);
    if (wait > 0) await sleep(wait);
    const [pos, rows] = await Promise.all([positions(), fresh()]);
    const qtys = Object.fromEntries(
      Object.entries(ids).map(([k, id]) => [
        k,
        rows.find((r) => r.orderId === id)?.qty ?? '(不在)',
      ]),
    );
    const s = { at: Date.now() - t0, position: pos, ...qtys };
    series.push(s);
    console.log(`    ${label} +${s.at}ms ${JSON.stringify(s)}`);
  }
  return series;
}

try {
  for (const ps of SIDES) {
    console.log(`--- ${ps} ---`);
    const base = await market(ps, 'open', qtyFmt(UNIT * 2));
    if (!ok(base)) throw new Error(`${ps} 底仓下单失败 ${fmt(base)}`);
    opened[ps] += UNIT * 2;
    await sleep(2000);

    // C1 full position
    const full = await placeTpsl(ps, {});
    console.log(`C1 ${ps} 整仓 tpsl（不带 tpslMode）：${fmt(full)}`);
    await sleep(1500);
    const r1 = await unnamed(ps);
    ids[`${ps}.full`] = r1[0]?.orderId;
    out[`c1.${ps}`] = r1;
    console.log(`    原文 ${JSON.stringify(r1)}`);

    // C2 partial, qty = that side's position size
    const posNow = await position(ps);
    const part = await placeTpsl(ps, {
      tpslMode: 'partial',
      qty: qtyFmt(posNow),
    });
    console.log(
      `C2 ${ps} partial tpsl qty=${qtyFmt(posNow)}（= 仓位）：${fmt(part)}`,
    );
    await sleep(1500);
    const r2 = await unnamed(ps);
    ids[`${ps}.partialEqPos`] = r2[0]?.orderId;
    out[`c2.${ps}`] = r2;
    console.log(`    原文 ${JSON.stringify(r2)}`);

    // C3 add to position with preset
    const last = await lastPx();
    const addP = await market(ps, 'open', qtyFmt(UNIT), {
      takeProfit: px(last * tpAt(ps, 0.3)),
      tpTriggerBy: 'mark',
      stopLoss: px(last * slAt(ps, 0.3)),
      slTriggerBy: 'mark',
    });
    if (!ok(addP)) throw new Error(`${ps} 预设加仓失败 ${fmt(addP)}`);
    opened[ps] += UNIT;
    await sleep(3000);
    const r3 = await unnamed(ps);
    ids[`${ps}.preset`] = r3[0]?.orderId;
    out[`c3.${ps}`] = r3;
    console.log(
      `C3 ${ps} 预设加仓 ${qtyFmt(UNIT)} → 仓位 ${await position(ps)}`,
    );
    console.log(`    原文 ${JSON.stringify(r3)}`);
    const pr = await positionRow(ps);
    out[`positionRaw.${ps}`] = pr;
    console.log(`仓位原文 ${JSON.stringify(pr)}`);
  }
  out.adapterC3 = await adapterScopes('C3');

  // C4 add only to the first side (no preset), then read repeatedly: the other
  // side's full-position order shouldn't move
  const first = SIDES[0] as PosSide;
  const add = await market(first, 'open', qtyFmt(UNIT));
  if (!ok(add)) throw new Error(`加仓失败 ${fmt(add)}`);
  opened[first] += UNIT;
  console.log(`C4 ${first} 加仓 ${qtyFmt(UNIT)}（不带预设）后连读：`);
  out.c4 = await poll('C4');

  // C5 reduce only the last side, then read repeatedly
  const lastSide = SIDES[SIDES.length - 1] as PosSide;
  const red = await market(lastSide, 'close', qtyFmt(UNIT));
  if (ok(red)) opened[lastSide] -= UNIT;
  console.log(`C5 ${lastSide} 只减仓 ${qtyFmt(UNIT)}：${fmt(red)}，连读：`);
  out.c5 = await poll('C5');
  out.adapterC5 = await adapterScopes('C5');
} catch (e) {
  out.error = e instanceof Error ? e.message : String(e);
  console.log(`❌ ${out.error}`);
} finally {
  for (const r of await tpslRows()) {
    if (before.has(r.orderId)) continue;
    const e = await post('/api/v3/trade/cancel-strategy-order', {
      orderId: r.orderId,
    });
    if (!ok(e)) console.log(`  ⚠️ 撤策略 ${r.orderId}：${fmt(e)}`);
  }
  for (const ps of SIDES) {
    const remaining = Math.min(opened[ps], await position(ps));
    if (remaining > 0) {
      const c = await market(ps, 'close', qtyFmt(remaining));
      console.log(`清理 ${ps}：平 ${qtyFmt(remaining)} → ${fmt(c)}`);
    }
  }
  console.log(`清理后仓位 ${JSON.stringify(await positions())}`);
}

if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 2));
process.exit(0);
