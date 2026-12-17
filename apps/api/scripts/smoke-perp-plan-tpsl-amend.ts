/**
 * Smoke test: amend the TP/SL **attached to a resting plan order**
 * (`amendPerpPlanOrderTpsl`), run on real demo trading.
 *
 * Differs from both paths covered by smoke-perp-tpsl-amend: those amend "the
 * plan order's own trigger price" and "the protection order already resting
 * on the position"; this one amends **the two legs that only get placed after
 * the plan order triggers and fills** (OKX `amend-algos`'s `attachAlgoOrds`).
 *
 * Covers both amending an existing leg and **adding** a missing one.
 * Why it must be run for real: the costliest failure on this path is
 * "amended only the TP, and the SL is gone". The exchange-side behavior is
 * confirmed by scripts/probe-okx-amend-algos-attach.ts (sending one leg keeps
 * the other); this accepts **our half** — leg existence validation,
 * directional alignment, sending the unnamed leg back unchanged, and the
 * local snapshot following along.
 *
 * Safety boundaries (same as smoke-perp-tpsl-amend):
 * - Runs only on accounts with `simulated=true`, asserted before running; the
 *   account row must be explicitly named with `--account=<uuid>` (see memory
 *   "smoke tests must name the account row");
 * - Only ever places limit plan orders with **trigger price = 60% of the
 *   current price**, which neither trigger nor fill; no position opened;
 * - Cleaned up in finally as a fallback; prints no key material.
 *
 * Only meaningful for OKX: on Bitget v3 UTA, TP/SL presets on plan orders are
 * **accepted then dropped** (measured 2026-09-13, see
 * scripts/probe-bitget-strategy-attach{,2}.ts and that exchange's capability
 * comment), hence `conditional.attachedTpSl=false`, and on that side this
 * path is always 422 `plan_tpsl_amend_not_supported`.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/smoke-perp-plan-tpsl-amend.ts \
 *     --account=<uuid> --template=<uuid>
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { and, eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { syncPerpActivity } from '../src/lib/perp-activity';
import { perpInstrumentMeta } from '../src/lib/perp-order';
import {
  amendPerpPlanOrderTpsl,
  cancelPerpPlanOrder,
  placePerpPlanOrder,
} from '../src/lib/perp-plan';

/**
 * BTC by default, but **changeable** (`--symbol=ETH-USDT-PERP`).
 *
 * This script's premise is "no existing position on the contract", and the
 * shared demo account has long carried a BTC position left by someone else
 * — hardcoding BTC means "this one can never run on this account", and that
 * position isn't for this script to touch (memory
 * `scoped-sweeps-not-blanket`). Switching contracts makes it runnable.
 */
const SYMBOL =
  process.argv
    .find((a) => a.startsWith('--symbol='))
    ?.slice('--symbol='.length) ?? 'BTC-USDT-PERP';
const EXCHANGE = 'okx' as const;

const arg = (name: string) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const ACCOUNT_ID = arg('account');
const TEMPLATE_ID = arg('template');
if (!ACCOUNT_ID || !TEMPLATE_ID) {
  console.error(
    '需要 --account=<uuid>（凭据取自 exchange_accounts）与 --template=<uuid>（一个 tp+sl 各一档的永续模板）',
  );
  process.exit(1);
}

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    pass++;
    console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, ACCOUNT_ID),
});
if (account?.exchange !== EXCHANGE || account.simulated !== true) {
  console.error('该账户行不是 okx 模拟盘（拒绝在实盘上运行）');
  process.exit(1);
}
const userId = account.userId;
console.log(`=== okx 模拟盘 account=${account.id} ===\n`);

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker({
  exchange: EXCHANGE,
  marketType: 'perp',
  symbol: SYMBOL,
});
const mark = Number(ticker.markPrice ?? ticker.last);
const priceDp = String(meta.tickSize).split('.')[1]?.length ?? 0;
const lot = meta.lotSize || meta.minTradeSize;
const lotDp = String(lot).split('.')[1]?.length ?? 0;
const px = (v: number) =>
  (Math.round(v / meta.tickSize) * meta.tickSize).toFixed(priceDp);
const qtyFor = (notionalUsd: number, price: number) => {
  const steps = Math.max(1, Math.ceil(notionalUsd / price / lot));
  return (Math.max(meta.minTradeSize, steps * lot) + Number.EPSILON).toFixed(
    lotDp,
  );
};

const client = getAdapter(EXCHANGE).createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  { simulated: true },
);
/**
 * This plan order's attached legs on the exchange right now (acceptance only
 * trusts the exchange read-back)
 */
