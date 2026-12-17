/**
 * Probe (the second one, OKX): make TP / trailing / plan orders **actually
 * trigger**, and see what happens after the trigger.
 * Covers the unverified items in §5 of the internal plan "Perp Tpsl Template
 * Exchange Probe 2026-09-10":
 *
 * - T1 (ETH) staged TP + `amendPxOnTriggerType=1`: after the first TP tier
 *   triggers, does the stop-loss trigger price really move to the average
 *   entry price
 * - T2 (BTC) plan order with attached "2-tier staged + sl + trailing"
 *   (loosely accepted): after the trigger, which strategy orders are actually
 *   generated, and which carry a failCode
 * - T6a (DOGE) plan order with two attached sl / T6b (LTC) attached sl +
 *   trailing: same as above
 * - T3 (SOL) market order with attached trailing (callbackRatio 0.1%, no
 *   activation price): after the generated move_order_stop triggers, is the
 *   position closed
 * - T4 (XRP, no trigger wait) after the position is fully market-closed, are
 *   conditional (with/without cxlOnClosePos), move_order_stop, and oco
 *   whole-position orders auto-canceled
 * - T5 (XRP, no trigger wait) short side: ratio sign for sell orders, and
 *   the direction validation error code for absolute prices
 *
 * Triggering: place the trigger price right next to the current price
 * (`--off`, default 0.04%), and poll until price crosses it (`--max-min`,
 * default 15 minutes).
 * Each case is isolated on a different contract; contracts with a position
 * before the run are skipped; cleanup only cancels our own strategy orders and
 * only closes "the position delta relative to before the run". Signs requests
 * itself, without going through the adapter.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/probe-okx-tpsl-trigger-behavior.ts --account=<uuid> [--off=0.0004] [--max-min=15] [--only=t1,t2,...] [--json=...]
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
const OFF = Number(arg('off') ?? 0.0004);
const MAX_MS = Number(arg('max-min') ?? 15) * 60_000;
const ONLY = new Set((arg('only') ?? 't1,t2,t3,t4,t5,t6').split(','));
const JSON_OUT = arg('json');
/** Skip some sub-cases (e.g. --skip=t7a,t7b runs only T7c) */
const SKIP = new Set((arg('skip') ?? '').split(',').filter(Boolean));

const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (account?.exchange !== 'okx' || account.simulated !== true) {
  console.error('不是 okx 模拟盘账户行');
  process.exit(1);
}
const cred = decryptCredentials<{
  apiKey: string;
  apiSecret: string;
  passphrase: string;
}>(account);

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
const rr = (env: Envelope) => {
  const r = env.data?.[0] ?? {};
  const sCode = r.sCode ?? env.code;
  return { ok: sCode === '0', sCode, sMsg: r.sMsg ?? env.msg, row: r };
};
const fmt = (r: { sCode: string; sMsg: string }) => `${r.sCode} ${r.sMsg}`;
const now = () => new Date().toISOString().slice(11, 19);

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

// ---------- Contract parameters ----------
interface Inst {
  instId: string;
  tickSz: number;
  lotSz: number;
  minSz: number;
  ctVal: number;
  last: number;
  mark: number;
  posBefore: Record<string, number>;
}
const insts = new Map<string, Inst>();
async function loadInst(instId: string): Promise<Inst> {
  const i = (
    await get('/api/v5/public/instruments', { instType: 'SWAP', instId })
  ).data?.[0];
  if (!i) throw new Error(`no instrument ${instId}`);
  const last = Number(
    (await get('/api/v5/market/ticker', { instId })).data?.[0]?.last,
  );
  const mark = Number(
    (await get('/api/v5/public/mark-price', { instType: 'SWAP', instId }))
      .data?.[0]?.markPx,
  );
  const pos =
    (await get('/api/v5/account/positions', { instType: 'SWAP', instId }))
      .data ?? [];
  const posBefore: Record<string, number> = {};
  for (const p of pos)
    if (Number(p.pos) !== 0) posBefore[p.posSide] = Number(p.pos);
  const inst: Inst = {
    instId,
    tickSz: Number(i.tickSz),
    lotSz: Number(i.lotSz),
    minSz: Number(i.minSz),
    ctVal: Number(i.ctVal),
    last,
    mark,
    posBefore,
  };
  insts.set(instId, inst);
  return inst;
}
const dp = (step: number) => String(step).split('.')[1]?.length ?? 0;
const px = (i: Inst, v: number, dir: 'up' | 'down' | 'near' = 'near') => {
  const f = dir === 'up' ? Math.ceil : dir === 'down' ? Math.floor : Math.round;
  return (f(v / i.tickSz) * i.tickSz).toFixed(dp(i.tickSz));
};
const sz = (i: Inst, n: number) =>
  Math.max(i.minSz, n * i.lotSz).toFixed(dp(i.lotSz));
