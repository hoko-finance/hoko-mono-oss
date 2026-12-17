/**
 * Round-two OKX probe for audit 2026-09-09 (demo trading, smoke-okx-master /
 * acctLv=2).
 *
 * Round one ran T-O1 (amend-algos required fields) and M-O1 (funding fee
 * pnl/balChg, subType=173). This round adds:
 *
 * - **T-O4 / M-O3**: on the order path, is `50061` "订单请求频率过快" (order
 *   requests too frequent) an **envelope-level** code or a **row-level**
 *   sCode, and is the HTTP status 200 or 429. How it's provoked: fire
 *   concurrent `cancel-order` calls at a nonexistent ordId within 2 seconds
 *   (limit 60 per 2s per UID+instId) — canceling a nonexistent order has zero
 *   side effects, and the over-limit portion returns the rate-limit code. In
 *   the same window fire a few through the adapter's `cancelOrder` to see
 *   whether they normalize to RateLimitError (M-O3's end-to-end criterion).
 * - **T-O2**: does `pnl` have a value for `subType=174` (funding fee
 *   received). When the funding rate is negative **longs receive**, so open a
 *   minimal position on an instrument with a negative rate, and read the
 *   bills after the next settlement:
 *     `--open-long`  open 1 contract long (cross) on a negative-rate instrument
 *     `--check-174`  read subType=174 rows in bills (run after settlement)
 *     `--close-long` close the position the probe opened
 *
 * ## Safety boundary
 * Runs only on account rows with `simulated=true` (asserted before running),
 * credentials from `exchange_accounts`; the rate-limit probe only hits
 * cancel-order (no side effects); opens 1 contract (BTC 0.01 / ETH 0.1) with
 * a close switch provided; never prints keys.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/probe-okx-docking-round2.ts --account=<uuid> \
 *     [--sections=to4,to2] [--burst=90] [--open-long] [--check-174] [--close-long]
 */
import { schema } from '@hoko/db';
import {
  type ExchangeCredentials,
  getAdapter,
  RateLimitError,
} from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const arg = (n: string) =>
  process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const flag = (n: string) => process.argv.includes(`--${n}`);
const accountId = arg('account');
if (!accountId) {
  console.error('需要 --account=<uuid>');
  process.exit(1);
}
const sections = new Set((arg('sections') ?? 'to4,to2').split(','));
const BURST = Number(arg('burst') ?? 90);

const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (account?.exchange !== 'okx' || account.simulated !== true) {
  console.error('该账户行不是 okx 模拟盘（拒绝在实盘上运行）');
  process.exit(1);
}
const c = getAdapter('okx').createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  { simulated: true },
);
type Envelope = {
  code: string;
  msg: string;
  data?: Array<Record<string, string>>;
};
const raw = c as unknown as {
  get: <T>(p: string, q?: Record<string, string>) => Promise<T>;
  postRaw: <_T>(
    p: string,
    b: unknown,
  ) => Promise<{ status: number; body: Envelope | null }>;
};
const get = raw.get.bind(raw);
const postRaw = raw.postRaw.bind(raw);
const errName = (e: unknown) =>
  e instanceof Error
    ? `${e.constructor.name}: ${e.message.slice(0, 90)}`
    : String(e);

console.log('=== OKX 模拟盘第二轮探针 ===\n');
const [cfg] = await get<Array<{ acctLv: string; posMode: string }>>(
  '/api/v5/account/config',
);
console.log(`账户：acctLv=${cfg.acctLv} posMode=${cfg.posMode}`);

