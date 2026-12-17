/**
 * Probe: what do the exchanges' closed-position histories look like, so the
 * review page can show one row per **position** (not per close order) and
 * take funding per position from the exchange instead of apportioning bill
 * entries.
 *
 * Endpoints under test:
 * - OKX `GET /api/v5/account/positions-history` (3 months; `fundingFee`,
 *   `pnl`, `fee`, `realizedPnl`, `openMaxPos`, `closeTotalPos`, `cTime`)
 * - Bitget `GET /api/v3/position/history-position` (90 days, ≤30 days per
 *   query; `totalFunding`, `cumRealisedPnl`, `netProfit`, open/close fees)
 *
 * Already answered read-only (2026-10-28, demo rows 028abcd5 / c69e80be),
 * not re-checked here:
 * - OKX `posId` is **reused** across lifecycles (27 records under one posId),
 *   each lifecycle is its own record with its own cTime → posId alone is not
 *   a key;
 * - Bitget `positionId` is unique per lifecycle;
 * - OKX: sum of funding bills since open == open position's `fundingFee`;
 * - Bitget isolated funding bills carry the money in `positionAmount` with
 *   `amount` = 0 (cross puts it in `amount`) — sum of `positionAmount` over
 *   a window == sum of `totalFunding` of the positions in it.
 *
 * What this script measures (places market orders, demo trading only):
 * 1. partial close: does a still-open position that was partly closed show
 *    up in history (OKX `type=1`)? Decides whether "only fully closed" can be
 *    read straight off the history endpoint;
 * 2. one-way / net-mode reversal (one order flips long → short): one record
 *    or two, and where the cut is (cTime of the new side vs the order);
 * 3. full close: one record per lifecycle, with openMaxPos = the whole size.
 *
 * Bitget in hedge mode cannot reverse in one order; step 2 is skipped there
 * and reported as such (switching hold mode needs a flat account, and the
 * demo account carries other positions).
 *
 * Refuses to run if the probe symbol already has a position on the account,
 * and always flattens **only its own symbol** on exit.
 *
 * Usage: cd apps/api && bun --env-file=../../.env scripts/probe-position-history.ts \
 *         --account=<okx uuid>[,<bitget uuid>] [--size=0.02]
 */
import { createHmac } from 'node:crypto';
import { decryptCredentials } from '../src/lib/crypto';
import {
  requireScriptAccounts,
  type ScriptAccount,
} from './lib/script-accounts';

const USAGE =
  'bun --env-file=../../.env scripts/probe-position-history.ts --account=<okx uuid>[,<bitget uuid>] [--size=0.02]';
const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const iso = (ms: string | number) => new Date(Number(ms)).toISOString();

interface Cred {
  apiKey: string;
  apiSecret: string;
  passphrase: string;
}

type Envelope = { code?: string; msg?: string; data?: unknown };

function signer(account: ScriptAccount) {
  const cred = decryptCredentials<Cred>(account);
  return async (
    method: 'GET' | 'POST',
    path: string,
    params: Record<string, string> | object = {},
  ): Promise<Envelope> => {
    const qs =
      method === 'GET' && Object.keys(params).length
        ? `?${new URLSearchParams(params as Record<string, string>)}`
        : '';
    const body = method === 'POST' ? JSON.stringify(params) : '';
    if (account.exchange === 'okx') {
      const ts = new Date().toISOString();
      const sign = createHmac('sha256', cred.apiSecret)
        .update(`${ts}${method}${path}${qs}${body}`)
        .digest('base64');
      const res = await fetch(`https://www.okx.com${path}${qs}`, {
        method,
        ...(body ? { body } : {}),
        headers: {
          'OK-ACCESS-KEY': cred.apiKey,
          'OK-ACCESS-SIGN': sign,
          'OK-ACCESS-TIMESTAMP': ts,
          'OK-ACCESS-PASSPHRASE': cred.passphrase,
          'Content-Type': 'application/json',
          'x-simulated-trading': '1',
        },
      });
      return (await res.json()) as Envelope;
    }
    const ts = Date.now().toString();
    const sign = createHmac('sha256', cred.apiSecret)
      .update(`${ts}${method}${path}${qs}${body}`)
      .digest('base64');
    const res = await fetch(`https://api.bitget.com${path}${qs}`, {
      method,
      ...(body ? { body } : {}),
      headers: {
        'ACCESS-KEY': cred.apiKey,
        'ACCESS-SIGN': sign,
        'ACCESS-TIMESTAMP': ts,
        'ACCESS-PASSPHRASE': cred.passphrase,
        'Content-Type': 'application/json',
        locale: 'en-US',
        paptrading: '1',
      },
    });
    return (await res.json()) as Envelope;
  };
}