async function readAttached(planOrderId: string) {
  const rows = await client.getOpenConditionalOrders('perp');
  return rows.find((r) => r.conditionalOrderId === planOrderId)?.attached;
}

let planOrderId: string | undefined;
try {
  console.log(
    '【1】挂一张带附带止盈止损的计划委托（触发价 = 现价 60%，限价执行，不会触发）',
  );
  const t0 = px(mark * 0.6);
  const p0 = px(mark * 0.58);
  const placed = await placePerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    quantity: qtyFor(20, Number(p0)),
    triggerPrice: t0,
    triggerSource: 'mark',
    execution: 'limit',
    price: p0,
    marginMode: 'cross',
    templateId: TEMPLATE_ID,
  });
  if (!placed.ok) {
    console.log(`  ❌ 挂单被拒：${JSON.stringify(placed)}`);
    process.exit(1);
  }
  planOrderId = placed.result.planOrderId;
  const attached0 = await readAttached(planOrderId);
  console.log(
    `  planOrderId=${planOrderId} 附带：tp=${attached0?.takeProfit?.triggerPrice} sl=${attached0?.stopLoss?.triggerPrice}`,
  );
  check(
    '交易所侧读得到两条附带腿（没有腿，后面全是空转）',
    Boolean(attached0?.takeProfit && attached0?.stopLoss),
  );
  if (!attached0?.takeProfit || !attached0?.stopLoss) {
    throw new Error('附带腿缺失，中止');
  }
  const tp0 = Number(attached0.takeProfit.triggerPrice);
  const sl0 = Number(attached0.stopLoss.triggerPrice);

  console.log('\n【2】同步一轮（面板行与快照回写都从这里来）');
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account.id,
  });
  const snap = await db.query.perpPlanOrders.findFirst({
    where: and(
      eq(schema.perpPlanOrders.exchangeAccountId, account.id),
      eq(schema.perpPlanOrders.planOrderId, planOrderId),
    ),
  });
  check(
    '快照行带上了附带腿的触发价（面板那一列的数据源）',
    Boolean(snap?.data.tpTriggerPrice && snap?.data.slTriggerPrice),
    `tp=${snap?.data.tpTriggerPrice} sl=${snap?.data.slTriggerPrice}`,
  );

  console.log('\n【3】只改止盈 —— 止损必须原样还在（这条链路最贵的失败）');
  const tp1 = px(tp0 * 1.02);
  const r1 = await amendPerpPlanOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    takeProfitTriggerPrice: tp1,
  });
  check('改单受理', r1.ok, JSON.stringify(r1));
  const a1 = await readAttached(planOrderId);
  check(
    '交易所侧止盈已变',
    Math.abs(Number(a1?.takeProfit?.triggerPrice) - Number(tp1)) <
      meta.tickSize,
    `期望 ${tp1} 实得 ${a1?.takeProfit?.triggerPrice}`,
  );
  check(
    '交易所侧止损原样保留',
    Number(a1?.stopLoss?.triggerPrice) === sl0,
    `期望 ${sl0} 实得 ${a1?.stopLoss?.triggerPrice}`,
  );
  check(
    '触发源没被顺手改掉（表单不提供入口就不能动它）',
    a1?.takeProfit?.source === attached0.takeProfit.source &&
      a1?.stopLoss?.source === attached0.stopLoss.source,
    `${a1?.takeProfit?.source} / ${a1?.stopLoss?.source}`,
  );
  const snap3 = await db.query.perpPlanOrders.findFirst({
    where: and(
      eq(schema.perpPlanOrders.exchangeAccountId, account.id),
      eq(schema.perpPlanOrders.planOrderId, planOrderId),
    ),
  });
  check(
    '本地快照跟着走了一步（不必等下一轮同步）',
    Math.abs(Number(snap3?.data.tpTriggerPrice) - Number(tp1)) < meta.tickSize,
    `快照 tp=${snap3?.data.tpTriggerPrice}`,
  );
  check(
    '快照里的方向/倍数/模式没被实时读冲空',
    snap3?.data.side === 'buy' && snap3?.data.marginMode === 'cross',
    `side=${snap3?.data.side} mode=${snap3?.data.marginMode}`,
  );

  console.log('\n【4】只改止损 —— 止盈保留 (3) 的新值');
  const sl1 = px(sl0 * 0.98);
  const r2 = await amendPerpPlanOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    stopLossTriggerPrice: sl1,
  });
  check('改单受理', r2.ok, JSON.stringify(r2));
  const a2 = await readAttached(planOrderId);
  check(
    '交易所侧止损已变',
    Math.abs(Number(a2?.stopLoss?.triggerPrice) - Number(sl1)) < meta.tickSize,
    `期望 ${sl1} 实得 ${a2?.stopLoss?.triggerPrice}`,
  );
  check(
    '交易所侧止盈仍是上一步的新值',
    Math.abs(Number(a2?.takeProfit?.triggerPrice) - Number(tp1)) <
      meta.tickSize,
    `期望 ${tp1} 实得 ${a2?.takeProfit?.triggerPrice}`,
  );

  console.log('\n【5】原值重发 —— 本地判 no_changes，不打一发必然被拒的报文');
  const r3 = await amendPerpPlanOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    takeProfitTriggerPrice: String(a2?.takeProfit?.triggerPrice),
  });
  check(
    '回 no_changes',
    !r3.ok && r3.error === 'no_changes',
    JSON.stringify(r3),
  );

  console.log('\n【6】方向校验：把止损设到触发后成交价的上方（买入单）即拒');
  const r4 = await amendPerpPlanOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    stopLossTriggerPrice: px(mark * 0.9),
  });
  check(
    '回 sl_trigger_side_invalid',
    !r4.ok && r4.error === 'sl_trigger_side_invalid',
    JSON.stringify(r4),
  );

  console.log('\n【7】不存在的单 —— 先读交易所、读不到就不改');
  const r5 = await amendPerpPlanOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId: '999999999999999999',
    takeProfitTriggerPrice: px(mark * 1.5),
  });
  check(
    '不存在的单回 order_gone',
    !r5.ok && r5.error === 'order_gone',
    JSON.stringify(r5),
  );

  console.log('\n【8】给一张只带一条腿的计划委托**新增**另一条');
  // Place another order carrying only an SL (templates can't place a single
  // leg, so go straight through the adapter to send attached)
  const t8 = px(mark * 0.6);
  const p8 = px(mark * 0.58);
  const soloSl = px(mark * 0.5);
  const solo = await client.placeConditionalOrder({
    ref: { exchange: EXCHANGE, marketType: 'perp', symbol: SYMBOL },
    side: 'buy',
    quantity: qtyFor(20, Number(p8)),
    trigger: { source: 'mark', price: t8, direction: 'fallsTo' },
    execution: { type: 'limit', price: p8 },
    marginMode: 'cross',
    attached: {
      stopLoss: { triggerPrice: soloSl, source: 'mark', execution: 'market' },
    },
    clientOrderId: `hksmoke${Date.now().toString(36)}`,
  });
  const soloId = solo.conditionalOrderId;
  try {
    const a8before = await readAttached(soloId);
    check(
      '这张单只有止损、没有止盈',
      Boolean(a8before?.stopLoss) && !a8before?.takeProfit,
      `tp=${a8before?.takeProfit?.triggerPrice ?? '(无)'} sl=${a8before?.stopLoss?.triggerPrice}`,
    );
    const newTp = px(mark * 0.66);
    const r6 = await amendPerpPlanOrderTpsl(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      planOrderId: soloId,
      takeProfitTriggerPrice: newTp,
    });
    check('新增止盈受理', r6.ok, JSON.stringify(r6));
    const a8 = await readAttached(soloId);
    check(
      '交易所侧长出了止盈腿',
      Math.abs(Number(a8?.takeProfit?.triggerPrice) - Number(newTp)) <
        meta.tickSize,
      `期望 ${newTp} 实得 ${a8?.takeProfit?.triggerPrice ?? '(空)'}`,
    );
    check(
      '原有的止损原样保留',
      Number(a8?.stopLoss?.triggerPrice) === Number(soloSl),
      `期望 ${soloSl} 实得 ${a8?.stopLoss?.triggerPrice}`,
    );
    check(
      '新增腿的触发源跟随这张单（mark），执行方式是市价',
      a8?.takeProfit?.source === 'mark' &&
        a8?.takeProfit?.execution === 'market',
      `${a8?.takeProfit?.source} / ${a8?.takeProfit?.execution}`,
    );
  } finally {
    await cancelPerpPlanOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      planOrderId: soloId,
    });
  }
} finally {
  if (planOrderId) {
    console.log('\n【收尾】撤掉这张计划委托');
    const c = await cancelPerpPlanOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      planOrderId,
    });
    console.log(`  cancel: ${JSON.stringify(c)}`);
  }
  await client.close().catch(() => {});
}

console.log(`\n=== ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed ? 1 : 0);
