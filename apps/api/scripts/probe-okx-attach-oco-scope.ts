/**
 * Probe: on OKX perps, is the `oco` generated after fill from an "attached
 * single-level tp+sl" **sized to the order** or **full position**
 * (closeFraction=1)? — this decides whether the opening-order carrier
 * mutual-exclusion gate
 * (apps/api/src/lib/perp-tpsl-carrier-gate.ts `openingCarrierConflict`) can be
 * relaxed for OKX.
 *
 * Background: the 2026-09-10 probe only recorded "staged TPs each carry sz,
 * SL is always the order size"; nobody recorded the `sz` / `closeFraction` of
 * the `oco` generated from single-level tp+sl after fill. Bitget's
 * order-attached presets are position-level after fill (same report §2), so
 * the gate is blanket. This probe fills only that one cell.
 *
 * One round per margin mode (`--modes=cross,isolated`):
 *   1. market-open a base position of `--base` contracts (no attach) —
 *      simulating "existing position";
 *   2. market add `--add` contracts with attached single-level tp(+30%) /
 *      sl(−30%);
 *   3. read back the generated algo order (claimed via attachAlgoClOrdId →
 *      algoClOrdId): ordType / sz / closeFraction / reduceOnly / posSide /
 *      tdMode, compared against the position size at that moment;
 *   4. `--trigger`: tp/sl are instead placed right next to the fill price
 *      (±`--tight`, default 0.04%); wait for either side to actually trigger,
 *      record `actualSz` and the remaining position after trigger — "sz says
 *      order size" and "execution closes only the order size" are two
 *      different things, and the latter is the conclusion the gate needs
 *      (accepted ≠ filled).
 * finally cancels only algo orders generated this round and closes only the
 * contracts opened this round.
 *
 * Safety boundary: the script account row is fetched via
 * scripts/lib/script-accounts.ts (--account required, prod DB refused), and
 * **only okx rows with simulated=true are accepted** (--allow-live not
 * honored); or explicitly `--use-dotenv-okx-key` to use the demo trading Key
 * from .env instead (only with OKX_SIMULATED=1, see
 * scripts/lib/okx-probe-credentials.ts); never prints keys. Runs in both hedge
 * mode (long_short_mode) and net mode (net_mode), following the account's
 * current posMode; **never switches the account's position mode** (settings
 * of the shared smoke-test account are a human decision).
 *
 * ## Conclusions (2026-10-15 demo trading net_mode; see docs "Perp Tpsl
 * Template Exchange Probe 2026-09-10" §8)
 * - Cross / isolated: adding 0.01 contracts on a 0.02 base, the generated
 *   `oco` has `sz=0.01`, `closeFraction` empty → sized to the order.
 * - `--trigger` produced nothing that day: last / mark both crossed the SL
 *   price, oco still live after 300s (demo trading's trigger engine didn't
 *   fire).
 * - long_short_mode: temporarily switched and tested on 2026-10-16 (#1015,
 *   `--inst=ETH-USDT-SWAP`), likewise `sz=added size` → sized to the order;
 *   see the same report in docs, §9.3.
 *
 * Usage:
 *   cd apps/api
 *   bun --env-file=../../.env run scripts/probe-okx-attach-oco-scope.ts \
 *     --account=<exchange_accounts.id> [--inst=BTC-USDT-SWAP] [--modes=cross,isolated]
 *     [--base=0.02] [--add=0.01] [--trigger] [--json=/path/out.json]
 */
import { createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { okxProbeCredentials } from './lib/okx-probe-credentials';

const USAGE =
  'bun --env-file=../../.env run scripts/probe-okx-attach-oco-scope.ts (--account=<id> | --use-dotenv-okx-key) [--inst=BTC-USDT-SWAP] [--modes=cross,isolated] [--base=0.02] [--add=0.01] [--trigger] [--json=out.json]';
const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);