// ---------------- T-O4 / M-O3: the shape of 50061 ----------------
if (sections.has('to4')) {
  const INST = 'BTC-USDT-SWAP';
  const REF = {
    exchange: 'okx',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  } as const;
  const rawShots = Array.from({ length: BURST }, async () => {
    try {
      const { status, body } = await postRaw('/api/v5/trade/cancel-order', {
        instId: INST,
        ordId: '1',
      });
      return {
        kind: 'raw' as const,
        status,
        code: body?.code,
        msg: body?.msg,
        sCode: body?.data?.[0]?.sCode,
        sMsg: body?.data?.[0]?.sMsg,
      };
    } catch (e) {
      return {
        kind: 'raw' as const,
        status: -1,
        code: errName(e),
        msg: '',
        sCode: '',
        sMsg: '',
      };
    }
  });
  const adapterShots = Array.from({ length: 12 }, async (_, i) => {
    await new Promise((r) => setTimeout(r, 150 + i * 60));
    try {
      await c.cancelOrder(REF, { orderId: '1' });
      return { kind: 'adapter' as const, result: 'ok(?)' };
    } catch (e) {
      return {
        kind: 'adapter' as const,
        result:
          e instanceof RateLimitError
            ? `RateLimitError ✅ (${e.message.slice(0, 60)})`
            : errName(e),
      };
    }
  });
  const all = await Promise.all([...rawShots, ...adapterShots]);
  const dist: Record<string, number> = {};
  for (const r of all) {
    if (r.kind !== 'raw') continue;
    const k = `http=${r.status} code=${r.code} sCode=${r.sCode ?? '-'}`;
    dist[k] = (dist[k] ?? 0) + 1;
  }
  console.log(`[T-O4]  2 秒内并发 ${BURST} 发 cancel-order(不存在的 ordId)：`);
  for (const [k, v] of Object.entries(dist)) {
    const sample = all.find(
      (r) =>
        r.kind === 'raw' &&
        `http=${r.status} code=${r.code} sCode=${r.sCode ?? '-'}` === k,
    ) as { msg?: string; sMsg?: string } | undefined;
    console.log(
      `        ${v.toString().padStart(3)} × ${k}  msg="${sample?.msg}" sMsg="${sample?.sMsg ?? ''}"`,
    );
  }
  const limited = all.filter(
    (r) =>
      r.kind === 'raw' &&
      (r.code === '50061' ||
        r.code === '50011' ||
        r.sCode === '50061' ||
        r.sCode === '50011' ||
        r.status === 429),
  );
  if (!limited.length)
    console.log('[T-O4]  这一波没打出限速码（加大 --burst）');
  else {
    const envelopeLevel = limited.filter(
      (r) => r.kind === 'raw' && (r.code === '50061' || r.code === '50011'),
    ).length;
    const rowLevel = limited.filter(
      (r) => r.kind === 'raw' && (r.sCode === '50061' || r.sCode === '50011'),
    ).length;
    const http429 = limited.filter(
      (r) => r.kind === 'raw' && r.status === 429,
    ).length;
    console.log(
      `[T-O4]  限速形态：信封级 code ${envelopeLevel} 发 / 行级 sCode ${rowLevel} 发 / HTTP 429 ${http429} 发`,
    );
  }
  const ad: Record<string, number> = {};
  for (const r of all)
    if (r.kind === 'adapter') ad[r.result] = (ad[r.result] ?? 0) + 1;
  console.log(
    `[M-O3]  同窗口 adapter.cancelOrder 12 发的归一化结果：${JSON.stringify(ad)}`,
  );
}