function ok(env: Envelope, what: string): unknown {
  if (env.code !== '0' && env.code !== '00000') {
    throw new Error(`${what} 被拒：${JSON.stringify(env)}`);
  }
  return env.data;
}

// ---------------------------------------------------------------- OKX

const OKX_INST = 'ETH-USDT-SWAP';

interface OkxHist {
  posId: string;
  type: string;
  posSide: string;
  direction: string;
  mgnMode: string;
  openMaxPos: string;
  closeTotalPos: string;
  openAvgPx: string;
  closeAvgPx: string;
  pnl: string;
  fee: string;
  fundingFee: string;
  realizedPnl: string;
  cTime: string;
  uTime: string;
}

async function probeOkx(account: ScriptAccount, size: number) {
  const call = signer(account);
  const cfg = ok(await call('GET', '/api/v5/account/config'), 'config') as {
    posMode: string;
    acctLv: string;
  }[];
  const posMode = cfg[0]?.posMode;
  console.log(
    `\n=== OKX ${account.id.slice(0, 8)} posMode=${posMode} acctLv=${cfg[0]?.acctLv} ${OKX_INST} sz=${size} ===`,
  );
  const net = posMode === 'net_mode';

  const positions = async () =>
    (
      ok(
        await call('GET', '/api/v5/account/positions', { instId: OKX_INST }),
        'positions',
      ) as {
        posId: string;
        pos: string;
        posSide: string;
        mgnMode: string;
        cTime: string;
        fundingFee: string;
      }[]
    ).filter((p) => Number(p.pos) !== 0);

  if ((await positions()).length) {
    throw new Error(`${OKX_INST} 已有持仓，拒绝在别人的仓位上做探针`);
  }

  const since = Date.now();
  const seen = new Set<string>();
  const history = async (label: string) => {
    // History is written asynchronously; poll briefly before concluding
    // "no record"
    let rows: OkxHist[] = [];
    for (let i = 0; i < 6; i++) {
      rows = (
        ok(
          await call('GET', '/api/v5/account/positions-history', {
            instType: 'SWAP',
            instId: OKX_INST,
            before: String(since - 1),
          }),
          'positions-history',
        ) as OkxHist[]
      ).filter((r) => !seen.has(`${r.posId}:${r.cTime}:${r.uTime}`));
      if (rows.length) break;
      await sleep(1500);
    }
    console.log(`  [history after ${label}] 新记录 ${rows.length} 条`);
    for (const r of rows) {
      seen.add(`${r.posId}:${r.cTime}:${r.uTime}`);
      console.log(
        `    posId=${r.posId} type=${r.type} posSide=${r.posSide} dir=${r.direction} mgn=${r.mgnMode} openMax=${r.openMaxPos} closed=${r.closeTotalPos} open@${r.openAvgPx} close@${r.closeAvgPx} pnl=${r.pnl} fee=${r.fee} funding=${r.fundingFee} realized=${r.realizedPnl} cTime=${iso(r.cTime)} uTime=${iso(r.uTime)}`,
      );
    }
  };
  const showPos = async (label: string) => {
    const ps = await positions();
    console.log(
      `  [position after ${label}] ${ps.length ? ps.map((p) => `posId=${p.posId} pos=${p.pos} posSide=${p.posSide} cTime=${iso(p.cTime)}`).join(' | ') : '无持仓'}`,
    );
  };
  const order = async (
    label: string,
    side: 'buy' | 'sell',
    sz: number,
    reduceOnly: boolean,
  ) => {
    const at = Date.now();
    const data = ok(
      await call('POST', '/api/v5/trade/order', {
        instId: OKX_INST,
        tdMode: 'cross',
        side,
        ordType: 'market',
        sz: String(sz),
        ...(net
          ? reduceOnly
            ? { reduceOnly: true }
            : {}
          : { posSide: side === 'buy' ? 'long' : 'short' }),
      }),
      label,
    ) as { ordId: string }[];
    console.log(
      `\n- ${label}: ${side} ${sz}${reduceOnly ? ' reduceOnly' : ''} ordId=${data[0]?.ordId} at=${iso(at)}`,
    );
    await sleep(2000);
  };

  try {
    await order('开多', 'buy', size, false);
    await showPos('开多');
    await history('开多');

    await order('部分平多', 'sell', size / 2, true);
    await showPos('部分平多');
    await history('部分平多');

    if (net) {
      // remaining size/2 long + size short = one order that flips the side
      await order('一单反手', 'sell', size / 2 + size, false);
      await showPos('一单反手');
      await history('一单反手');
    } else {
      console.log('\n- 一单反手：跳过（开平仓模式下无法一单反手）');
    }
  } finally {
    const ps = await positions();
    for (const p of ps) {
      const env = await call('POST', '/api/v5/trade/close-position', {
        instId: OKX_INST,
        mgnMode: p.mgnMode,
        ...(net ? {} : { posSide: p.posSide }),
      });
      console.log(`\n- 收尾全平 ${p.posSide} ${p.pos}: code=${env.code}`);
    }
    await sleep(2000);
    await showPos('收尾');
    await history('收尾全平');
  }
}