const clid = (t: string) =>
  `tb${t}${Date.now().toString(36)}`.replace(/[^A-Za-z0-9]/g, '').slice(0, 32);
const myAlgos = new Set<string>();
const myOrders: Array<{ instId: string; ordId: string }> = [];
async function pending(instId: string, ordType: string): Promise<Row[]> {
  return (
    (await get('/api/v5/trade/orders-algo-pending', { ordType, instId }))
      .data ?? []
  );
}
async function algoDetail(algoId: string): Promise<Row | undefined> {
  return (await get('/api/v5/trade/order-algo', { algoId })).data?.[0];
}
async function longPos(instId: string) {
  return (
    await get('/api/v5/account/positions', { instType: 'SWAP', instId })
  ).data?.find((p) => p.posSide === 'long');
}
const sumAlgo = (a: Row) =>
  `{${a.ordType} ${a.algoId} state=${a.state} sz=${a.sz || '-'} cf=${a.closeFraction || '-'} tp=${a.tpTriggerPx || '-'} sl=${a.slTriggerPx || '-'} cb=${a.callbackRatio || a.callbackSpread || '-'} act=${a.activePx || '-'} moveTrig=${a.moveTriggerPx || '-'} actualPx=${a.actualPx || '-'} actualSz=${a.actualSz || '-'} fail=${a.failCode || '-'} amendPx=${a.amendPxOnTriggerType ?? '-'} clOrd=${a.algoClOrdId || '-'}}`;

/** Waiter: checked every 5 seconds until done or timed out */
interface Waiter {
  id: string;
  check: () => Promise<boolean>;
  onDone: () => Promise<void>;
  onTimeout: () => Promise<void>;
}
const waiters: Waiter[] = [];
const cfg = (await get('/api/v5/account/config')).data?.[0] ?? {};
console.log(
  `=== OKX 触发行为探针 account=${accountId} acctLv=${cfg.acctLv} posMode=${cfg.posMode} off=${OFF} max=${MAX_MS / 60000}min ===`,
);
if (cfg.posMode !== 'long_short_mode') {
  console.error('需要 long_short_mode');
  process.exit(1);
}
const TD = 'cross';
const skipIfPos = (i: Inst, id: string) => {
  if (Object.keys(i.posBefore).length) {
    record({
      id,
      name: `${i.instId} 开跑前已有仓位 ${JSON.stringify(i.posBefore)}，跳过`,
      verdict: '❓',
      detail: '',
    });
    return true;
  }
  return false;
};