// By default takes the exchange_accounts row (--account);
// --use-dotenv-okx-key explicitly uses the .env Key instead (see that module)
const { label: ACCOUNT_LABEL, cred } = await okxProbeCredentials(USAGE);
const INST = arg('inst') ?? 'BTC-USDT-SWAP';
const MODES = (arg('modes') ?? 'cross,isolated').split(',') as (
  | 'cross'
  | 'isolated'
)[];
const BASE_SZ = arg('base') ?? '0.02';
const ADD_SZ = arg('add') ?? '0.01';
const TRIGGER = process.argv.includes('--trigger');
const JSON_OUT = arg('json');
/**
 * With --trigger, tp/sl distance from fill price as a ratio: small enough
 * that one side is surely hit within minutes
 */
const TIGHT = Number(arg('tight') ?? '0.0004');
const TRIGGER_PX_TYPE = arg('px-type') ?? 'last';

// ---------------- Minimal signing client (no adapter dependency:
// conclusions rest only on raw exchange payloads) ----------------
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

// ---------------- Account / instrument ----------------
const cfg = (await get('/api/v5/account/config')).data?.[0] ?? {};
if (Number(cfg.acctLv) < 2) {
  console.error(`acctLv=${cfg.acctLv}，做不了永续（见 diag-account-mode.ts）`);
  process.exit(2);
}
const POS_MODE = cfg.posMode as 'net_mode' | 'long_short_mode';
const POS_SIDE = POS_MODE === 'net_mode' ? 'net' : 'long';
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
    `tick=${tickSz} lot=${inst.lotSz} ctVal=${inst.ctVal} base=${BASE_SZ} add=${ADD_SZ} ===`,
);

interface ModeResult {
  posMode: string;
  mgnMode: string;
  positionBefore: number;
  positionAfterAdd: number;
  algo?: Row;
  verdict: string;
  trigger?: {
    state?: string;
    actualSz?: string;
    actualSide?: string;
    positionAfter: number;
  };
}
const results: ModeResult[] = [];
const clid = (tag: string) =>
  `p1013${tag}${Date.now().toString(36)}`
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 32);