// ---------------- T-O2: subType=174 funding fee received ----------------
if (sections.has('to2')) {
  const rates = await get<
    Array<{
      instId: string;
      fundingRate: string;
      fundingTime: string;
      nextFundingRate: string;
    }>
  >('/api/v5/public/funding-rate', { instId: 'ANY' }).catch(() => []);
  const cands = rates
    .filter((r) => /^(BTC|ETH|SOL|DOGE|XRP)-USDT-SWAP$/.test(r.instId))
    .map((r) => ({
      instId: r.instId,
      rate: Number(r.fundingRate),
      next: new Date(Number(r.fundingTime)).toISOString(),
    }))
    .sort((a, b) => a.rate - b.rate);
  console.log(
    `[T-O2]  当前费率（负 = 多头收钱）：${cands.map((x) => `${x.instId} ${x.rate.toExponential(2)} @${x.next.slice(11, 16)}Z`).join(' | ')}`,
  );
  const pos = await get<
    Array<{ instId: string; posSide: string; pos: string; mgnMode: string }>
  >('/api/v5/account/positions', { instType: 'SWAP' });
  console.log(
    `[T-O2]  当前永续仓位：${pos.map((p) => `${p.instId} ${p.posSide} ${p.pos}张 ${p.mgnMode}`).join(' | ') || '(无)'}`,
  );
  const target = cands[0];
  if (flag('open-long') && target && target.rate < 0) {
    const base = target.instId.split('-')[0] as string;
    const ctVal: Record<string, string> = {
      BTC: '0.01',
      ETH: '0.1',
      SOL: '1',
      DOGE: '1000',
      XRP: '100',
    };
    try {
      const o = await c.placeOrder({
        ref: {
          exchange: 'okx',
          marketType: 'perp',
          symbol: `${base}-USDT-PERP`,
        },
        side: 'buy',
        type: 'market',
        quantity: ctVal[base] ?? '0.01',
        positionSide: 'long',
        marginMode: 'cross',
        clientOrderId: `probeto2${Date.now()}`,
      });
      console.log(
        `[T-O2]  在 ${target.instId}（费率 ${target.rate}）开 1 张多：${o.orderId} ${o.status}；下次结算 ${target.next}，之后跑 --check-174`,
      );
    } catch (e) {
      console.log(`[T-O2]  开仓失败 ${errName(e)}`);
    }
  }
  if (flag('check-174')) {
    const bills = await get<Array<Record<string, string>>>(
      '/api/v5/account/bills',
      { type: '8', limit: '100' },
    );
    const rows = bills.filter(
      (b) => b.subType === '174' || b.subType === '173',
    );
    const r174 = rows.filter((b) => b.subType === '174');
    console.log(
      `[T-O2]  bills type=8 近 100 行：173 ${rows.length - r174.length} 行 / 174 ${r174.length} 行`,
    );
    for (const b of r174.slice(0, 5)) {
      console.log(
        `        174 ${b.instId} pnl=${JSON.stringify(b.pnl)} balChg=${JSON.stringify(b.balChg)} bal=${b.bal} ts=${new Date(Number(b.ts)).toISOString()} ${b.pnl && Number(b.pnl) !== 0 ? '✅ pnl 有值' : '❌ pnl 为空/0'}`,
      );
    }
    if (!r174.length)
      console.log('        还没有 174 行（结算未到或仓位方向不对）');
  }
  if (flag('close-long')) {
    for (const p of await get<
      Array<{ instId: string; posSide: string; pos: string }>
    >('/api/v5/account/positions', { instType: 'SWAP' })) {
      if (
        !/^(BTC|ETH|DOGE|XRP)-USDT-SWAP$/.test(p.instId) ||
        p.posSide !== 'long' ||
        Number(p.pos) <= 0
      )
        continue;
      const base = p.instId.split('-')[0] as string;
      const ctVal: Record<string, string> = {
        BTC: '0.01',
        ETH: '0.1',
        DOGE: '1000',
        XRP: '100',
      };
      try {
        const o = await c.placeOrder({
          ref: {
            exchange: 'okx',
            marketType: 'perp',
            symbol: `${base}-USDT-PERP`,
          },
          side: 'sell',
          type: 'market',
          quantity: String(Number(ctVal[base] ?? '0.01') * Number(p.pos)),
          positionSide: 'long',
          marginMode: 'cross',
          reduceOnly: true,
          clientOrderId: `probeto2c${Date.now()}`,
        });
        console.log(
          `[T-O2]  平 ${p.instId} 多 ${p.pos} 张：${o.orderId} ${o.status}`,
        );
      } catch (e) {
        console.log(`[T-O2]  平仓失败 ${p.instId}：${errName(e)}`);
      }
    }
  }
}

await c.close?.().catch(() => {});
process.exit(0);
