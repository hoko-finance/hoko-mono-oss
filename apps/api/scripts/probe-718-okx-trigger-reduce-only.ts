/**
 * Probe: Issue #718 — under OKX **net mode (net_mode)**, which `order-algo`
 * ordTypes accept `reduceOnly`.
 *
 * Symptom: on a net-mode account, attaching native TP/SL
 * (`ordType: 'trigger'` + `reduceOnly: true`) is rejected batch after batch
 * with `51205 Reduce Only is not available`. In the docs `reduceOnly` only
 * appears in the TP/SL (conditional/oco), chase, and trailing TP/SL sections;
 * **the plan order (trigger) section doesn't have it**. Each variant is
 * measured here rather than inferred from the docs:
 *
 * - V1 trigger + reduceOnly=true (current behavior)
 * - V2 trigger without reduceOnly (see what reduceOnly reads back as in the
 *   list after acceptance)
 * - V3 conditional (one-sided TP/SL, tpTriggerPx) + reduceOnly=true
 * - V4 conditional + reduceOnly=true, SL side (slTriggerPx)
 *
 * Trigger prices are all ±30% from last and canceled right after acceptance;
 * nothing triggers.
 *
 * ## Safety boundary
 * - Runs only on the OKX row with `simulated=true` named by `--account`; the
 *   account must be net_mode;
 * - Start gate: no position on the instrument — the scenario itself
 *   market-opens a 0.01 ETH long (cross) and closes it reduceOnly at market
 *   during cleanup;
 * - Never prints key material.
 *
 * Usage: cd apps/api && bun --env-file=../../.env scripts/probe-718-okx-trigger-reduce-only.ts \
 *         --account=<okx row id>
 */
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { decryptCredentials } from '../src/lib/crypto';
import { requireScriptAccounts } from './lib/script-accounts';

const INST = 'ETH-USDT-SWAP';

const [row] = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env scripts/probe-718-okx-trigger-reduce-only.ts --account=<okx 行 id>',
  exchanges: ['okx'],
});
if (!row) process.exit(1);
const credentials = decryptCredentials<ExchangeCredentials>(row);
if (!credentials.simulated) {
  console.error('只在模拟盘上跑');
  process.exit(1);
}
// The probe uses the private signed read/write (get / postRaw) directly
const c = getAdapter('okx').createPrivateClient(credentials) as any;

const [cfg] = await c.get('/api/v5/account/config');
console.log(`[config] acctLv=${cfg.acctLv} posMode=${cfg.posMode}`);
if (cfg.posMode !== 'net_mode') {
  console.error('账户不是 net_mode，这个探针没有意义');
  process.exit(1);
}
const pos0 = await c.get('/api/v5/account/positions', { instId: INST });
if (pos0.some((p: { pos: string }) => Number(p.pos) !== 0)) {
  console.error(`${INST} 上已有仓位，拒绝运行（收尾会平掉该合约整仓）`);
  process.exit(1);
}
const [tk] = await c.get('/api/v5/market/ticker', { instId: INST });
const last = Number(tk.last);
const up = (last * 1.3).toFixed(2);
const down = (last * 0.7).toFixed(2);
console.log(`[ticker] last=${last} up=${up} down=${down}`);

const post = async (path: string, body: unknown) => {
  const r = await c.postRaw(path, body);
  const row0 = r.body?.data?.[0];
  return {
    code: r.body?.code,
    msg: r.body?.msg,
    sCode: row0?.sCode,
    sMsg: row0?.sMsg,
    algoId: row0?.algoId,
    ordId: row0?.ordId,
  };
};

// Open 0.01 ETH (OKX ETH-USDT-SWAP ctVal=0.1 → 0.1 contracts)
const open = await post('/api/v5/trade/order', {
  instId: INST,
  tdMode: 'cross',
  side: 'buy',
  ordType: 'market',
  sz: '0.1',
});
console.log('[open]', JSON.stringify(open));
if (open.sCode !== '0') process.exit(1);
await Bun.sleep(1500);

const variants: [string, Record<string, unknown>][] = [
  [
    'V1 trigger + reduceOnly',
    { ordType: 'trigger', triggerPx: up, orderPx: '-1', reduceOnly: true },
  ],
  [
    'V2 trigger 无 reduceOnly',
    { ordType: 'trigger', triggerPx: up, orderPx: '-1' },
  ],
  [
    'V3 conditional tp + reduceOnly',
    {
      ordType: 'conditional',
      tpTriggerPx: up,
      tpOrdPx: '-1',
      reduceOnly: true,
    },
  ],
  [
    'V4 conditional sl + reduceOnly',
    {
      ordType: 'conditional',
      slTriggerPx: down,
      slOrdPx: '-1',
      reduceOnly: true,
    },
  ],
];
try {
  for (const [label, extra] of variants) {
    const r = await post('/api/v5/trade/order-algo', {
      instId: INST,
      tdMode: 'cross',
      side: 'sell',
      sz: '0.1',
      ...extra,
    });
    console.log(`[${label}]`, JSON.stringify(r));
    if (r.algoId) {
      // Cancel first, then inspect: right after acceptance the details
      // endpoint returns 51603 for a short while (measured), and a failed
      // read must not block the cancel — the first version left behind a
      // non-reduce-only sell trigger order exactly because of this
      try {
        const pend = await c.get('/api/v5/trade/orders-algo-pending', {
          ordType: extra.ordType,
          instId: INST,
        });
        const d = pend.find((o: { algoId: string }) => o.algoId === r.algoId);
        console.log(
          `   ↳ 回报 ordType=${d?.ordType} reduceOnly=${JSON.stringify(d?.reduceOnly)} posSide=${d?.posSide} state=${d?.state}`,
        );
      } catch (e) {
        console.log('   ↳ 读回报失败', e instanceof Error ? e.message : e);
      } finally {
        const x = await post('/api/v5/trade/cancel-algos', [
          { algoId: r.algoId, instId: INST },
        ]);
        console.log('   ↳ 撤', JSON.stringify(x));
      }
    }
  }
} finally {
  const close = await post('/api/v5/trade/order', {
    instId: INST,
    tdMode: 'cross',
    side: 'sell',
    ordType: 'market',
    sz: '0.1',
    reduceOnly: true,
  });
  console.log('[close]', JSON.stringify(close));
  await c.close?.().catch(() => {});
}
process.exit(0);