async function marketBuy(mgnMode: string, sz: string, extra: Row = {}) {
  return rowResult(
    await post('/api/v5/trade/order', {
      instId: INST,
      tdMode: mgnMode,
      side: 'buy',
      ...(POS_MODE === 'long_short_mode' ? { posSide: 'long' } : {}),
      ordType: 'market',
      sz,
      ...extra,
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
    // Ones placed right at the price may already have triggered / been
    // canceled before read-back and gone into history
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
async function algoHistory(algoId: string): Promise<Row | undefined> {
  for (const ordType of ['oco', 'conditional']) {
    const env = await get('/api/v5/trade/orders-algo-history', {
      ordType,
      algoId,
    });
    // 51603: still live (not in history)
    const rows = env.data ?? [];
    if (rows[0]) return rows[0];
  }
  return undefined;
}
const brief = (a: Row) =>
  `{${a.ordType} algoId=${a.algoId} state=${a.state} sz=${a.sz || '-'} closeFraction=${a.closeFraction || '-'} reduceOnly=${a.reduceOnly} posSide=${a.posSide} tdMode=${a.tdMode} tp=${a.tpTriggerPx}/${a.tpOrdPx} sl=${a.slTriggerPx}/${a.slOrdPx} actualSz=${a.actualSz || '-'} actualSide=${a.actualSide || '-'}}`;

for (const mgnMode of MODES) {
  let opened = 0;
  let myAlgoId: string | undefined;
  // Same-mode position that existed before the run: cleanup doesn't touch it
  const preexisting = await position(mgnMode);
  try {
    console.log(`\n--- ${POS_MODE} / ${mgnMode} ---`);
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
    opened += Number(BASE_SZ);
    await sleep(1500);
    const positionBefore = await position(mgnMode);
    console.log(`  底仓 ${BASE_SZ} 张成交，此刻仓位 ${positionBefore}`);

    const last = await lastPx();
    const attachClId = clid(mgnMode.slice(0, 3));
    const add = await marketBuy(mgnMode, ADD_SZ, {
      attachAlgoOrds: [
        {
          attachAlgoClOrdId: attachClId,
          tpTriggerPx: px(last * (TRIGGER ? 1 + TIGHT : 1.3)),
          tpOrdPx: '-1',
          slTriggerPx: px(last * (TRIGGER ? 1 - TIGHT : 0.7)),
          slOrdPx: '-1',
          tpTriggerPxType: TRIGGER_PX_TYPE,
          slTriggerPxType: TRIGGER_PX_TYPE,
        },
      ],
    });
    if (!add.ok) throw new Error(`加仓下单失败 ${add.sCode} ${add.sMsg}`);
    opened += Number(ADD_SZ);

    let algo: Row | undefined;
    for (let i = 0; i < 10 && !algo; i++) {
      await sleep(1000);
      algo = await findAlgoByClId(attachClId);
    }
    const positionAfterAdd = await position(mgnMode);
    myAlgoId = algo?.algoId;
    const sz = Number(algo?.sz);
    const verdict = !algo
      ? '❓ 没回读到生成的策略单'
      : algo.closeFraction === '1'
        ? `整仓（closeFraction=1）`
        : sz === Number(ADD_SZ)
          ? `按委托量（sz=${algo.sz} = 加仓量，仓位 ${positionAfterAdd}）`
          : sz === positionAfterAdd
            ? `等于整仓量（sz=${algo.sz} = 仓位 ${positionAfterAdd}）`
            : `其它（sz=${algo.sz}，加仓 ${ADD_SZ}，仓位 ${positionAfterAdd}）`;
    console.log(`  加仓 ${ADD_SZ} 张成交，仓位 ${positionAfterAdd}`);
    console.log(`  生成：${algo ? brief(algo) : '-'}`);
    console.log(`  → ${verdict}`);
    const res: ModeResult = {
      posMode: POS_MODE,
      mgnMode,
      positionBefore,
      positionAfterAdd,
      algo,
      verdict,
    };
    results.push(res);

    if (TRIGGER && algo) {
      // The tight tp/sl were placed at order time (see above, ±TIGHT with
      // --trigger); here we just wait for one to be hit. Don't use
      // amend-algos to move them close: repeated reprices hit 51513 (≤3
      // in-flight amends per order) and 51279.
      let triggered: Row | undefined;
      for (let i = 0; i < 200 && !triggered; i++) {
        await sleep(1500);
        const h = await algoHistory(algo.algoId);
        if (h && h.state !== 'live') triggered = h;
        if (i % 20 === 0) {
          const live = await findAlgoByClId(algo.algoClOrdId);
          console.log(
            `    …${i * 1.5}s last=${await lastPx()} 仓位=${await position(mgnMode)} 回读=${live ? brief(live) : '-'}`,
          );
        }
      }
      await sleep(1500);
      const positionAfter = await position(mgnMode);
      res.trigger = {
        state: triggered?.state,
        actualSz: triggered?.actualSz,
        actualSide: triggered?.actualSide,
        positionAfter,
      };
      console.log(
        `  触发：${triggered ? brief(triggered) : '300s 内没触发'}；触发后仓位 ${positionAfter}`,
      );
      if (triggered) myAlgoId = undefined;
    }
  } catch (e) {
    console.log(`  ❌ ${e instanceof Error ? e.message : e}`);
  } finally {
    if (myAlgoId) {
      const env = await post('/api/v5/trade/cancel-algos', [
        { algoId: myAlgoId, instId: INST },
      ]);
      const r = rowResult(env);
      if (!r.ok) console.log(`  ⚠️ 撤策略 ${myAlgoId}：${r.sCode} ${r.sMsg}`);
    }
    // Close only the contracts opened this round (existing position
    // untouched); the part closed by a trigger is no longer in the position
    const remaining = Math.min(
      opened,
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

console.log('\n=== 汇总 ===');
for (const r of results)
  console.log(
    `${r.posMode}/${r.mgnMode}: ${r.verdict}${r.trigger ? `；触发 actualSz=${r.trigger.actualSz ?? '-'} 剩余仓位 ${r.trigger.positionAfter}` : ''}`,
  );
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(results, null, 2));
process.exit(0);
