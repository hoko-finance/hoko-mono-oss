/**
 * Probe (#1015): for the two cells of OKX perp "native attached" that #1012
 * didn't test, how much size do the protection orders generated after fill /
 * trigger cover — per order (`sz` = this order's size, `closeFraction` empty)
 * or whole position (`closeFraction=1`). Decides whether
 * `nativeAttachIsOrderScoped` (apps/api/src/lib/perp-tpsl-carrier-gate.ts) can
 * open up these two cells too. The #1012 cell (attachment when placing a
 * regular order) is in probe-okx-attach-oco-scope.ts.
 *
 * One round per margin mode (`--modes=cross,isolated`) and per cell
 * (`--cells=plan,plan_amend,amend`): first market-open a base position of
 * `--base` contracts (no attachment), simulating "existing position", then:
 *
 * - **plan**: plan order `order-algo ordType=trigger` (buy `--add` contracts,
 *   market execution) with a single-level attached tp(+30%)/sl(−30%); trigger
 *   price just above last by `--tight` (default 0.01%), wait for it to trigger
 *   (every `--replace` seconds without triggering, cancel and re-place at the
 *   new last; wait at most `--wait` seconds). After triggering, read back the
 *   generated order by attachAlgoClOrdId (§7 T7a: algoClOrdId inherits
 *   attachAlgoClOrdId).
 * - **plan_amend**: two forms of the product's "add legs to a plan order
 *   afterward" path (perp-plan.ts → adapter `amendConditionalAttachedTpsl` =
 *   `amend-algos` + `attachAlgoOrds`):
 *   - `plan_amend`: place with tp only, add sl after it rests;
 *   - `plan_amend_new`: place without attachment, add tp+sl after it rests (the
 *     generated order has no recognizable name; identified as the newly
 *     appearing oco).
 *   Then wait for trigger and read back.
 * - **amend**: two forms of the product's "add native legs to an in-flight
 *   order afterward" path (perp-order-tpsl.ts → adapter `amendAttachedTpsl` =
 *   `amend-order` + `attachAlgoOrds`):
 *   - `amend_add`: limit buy (far from current, no fill) placed with tp only →
 *     amend to add sl (with attachAlgoId);
 *   - `amend_new`: limit buy without attachment → amend to add tp+sl (with
 *     attachAlgoClOrdId, no attachAlgoId).
 *   After amending, read back attachAlgoOrds from order details, then amend the
 *   order price above current so it takes and fills, and read back the
 *   generated order.
 *
 * finally cancels only this round's own orders (by the clOrdId / algoClOrdId
 * generated this round) and closes only the contracts this round opened.
 *
 * Safety boundary: the account row comes via scripts/lib/script-accounts.ts
 * (--account required, production DB refused), **only okx rows with
 * simulated=true are accepted**; or explicitly `--use-dotenv-okx-key` to use
 * the demo key from .env (only OKX_SIMULATED=1 is accepted, see
 * scripts/lib/okx-probe-credentials.ts); follows the account's current
 * posMode and doesn't switch position mode for it; never prints keys.
 *
 * Usage:
 *   cd apps/api
 *   bun --env-file=../../.env run scripts/probe-okx-attach-scope-remaining.ts \
 *     --account=<exchange_accounts.id> [--inst=ETH-USDT-SWAP] [--modes=cross,isolated]
 *     [--cells=plan,plan_amend,amend] [--base=0.02] [--add=0.01] [--tight=0.0001] [--wait=900]
 *     [--replace=120] [--json=/path/out.json]
 */
import { createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { okxProbeCredentials } from './lib/okx-probe-credentials';

const USAGE =
  'bun --env-file=../../.env run scripts/probe-okx-attach-scope-remaining.ts (--account=<id> | --use-dotenv-okx-key) [--inst=ETH-USDT-SWAP] [--modes=cross,isolated] [--cells=plan,plan_amend,amend] [--base=0.02] [--add=0.01] [--tight=0.0001] [--wait=900] [--replace=120] [--json=out.json]';
const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);

// Defaults to the exchange_accounts row (--account); --use-dotenv-okx-key
// explicitly switches to the .env key (see that module)
const { label: ACCOUNT_LABEL, cred } = await okxProbeCredentials(USAGE);
const INST = arg('inst') ?? 'ETH-USDT-SWAP';
const MODES = (arg('modes') ?? 'cross,isolated').split(',');
const CELLS = (arg('cells') ?? 'plan,plan_amend,amend').split(',');
const BASE_SZ = arg('base') ?? '0.02';
const ADD_SZ = arg('add') ?? '0.01';
const TIGHT = Number(arg('tight') ?? '0.0001');
const WAIT_S = Number(arg('wait') ?? '900');
const REPLACE_S = Number(arg('replace') ?? '120');
const JSON_OUT = arg('json');