// ---------------------------------------------------------------- Bitget

const BG_SYMBOL = 'ETHUSDT';

interface BgHist {
  positionId: string;
  holdMode: string;
  posSide: string;
  marginMode: string;
  openTotalPos: string;
  closeTotalPos: string;
  openPriceAvg: string;
  closePriceAvg: string;
  cumRealisedPnl: string;
  netProfit: string;
  totalFunding: string | null;
  openFeeTotal: string;
  closeFeeTotal: string;
  createdTime: string;
  updatedTime: string;
}

async function probeBitget(account: ScriptAccount, size: number) {
  const call = signer(account);
  const settings = ok(
    await call('GET', '/api/v3/account/settings'),
    'settings',
  ) as { holdMode?: string };
  const hedge = settings.holdMode === 'hedge_mode';
  console.log(
    `\n=== Bitget ${account.id.slice(0, 8)} holdMode=${settings.holdMode} ${BG_SYMBOL} qty=${size} ===`,
  );

  const positions = async () =>
    (
      (
        ok(
          await call('GET', '/api/v3/position/current-position', {
            category: 'USDT-FUTURES',
            symbol: BG_SYMBOL,
          }),
          'current-position',
        ) as {
          list?: {
            posSide: string;
            total: string;
            marginMode: string;
            positionId?: string;
            createdTime?: string;
          }[];
        }
      ).list ?? []
    ).filter((p) => Number(p.total) !== 0);

  if ((await positions()).length) {
    throw new Error(`${BG_SYMBOL} 已有持仓，拒绝在别人的仓位上做探针`);
  }

  const since = Date.now();
  const seen = new Set<string>();
  const history = async (label: string) => {
    let rows: BgHist[] = [];
    for (let i = 0; i < 6; i++) {
      rows = (
        (
          ok(
            await call('GET', '/api/v3/position/history-position', {
              category: 'USDT-FUTURES',
              symbol: BG_SYMBOL,
              // startTime alone is rejected (25200 "time range illegal");
              // the pair is required
              startTime: String(since - 1),
              endTime: String(Date.now()),
            }),
            'history-position',
          ) as { list?: BgHist[] }
        ).list ?? []
      ).filter((r) => !seen.has(`${r.positionId}:${r.updatedTime}`));
      if (rows.length) break;
      await sleep(1500);
    }
    console.log(`  [history after ${label}] 新记录 ${rows.length} 条`);
    for (const r of rows) {
      seen.add(`${r.positionId}:${r.updatedTime}`);
      console.log(
        `    positionId=${r.positionId} hold=${r.holdMode} posSide=${r.posSide} mgn=${r.marginMode} open=${r.openTotalPos} closed=${r.closeTotalPos} open@${r.openPriceAvg} close@${r.closePriceAvg} pnl=${r.cumRealisedPnl} net=${r.netProfit} funding=${r.totalFunding} fees=${r.openFeeTotal}/${r.closeFeeTotal} created=${iso(r.createdTime)} updated=${iso(r.updatedTime)}`,
      );
    }
  };
  const showPos = async (label: string) => {
    const ps = await positions();
    console.log(
      `  [position after ${label}] ${ps.length ? ps.map((p) => `posSide=${p.posSide} total=${p.total} mgn=${p.marginMode}${p.positionId ? ` positionId=${p.positionId}` : ''}${p.createdTime ? ` created=${iso(p.createdTime)}` : ''}`).join(' | ') : '无持仓'}`,
    );
  };
  const order = async (
    label: string,
    side: 'buy' | 'sell',
    qty: number,
    posSide: 'long' | 'short' | undefined,
    reduceOnly: boolean,
  ) => {
    const at = Date.now();
    const data = ok(
      await call('POST', '/api/v3/trade/place-order', {
        category: 'USDT-FUTURES',
        symbol: BG_SYMBOL,
        qty: String(qty),
        side,
        orderType: 'market',
        ...(posSide ? { posSide } : {}),
        // Hedge mode closes by side+posSide; sending reduceOnly too is
        // rejected (25238 "posSide and reduceOnly do not assign values at
        // the same")
        ...(reduceOnly && !posSide ? { reduceOnly: 'yes' } : {}),
      }),
      label,
    ) as { orderId?: string };
    console.log(
      `\n- ${label}: ${side} ${qty}${posSide ? ` posSide=${posSide}` : ''}${reduceOnly ? ' reduceOnly' : ''} orderId=${data.orderId} at=${iso(at)}`,
    );
    await sleep(2000);
  };

  try {
    await order('开多', 'buy', size, hedge ? 'long' : undefined, false);
    await showPos('开多');
    await history('开多');

    await order('部分平多', 'sell', size / 2, hedge ? 'long' : undefined, true);
    await showPos('部分平多');
    await history('部分平多');

    if (!hedge) {
      await order('一单反手', 'sell', size / 2 + size, undefined, false);
      await showPos('一单反手');
      await history('一单反手');
    } else {
      console.log('\n- 一单反手：跳过（双向持仓下无法一单反手）');
    }
  } finally {
    const ps = await positions();
    for (const p of ps) {
      const env = await call('POST', '/api/v3/trade/close-positions', {
        category: 'USDT-FUTURES',
        symbol: BG_SYMBOL,
        ...(hedge ? { posSide: p.posSide } : {}),
      });
      console.log(`\n- 收尾全平 ${p.posSide} ${p.total}: code=${env.code}`);
    }
    await sleep(2000);
    await showPos('收尾');
    await history('收尾全平');
  }
}

const accounts = await requireScriptAccounts({
  usage: USAGE,
  exchanges: ['okx', 'bitget'],
});
const size = Number(arg('size') ?? '0.02');
for (const a of accounts) {
  // Places market orders: demo trading only, whatever --allow-live says
  if (!a.simulated) {
    console.error(`账户行 ${a.id} 是实盘，本探针只跑模拟盘`);
    process.exit(2);
  }
  try {
    if (a.exchange === 'okx') await probeOkx(a, size);
    else await probeBitget(a, size);
  } catch (e) {
    console.error(`\n!! ${a.exchange} ${a.id.slice(0, 8)}:`, e);
  }
}
process.exit(0);
