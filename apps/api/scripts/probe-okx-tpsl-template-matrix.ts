/**
 * Probe: on OKX perps, whether each of the three "TP/SL strategy template"
 * shapes (single-level TP/SL / staged TP/SL / trailing TP/SL) can be placed on
 * each of the two carriers — **order** and **position** — whether they can
 * coexist, and whether they can be amended. **Bypasses every existing
 * implementation in api/engine** — signs its own requests and hits REST
 * endpoints directly; conclusions rest only on exchange acks + read-back.
 *
 * Carrier mapping (OKX):
 * - Order: `attachAlgoOrds[]` on `POST /trade/order` (attached to the order;
 *          the algo orders are only created after fill), and `attachAlgoOrds[]`
 *          on `POST /trade/order-algo ordType=trigger` (attached to a plan
 *          order)
 * - Position: `oco` / `conditional` / `move_order_stop` on
 *   `POST /trade/order-algo`
 * - Amend: `POST /trade/amend-order` (amend attached) and
 *   `POST /trade/amend-algos` (amend algo orders)
 *
 * Criterion: every case records `sCode/sMsg` + the raw read-back; "accepted"
 * does not mean "in effect", so everything that can be read back is read back
 * (attachAlgoId in attachAlgoOrds / rows in orders-algo-pending). Each key
 * field also gets one invalid value, to prove the field is actually parsed
 * (accept-then-drop would also be "accepted").
 *
 * Safety boundary: runs only on an okx account row with `simulated=true`
 * (asserted before running); credentials come from `exchange_accounts`;
 * resting prices 40% away from last, trigger prices 30%+ away; it really opens
 * a minimal position (default ETH-USDT-SWAP, a few contracts) and in finally
 * **closes only the contracts it opened** and cancels only its own
 * ordId/algoId; never prints keys.
 *
 * ## Conclusions (2026-09-10 demo trading; see internal plan "Perp Tpsl
 * Template Exchange Probe 2026-09-10")
 * - Attached to order: single level / TP only / SL only / staged TP (≤10
 *   levels, sz sums to order size, same trigger price type) / breakeven
 *   (amendPxOnTriggerType=1, needs ≥2 TP levels) all work; only 1 SL allowed
 *   (51084), sz on the SL is dropped; **trailing TP/SL is mutually exclusive
 *   with any tp/sl/staged** (54091, including "TP only + trailing"); adding a
 *   trailing via amend gives 51544.
 * - Ratio attach (tpTriggerRatio/slTriggerRatio): a buy order's SL ratio must
 *   be negative (54078; the docs have it backwards), single level only, last
 *   trigger only (54079), 0.0001 step; after fill the trigger price is derived
 *   from the average fill price, not rounded to tick.
 * - Position order-algo: only 1 full-close oco (51088); oco/conditional with
 *   sz and move_order_stop coexist freely, no count limit, combined size above
 *   the position not blocked; move_order_stop cannot be amended (51527/51000)
 *   and cannot use closeFraction.
 * - amend-order: amending price / adding a leg / passing 0 to delete a leg /
 *   changing staged levels all work; when staged levels are deleted down to 1,
 *   that level's sz is cleared automatically.
 *   amend-algos: after deleting one oco leg, read-back ordType becomes
 *   conditional.
 * - attachAlgoOrds on trigger (plan orders) only gets field-level validation;
 *   combinations aren't validated and sz isn't persisted — don't treat it as
 *   a capability.
 *
 * Usage:
 *   cd apps/api
 *   bun --env-file=../../.env run scripts/probe-okx-tpsl-template-matrix.ts \
 *     --account=<exchange_accounts.id> [--inst=ETH-USDT-SWAP] [--sections=order,order2,amend,ratio,position]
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
const INST = arg('inst') ?? 'ETH-USDT-SWAP';
const SECTIONS = new Set(
  (arg('sections') ?? 'order,algo,position,amend').split(','),
);
const JSON_OUT = arg('json');

const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (account?.exchange !== 'okx' || account.simulated !== true) {
  console.error('该账户行不是 okx 模拟盘（拒绝在实盘上运行）');
  process.exit(1);
}
const cred = decryptCredentials<{
  apiKey: string;
  apiSecret: string;
  passphrase: string;
}>(account);

// ---------------- Minimal signing client (no adapter dependency) ------------
const BASE = 'https://www.okx.com';
type Row = Record<string, any>;
type Envelope = { code: string; msg: string; data?: Row[] };
async function call(
  method: 'GET' | 'POST',
  path: string,
  query?: Record<string, string>,
  body?: unknown,
): Promise<Envelope> {
  const qs = query ? `?${new URLSearchParams(query)}` : '';
  const bodyText = body === undefined ? '' : JSON.stringify(body);
  const ts = new Date().toISOString();
  const sign = createHmac('sha256', cred.apiSecret)
    .update(ts + method + path + qs + bodyText)
    .digest('base64');
  const res = await fetch(`${BASE}${path}${qs}`, {
    method,
    headers: {
      'OK-ACCESS-KEY': cred.apiKey,
      'OK-ACCESS-SIGN': sign,
      'OK-ACCESS-TIMESTAMP': ts,
      'OK-ACCESS-PASSPHRASE': cred.passphrase,
      'Content-Type': 'application/json',
      'x-simulated-trading': '1',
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

/** Row-level result for order / algo-order endpoints */
const rowResult = (env: Envelope) => {
  const r = env.data?.[0] ?? {};
  const sCode = r.sCode ?? env.code;
  const sMsg = r.sMsg ?? env.msg;
  return { ok: sCode === '0', sCode, sMsg, row: r };
};

// ---------------- Result registry ----------------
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
const myAlgos: string[] = [];
let openedSz = 0;

const cancelOrder = async (ordId: string) => {
  const env = await post('/api/v5/trade/cancel-order', { instId: INST, ordId });
  const r = rowResult(env);
  if (!r.ok && r.sCode !== '51400' && r.sCode !== '51401')
    console.log(`    ⚠️ 撤单 ${ordId} 失败：${r.sCode} ${r.sMsg}`);
};
const cancelAlgos = async (ids: string[]) => {
  if (!ids.length) return;
  const env = await post(
    '/api/v5/trade/cancel-algos',
    ids.map((algoId) => ({ algoId, instId: INST })),
  );
  for (const r of env.data ?? [])
    if (r.sCode !== '0')
      console.log(`    ⚠️ 撤策略 ${r.algoId} 失败：${r.sCode} ${r.sMsg}`);
};

// ---------------- Instrument params / market data / account ----------------
const cfg = (await get('/api/v5/account/config')).data?.[0] ?? {};
const inst = (
  await get('/api/v5/public/instruments', { instType: 'SWAP', instId: INST })
).data?.[0];
if (!inst) throw new Error(`拿不到 ${INST} 合约信息`);
const tickSz = Number(inst.tickSz);
const lotSz = Number(inst.lotSz);
const minSz = Number(inst.minSz);
const ctVal = Number(inst.ctVal);
const last = Number(
  (await get('/api/v5/market/ticker', { instId: INST })).data?.[0]?.last,
);
const mark = Number(
  (await get('/api/v5/public/mark-price', { instType: 'SWAP', instId: INST }))
    .data?.[0]?.markPx,
);
if (!(last > 0) || !(mark > 0)) throw new Error('拿不到现价/标记价');
const pxDp = String(tickSz).split('.')[1]?.length ?? 0;
const px = (v: number) => (Math.round(v / tickSz) * tickSz).toFixed(pxDp);
const szDp = String(lotSz).split('.')[1]?.length ?? 0;
const szFmt = (v: number) => v.toFixed(szDp);
const szOf = (n: number) => szFmt(Math.max(minSz, n * lotSz));

const positionsBefore =
  (await get('/api/v5/account/positions', { instType: 'SWAP', instId: INST }))
    .data ?? [];
console.log(
  `=== OKX 模拟盘 account=${account.id} acctLv=${cfg.acctLv} posMode=${cfg.posMode}\n` +
    `    ${INST} last=${last} mark=${mark} tick=${tickSz} lot=${lotSz} minSz=${minSz} ctVal=${ctVal}\n` +
    `    既有仓位：${positionsBefore.map((p) => `${p.posSide} ${p.pos}@${p.avgPx}`).join(', ') || '无'} ===\n`,
);
if (cfg.posMode !== 'long_short_mode') {
  console.error('本探针按开平仓模式（long_short_mode）写，当前账户不是，退出');
  process.exit(1);
}
const TD = 'cross';
// Order: buy limit rests at 0.6×, won't fill; TP 1.3× / SL 0.5× (below the
// 0.6× order price)
const ENTRY = px(last * 0.6);
const TP1 = px(last * 1.3);
const TP2 = px(last * 1.4);
const TP3 = px(last * 1.5);
const SL1 = px(last * 0.5);
const SL2 = px(last * 0.45);
// Trailing TP/SL activation price (long closes by selling, so it's above)
const ACT = px(last * 1.2);
// Position (long): TP above mark, SL below
const P_TP1 = px(mark * 1.3);
const P_TP2 = px(mark * 1.4);
const P_SL1 = px(mark * 0.7);
const P_SL2 = px(mark * 0.65);