try {
  // ------ T5 short side (no trigger wait; only non-filling sell orders) ------
  if (ONLY.has('t5')) {
    const i = await loadInst('XRP-USDT-SWAP');
    const sell = async (tag: string, attach: Row[]) => {
      const r = rr(
        await post('/api/v5/trade/order', {
          instId: i.instId,
          tdMode: TD,
          side: 'sell',
          posSide: 'short',
          ordType: 'limit',
          px: px(i, i.last * 1.4),
          sz: sz(i, 1),
          clOrdId: clid(tag),
          attachAlgoOrds: attach,
        }),
      );
      if (r.ok && r.row.ordId)
        myOrders.push({ instId: i.instId, ordId: r.row.ordId });
      let echo = '';
      if (r.ok) {
        const o = (
          await get('/api/v5/trade/order', {
            instId: i.instId,
            ordId: r.row.ordId,
          })
        ).data?.[0];
        echo = ` 回读 ${JSON.stringify((o?.attachAlgoOrds ?? []).map((a: Row) => ({ tp: a.tpTriggerPx, tpR: a.tpTriggerRatio, sl: a.slTriggerPx, slR: a.slTriggerRatio })))}`;
      }
      return { r, echo };
    };
    let x = await sell('t5a', [
      {
        tpTriggerRatio: '-0.1',
        tpOrdPx: '-1',
        slTriggerRatio: '0.05',
        slOrdPx: '-1',
      },
    ]);
    record({
      id: 'T5a',
      name: '空头卖单：tpTriggerRatio=-0.1 / slTriggerRatio=0.05（54078 文案说的符号）',
      verdict: x.r.ok ? '✅' : '❌',
      detail: `${fmt(x.r)}${x.echo}`,
    });
    x = await sell('t5b', [
      {
        tpTriggerRatio: '0.1',
        tpOrdPx: '-1',
        slTriggerRatio: '-0.05',
        slOrdPx: '-1',
      },
    ]);
    record({
      id: 'T5b',
      name: '空头卖单：符号反过来（应拒）',
      verdict: x.r.ok ? '⚠️' : '✅',
      detail: fmt(x.r),
    });
    x = await sell('t5c', [
      {
        tpTriggerPx: px(i, i.last * 0.7),
        tpOrdPx: '-1',
        slTriggerPx: px(i, i.last * 1.6),
        slOrdPx: '-1',
      },
    ]);
    record({
      id: 'T5c',
      name: '空头卖单：绝对价 tp 在下 / sl 在上',
      verdict: x.r.ok ? '✅' : '❌',
      detail: `${fmt(x.r)}${x.echo}`,
    });
    x = await sell('t5d', [
      {
        tpTriggerPx: px(i, i.last * 1.6),
        tpOrdPx: '-1',
        slTriggerPx: px(i, i.last * 0.7),
        slOrdPx: '-1',
      },
    ]);
    record({
      id: 'T5d',
      name: '空头卖单：绝对价方向反了（应拒，看是哪个码）',
      verdict: x.r.ok ? '⚠️' : '✅',
      detail: fmt(x.r),
    });
    x = await sell('t5e', [
      { tpTriggerPx: px(i, i.last * 0.7), tpOrdPx: '-1', sz: sz(i, 1) },
      { tpTriggerPx: px(i, i.last * 0.6), tpOrdPx: '-1', sz: sz(i, 1) },
      {
        slTriggerPx: px(i, i.last * 1.6),
        slOrdPx: '-1',
        amendPxOnTriggerType: '1',
      },
    ]);
    record({
      id: 'T5e',
      name: '空头卖单：分批 2 档 + 保本止损（sz 合计 = 2）',
      verdict: x.r.ok ? '⚠️' : '❌',
      detail: `${fmt(x.r)}（sz=1 的卖单带合计 2 的分批应 51083；这里是探 sz 校验在空头上是否同样生效）`,
    });
    x = await sell('t5f', [
      { callbackRatio: '0.05', activePx: px(i, i.last * 0.8) },
    ]);
    record({
      id: 'T5f',
      name: '空头卖单：只附带移动（激活价在下方）',
      verdict: x.r.ok ? '✅' : '❌',
      detail: `${fmt(x.r)}${x.echo}`,
    });
    for (const o of myOrders.splice(0))
      await post('/api/v5/trade/cancel-order', {
        instId: o.instId,
        ordId: o.ordId,
      });
  }

  // ------ T4 strategy orders left behind after close (no trigger wait) ------
  if (ONLY.has('t4')) {
    const i = insts.get('XRP-USDT-SWAP') ?? (await loadInst('XRP-USDT-SWAP'));
    if (!skipIfPos(i, 'T4')) {
      const open = rr(
        await post('/api/v5/trade/order', {
          instId: i.instId,
          tdMode: TD,
          side: 'buy',
          posSide: 'long',
          ordType: 'market',
          sz: sz(i, 2),
          clOrdId: clid('t4o'),
        }),
      );
      if (!open.ok)
        record({
          id: 'T4',
          name: '开仓失败',
          verdict: '❓',
          detail: fmt(open),
        });
      else {
        await sleep(1500);
        const mk = async (body: Row) => {
          const r = rr(
            await post('/api/v5/trade/order-algo', {
              instId: i.instId,
              tdMode: TD,
              side: 'sell',
              posSide: 'long',
              ...body,
            }),
          );
          if (r.ok) myAlgos.add(r.row.algoId);
          return r;
        };
        const a = await mk({
          ordType: 'conditional',
          sz: sz(i, 1),
          tpTriggerPx: px(i, i.mark * 1.3),
          tpOrdPx: '-1',
        });
        const b = await mk({
          ordType: 'conditional',
          sz: sz(i, 1),
          tpTriggerPx: px(i, i.mark * 1.31),
          tpOrdPx: '-1',
          cxlOnClosePos: true,
        });
        const c = await mk({
          ordType: 'move_order_stop',
          sz: sz(i, 1),
          callbackRatio: '0.05',
          activePx: px(i, i.mark * 1.2),
        });
        const d = await mk({
          ordType: 'oco',
          closeFraction: '1',
          tpTriggerPx: px(i, i.mark * 1.32),
          tpOrdPx: '-1',
          slTriggerPx: px(i, i.mark * 0.7),
          slOrdPx: '-1',
        });
        const e = await mk({
          ordType: 'conditional',
          sz: sz(i, 1),
          slTriggerPx: px(i, i.mark * 0.7),
          slOrdPx: '-1',
          cxlOnClosePos: true,
          reduceOnly: true,
        });
        record({
          id: 'T4-setup',
          name: '仓位 2 张上挂：condA(默认) condB(cxlOnClosePos) mos oco(cf=1) condSL(cxlOnClosePos+reduceOnly)',
          verdict: [a, b, c, d, e].every((x) => x.ok) ? '✅' : '⚠️',
          detail: [a, b, c, d, e].map(fmt).join(' | '),
        });
        const close = rr(
          await post('/api/v5/trade/order', {
            instId: i.instId,
            tdMode: TD,
            side: 'sell',
            posSide: 'long',
            ordType: 'market',
            sz: sz(i, 2),
            clOrdId: clid('t4c'),
          }),
        );
        await sleep(3000);
        const left = [
          ...(await pending(i.instId, 'conditional')),
          ...(await pending(i.instId, 'oco')),
          ...(await pending(i.instId, 'move_order_stop')),
        ].filter((x) => myAlgos.has(x.algoId));
        const gone = [a, b, c, d, e]
          .map((x) => x.row.algoId)
          .filter((id) => id && !left.some((l) => l.algoId === id));
        const detail = await Promise.all(
          gone.map(async (id) => {
            const dd = await algoDetail(id);
            return dd ? sumAlgo(dd) : `${id}:?`;
          }),
        );
        record({
          id: 'T4',
          name: '市价全平后：哪些策略单还在、哪些被自动撤了',
          verdict: '✅',
          detail: `平仓 ${fmt(close)}\n      仍在途：${left.map(sumAlgo).join(' ') || '无'}\n      已消失：${detail.join(' ') || '无'}`,
          raw: { left, gone: detail },
        });
        for (const x of left)
          await post('/api/v5/trade/cancel-algos', [
            { algoId: x.algoId, instId: i.instId },
          ]);
      }
    }
  }

  // ---------------- T1 breakeven move ----------------
  if (ONLY.has('t1')) {
    const i = await loadInst('ETH-USDT-SWAP');
    if (!skipIfPos(i, 'T1')) {
      const tpNear = px(i, i.last * (1 + OFF), 'up');
      const open = rr(
        await post('/api/v5/trade/order', {
          instId: i.instId,
          tdMode: TD,
          side: 'buy',
          posSide: 'long',
          ordType: 'market',
          sz: sz(i, 3),
          clOrdId: clid('t1o'),
          attachAlgoOrds: [
            {
              tpTriggerPx: tpNear,
              tpOrdPx: '-1',
              sz: sz(i, 1),
              tpTriggerPxType: 'last',
              attachAlgoClOrdId: clid('t1tp1'),
            },
            {
              tpTriggerPx: px(i, i.last * 1.5),
              tpOrdPx: '-1',
              sz: sz(i, 2),
              tpTriggerPxType: 'last',
              attachAlgoClOrdId: clid('t1tp2'),
            },
            {
              slTriggerPx: px(i, i.last * 0.7),
              slOrdPx: '-1',
              amendPxOnTriggerType: '1',
              attachAlgoClOrdId: clid('t1sl'),
            },
          ],
        }),
      );
      if (!open.ok)
        record({
          id: 'T1',
          name: '开仓失败',
          verdict: '❓',
          detail: fmt(open),
        });
      else {
        await sleep(2500);
        const pos = await longPos(i.instId);
        const gen = (await pending(i.instId, 'conditional')).filter(
          (a) => Number(a.cTime) > Date.now() - 60_000,
        );
        for (const g of gen) myAlgos.add(g.algoId);
        const tp1 = gen.find((g) => Number(g.tpTriggerPx) === Number(tpNear));
        const slLeg = gen.find((g) => g.slTriggerPx);
        record({
          id: 'T1-setup',
          name: `分批 tp1@${tpNear}(sz1) tp2(sz2) + 保本 sl 已生成，等 tp1 触发（last=${i.last}）`,
          verdict: tp1 && slLeg ? '✅' : '❓',
          detail: `avgPx=${pos?.avgPx} pos=${pos?.pos}\n      ${gen.map(sumAlgo).join('\n      ')}`,
        });
        if (tp1 && slLeg) {
          const slBefore = slLeg.slTriggerPx;
          waiters.push({
            id: 'T1',
            check: async () =>
              !(await pending(i.instId, 'conditional')).some(
                (a) => a.algoId === tp1.algoId,
              ),
            onDone: async () => {
              await sleep(2500);
              const d1 = await algoDetail(tp1.algoId);
              const slNow =
                (await pending(i.instId, 'conditional')).find(
                  (a) => a.algoId === slLeg.algoId,
                ) ?? (await algoDetail(slLeg.algoId));
              const p = await longPos(i.instId);
              const avg = Number(p?.avgPx ?? pos?.avgPx);
              const moved =
                slNow?.slTriggerPx &&
                Math.abs(Number(slNow.slTriggerPx) - avg) / avg < 0.002;
              record({
                id: 'T1',
                name: '第一档止盈触发后，保本止损的触发价',
                verdict:
                  d1?.state === 'effective' ? (moved ? '✅' : '⚠️') : '❓',
                detail: `tp1 ${d1 ? sumAlgo(d1) : '?'}\n      sl 触发价 ${slBefore} → ${slNow?.slTriggerPx ?? '(sl 单不在了)'}；开仓均价 ${avg}；仓位 ${p?.pos}\n      sl 现状 ${slNow ? sumAlgo(slNow) : '?'}`,
                raw: { d1, slNow, p },
              });
            },
            onTimeout: async () =>
              record({
                id: 'T1',
                name: `等 tp1 触发超时（last 未到 ${tpNear}）`,
                verdict: '⏳',
                detail: `当前 last=${(await get('/api/v5/market/ticker', { instId: i.instId })).data?.[0]?.last}`,
              }),
          });
        }
      }
    }
  }

  // ------ T2 / T6 what a plan order's attachments generate on trigger ------
  const trigCase = async (
    id: string,
    instId: string,
    attach: (i: Inst) => Row[],
    name: string,
  ) => {
    if (SKIP.has(id.toLowerCase())) return;
    const i = await loadInst(instId);
    if (skipIfPos(i, id)) return;
    const trigPx = px(i, i.last * (1 + OFF), 'up');
    const r = rr(
      await post('/api/v5/trade/order-algo', {
        instId: i.instId,
        tdMode: TD,
        side: 'buy',
        posSide: 'long',
        ordType: 'trigger',
        sz: sz(i, 2),
        triggerPx: trigPx,
        orderPx: '-1',
        triggerPxType: 'last',
        algoClOrdId: clid(id),
        attachAlgoOrds: attach(i),
      }),
    );
    if (!r.ok) {
      record({
        id,
        name: `${name}：计划委托没挂上`,
        verdict: '❌',
        detail: fmt(r),
      });
      return;
    }
    myAlgos.add(r.row.algoId);
    const before = new Set(
      [
        ...(await pending(i.instId, 'conditional')),
        ...(await pending(i.instId, 'oco')),
        ...(await pending(i.instId, 'move_order_stop')),
      ].map((a) => a.algoId),
    );
    record({
      id: `${id}-setup`,
      name: `${name}：计划委托 ${r.row.algoId} 触发价 ${trigPx}（last=${i.last}），等触发`,
      verdict: '✅',
      detail: fmt(r),
    });
    waiters.push({
      id,
      check: async () =>
        !(await pending(i.instId, 'trigger')).some(
          (a) => a.algoId === r.row.algoId,
        ),
      onDone: async () => {
        await sleep(3000);
        const d = await algoDetail(r.row.algoId);
        const gen = [
          ...(await pending(i.instId, 'conditional')),
          ...(await pending(i.instId, 'oco')),
          ...(await pending(i.instId, 'move_order_stop')),
        ].filter((a) => !before.has(a.algoId));
        for (const g of gen) myAlgos.add(g.algoId);
        const p = await longPos(i.instId);
        record({
          id,
          name: `${name}：触发后`,
          verdict: d?.state === 'effective' ? '✅' : '⚠️',
          detail: `计划委托 state=${d?.state} fail=${d?.failCode || '-'} ordId=${d?.ordId}\n      附带元素回读：${JSON.stringify((d?.attachAlgoOrds ?? []).map((a: Row) => ({ tp: a.tpTriggerPx, sl: a.slTriggerPx, sz: a.sz, cb: a.callbackRatio, act: a.activePx, fail: a.failCode, why: a.failReason })))}\n      仓位 ${p?.pos}@${p?.avgPx}\n      生成的策略单 ${gen.length} 张：${gen.map(sumAlgo).join(' ') || '无'}`,
          raw: { d, gen, p },
        });
      },
      onTimeout: async () =>
        record({
          id,
          name: `${name}：等触发超时`,
          verdict: '⏳',
          detail: `last=${(await get('/api/v5/market/ticker', { instId: i.instId })).data?.[0]?.last} trig=${trigPx}`,
        }),
    });
  };
  if (ONLY.has('t2'))
    await trigCase(
      'T2',
      arg('inst-t2') ?? 'BTC-USDT-SWAP',
      (i) => [
        {
          tpTriggerPx: px(i, i.last * 1.3),
          tpOrdPx: '-1',
          sz: sz(i, 1),
          attachAlgoClOrdId: clid('t2a'),
        },
        {
          tpTriggerPx: px(i, i.last * 1.5),
          tpOrdPx: '-1',
          sz: sz(i, 1),
          attachAlgoClOrdId: clid('t2b'),
        },
        {
          slTriggerPx: px(i, i.last * 0.7),
          slOrdPx: '-1',
          attachAlgoClOrdId: clid('t2c'),
        },
        {
          callbackRatio: '0.05',
          activePx: px(i, i.last * 1.2),
          attachAlgoClOrdId: clid('t2d'),
        },
      ],
      '计划委托附带 分批2档+sl+移动',
    );
  if (ONLY.has('t6')) {
    await trigCase(
      'T6a',
      arg('inst-t6a') ?? 'DOGE-USDT-SWAP',
      (i) => [
        {
          slTriggerPx: px(i, i.last * 0.7),
          slOrdPx: '-1',
          attachAlgoClOrdId: clid('t6a1'),
        },
        {
          slTriggerPx: px(i, i.last * 0.6),
          slOrdPx: '-1',
          attachAlgoClOrdId: clid('t6a2'),
        },
      ],
      '计划委托附带 两个 sl',
    );
    await trigCase(
      'T6b',
      arg('inst-t6b') ?? 'LTC-USDT-SWAP',
      (i) => [
        {
          slTriggerPx: px(i, i.last * 0.7),
          slOrdPx: '-1',
          attachAlgoClOrdId: clid('t6b1'),
        },
        {
          callbackRatio: '0.05',
          activePx: px(i, i.last * 1.2),
          attachAlgoClOrdId: clid('t6b2'),
        },
      ],
      '计划委托附带 sl+移动',
    );
  }

  // -- T7 control: plan order with "legal" / no attachments; OK on trigger? --
  if (ONLY.has('t7')) {
    await trigCase(
      'T7a',
      arg('inst-t7a') ?? 'BNB-USDT-SWAP',
      (i) => [
        {
          tpTriggerPx: px(i, i.last * 1.3),
          tpOrdPx: '-1',
          slTriggerPx: px(i, i.last * 0.7),
          slOrdPx: '-1',
          attachAlgoClOrdId: clid('t7a'),
        },
      ],
      '对照：计划委托附带 单档 tp+sl',
    );
    await trigCase(
      'T7b',
      arg('inst-t7b') ?? 'XRP-USDT-SWAP',
      () => [],
      '对照：计划委托不带附带',
    );
    await trigCase(
      'T7c',
      arg('inst-t7c') ?? 'BCH-USDT-SWAP',
      (i) => [
        {
          tpTriggerPx: px(i, i.last * 1.3),
          tpOrdPx: '-1',
          sz: sz(i, 1),
          attachAlgoClOrdId: clid('t7c1'),
        },
        {
          tpTriggerPx: px(i, i.last * 1.5),
          tpOrdPx: '-1',
          sz: sz(i, 1),
          attachAlgoClOrdId: clid('t7c2'),
        },
        {
          slTriggerPx: px(i, i.last * 0.7),
          slOrdPx: '-1',
          attachAlgoClOrdId: clid('t7c3'),
        },
      ],
      '对照：计划委托附带 分批2档+sl（sz 合计=委托量，无移动）',
    );
  }

  // ---------- T3 attached trailing → trigger → close ----------
  if (ONLY.has('t3')) {
    const i = await loadInst(arg('inst-t3') ?? 'SOL-USDT-SWAP');
    if (!skipIfPos(i, 'T3')) {
      const open = rr(
        await post('/api/v5/trade/order', {
          instId: i.instId,
          tdMode: TD,
          side: 'buy',
          posSide: 'long',
          ordType: 'market',
          sz: sz(i, 1),
          clOrdId: clid('t3o'),
          attachAlgoOrds: [
            { callbackRatio: '0.001', attachAlgoClOrdId: clid('t3tr') },
          ],
        }),
      );
      if (!open.ok)
        record({
          id: 'T3',
          name: '开仓失败',
          verdict: '❓',
          detail: fmt(open),
        });
      else {
        await sleep(2500);
        const gen = (await pending(i.instId, 'move_order_stop')).filter(
          (a) => Number(a.cTime) > Date.now() - 60_000,
        );
        for (const g of gen) myAlgos.add(g.algoId);
        const mos = gen[0];
        const p0 = await longPos(i.instId);
        record({
          id: 'T3-setup',
          name: '随单附带移动（0.1%，无激活价）→ 生成的 move_order_stop',
          verdict: mos ? '✅' : '❓',
          detail: `仓位 ${p0?.pos}@${p0?.avgPx}；${gen.map(sumAlgo).join(' ') || '无'}`,
        });
        if (mos)
          waiters.push({
            id: 'T3',
            check: async () =>
              !(await pending(i.instId, 'move_order_stop')).some(
                (a) => a.algoId === mos.algoId,
              ),
            onDone: async () => {
              await sleep(2500);
              const d = await algoDetail(mos.algoId);
              const p = await longPos(i.instId);
              record({
                id: 'T3',
                name: '移动止损触发后',
                verdict:
                  d?.state === 'effective' && Number(p?.pos ?? 0) === 0
                    ? '✅'
                    : '⚠️',
                detail: `${d ? sumAlgo(d) : '?'}\n      仓位 ${p?.pos ?? 0}（期望 0）`,
                raw: { d, p },
              });
            },
            onTimeout: async () => {
              const d = await algoDetail(mos.algoId);
              record({
                id: 'T3',
                name: '等移动触发超时',
                verdict: '⏳',
                detail: d ? sumAlgo(d) : '?',
              });
            },
          });
      }
    }
  }

  // ---------------- Polling ----------------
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
  for (const i of insts.values()) {
    const allPending = [
      ...(await pending(i.instId, 'conditional')),
      ...(await pending(i.instId, 'oco')),
      ...(await pending(i.instId, 'move_order_stop')),
      ...(await pending(i.instId, 'trigger')),
    ].filter((a) => myAlgos.has(a.algoId));
    if (allPending.length)
      await post(
        '/api/v5/trade/cancel-algos',
        allPending.map((a) => ({ algoId: a.algoId, instId: i.instId })),
      );
    for (const o of myOrders.filter((o) => o.instId === i.instId))
      await post('/api/v5/trade/cancel-order', {
        instId: i.instId,
        ordId: o.ordId,
      });
    await sleep(500);
    const pos =
      (
        await get('/api/v5/account/positions', {
          instType: 'SWAP',
          instId: i.instId,
        })
      ).data ?? [];
    for (const side of ['long', 'short'] as const) {
      const nowSz = Number(pos.find((p) => p.posSide === side)?.pos ?? 0);
      const delta = nowSz - (i.posBefore[side] ?? 0);
      if (Math.abs(delta) >= i.lotSz / 2) {
        const r = rr(
          await post('/api/v5/trade/order', {
            instId: i.instId,
            tdMode: TD,
            side: side === 'long' ? 'sell' : 'buy',
            posSide: side,
            ordType: 'market',
            sz: Math.abs(delta).toFixed(dp(i.lotSz)),
            clOrdId: clid('cl'),
          }),
        );
        console.log(
          `  ${i.instId} ${side} 平掉探针造成的 ${delta} 张：${fmt(r)}`,
        );
      }
    }
    const leftover = [
      ...(await pending(i.instId, 'conditional')),
      ...(await pending(i.instId, 'oco')),
      ...(await pending(i.instId, 'move_order_stop')),
      ...(await pending(i.instId, 'trigger')),
    ];
    console.log(
      `  ${i.instId} 收尾在途策略单 ${leftover.length} 张，仓位 ${JSON.stringify(Object.fromEntries(pos.filter((p) => Number(p.pos) !== 0).map((p) => [p.posSide, p.pos])))}`,
    );
  }
  console.log('\n=== 汇总 ===');
  for (const r of results)
    console.log(
      `  ${r.verdict} [${r.id}] ${r.name}\n        ${r.detail.replace(/\n\s+/g, ' | ')}`,
    );
  if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(results, null, 2));
  process.exit(0);
}