// ---------------- Minimal signing client (no adapter: conclusions trust only the exchange's raw response) ----------------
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
  const res = await fetch(`https://www.okx.com${path}${qs}`, {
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
const rowResult = (env: Envelope) => {
  const r = env.data?.[0] ?? {};
  const sCode = r.sCode ?? env.code;
  return { ok: sCode === '0', sCode, sMsg: r.sMsg ?? env.msg, row: r };
};

// ---------------- Account / contract ----------------
const cfg = (await get('/api/v5/account/config')).data?.[0] ?? {};
if (Number(cfg.acctLv) < 2) {
  console.error(`acctLv=${cfg.acctLv}，做不了永续（见 diag-account-mode.ts）`);
  process.exit(2);
}
const POS_MODE = cfg.posMode as 'net_mode' | 'long_short_mode';
const POS_SIDE = POS_MODE === 'net_mode' ? 'net' : 'long';
const LONG = POS_MODE === 'long_short_mode' ? { posSide: 'long' } : {};
const inst = (
  await get('/api/v5/public/instruments', { instType: 'SWAP', instId: INST })
).data?.[0];
if (!inst) throw new Error(`拿不到 ${INST} 合约信息`);
const tickSz = Number(inst.tickSz);
const pxDp = String(inst.tickSz).split('.')[1]?.length ?? 0;
const px = (v: number) => (Math.round(v / tickSz) * tickSz).toFixed(pxDp);
const lastPx = async () =>
  Number(
    (await get('/api/v5/market/ticker', { instId: INST })).data?.[0]?.last,
  );
const position = async (mgnMode: string) => {
  const rows =
    (await get('/api/v5/account/positions', { instType: 'SWAP', instId: INST }))
      .data ?? [];
  const p = rows.find(
    (r) => r.mgnMode === mgnMode && r.posSide === POS_SIDE && Number(r.pos),
  );
  return p ? Number(p.pos) : 0;
};

console.log(
  `=== OKX 模拟盘 account=${ACCOUNT_LABEL} acctLv=${cfg.acctLv} posMode=${POS_MODE} ${INST} ` +
    `tick=${tickSz} lot=${inst.lotSz} ctVal=${inst.ctVal} base=${BASE_SZ} add=${ADD_SZ} cells=${CELLS} ===`,
);

const clid = (tag: string) =>
  `p1015${tag}${Date.now().toString(36)}`
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 32);
const brief = (a: Row) =>
  `{${a.ordType} algoId=${a.algoId} state=${a.state} sz=${a.sz || '-'} closeFraction=${a.closeFraction || '-'} reduceOnly=${a.reduceOnly} posSide=${a.posSide} tdMode=${a.tdMode} tp=${a.tpTriggerPx || '-'}/${a.tpOrdPx || '-'} sl=${a.slTriggerPx || '-'}/${a.slOrdPx || '-'}}`;
const verdictOf = (algo: Row | undefined, positionNow: number) => {
  if (!algo) return '❓ 没回读到生成的策略单';
  if (algo.closeFraction === '1') return '整仓（closeFraction=1）';
  const sz = Number(algo.sz);
  if (sz === Number(ADD_SZ))
    return `按委托量（sz=${algo.sz} = 本单量，仓位 ${positionNow}）`;
  if (sz === positionNow)
    return `等于整仓量（sz=${algo.sz} = 仓位 ${positionNow}）`;
  return `其它（sz=${algo.sz}，本单 ${ADD_SZ}，仓位 ${positionNow}）`;
};

async function marketBuy(mgnMode: string, sz: string) {
  return rowResult(
    await post('/api/v5/trade/order', {
      instId: INST,
      tdMode: mgnMode,
      side: 'buy',
      ...LONG,
      ordType: 'market',
      sz,
    }),
  );
}
async function marketCloseLong(mgnMode: string, sz: string) {
  return rowResult(
    await post('/api/v5/trade/order', {
      instId: INST,
      tdMode: mgnMode,
      side: 'sell',
      ...(POS_MODE === 'long_short_mode'
        ? { posSide: 'long' }
        : { reduceOnly: true }),
      ordType: 'market',
      sz,
    }),
  );
}
/**
 * Find the order generated by the attachment among in-flight + history by
 * algoClOrdId (oco / conditional)
 */
async function findAlgoByClId(algoClOrdId: string): Promise<Row | undefined> {
  for (const ordType of ['oco', 'conditional']) {
    const rows =
      (
        await get('/api/v5/trade/orders-algo-pending', {
          ordType,
          instId: INST,
        })
      ).data ?? [];
    const hit = rows.find((r) => r.algoClOrdId === algoClOrdId);
    if (hit) return hit;
    for (const state of ['effective', 'canceled', 'order_failed']) {
      const hist =
        (
          await get('/api/v5/trade/orders-algo-history', {
            ordType,
            state,
            instId: INST,
          })
        ).data ?? [];
      const h = hist.find((r) => r.algoClOrdId === algoClOrdId);
      if (h) return h;
    }
  }
  return undefined;
}
async function waitAlgo(attachClId: string): Promise<Row | undefined> {
  for (let i = 0; i < 12; i++) {
    await sleep(1000);
    const a = await findAlgoByClId(attachClId);
    if (a) return a;
  }
  return undefined;
}
const orderDetail = async (ordId: string) =>
  (await get('/api/v5/trade/order', { instId: INST, ordId })).data?.[0];
const attachBrief = (o: Row | undefined) =>
  JSON.stringify(
    (o?.attachAlgoOrds ?? []).map((a: Row) => ({
      id: a.attachAlgoId,
      clId: a.attachAlgoClOrdId,
      tp: a.tpTriggerPx,
      sl: a.slTriggerPx,
      sz: a.sz,
      fail: a.failCode || undefined,
    })),
  );

interface CellResult {
  posMode: string;
  mgnMode: string;
  cell: string;
  positionBefore?: number;
  positionAfter?: number;
  steps: string[];
  algo?: Row;
  verdict: string;
}
const results: CellResult[] = [];

// ---------------- Cells ----------------
type Ctx = {
  mgnMode: string;
  res: CellResult;
  myAlgoClIds: Set<string>;
  myAlgoIds: Set<string>;
  myOrdIds: Set<string>;
};
const step = (ctx: Ctx, s: string) => {
  ctx.res.steps.push(s);
  console.log(`  ${s}`);
};

async function cellPlan(
  ctx: Ctx,
  variant: 'plan' | 'plan_amend' | 'plan_amend_new',
) {
  const attachClId = clid(
    variant === 'plan' ? 'pa' : variant === 'plan_amend' ? 'pm' : 'pn',
  );
  /**
   * plan_amend_new has no attachment when placed, and amend-algos doesn't accept
   * attachAlgoClOrdId (the documented fields are only new*), so the generated
   * order has no recognizable name: it can only be identified as "newly
   * appearing besides the in-flight ocos before triggering".
   */
  const pendingOcoIds = async () =>
    new Set(
      (
        (
          await get('/api/v5/trade/orders-algo-pending', {
            ordType: 'oco',
            instId: INST,
          })
        ).data ?? []
      ).map((r) => r.algoId as string),
    );
  const ocoBefore = await pendingOcoIds();
  ctx.myAlgoClIds.add(attachClId);
  const deadline = Date.now() + WAIT_S * 1000;
  let triggered: Row | undefined;
  while (!triggered && Date.now() < deadline) {
    const last = await lastPx();
    const algoClOrdId = clid('pt');
    const r = rowResult(
      await post('/api/v5/trade/order-algo', {
        instId: INST,
        tdMode: ctx.mgnMode,
        side: 'buy',
        ...LONG,
        ordType: 'trigger',
        sz: ADD_SZ,
        triggerPx: px(last * (1 + TIGHT)),
        orderPx: '-1',
        triggerPxType: 'last',
        algoClOrdId,
        // plan_amend: place with tp only, add sl via amend-algos after it rests;
        // plan_amend_new: place with neither
        ...(variant === 'plan_amend_new'
          ? {}
          : {
              attachAlgoOrds: [
                {
                  attachAlgoClOrdId: attachClId,
                  tpTriggerPx: px(last * 1.3),
                  tpOrdPx: '-1',
                  tpTriggerPxType: 'last',
                  ...(variant === 'plan'
                    ? {
                        slTriggerPx: px(last * 0.7),
                        slOrdPx: '-1',
                        slTriggerPxType: 'last',
                      }
                    : {}),
                },
              ],
            }),
      }),
    );
    if (!r.ok) throw new Error(`计划委托没挂上 ${r.sCode} ${r.sMsg}`);
    const algoId = r.row.algoId as string;
    ctx.myAlgoIds.add(algoId);
    step(
      ctx,
      `挂计划委托 algoId=${algoId} triggerPx=${px(last * (1 + TIGHT))}（last ${last}）`,
    );
    if (variant !== 'plan') {
      /**
       * Wait until this order is readable before amending: amend-algos right after
       * placing returns `51000 Parameter {param0} error` (measured 2026-10-16; the
       * read-backs right after those amends were also still empty). In the product,
       * amends happen after the user opens it from the panel, so they don't hit
       * this window.
       */
      for (let i = 0; i < 10; i++) {
        const d = (await get('/api/v5/trade/order-algo', { algoId })).data?.[0];
        if (d?.state === 'live') break;
        await sleep(1000);
      }
      // Product-path amend body: perp-plan.ts → adapter
      // amendConditionalAttachedTpsl (amend-algos + single-element attachAlgoOrds,
      // buildOkxAmendAlgoAttachLeg)
      const a = rowResult(
        await post('/api/v5/trade/amend-algos', [
          {
            instId: INST,
            algoId,
            attachAlgoOrds: [
              {
                // Send tp in both forms: for plan_amend_new it's an addition; for
                // plan_amend it echoes the current value back as-is — the product path
                // (perp-plan.ts "send both legs") sends it that way

                ...(variant !== 'plan'
                  ? {
                      newTpTriggerPx: px(last * 1.3),
                      newTpTriggerPxType: 'last',
                      newTpOrdPx: '-1',
                    }
                  : {}),
                newSlTriggerPx: px(last * 0.7),
                newSlTriggerPxType: 'last',
                newSlOrdPx: '-1',
              },
            ],
          },
        ]),
      );
      const d = (await get('/api/v5/trade/order-algo', { algoId })).data?.[0];
      step(
        ctx,
        `  amend-algos 补${variant === 'plan_amend_new' ? ' tp+sl' : ' sl'}：${a.ok ? '受理' : `${a.sCode} ${a.sMsg}`}；state=${d?.state} 附带=${attachBrief(d)}`,
      );
      if (!a.ok) {
        throw new Error(`amend-algos 补 sl 被拒 ${a.sCode} ${a.sMsg}`);
      }
    }
    const roundEnd = Math.min(deadline, Date.now() + REPLACE_S * 1000);
    while (Date.now() < roundEnd) {
      await sleep(2000);
      const d = (await get('/api/v5/trade/order-algo', { algoId })).data?.[0];
      if (d && d.state !== 'live') {
        triggered = d;
        break;
      }
    }
    if (!triggered) {
      const c = rowResult(
        await post('/api/v5/trade/cancel-algos', [{ algoId, instId: INST }]),
      );
      if (c.ok) {
        ctx.myAlgoIds.delete(algoId);
        step(ctx, `  ${REPLACE_S}s 没触发（last ${await lastPx()}），撤了重挂`);
      } else {
        // Triggered right at the moment of cancel: read back once
        await sleep(1500);
        triggered = (await get('/api/v5/trade/order-algo', { algoId }))
          .data?.[0];
        step(
          ctx,
          `  撤单 ${c.sCode} ${c.sMsg}，回读 state=${triggered?.state}`,
        );
        if (triggered?.state === 'live') triggered = undefined;
      }
    }
  }
  if (!triggered) {
    ctx.res.verdict = `⏳ ${WAIT_S}s 内没触发`;
    return;
  }
  ctx.myAlgoIds.delete(triggered.algoId);
  step(
    ctx,
    `计划委托 state=${triggered.state} failCode=${triggered.failCode || '-'} ordId=${triggered.ordId || '-'} 附带=${attachBrief(triggered)}`,
  );
  let algo: Row | undefined;
  if (variant === 'plan_amend_new') {
    for (let i = 0; i < 12 && !algo; i++) {
      await sleep(1000);
      const rows =
        (
          await get('/api/v5/trade/orders-algo-pending', {
            ordType: 'oco',
            instId: INST,
          })
        ).data ?? [];
      const fresh = rows.filter(
        (r) => !ocoBefore.has(r.algoId) && r.tdMode === ctx.mgnMode,
      );
      if (fresh.length > 1)
        step(ctx, `  ⚠️ 新出现 ${fresh.length} 张 oco，只取第一张`);
      algo = fresh[0];
    }
    if (algo) ctx.myAlgoIds.add(algo.algoId);
  } else {
    algo = await waitAlgo(attachClId);
  }
  ctx.res.positionAfter = await position(ctx.mgnMode);
  ctx.res.algo = algo;
  ctx.res.verdict = verdictOf(algo, ctx.res.positionAfter);
  step(ctx, `生成：${algo ? brief(algo) : '-'}`);
}

async function cellAmend(ctx: Ctx, variant: 'amend_add' | 'amend_new') {
  const attachClId = clid(variant === 'amend_add' ? 'aa' : 'an');
  ctx.myAlgoClIds.add(attachClId);
  const last = await lastPx();
  const tp = px(last * 1.3);
  const sl = px(last * 0.7);
  const restPx = px(last * 0.97);
  const placed = rowResult(
    await post('/api/v5/trade/order', {
      instId: INST,
      tdMode: ctx.mgnMode,
      side: 'buy',
      ...LONG,
      ordType: 'limit',
      px: restPx,
      sz: ADD_SZ,
      clOrdId: clid('o'),
      ...(variant === 'amend_add'
        ? {
            attachAlgoOrds: [
              {
                attachAlgoClOrdId: attachClId,
                tpTriggerPx: tp,
                tpOrdPx: '-1',
                tpTriggerPxType: 'last',
              },
            ],
          }
        : {}),
    }),
  );
  if (!placed.ok)
    throw new Error(`限价单没挂上 ${placed.sCode} ${placed.sMsg}`);
  const ordId = placed.row.ordId as string;
  ctx.myOrdIds.add(ordId);
  await sleep(800);
  const before = await orderDetail(ordId);
  step(
    ctx,
    `限价买 ${ADD_SZ}@${restPx} ordId=${ordId} state=${before?.state} 附带=${attachBrief(before)}`,
  );

  // Product-path amend body: buildOkxAmendAttachBody (pass attachAlgoId if
  // present, else attachAlgoClOrdId)
  const existingId = (before?.attachAlgoOrds ?? []).find(
    (a: Row) => a.attachAlgoId,
  )?.attachAlgoId;
  const attach: Row =
    variant === 'amend_add'
      ? {
          ...(existingId
            ? { attachAlgoId: existingId }
            : { attachAlgoClOrdId: attachClId }),
          newSlTriggerPx: sl,
          newSlTriggerPxType: 'last',
          newSlOrdPx: '-1',
        }
      : {
          attachAlgoClOrdId: attachClId,
          newTpTriggerPx: tp,
          newTpTriggerPxType: 'last',
          newTpOrdPx: '-1',
          newSlTriggerPx: sl,
          newSlTriggerPxType: 'last',
          newSlOrdPx: '-1',
        };
  const amended = rowResult(
    await post('/api/v5/trade/amend-order', {
      instId: INST,
      ordId,
      attachAlgoOrds: [attach],
    }),
  );
  if (!amended.ok)
    throw new Error(`改单加腿被拒 ${amended.sCode} ${amended.sMsg}`);
  await sleep(1000);
  const afterAmend = await orderDetail(ordId);
  step(ctx, `改单加腿受理；订单附带=${attachBrief(afterAmend)}`);

  // Amend price to take and fill (price only, leave the attachment alone)
  const takePx = px((await lastPx()) * 1.005);
  const fill = rowResult(
    await post('/api/v5/trade/amend-order', {
      instId: INST,
      ordId,
      newPx: takePx,
    }),
  );
  if (!fill.ok) throw new Error(`改价成交被拒 ${fill.sCode} ${fill.sMsg}`);
  let filled: Row | undefined;
  for (let i = 0; i < 15 && filled?.state !== 'filled'; i++) {
    await sleep(1000);
    filled = await orderDetail(ordId);
  }
  step(
    ctx,
    `改价 ${takePx} → state=${filled?.state} accFillSz=${filled?.accFillSz} 附带=${attachBrief(filled)}`,
  );
  if (filled?.state !== 'filled') {
    ctx.res.verdict = `❓ 改价后没成交（state=${filled?.state}）`;
    return;
  }
  ctx.myOrdIds.delete(ordId);
  const algo = await waitAlgo(attachClId);
  ctx.res.positionAfter = await position(ctx.mgnMode);
  ctx.res.algo = algo;
  ctx.res.verdict = verdictOf(algo, ctx.res.positionAfter);
  step(ctx, `生成：${algo ? brief(algo) : '-'}`);
}

const cellRuns: { name: string; run: (ctx: Ctx) => Promise<void> }[] = [];
if (CELLS.includes('plan'))
  cellRuns.push({ name: 'plan', run: (c) => cellPlan(c, 'plan') });
if (CELLS.includes('plan_amend')) {
  cellRuns.push({ name: 'plan_amend', run: (c) => cellPlan(c, 'plan_amend') });
  cellRuns.push({
    name: 'plan_amend_new',
    run: (c) => cellPlan(c, 'plan_amend_new'),
  });
}
if (CELLS.includes('amend')) {
  cellRuns.push({ name: 'amend_add', run: (c) => cellAmend(c, 'amend_add') });
  cellRuns.push({ name: 'amend_new', run: (c) => cellAmend(c, 'amend_new') });
}

for (const mgnMode of MODES) {
  for (const cell of cellRuns) {
    const res: CellResult = {
      posMode: POS_MODE,
      mgnMode,
      cell: cell.name,
      steps: [],
      verdict: '',
    };
    results.push(res);
    const ctx: Ctx = {
      mgnMode,
      res,
      myAlgoClIds: new Set(),
      myAlgoIds: new Set(),
      myOrdIds: new Set(),
    };
    // Same-mode position that existed before the run: cleanup doesn't touch it
    const preexisting = await position(mgnMode);
    try {
      console.log(`\n--- ${POS_MODE} / ${mgnMode} / ${cell.name} ---`);
      const lev = rowResult(
        await post('/api/v5/account/set-leverage', {
          instId: INST,
          lever: '5',
          mgnMode,
          ...(POS_MODE === 'long_short_mode' && mgnMode === 'isolated'
            ? { posSide: 'long' }
            : {}),
        }),
      );
      if (!lev.ok)
        console.log(`  set-leverage ${lev.sCode} ${lev.sMsg}（沿用现杠杆）`);
      const base = await marketBuy(mgnMode, BASE_SZ);
      if (!base.ok) throw new Error(`底仓下单失败 ${base.sCode} ${base.sMsg}`);
      await sleep(1500);
      res.positionBefore = await position(mgnMode);
      step(ctx, `底仓 ${BASE_SZ} 张成交，此刻仓位 ${res.positionBefore}`);
      await cell.run(ctx);
      console.log(`  → ${res.verdict}`);
    } catch (e) {
      res.verdict = `❌ ${e instanceof Error ? e.message : e}`;
      console.log(`  ${res.verdict}`);
    } finally {
      for (const ordId of ctx.myOrdIds) {
        const c = rowResult(
          await post('/api/v5/trade/cancel-order', { instId: INST, ordId }),
        );
        if (!c.ok) console.log(`  ⚠️ 撤单 ${ordId}：${c.sCode} ${c.sMsg}`);
      }
      // Attached orders generated this round (identified by algoClOrdId) and plan
      // orders that didn't trigger
      const toCancel = new Set(ctx.myAlgoIds);
      for (const clId of ctx.myAlgoClIds) {
        const a = await findAlgoByClId(clId);
        if (a && (a.state === 'live' || a.state === 'partially_effective'))
          toCancel.add(a.algoId);
      }
      for (const algoId of toCancel) {
        const r = rowResult(
          await post('/api/v5/trade/cancel-algos', [{ algoId, instId: INST }]),
        );
        if (!r.ok) console.log(`  ⚠️ 撤策略 ${algoId}：${r.sCode} ${r.sMsg}`);
      }
      await sleep(800);
      // Close only the contracts this round opened (base + this order); don't
      // touch positions that existed before the run
      const remaining = Math.min(
        Number(BASE_SZ) + Number(ADD_SZ),
        Math.max(0, (await position(mgnMode)) - preexisting),
      );
      if (remaining > 0) {
        const c = await marketCloseLong(mgnMode, String(remaining));
        console.log(
          `  清理：平 ${remaining} 张 → ${c.ok ? 'ok' : `${c.sCode} ${c.sMsg}`}`,
        );
      }
    }
  }
}

console.log('\n=== 汇总 ===');
for (const r of results)
  console.log(`${r.posMode}/${r.mgnMode}/${r.cell}: ${r.verdict}`);
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(results, null, 2));
process.exit(0);