const clid = (tag: string) =>
  `pm${tag}${Date.now().toString(36)}`
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 32);

/** Place a non-filling limit buy with attach; returns row result + ordId */
async function placeLimitWithAttach(
  tag: string,
  sz: string,
  attach: Row[] | undefined,
  extra: Row = {},
) {
  const env = await post('/api/v5/trade/order', {
    instId: INST,
    tdMode: TD,
    side: 'buy',
    posSide: 'long',
    ordType: 'limit',
    px: ENTRY,
    sz,
    clOrdId: clid(tag),
    ...(attach ? { attachAlgoOrds: attach } : {}),
    ...extra,
  });
  const r = rowResult(env);
  if (r.ok && r.row.ordId) myOrders.push(r.row.ordId);
  return { ...r, ordId: r.row.ordId as string | undefined };
}
async function readOrder(ordId: string): Promise<Row | undefined> {
  return (await get('/api/v5/trade/order', { instId: INST, ordId })).data?.[0];
}
const summarizeAttach = (o: Row | undefined) =>
  (o?.attachAlgoOrds ?? [])
    .map(
      (a: Row) =>
        `{id=${a.attachAlgoId} tp=${a.tpTriggerPx || '-'}${a.tpTriggerRatio ? `(r${a.tpTriggerRatio})` : ''}/${a.tpOrdPx || '-'} sl=${a.slTriggerPx || '-'}${a.slTriggerRatio ? `(r${a.slTriggerRatio})` : ''}/${a.slOrdPx || '-'} sz=${a.sz || '-'} cb=${a.callbackRatio || a.callbackSpread || '-'} act=${a.activePx || '-'} amendPx=${a.amendPxOnTriggerType ?? '-'} tpType=${a.tpTriggerPxType || '-'}}`,
    )
    .join(' ');

async function pendingAlgos(ordType: string): Promise<Row[]> {
  return (
    (await get('/api/v5/trade/orders-algo-pending', { ordType, instId: INST }))
      .data ?? []
  );
}
const summarizeAlgo = (a: Row) =>
  `{${a.ordType} algoId=${a.algoId} state=${a.state} sz=${a.sz || '-'} cf=${a.closeFraction || '-'} tp=${a.tpTriggerPx || '-'}/${a.tpOrdPx || '-'} sl=${a.slTriggerPx || '-'}/${a.slOrdPx || '-'} cb=${a.callbackRatio || a.callbackSpread || '-'} act=${a.activePx || '-'} moveTrig=${a.moveTriggerPx || '-'} algoClOrdId=${a.algoClOrdId || '-'} amendPx=${a.amendPxOnTriggerType ?? '-'}}`;

async function placeAlgo(body: Row) {
  const env = await post('/api/v5/trade/order-algo', {
    instId: INST,
    tdMode: TD,
    side: 'sell',
    posSide: 'long',
    ...body,
  });
  const r = rowResult(env);
  if (r.ok && r.row.algoId) myAlgos.push(r.row.algoId);
  return { ...r, algoId: r.row.algoId as string | undefined };
}
const fmt = (r: { sCode: string; sMsg: string }) => `${r.sCode} ${r.sMsg}`;

try {
  // =====================================================================
  // A. Order carrier: place-order attachAlgoOrds
  // =====================================================================
  if (SECTIONS.has('order')) {
    console.log('\n--- A. 委托载体（随单附带 attachAlgoOrds） ---');

    // A1 single-level tp+sl
    {
      const r = await placeLimitWithAttach('a1', szOf(1), [
        {
          tpTriggerPx: TP1,
          tpOrdPx: '-1',
          slTriggerPx: SL1,
          slOrdPx: '-1',
          tpTriggerPxType: 'mark',
          slTriggerPxType: 'last',
        },
      ]);
      const o = r.ordId ? await readOrder(r.ordId) : undefined;
      record({
        id: 'A1',
        name: '委托：单档止盈+止损（一个元素，tp 按 mark、sl 按 last）',
        verdict: r.ok && o?.attachAlgoOrds?.length === 1 ? '✅' : '❌',
        detail: `${fmt(r)} 回读 ${summarizeAttach(o)}`,
      });
    }
    // A2 TP only / SL only
    for (const [id, name, el] of [
      ['A2a', '委托：只有止盈', { tpTriggerPx: TP1, tpOrdPx: '-1' }],
      ['A2b', '委托：只有止损', { slTriggerPx: SL1, slOrdPx: '-1' }],
    ] as const) {
      const r = await placeLimitWithAttach(id, szOf(1), [el as Row]);
      const o = r.ordId ? await readOrder(r.ordId) : undefined;
      record({
        id,
        name,
        verdict: r.ok ? '✅' : '❌',
        detail: `${fmt(r)} 回读 ${summarizeAttach(o)}`,
      });
    }
    // A3 staged TP: 2 TP levels (each with sz) + 1 SL; sz sums to order size
    {
      const r = await placeLimitWithAttach('a3', szOf(2), [
        {
          tpTriggerPx: TP1,
          tpOrdPx: '-1',
          sz: szOf(1),
          tpTriggerPxType: 'mark',
        },
        {
          tpTriggerPx: TP2,
          tpOrdPx: '-1',
          sz: szOf(1),
          tpTriggerPxType: 'mark',
        },
        { slTriggerPx: SL1, slOrdPx: '-1', slTriggerPxType: 'mark' },
      ]);
      const o = r.ordId ? await readOrder(r.ordId) : undefined;
      record({
        id: 'A3',
        name: '委托：分批止盈 2 档（各带 sz）+ 单档止损',
        verdict: r.ok && (o?.attachAlgoOrds?.length ?? 0) === 3 ? '✅' : '❌',
        detail: `${fmt(r)} 回读 ${summarizeAttach(o)}`,
        raw: o?.attachAlgoOrds,
      });
      // A3b staged + SL at entry price (amendPxOnTriggerType=1)
      const r2 = await placeLimitWithAttach('a3b', szOf(2), [
        { tpTriggerPx: TP1, tpOrdPx: '-1', sz: szOf(1) },
        { tpTriggerPx: TP2, tpOrdPx: '-1', sz: szOf(1) },
        { slTriggerPx: SL1, slOrdPx: '-1', amendPxOnTriggerType: '1' },
      ]);
      const o2 = r2.ordId ? await readOrder(r2.ordId) : undefined;
      record({
        id: 'A3b',
        name: '委托：分批止盈 + 止损开启开仓价止损（amendPxOnTriggerType=1，即保本）',
        verdict: r2.ok ? '✅' : '❌',
        detail: `${fmt(r2)} 回读 ${summarizeAttach(o2)}`,
      });
      // A3c the staged TP's SL also carries sz (partial SL)
      const r3 = await placeLimitWithAttach('a3c', szOf(2), [
        { tpTriggerPx: TP1, tpOrdPx: '-1', sz: szOf(1) },
        { tpTriggerPx: TP2, tpOrdPx: '-1', sz: szOf(1) },
        { slTriggerPx: SL1, slOrdPx: '-1', sz: szOf(1) },
      ]);
      const o3 = r3.ordId ? await readOrder(r3.ordId) : undefined;
      record({
        id: 'A3c',
        name: '委托：分批止盈 + 止损带 sz（部分止损，1/2）',
        verdict: r3.ok ? '✅' : '⚠️',
        detail: `${fmt(r3)} 回读 ${summarizeAttach(o3)}`,
      });
    }
    // A4 staged SL (two sl elements) — docs say 51084
    {
      const r = await placeLimitWithAttach('a4', szOf(2), [
        { tpTriggerPx: TP1, tpOrdPx: '-1', sz: szOf(2) },
        { slTriggerPx: SL1, slOrdPx: '-1', sz: szOf(1) },
        { slTriggerPx: SL2, slOrdPx: '-1', sz: szOf(1) },
      ]);
      record({
        id: 'A4',
        name: '委托：分批止损（2 个 sl 元素 + 1 个 tp）',
        verdict: r.ok ? '✅' : '❌',
        detail: `${fmt(r)}（文档：51084 止损不能超过 1 笔）`,
      });
      // A4b only two SLs, no TP
      const r2 = await placeLimitWithAttach('a4b', szOf(2), [
        { slTriggerPx: SL1, slOrdPx: '-1', sz: szOf(1) },
        { slTriggerPx: SL2, slOrdPx: '-1', sz: szOf(1) },
      ]);
      record({
        id: 'A4b',
        name: '委托：只有分批止损（2 个 sl 元素，无 tp）',
        verdict: r2.ok ? '✅' : '❌',
        detail: fmt(r2),
      });
    }
    // A5 invalid-value controls for staged constraints
    for (const [id, name, attach] of [
      [
        'A5a',
        '委托：分批止盈 sz 之和 ≠ 委托量（文档 51083）',
        [
          { tpTriggerPx: TP1, tpOrdPx: '-1', sz: szOf(1) },
          { tpTriggerPx: TP2, tpOrdPx: '-1', sz: szOf(2) },
          { slTriggerPx: SL1, slOrdPx: '-1' },
        ],
      ],
      [
        'A5b',
        '委托：分批止盈两档触发价相等（文档 51081）',
        [
          { tpTriggerPx: TP1, tpOrdPx: '-1', sz: szOf(1) },
          { tpTriggerPx: TP1, tpOrdPx: '-1', sz: szOf(1) },
          { slTriggerPx: SL1, slOrdPx: '-1' },
        ],
      ],
      [
        'A5c',
        '委托：分批里某元素同时带 tp+sl（文档 51076）',
        [
          {
            tpTriggerPx: TP1,
            tpOrdPx: '-1',
            sz: szOf(1),
            slTriggerPx: SL1,
            slOrdPx: '-1',
          },
          { tpTriggerPx: TP2, tpOrdPx: '-1', sz: szOf(1) },
        ],
      ],
      [
        'A5d',
        '委托：分批两档触发价类型不一致（文档 51080）',
        [
          {
            tpTriggerPx: TP1,
            tpOrdPx: '-1',
            sz: szOf(1),
            tpTriggerPxType: 'mark',
          },
          {
            tpTriggerPx: TP2,
            tpOrdPx: '-1',
            sz: szOf(1),
            tpTriggerPxType: 'last',
          },
          { slTriggerPx: SL1, slOrdPx: '-1' },
        ],
      ],
    ] as const) {
      const r = await placeLimitWithAttach(
        id,
        szOf(2),
        attach as unknown as Row[],
      );
      record({
        id,
        name,
        verdict: r.ok ? '⚠️' : '✅',
        detail: `${fmt(r)}${r.ok ? '（被受理了！约束不成立）' : ''}`,
      });
    }
    // A6 trigger ratio (the template's native basis): tpTriggerRatio /
    // slTriggerRatio
    {
      const r = await placeLimitWithAttach('a6', szOf(1), [
        {
          tpTriggerRatio: '0.1',
          tpOrdPx: '-1',
          slTriggerRatio: '0.05',
          slOrdPx: '-1',
        },
      ]);
      const o = r.ordId ? await readOrder(r.ordId) : undefined;
      record({
        id: 'A6',
        name: '委托：按比例附带（tpTriggerRatio=0.1 / slTriggerRatio=0.05，不给绝对价）',
        verdict: r.ok ? '✅' : '❌',
        detail: `${fmt(r)} 回读 ${summarizeAttach(o)}`,
        raw: o?.attachAlgoOrds,
      });
      const r2 = await placeLimitWithAttach('a6b', szOf(2), [
        { tpTriggerRatio: '0.1', tpOrdPx: '-1', sz: szOf(1) },
        { tpTriggerRatio: '0.2', tpOrdPx: '-1', sz: szOf(1) },
        { slTriggerRatio: '0.05', slOrdPx: '-1' },
      ]);
      const o2 = r2.ordId ? await readOrder(r2.ordId) : undefined;
      record({
        id: 'A6b',
        name: '委托：分批止盈按比例（两档 ratio 不同）+ 止损按比例',
        verdict: r2.ok ? '✅' : '❌',
        detail: `${fmt(r2)} 回读 ${summarizeAttach(o2)}`,
      });
      const r3 = await placeLimitWithAttach('a6c', szOf(1), [
        { tpTriggerRatio: '-0.1', tpOrdPx: '-1' },
      ]);
      record({
        id: 'A6c',
        name: '委托：买单 tpTriggerRatio 为负（非法值对照）',
        verdict: r3.ok ? '⚠️' : '✅',
        detail: fmt(r3),
      });
    }
    // A7 trailing TP/SL attached to the order
    {
      const r = await placeLimitWithAttach('a7', szOf(1), [
        { callbackRatio: '0.05', activePx: ACT },
      ]);
      const o = r.ordId ? await readOrder(r.ordId) : undefined;
      record({
        id: 'A7',
        name: '委托：只附带移动止盈止损（callbackRatio=0.05 + activePx）',
        verdict: r.ok ? '✅' : '❌',
        detail: `${fmt(r)} 回读 ${summarizeAttach(o)}`,
        raw: o?.attachAlgoOrds,
      });
      const r2 = await placeLimitWithAttach('a7b', szOf(1), [
        { callbackRatio: '5', activePx: ACT },
      ]);
      record({
        id: 'A7b',
        name: '委托：移动 callbackRatio=5（500%，非法值对照）',
        verdict: r2.ok ? '⚠️' : '✅',
        detail: fmt(r2),
      });
      const r3 = await placeLimitWithAttach('a7c', szOf(1), [
        { callbackSpread: px(last * 0.02), activePx: ACT },
      ]);
      const o3 = r3.ordId ? await readOrder(r3.ordId) : undefined;
      record({
        id: 'A7c',
        name: '委托：移动按价距 callbackSpread',
        verdict: r3.ok ? '✅' : '❌',
        detail: `${fmt(r3)} 回读 ${summarizeAttach(o3)}`,
      });
      const r4 = await placeLimitWithAttach('a7d', szOf(1), [
        { callbackRatio: '0.05' },
      ]);
      const o4 = r4.ordId ? await readOrder(r4.ordId) : undefined;
      record({
        id: 'A7d',
        name: '委托：移动不带激活价（成交即激活）',
        verdict: r4.ok ? '✅' : '❌',
        detail: `${fmt(r4)} 回读 ${summarizeAttach(o4)}`,
      });
    }
    // A8 combination: single-level tp/sl + trailing
    {
      const r = await placeLimitWithAttach('a8', szOf(1), [
        { tpTriggerPx: TP1, tpOrdPx: '-1', slTriggerPx: SL1, slOrdPx: '-1' },
        { callbackRatio: '0.05', activePx: ACT },
      ]);
      const o = r.ordId ? await readOrder(r.ordId) : undefined;
      record({
        id: 'A8',
        name: '委托：单档止盈止损 + 移动止盈止损同挂',
        verdict: r.ok ? '✅' : '❌',
        detail: `${fmt(r)} 回读 ${summarizeAttach(o)}`,
      });
      const r2 = await placeLimitWithAttach('a8b', szOf(1), [
        {
          tpTriggerPx: TP1,
          tpOrdPx: '-1',
          slTriggerPx: SL1,
          slOrdPx: '-1',
          callbackRatio: '0.05',
          activePx: ACT,
        },
      ]);
      const o2 = r2.ordId ? await readOrder(r2.ordId) : undefined;
      record({
        id: 'A8b',
        name: '委托：同一个元素里既有 tp/sl 又有 callbackRatio',
        verdict: r2.ok ? '⚠️' : '✅',
        detail: `${fmt(r2)} 回读 ${summarizeAttach(o2)}`,
      });
      // A8c staged + SL + trailing, all three
      const r3 = await placeLimitWithAttach('a8c', szOf(2), [
        { tpTriggerPx: TP1, tpOrdPx: '-1', sz: szOf(1) },
        { tpTriggerPx: TP2, tpOrdPx: '-1', sz: szOf(1) },
        { slTriggerPx: SL1, slOrdPx: '-1' },
        { callbackRatio: '0.05', activePx: ACT },
      ]);
      const o3 = r3.ordId ? await readOrder(r3.ordId) : undefined;
      record({
        id: 'A8c',
        name: '委托：分批止盈 + 止损 + 移动 三者同挂',
        verdict: r3.ok ? '✅' : '❌',
        detail: `${fmt(r3)} 回读 ${summarizeAttach(o3)}`,
      });
      // A8d two trailings
      const r4 = await placeLimitWithAttach('a8d', szOf(2), [
        { callbackRatio: '0.05', activePx: ACT },
        { callbackRatio: '0.1', activePx: px(last * 1.25) },
      ]);
      record({
        id: 'A8d',
        name: '委托：两个移动止盈止损元素',
        verdict: r4.ok ? '✅' : '❌',
        detail: fmt(r4),
      });
    }
    // A9 limit TP (tpOrdKind=limit) with staged levels
    {
      const r = await placeLimitWithAttach('a9', szOf(2), [
        { tpOrdKind: 'limit', tpOrdPx: TP1, sz: szOf(1) },
        { tpOrdKind: 'limit', tpOrdPx: TP2, sz: szOf(1) },
        { slTriggerPx: SL1, slOrdPx: '-1' },
      ]);
      const o = r.ordId ? await readOrder(r.ordId) : undefined;
      record({
        id: 'A9',
        name: '委托：分批限价止盈（tpOrdKind=limit，成交后直接挂限价卖单）+ 止损',
        verdict: r.ok ? '✅' : '❌',
        detail: `${fmt(r)} 回读 ${summarizeAttach(o)}`,
      });
    }
    // A10 attached to a plan order (trigger algo order): tp/sl + trailing
    {
      const trigPx = px(last * 0.7);
      const env = await post('/api/v5/trade/order-algo', {
        instId: INST,
        tdMode: TD,
        side: 'buy',
        posSide: 'long',
        ordType: 'trigger',
        sz: szOf(2),
        triggerPx: trigPx,
        orderPx: '-1',
        triggerPxType: 'mark',
        attachAlgoOrds: [
          { tpTriggerPx: TP1, tpOrdPx: '-1', sz: szOf(1) },
          { tpTriggerPx: TP2, tpOrdPx: '-1', sz: szOf(1) },
          { slTriggerPx: SL1, slOrdPx: '-1' },
          { callbackRatio: '0.05', activePx: ACT },
        ],
      });
      const r = rowResult(env);
      if (r.ok && r.row.algoId) myAlgos.push(r.row.algoId);
      let echo = '';
      if (r.ok) {
        const d = (
          await get('/api/v5/trade/order-algo', { algoId: r.row.algoId })
        ).data?.[0];
        echo = ` 回读 attach=${JSON.stringify(d?.attachAlgoOrds ?? [])}`;
      }
      record({
        id: 'A10',
        name: '计划委托（trigger）附带：分批止盈 + 止损 + 移动',
        verdict: r.ok ? '✅' : '❌',
        detail: `${fmt(r)}${echo}`,
      });
      if (!r.ok) {
        const env2 = await post('/api/v5/trade/order-algo', {
          instId: INST,
          tdMode: TD,
          side: 'buy',
          posSide: 'long',
          ordType: 'trigger',
          sz: szOf(1),
          triggerPx: trigPx,
          orderPx: '-1',
          attachAlgoOrds: [
            {
              tpTriggerPx: TP1,
              tpOrdPx: '-1',
              slTriggerPx: SL1,
              slOrdPx: '-1',
            },
          ],
        });
        const r2 = rowResult(env2);
        if (r2.ok && r2.row.algoId) myAlgos.push(r2.row.algoId);
        record({
          id: 'A10b',
          name: '计划委托附带：单档 tp+sl（退一步对照）',
          verdict: r2.ok ? '✅' : '❌',
          detail: fmt(r2),
        });
        const env3 = await post('/api/v5/trade/order-algo', {
          instId: INST,
          tdMode: TD,
          side: 'buy',
          posSide: 'long',
          ordType: 'trigger',
          sz: szOf(1),
          triggerPx: trigPx,
          orderPx: '-1',
          attachAlgoOrds: [{ callbackRatio: '0.05', activePx: ACT }],
        });
        const r3 = rowResult(env3);
        if (r3.ok && r3.row.algoId) myAlgos.push(r3.row.algoId);
        record({
          id: 'A10c',
          name: '计划委托附带：只有移动',
          verdict: r3.ok ? '✅' : '❌',
          detail: fmt(r3),
        });
      }
    }
  }

  // =====================================================================
  // A'. Controls added after round one (ratio sign / trailing + TP
  // combinations / invalid values on plan-order attach)
  // =====================================================================
  if (SECTIONS.has('order2')) {
    console.log(
      '\n--- A2. 补测：比例符号 / 止盈+移动 / 计划委托附带的校验 ---',
    );
    // 54078 says a buy order's slTriggerRatio must be in (-1,0) (the docs say
    // (0,1); measured the other way round)
    {
      const r = await placeLimitWithAttach('a6r', szOf(1), [
        {
          tpTriggerRatio: '0.1',
          tpOrdPx: '-1',
          slTriggerRatio: '-0.05',
          slOrdPx: '-1',
        },
      ]);
      const o = r.ordId ? await readOrder(r.ordId) : undefined;
      record({
        id: 'A6r',
        name: '委托：按比例附带，买单 sl 比例取负（tp 0.1 / sl -0.05）',
        verdict: r.ok ? '✅' : '❌',
        detail: `${fmt(r)} 回读 ${summarizeAttach(o)}`,
        raw: o?.attachAlgoOrds,
      });
      const r2 = await placeLimitWithAttach('a6r2', szOf(2), [
        { tpTriggerRatio: '0.1', tpOrdPx: '-1', sz: szOf(1) },
        { tpTriggerRatio: '0.2', tpOrdPx: '-1', sz: szOf(1) },
        { slTriggerRatio: '-0.05', slOrdPx: '-1' },
      ]);
      const o2 = r2.ordId ? await readOrder(r2.ordId) : undefined;
      record({
        id: 'A6r2',
        name: '委托：分批止盈按比例（0.1/0.2）+ 止损比例 -0.05',
        verdict: r2.ok ? '✅' : '❌',
        detail: `${fmt(r2)} 回读 ${summarizeAttach(o2)}`,
      });
      const r3 = await placeLimitWithAttach('a6r3', szOf(1), [
        {
          tpTriggerRatio: '0.1',
          tpOrdPx: '-1',
          tpTriggerPxType: 'mark',
          slTriggerRatio: '-0.05',
          slOrdPx: '-1',
          slTriggerPxType: 'mark',
        },
      ]);
      record({
        id: 'A6r3',
        name: '委托：按比例附带 + 触发价类型 mark（54079 说比例只能按 last）',
        verdict: r3.ok ? '⚠️' : '✅',
        detail: fmt(r3),
      });
      const r4 = await placeLimitWithAttach('a6r4', szOf(1), [
        { tpTriggerRatio: '0.10005', tpOrdPx: '-1' },
      ]);
      record({
        id: 'A6r4',
        name: '委托：比例不是 0.0001 的整数倍（非法对照）',
        verdict: r4.ok ? '⚠️' : '✅',
        detail: fmt(r4),
      });
    }
    // Trailing = takes the SL slot: so can "TP + trailing" and "staged TP +
    // trailing" work
    {
      const r = await placeLimitWithAttach('a8e', szOf(1), [
        { tpTriggerPx: TP1, tpOrdPx: '-1' },
        { callbackRatio: '0.05', activePx: ACT },
      ]);
      const o = r.ordId ? await readOrder(r.ordId) : undefined;
      record({
        id: 'A8e',
        name: '委托：单档止盈 + 移动（不带止损）',
        verdict: r.ok ? '✅' : '❌',
        detail: `${fmt(r)} 回读 ${summarizeAttach(o)}`,
      });
      const r2 = await placeLimitWithAttach('a8f', szOf(2), [
        { tpTriggerPx: TP1, tpOrdPx: '-1', sz: szOf(1) },
        { tpTriggerPx: TP2, tpOrdPx: '-1', sz: szOf(1) },
        { callbackRatio: '0.05', activePx: ACT },
      ]);
      const o2 = r2.ordId ? await readOrder(r2.ordId) : undefined;
      record({
        id: 'A8f',
        name: '委托：分批止盈 2 档 + 移动（不带止损）',
        verdict: r2.ok ? '✅' : '❌',
        detail: `${fmt(r2)} 回读 ${summarizeAttach(o2)}`,
      });
      const r3 = await placeLimitWithAttach('a8g', szOf(1), [
        { slTriggerPx: SL1, slOrdPx: '-1' },
        { callbackRatio: '0.05', activePx: ACT },
      ]);
      record({
        id: 'A8g',
        name: '委托：止损 + 移动（预期 54091）',
        verdict: r3.ok ? '⚠️' : '✅',
        detail: fmt(r3),
      });
      const r4 = await placeLimitWithAttach('a8h', szOf(1), [
        {
          tpTriggerPx: TP1,
          tpOrdPx: '-1',
          callbackRatio: '0.05',
          activePx: ACT,
        },
      ]);
      const o4 = r4.ordId ? await readOrder(r4.ordId) : undefined;
      record({
        id: 'A8h',
        name: '委托：同一元素里 tp + callbackRatio（无 sl）',
        verdict: r4.ok ? '✅' : '❌',
        detail: `${fmt(r4)} 回读 ${summarizeAttach(o4)}`,
      });
      // Amend: on an order with only TP, add a trailing
      if (r.ordId) {
        // First place another order with only tp
        const r5 = await placeLimitWithAttach('a8i', szOf(1), [
          { tpTriggerPx: TP1, tpOrdPx: '-1' },
        ]);
        if (r5.ordId) {
          const a = rowResult(
            await post('/api/v5/trade/amend-order', {
              instId: INST,
              ordId: r5.ordId,
              attachAlgoOrds: [{ newCallbackRatio: '0.05', newActivePx: ACT }],
            }),
          );
          await sleep(400);
          record({
            id: 'A8i',
            name: '改委托：只有止盈的委托追加移动',
            verdict: a.ok ? '✅' : '❌',
            detail: `${fmt(a)} 回读 ${summarizeAttach(await readOrder(r5.ordId))}`,
          });
        }
        // Amend: on an order with tp+trailing, change the trailing's callback
        // / delete the trailing
        const o = await readOrder(r.ordId);
        const tr = (o?.attachAlgoOrds ?? []).find((l: Row) => l.callbackRatio);
        if (tr) {
          const a = rowResult(
            await post('/api/v5/trade/amend-order', {
              instId: INST,
              ordId: r.ordId,
              attachAlgoOrds: [
                { attachAlgoId: tr.attachAlgoId, newCallbackRatio: '0' },
              ],
            }),
          );
          await sleep(400);
          record({
            id: 'A8j',
            name: '改委托：newCallbackRatio=0 能不能删移动',
            verdict: a.ok ? '✅' : '❌',
            detail: `${fmt(a)} 回读 ${summarizeAttach(await readOrder(r.ordId))}`,
          });
        }
      }
    }
    // Plan-order attach: accepted ≠ validated; send invalid values
    {
      const trigPx = px(last * 0.7);
      const mk = (attach: Row[]) =>
        post('/api/v5/trade/order-algo', {
          instId: INST,
          tdMode: TD,
          side: 'buy',
          posSide: 'long',
          ordType: 'trigger',
          sz: szOf(2),
          triggerPx: trigPx,
          orderPx: '-1',
          attachAlgoOrds: attach,
        });
      const cases: Array<[string, string, Row[], 'expectReject' | 'expectOk']> =
        [
          [
            'A10d',
            '计划委托附带：callbackRatio=5（非法）',
            [{ callbackRatio: '5', activePx: ACT }],
            'expectReject',
          ],
          [
            'A10e',
            '计划委托附带：分批 sz 之和 ≠ 委托量',
            [
              { tpTriggerPx: TP1, tpOrdPx: '-1', sz: szOf(1) },
              { tpTriggerPx: TP2, tpOrdPx: '-1', sz: szOf(5) },
            ],
            'expectReject',
          ],
          [
            'A10f',
            '计划委托附带：两个 sl',
            [
              { slTriggerPx: SL1, slOrdPx: '-1' },
              { slTriggerPx: SL2, slOrdPx: '-1' },
            ],
            'expectReject',
          ],
          [
            'A10g',
            '计划委托附带：sl + 移动（place-order 上是 54091）',
            [
              { slTriggerPx: SL1, slOrdPx: '-1' },
              { callbackRatio: '0.05', activePx: ACT },
            ],
            'expectReject',
          ],
          [
            'A10h',
            '计划委托附带：tpTriggerPx=abc（非法）',
            [{ tpTriggerPx: 'abc', tpOrdPx: '-1' }],
            'expectReject',
          ],
        ];
      for (const [id, name, attach, exp] of cases) {
        const r = rowResult(await mk(attach));
        if (r.ok && r.row.algoId) myAlgos.push(r.row.algoId);
        let echo = '';
        if (r.ok) {
          const d = (
            await get('/api/v5/trade/order-algo', { algoId: r.row.algoId })
          ).data?.[0];
          echo = ` 回读 ${(d?.attachAlgoOrds ?? []).map((a: Row) => `{tp=${a.tpTriggerPx || '-'} sl=${a.slTriggerPx || '-'} sz=${a.sz || '-'} cb=${a.callbackRatio || '-'}}`).join(' ')}`;
        }
        record({
          id,
          name,
          verdict:
            exp === 'expectReject' ? (r.ok ? '⚠️' : '✅') : r.ok ? '✅' : '❌',
          detail: `${fmt(r)}${r.ok && exp === 'expectReject' ? '（被受理了：该字段在计划委托附带上未被校验）' : ''}${echo}`,
        });
      }
    }
    for (const id of myOrders.splice(0)) await cancelOrder(id);
    await cancelAlgos(myAlgos.splice(0));
  }

  // =====================================================================
  // R. Market order with ratio attach: is the trigger price of the algo
  // order created on fill already derived from the average fill price
  // =====================================================================
  if (SECTIONS.has('ratio')) {
    console.log('\n--- R. 市价开仓按比例附带（tp +10% / sl -5%） ---');
    const env = await post('/api/v5/trade/order', {
      instId: INST,
      tdMode: TD,
      side: 'buy',
      posSide: 'long',
      ordType: 'market',
      sz: szOf(1),
      clOrdId: clid('r1'),
      attachAlgoOrds: [
        {
          tpTriggerRatio: '0.1',
          tpOrdPx: '-1',
          slTriggerRatio: '-0.05',
          slOrdPx: '-1',
          attachAlgoClOrdId: clid('r1a'),
        },
      ],
    });
    const r = rowResult(env);
    if (r.ok) openedSz += Number(szOf(1));
    await sleep(2500);
    const pos = (
      await get('/api/v5/account/positions', { instType: 'SWAP', instId: INST })
    ).data?.find((p) => p.posSide === 'long');
    const fill = (
      await get('/api/v5/trade/order', { instId: INST, ordId: r.row.ordId })
    ).data?.[0];
    const gen = [
      ...(await pendingAlgos('oco')),
      ...(await pendingAlgos('conditional')),
    ].filter((a) => Number(a.cTime) > Date.now() - 30_000);
    for (const a of gen) myAlgos.push(a.algoId);
    const avg = Number(fill?.avgPx ?? pos?.avgPx);
    record({
      id: 'R1',
      name: '市价开仓按比例附带 → 生成策略单的触发价 vs 成交均价×(1±ratio)',
      verdict: r.ok && gen.length ? '✅' : '❌',
      detail: `${fmt(r)} 成交均价 avgPx=${fill?.avgPx} 仓位 avgPx=${pos?.avgPx}；期望 tp≈${(avg * 1.1).toFixed(2)} sl≈${(avg * 0.95).toFixed(2)}；生成：${gen.map(summarizeAlgo).join(' ')}`,
      raw: { fill, gen },
    });
    // Re-check on the same one: limit order with ratio — before fill, is
    // tpTriggerPx in the attach read-back empty (only the ratio stored)
  }

  // =====================================================================
  // D. Amending attached orders on an order (amend-order attachAlgoOrds)
  // =====================================================================
  if (SECTIONS.has('amend')) {
    console.log('\n--- D. 改委托附带（amend-order） ---');
    // D1 single level: change TP price, add SL, delete TP
    {
      const r = await placeLimitWithAttach('d1', szOf(1), [
        { tpTriggerPx: TP1, tpOrdPx: '-1' },
      ]);
      const o = r.ordId ? await readOrder(r.ordId) : undefined;
      const attachId = o?.attachAlgoOrds?.[0]?.attachAlgoId;
      if (r.ordId && attachId) {
        const a1 = rowResult(
          await post('/api/v5/trade/amend-order', {
            instId: INST,
            ordId: r.ordId,
            attachAlgoOrds: [
              { attachAlgoId: attachId, newTpTriggerPx: TP2, newTpOrdPx: '-1' },
            ],
          }),
        );
        await sleep(400);
        const o1 = await readOrder(r.ordId);
        record({
          id: 'D1a',
          name: '改委托：单档只改止盈触发价',
          verdict: a1.ok ? '✅' : '❌',
          detail: `${fmt(a1)} 回读 ${summarizeAttach(o1)}`,
        });
        const a2 = rowResult(
          await post('/api/v5/trade/amend-order', {
            instId: INST,
            ordId: r.ordId,
            attachAlgoOrds: [
              {
                attachAlgoId: attachId,
                newSlTriggerPx: SL1,
                newSlOrdPx: '-1',
                newSlTriggerPxType: 'mark',
              },
            ],
          }),
        );
        await sleep(400);
        const o2 = await readOrder(r.ordId);
        record({
          id: 'D1b',
          name: '改委托：给只有止盈的元素新增止损',
          verdict: a2.ok ? '✅' : '❌',
          detail: `${fmt(a2)} 回读 ${summarizeAttach(o2)}`,
        });
        const a3 = rowResult(
          await post('/api/v5/trade/amend-order', {
            instId: INST,
            ordId: r.ordId,
            attachAlgoOrds: [{ attachAlgoId: attachId, newTpTriggerPx: '0' }],
          }),
        );
        await sleep(400);
        const o3 = await readOrder(r.ordId);
        record({
          id: 'D1c',
          name: '改委托：newTpTriggerPx=0 删止盈（止损应保留）',
          verdict: a3.ok ? '✅' : '❌',
          detail: `${fmt(a3)} 回读 ${summarizeAttach(o3)}`,
        });
        // D1d order without attach: add one via amend
        const r0 = await placeLimitWithAttach('d1d', szOf(1), undefined);
        if (r0.ordId) {
          const a4 = rowResult(
            await post('/api/v5/trade/amend-order', {
              instId: INST,
              ordId: r0.ordId,
              attachAlgoOrds: [
                {
                  newTpTriggerPx: TP1,
                  newTpOrdPx: '-1',
                  newTpTriggerPxType: 'last',
                  newSlTriggerPx: SL1,
                  newSlOrdPx: '-1',
                  newSlTriggerPxType: 'last',
                },
              ],
            }),
          );
          await sleep(400);
          const o4 = await readOrder(r0.ordId);
          record({
            id: 'D1d',
            name: '改委托：给原本没有附带的委托新增 tp+sl',
            verdict: a4.ok && o4?.attachAlgoOrds?.length ? '✅' : '❌',
            detail: `${fmt(a4)} 回读 ${summarizeAttach(o4)}`,
          });
          // D1e then add a trailing element to it (no attachAlgoId)
          const a5 = rowResult(
            await post('/api/v5/trade/amend-order', {
              instId: INST,
              ordId: r0.ordId,
              attachAlgoOrds: [{ newCallbackRatio: '0.05', newActivePx: ACT }],
            }),
          );
          await sleep(400);
          const o5 = await readOrder(r0.ordId);
          record({
            id: 'D1e',
            name: '改委托：在已有 tp/sl 之外追加一个移动元素',
            verdict: a5.ok ? '✅' : '❌',
            detail: `${fmt(a5)} 回读 ${summarizeAttach(o5)}`,
          });
        }
      } else {
        record({
          id: 'D1',
          name: '改委托：铺底单没挂上',
          verdict: '❓',
          detail: fmt(r),
        });
      }
    }
    // D2 staged: change one level's price, one level's sz, delete one level
    {
      const r = await placeLimitWithAttach('d2', szOf(3), [
        { tpTriggerPx: TP1, tpOrdPx: '-1', sz: szOf(1) },
        { tpTriggerPx: TP2, tpOrdPx: '-1', sz: szOf(2) },
        { slTriggerPx: SL1, slOrdPx: '-1' },
      ]);
      const o = r.ordId ? await readOrder(r.ordId) : undefined;
      const legs: Row[] = o?.attachAlgoOrds ?? [];
      const tpLegs = legs.filter((l) => l.tpTriggerPx);
      const slLeg = legs.find((l) => l.slTriggerPx);
      if (r.ordId && tpLegs.length === 2 && slLeg) {
        const a1 = rowResult(
          await post('/api/v5/trade/amend-order', {
            instId: INST,
            ordId: r.ordId,
            attachAlgoOrds: [
              {
                attachAlgoId: tpLegs[0].attachAlgoId,
                newTpTriggerPx: TP3,
                newTpOrdPx: '-1',
                sz: tpLegs[0].sz,
              },
            ],
          }),
        );
        await sleep(400);
        record({
          id: 'D2a',
          name: '改委托：分批里只改第 1 档止盈触发价',
          verdict: a1.ok ? '✅' : '❌',
          detail: `${fmt(a1)} 回读 ${summarizeAttach(await readOrder(r.ordId))}`,
        });
        const a2 = rowResult(
          await post('/api/v5/trade/amend-order', {
            instId: INST,
            ordId: r.ordId,
            attachAlgoOrds: [
              {
                attachAlgoId: tpLegs[0].attachAlgoId,
                newTpTriggerPx: TP3,
                newTpOrdPx: '-1',
                sz: szOf(2),
              },
              {
                attachAlgoId: tpLegs[1].attachAlgoId,
                newTpTriggerPx: TP2,
                newTpOrdPx: '-1',
                sz: szOf(1),
              },
            ],
          }),
        );
        await sleep(400);
        record({
          id: 'D2b',
          name: '改委托：分批两档互换 sz（和不变）',
          verdict: a2.ok ? '✅' : '❌',
          detail: `${fmt(a2)} 回读 ${summarizeAttach(await readOrder(r.ordId))}`,
        });
        const a3 = rowResult(
          await post('/api/v5/trade/amend-order', {
            instId: INST,
            ordId: r.ordId,
            attachAlgoOrds: [
              {
                attachAlgoId: tpLegs[0].attachAlgoId,
                newTpTriggerPx: TP3,
                newTpOrdPx: '-1',
                sz: szOf(3),
              },
            ],
          }),
        );
        record({
          id: 'D2c',
          name: '改委托：分批只改一档 sz 使总和 ≠ 委托量（应拒）',
          verdict: a3.ok ? '⚠️' : '✅',
          detail: fmt(a3),
        });
        const a4 = rowResult(
          await post('/api/v5/trade/amend-order', {
            instId: INST,
            ordId: r.ordId,
            attachAlgoOrds: [
              { attachAlgoId: tpLegs[1].attachAlgoId, newTpTriggerPx: '0' },
            ],
          }),
        );
        await sleep(400);
        record({
          id: 'D2d',
          name: '改委托：分批里删掉一档止盈（newTpTriggerPx=0）',
          verdict: a4.ok ? '✅' : '❌',
          detail: `${fmt(a4)} 回读 ${summarizeAttach(await readOrder(r.ordId))}`,
        });
        const a5 = rowResult(
          await post('/api/v5/trade/amend-order', {
            instId: INST,
            ordId: r.ordId,
            attachAlgoOrds: [
              { attachAlgoId: slLeg.attachAlgoId, amendPxOnTriggerType: '1' },
            ],
          }),
        );
        await sleep(400);
        record({
          id: 'D2e',
          name: '改委托：给分批的止损开启开仓价止损',
          verdict: a5.ok ? '✅' : '❌',
          detail: `${fmt(a5)} 回读 ${summarizeAttach(await readOrder(r.ordId))}`,
        });
      } else {
        record({
          id: 'D2',
          name: '改委托（分批）：铺底单没挂上',
          verdict: '❓',
          detail: `${fmt(r)} ${summarizeAttach(o)}`,
        });
      }
    }
    // D3 trailing: change callback / activation price
    {
      const r = await placeLimitWithAttach('d3', szOf(1), [
        { callbackRatio: '0.05', activePx: ACT },
      ]);
      const o = r.ordId ? await readOrder(r.ordId) : undefined;
      const leg = o?.attachAlgoOrds?.[0];
      if (r.ordId && leg?.attachAlgoId) {
        const a1 = rowResult(
          await post('/api/v5/trade/amend-order', {
            instId: INST,
            ordId: r.ordId,
            attachAlgoOrds: [
              {
                attachAlgoId: leg.attachAlgoId,
                newCallbackRatio: '0.08',
                newActivePx: px(last * 1.25),
              },
            ],
          }),
        );
        await sleep(400);
        record({
          id: 'D3a',
          name: '改委托：移动改回调比例与激活价',
          verdict: a1.ok ? '✅' : '❌',
          detail: `${fmt(a1)} 回读 ${summarizeAttach(await readOrder(r.ordId))}`,
        });
        const a2 = rowResult(
          await post('/api/v5/trade/amend-order', {
            instId: INST,
            ordId: r.ordId,
            attachAlgoOrds: [
              {
                attachAlgoId: leg.attachAlgoId,
                newCallbackSpread: px(last * 0.02),
              },
            ],
          }),
        );
        await sleep(400);
        record({
          id: 'D3b',
          name: '改委托：移动由比例改成价距',
          verdict: a2.ok ? '✅' : '⚠️',
          detail: `${fmt(a2)} 回读 ${summarizeAttach(await readOrder(r.ordId))}`,
        });
      } else {
        record({
          id: 'D3',
          name: '改委托（移动）：铺底单没挂上',
          verdict: '❓',
          detail: fmt(r),
        });
      }
    }
    // End of the order section: cancel all our resting orders so they don't
    // interfere with the position section
    for (const id of myOrders.splice(0)) await cancelOrder(id);
    await cancelAlgos(myAlgos.splice(0));
  }

  // =====================================================================
  // B. Order fills → which algo orders get created (market open with attach)
  // C. Position carrier: order-algo
  // =====================================================================
  if (SECTIONS.has('position') || SECTIONS.has('algo')) {
    console.log('\n--- B. 市价开仓带附带 → 成交后生成的策略单 ---');

    const openWith = async (tag: string, sz: string, attach: Row[]) => {
      const env = await post('/api/v5/trade/order', {
        instId: INST,
        tdMode: TD,
        side: 'buy',
        posSide: 'long',
        ordType: 'market',
        sz,
        clOrdId: clid(tag),
        attachAlgoOrds: attach,
      });
      const r = rowResult(env);
      if (r.ok) openedSz += Number(sz);
      return r;
    };
    // B1: 2 staged levels + SL (breakeven) + trailing, all on a market order
    let b1 = await openWith('b1', szOf(3), [
      {
        tpTriggerPx: P_TP1,
        tpOrdPx: '-1',
        sz: szOf(1),
        attachAlgoClOrdId: clid('b1tp1'),
      },
      {
        tpTriggerPx: P_TP2,
        tpOrdPx: '-1',
        sz: szOf(2),
        attachAlgoClOrdId: clid('b1tp2'),
      },
      {
        slTriggerPx: P_SL1,
        slOrdPx: '-1',
        amendPxOnTriggerType: '1',
        attachAlgoClOrdId: clid('b1sl'),
      },
      {
        callbackRatio: '0.05',
        activePx: px(mark * 1.2),
        attachAlgoClOrdId: clid('b1tr'),
      },
    ]);
    let b1Variant = '分批2档+保本止损+移动';
    if (!b1.ok) {
      record({
        id: 'B1-try1',
        name: `市价开仓附带 ${b1Variant}`,
        verdict: '❌',
        detail: fmt(b1),
      });
      b1 = await openWith('b1b', szOf(3), [
        { tpTriggerPx: P_TP1, tpOrdPx: '-1', sz: szOf(1) },
        { tpTriggerPx: P_TP2, tpOrdPx: '-1', sz: szOf(2) },
        { slTriggerPx: P_SL1, slOrdPx: '-1', amendPxOnTriggerType: '1' },
      ]);
      b1Variant = '分批2档+保本止损';
      if (!b1.ok) {
        record({
          id: 'B1-try2',
          name: `市价开仓附带 ${b1Variant}`,
          verdict: '❌',
          detail: fmt(b1),
        });
        b1 = await openWith('b1c', szOf(3), []);
        b1Variant = '无附带';
      }
    }
    if (!b1.ok) throw new Error(`市价开仓失败：${fmt(b1)}`);
    await sleep(2500);
    const cond = await pendingAlgos('conditional');
    const oco = await pendingAlgos('oco');
    const mos = await pendingAlgos('move_order_stop');
    const mine = (rows: Row[]) =>
      rows.filter((a) => Number(a.cTime) > Date.now() - 60_000);
    const gen = [...mine(cond), ...mine(oco), ...mine(mos)];
    for (const a of gen) myAlgos.push(a.algoId);
    record({
      id: 'B1',
      name: `市价开仓附带「${b1Variant}」→ 成交后生成的策略单`,
      verdict: b1.ok ? '✅' : '❌',
      detail: `${fmt(b1)} 生成 ${gen.length} 张：\n      ${gen.map(summarizeAlgo).join('\n      ')}`,
      raw: gen,
    });
    // B2: market order with ratio attach; is the generated trigger price
    // already derived from the average fill price
    const b2 = await openWith('b2', szOf(1), [
      {
        tpTriggerRatio: '0.1',
        tpOrdPx: '-1',
        slTriggerRatio: '0.05',
        slOrdPx: '-1',
        attachAlgoClOrdId: clid('b2r'),
      },
    ]);
    await sleep(2500);
    const posNow = (
      await get('/api/v5/account/positions', { instType: 'SWAP', instId: INST })
    ).data?.find((p) => p.posSide === 'long');
    const gen2 = [
      ...(await pendingAlgos('oco')),
      ...(await pendingAlgos('conditional')),
    ].filter(
      (a) =>
        !gen.some((g) => g.algoId === a.algoId) &&
        Number(a.cTime) > Date.now() - 30_000,
    );
    for (const a of gen2) myAlgos.push(a.algoId);
    record({
      id: 'B2',
      name: '市价开仓按比例附带（tp 10% / sl 5%）→ 生成的策略单触发价',
      verdict: b2.ok && gen2.length ? '✅' : '❌',
      detail: `${fmt(b2)} 仓位 avgPx=${posNow?.avgPx} pos=${posNow?.pos}；生成：${gen2.map(summarizeAlgo).join(' ')}`,
      raw: gen2,
    });

    // Cancel the algo orders created on fill, then the pure position-carrier
    // tests
    await cancelAlgos(myAlgos.splice(0));
    await sleep(600);

    console.log(
      '\n--- C. 持仓载体（order-algo：oco / conditional / move_order_stop） ---',
    );
    const posSz = Number(posNow?.pos ?? openedSz);
    // C1 full-close oco tp+sl
    const c1 = await placeAlgo({
      ordType: 'oco',
      closeFraction: '1',
      tpTriggerPx: P_TP1,
      tpOrdPx: '-1',
      slTriggerPx: P_SL1,
      slOrdPx: '-1',
      tpTriggerPxType: 'mark',
      slTriggerPxType: 'mark',
    });
    record({
      id: 'C1',
      name: '持仓：oco 全平（closeFraction=1）止盈+止损',
      verdict: c1.ok ? '✅' : '❌',
      detail: fmt(c1),
    });
    // C1b a second full-close oco
    const c1b = await placeAlgo({
      ordType: 'oco',
      closeFraction: '1',
      tpTriggerPx: P_TP2,
      tpOrdPx: '-1',
      slTriggerPx: P_SL2,
      slOrdPx: '-1',
    });
    record({
      id: 'C1b',
      name: '持仓：同仓再挂第二张全平 oco（文档 51088）',
      verdict: c1b.ok ? '⚠️' : '✅',
      detail: fmt(c1b),
    });
    // C2 can staged conditional (with sz) coexist with a full-close oco?
    const c2a = await placeAlgo({
      ordType: 'conditional',
      sz: szOf(1),
      tpTriggerPx: P_TP1,
      tpOrdPx: '-1',
    });
    record({
      id: 'C2a',
      name: '持仓：全平 oco 已在，再挂 conditional 止盈 sz=1',
      verdict: c2a.ok ? '✅' : '❌',
      detail: fmt(c2a),
    });
    const c2b = await placeAlgo({
      ordType: 'conditional',
      sz: szOf(1),
      tpTriggerPx: P_TP2,
      tpOrdPx: '-1',
    });
    record({
      id: 'C2b',
      name: '持仓：再挂第二档 conditional 止盈 sz=1（价不同）',
      verdict: c2b.ok ? '✅' : '❌',
      detail: fmt(c2b),
    });
    const c2c = await placeAlgo({
      ordType: 'conditional',
      sz: szFmt(posSz),
      slTriggerPx: P_SL1,
      slOrdPx: '-1',
    });
    record({
      id: 'C2c',
      name: '持仓：再挂 conditional 止损 sz=全仓',
      verdict: c2c.ok ? '✅' : '❌',
      detail: fmt(c2c),
    });
    const c2d = await placeAlgo({
      ordType: 'conditional',
      sz: szFmt(posSz + Number(szOf(2))),
      tpTriggerPx: P_TP2,
      tpOrdPx: '-1',
    });
    record({
      id: 'C2d',
      name: '持仓：conditional 止盈 sz 超过持仓量（交易所挡不挡超卖）',
      verdict: c2d.ok ? '⚠️' : '✅',
      detail: fmt(c2d),
    });
    const c2e = await placeAlgo({
      ordType: 'oco',
      sz: szOf(1),
      tpTriggerPx: P_TP1,
      tpOrdPx: '-1',
      slTriggerPx: P_SL1,
      slOrdPx: '-1',
    });
    record({
      id: 'C2e',
      name: '持仓：oco 带 sz（部分）与全平 oco 共存',
      verdict: c2e.ok ? '✅' : '❌',
      detail: fmt(c2e),
    });
    // C3 move_order_stop
    const c3 = await placeAlgo({
      ordType: 'move_order_stop',
      sz: szFmt(posSz),
      callbackRatio: '0.05',
      activePx: px(mark * 1.2),
    });
    record({
      id: 'C3',
      name: '持仓：move_order_stop 全量（比例 5% + 激活价），与 oco/conditional 共存',
      verdict: c3.ok ? '✅' : '❌',
      detail: fmt(c3),
    });
    const c3b = await placeAlgo({
      ordType: 'move_order_stop',
      sz: szOf(1),
      callbackSpread: px(mark * 0.02),
      activePx: px(mark * 1.25),
    });
    record({
      id: 'C3b',
      name: '持仓：第二张 move_order_stop（价距、部分 sz）',
      verdict: c3b.ok ? '✅' : '❌',
      detail: fmt(c3b),
    });
    const c3c = await placeAlgo({
      ordType: 'move_order_stop',
      sz: szOf(1),
      callbackRatio: '0.05',
      callbackSpread: '10',
      activePx: px(mark * 1.2),
    });
    record({
      id: 'C3c',
      name: '持仓：move_order_stop 同时给 ratio+spread（应拒）',
      verdict: c3c.ok ? '⚠️' : '✅',
      detail: fmt(c3c),
    });
    const c3d = await placeAlgo({
      ordType: 'move_order_stop',
      sz: szOf(1),
      callbackRatio: '5',
      activePx: px(mark * 1.2),
    });
    record({
      id: 'C3d',
      name: '持仓：move_order_stop callbackRatio=5（500%，非法对照）',
      verdict: c3d.ok ? '⚠️' : '✅',
      detail: fmt(c3d),
    });
    const c3e = await placeAlgo({
      ordType: 'move_order_stop',
      sz: szOf(1),
      callbackRatio: '0.3',
      activePx: px(mark * 0.8),
    });
    record({
      id: 'C3e',
      name: '持仓：卖出方向移动止损激活价低于现价（回调 30%，不会触发）',
      verdict: c3e.ok ? '✅' : '⚠️',
      detail: fmt(c3e),
    });
    const c3f = await placeAlgo({
      ordType: 'move_order_stop',
      closeFraction: '1',
      callbackRatio: '0.05',
      activePx: px(mark * 1.2),
    });
    record({
      id: 'C3f',
      name: '持仓：move_order_stop 用 closeFraction=1（文档说仅 conditional/oco）',
      verdict: c3f.ok ? '⚠️' : '✅',
      detail: fmt(c3f),
    });
    // Read back
    await sleep(600);
    const allNow = [
      ...(await pendingAlgos('oco')),
      ...(await pendingAlgos('conditional')),
      ...(await pendingAlgos('move_order_stop')),
    ].filter((a) => myAlgos.includes(a.algoId));
    record({
      id: 'C-read',
      name: '持仓：回读全部在途策略单',
      verdict: '✅',
      detail: `\n      ${allNow.map(summarizeAlgo).join('\n      ')}`,
      raw: allNow,
    });

    // C4 amend-algos
    console.log('\n--- C4. 改策略单（amend-algos） ---');
    if (c1.algoId) {
      const a = rowResult(
        await post('/api/v5/trade/amend-algos', {
          instId: INST,
          algoId: c1.algoId,
          newTpTriggerPx: P_TP2,
          newTpOrdPx: '-1',
        }),
      );
      record({
        id: 'C4a',
        name: '改策略：oco 只改止盈触发价',
        verdict: a.ok ? '✅' : '❌',
        detail: fmt(a),
      });
      const a2 = rowResult(
        await post('/api/v5/trade/amend-algos', {
          instId: INST,
          algoId: c1.algoId,
          newSlTriggerPx: '0',
        }),
      );
      await sleep(400);
      const d = (await get('/api/v5/trade/order-algo', { algoId: c1.algoId }))
        .data?.[0];
      record({
        id: 'C4b',
        name: '改策略：oco newSlTriggerPx=0 删止损腿',
        verdict: a2.ok ? '✅' : '❌',
        detail: `${fmt(a2)} 回读 ${d ? summarizeAlgo(d) : '（不在了）'}`,
      });
    }
    if (c2a.algoId) {
      const a = rowResult(
        await post('/api/v5/trade/amend-algos', {
          instId: INST,
          algoId: c2a.algoId,
          newSz: szOf(2),
        }),
      );
      record({
        id: 'C4c',
        name: '改策略：conditional 改 sz',
        verdict: a.ok ? '✅' : '❌',
        detail: fmt(a),
      });
    }
    if (c3.algoId) {
      const a = rowResult(
        await post('/api/v5/trade/amend-algos', {
          instId: INST,
          algoId: c3.algoId,
          newSz: szOf(2),
        }),
      );
      record({
        id: 'C4d',
        name: '改策略：move_order_stop 改 sz',
        verdict: a.ok ? '✅' : '❌',
        detail: fmt(a),
      });
      const a2 = rowResult(
        await post('/api/v5/trade/amend-algos', {
          instId: INST,
          algoId: c3.algoId,
          newCallbackRatio: '0.08',
        }),
      );
      record({
        id: 'C4e',
        name: '改策略：move_order_stop 改 newCallbackRatio（顶层）',
        verdict: a2.ok ? '✅' : '❌',
        detail: fmt(a2),
      });
      const a3 = rowResult(
        await post('/api/v5/trade/amend-algos', {
          instId: INST,
          algoId: c3.algoId,
          newActivePx: px(mark * 1.3),
        }),
      );
      record({
        id: 'C4f',
        name: '改策略：move_order_stop 改 newActivePx（顶层）',
        verdict: a3.ok ? '✅' : '❌',
        detail: fmt(a3),
      });
      const a4 = rowResult(
        await post('/api/v5/trade/amend-algos', {
          instId: INST,
          algoId: c3.algoId,
          attachAlgoOrds: [{ newCallbackRatio: '0.08' }],
        }),
      );
      record({
        id: 'C4g',
        name: '改策略：move_order_stop 改回调（塞在 attachAlgoOrds 里）',
        verdict: a4.ok ? '✅' : '❌',
        detail: fmt(a4),
      });
      await sleep(400);
      const d = (await get('/api/v5/trade/order-algo', { algoId: c3.algoId }))
        .data?.[0];
      record({
        id: 'C4-read',
        name: '改策略：move_order_stop 改后回读',
        verdict: '✅',
        detail: d ? summarizeAlgo(d) : '（不在了）',
      });
    }
    // C5 how to amend plan-order attach (amend-algos.attachAlgoOrds) — if A10
    // already built one, skip here; build a standalone one
    {
      const trigPx = px(last * 0.7);
      const env = await post('/api/v5/trade/order-algo', {
        instId: INST,
        tdMode: TD,
        side: 'buy',
        posSide: 'long',
        ordType: 'trigger',
        sz: szOf(1),
        triggerPx: trigPx,
        orderPx: '-1',
        attachAlgoOrds: [
          { tpTriggerPx: TP1, tpOrdPx: '-1', slTriggerPx: SL1, slOrdPx: '-1' },
        ],
      });
      const r = rowResult(env);
      if (r.ok && r.row.algoId) {
        myAlgos.push(r.row.algoId);
        const a = rowResult(
          await post('/api/v5/trade/amend-algos', {
            instId: INST,
            algoId: r.row.algoId,
            newTriggerPx: px(last * 0.72),
            newOrdPx: '-1',
            attachAlgoOrds: [{ newTpTriggerPx: TP2, newTpOrdPx: '-1' }],
          }),
        );
        await sleep(400);
        const d = (
          await get('/api/v5/trade/order-algo', { algoId: r.row.algoId })
        ).data?.[0];
        record({
          id: 'C5',
          name: '改计划委托的附带止盈（amend-algos.attachAlgoOrds）',
          verdict: a.ok ? '✅' : '❌',
          detail: `${fmt(a)} 回读 attach=${JSON.stringify(d?.attachAlgoOrds ?? [])}`,
        });
      } else {
        record({
          id: 'C5',
          name: '改计划委托附带：铺底没挂上',
          verdict: '❓',
          detail: fmt(r),
        });
      }
    }
  }
} catch (e) {
  console.error('探针异常：', e);
} finally {
  console.log('\n--- 清理 ---');
  await cancelAlgos(myAlgos.splice(0));
  for (const id of myOrders.splice(0)) await cancelOrder(id);
  if (openedSz > 0) {
    const env = await post('/api/v5/trade/order', {
      instId: INST,
      tdMode: TD,
      side: 'sell',
      posSide: 'long',
      ordType: 'market',
      sz: szFmt(openedSz),
      clOrdId: clid('close'),
    });
    const r = rowResult(env);
    console.log(`  平掉自己开的 ${openedSz} 张：${fmt(r)}`);
  }
  await sleep(800);
  const after =
    (await get('/api/v5/account/positions', { instType: 'SWAP', instId: INST }))
      .data ?? [];
  console.log(
    `  收尾仓位：${after.map((p) => `${p.posSide} ${p.pos}@${p.avgPx}`).join(', ') || '无'}`,
  );
  const leftovers = [
    ...(await pendingAlgos('oco')),
    ...(await pendingAlgos('conditional')),
    ...(await pendingAlgos('move_order_stop')),
    ...(await pendingAlgos('trigger')),
  ];
  console.log(`  收尾该合约在途策略单（含他人/既有）：${leftovers.length} 张`);

  console.log('\n=== 汇总 ===');
  for (const r of results)
    console.log(
      `  ${r.verdict} [${r.id}] ${r.name}\n        ${r.detail.split('\n')[0]}`,
    );
  if (JSON_OUT) {
    writeFileSync(
      JSON_OUT,
      JSON.stringify({ inst: INST, last, mark, results }, null, 2),
    );
    console.log(`\n结果已写到 ${JSON_OUT}`);
  }
  process.exit(0);
}
