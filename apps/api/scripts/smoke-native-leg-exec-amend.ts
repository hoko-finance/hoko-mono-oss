/**
 * Smoke test: **execution-mode amend on the two native carriers** (market ↔
 * limit + the order price when limit), run on real demo trading.
 *
 * ## What gap it fills
 * #174 unlocked the execution mode of platform-monitored legs (see
 * smoke-platform-leg-exec-amend.ts). The other two carriers in the same dialog
 * were still locked then, so users opening different legs would find "this
 * one can be changed, that one can't". This run verifies those two:
 * - **Exchange legs** (`amendPerpPositionTpsl` → OKX `amend-algos`'s
 *   `newTpOrdPx`/`newSlOrdPx`, Bitget `modify-strategy-order`'s
 *   `tpOrderType`/`slOrderType` + `tpLimitPrice`/`slLimitPrice`);
 * - **Plan order legs** (`amendPerpPlanOrder` → OKX `newOrdPx`, Bitget
 *   `triggerOrderType` + `triggerOrderPrice`).
 *
 * ## Why it must be run for real
 * The parameter names were all read from the docs, and the two exchanges
 * encode things completely differently: OKX **encodes the execution mode in
 * the order price** (`-1` = market), while `0` on the same field means
 * **delete the leg** — one digit wrong turns "change execution mode" into
 * "protection gone". Bitget's docs note the order price field is "only
 * modifiable when limit"; what happens if it's still present when switching
 * back to market, only measurement can tell.
 *
 * Assertions one by one (every step read back from the **exchange**, not the
 * local snapshot):
 * - Plan order limit → market: `execution` changes, **trigger price and qty
 *   don't budge**, the order price no longer applies;
 * - Plan order market → limit: `execution` and the order price land
 *   together;
 * - Sending the same target again → **422 no_changes**;
 * - Switching to limit without an order price → **422
 *   plan_limit_price_required** (stopped locally, not sending a payload
 *   that's bound to be rejected);
 * - Exchange leg market → limit: that leg's `execution`/`orderPrice` change,
 *   while **the other leg is untouched** — Bitget's modify-strategy-order
 *   "rewrites by the fields sent", and whether sending one leg fewer clears
 *   it is answered by this one (#174 recurrence criterion no. 4);
 * - Exchange leg limit → market: the order price is dropped entirely;
 * - Exchange leg trigger price + execution mode amended together: both land;
 * - Switching to limit without an order price → **422
 *   tp_order_price_required**.
 *
 * ## Safety boundaries (same as smoke-platform-leg-exec-amend)
 * - Runs only on accounts with `simulated=true`, asserted before running;
 *   exits if not met;
 * - **The contract must have no position at startup**: cleanup closes the
 *   contract's whole position, and this gate guarantees it only closes the
 *   part the script itself opened (memory `scoped-sweeps-not-blanket`);
 * - Phase 2's plan orders rest at 60% of the current price (can neither
 *   trigger nor fill);
 * - Phase 3 requires an explicit `--fill`, uses the minimum orderable qty,
 *   and the template tiers at ±10% won't trigger;
 * - Cleanup: every plan order placed this run is cancelled + the position is
 *   closed, with a fallback in finally;
 * - Prints no key material.
 *
 * Usage (`--account` required, memory `smoke-account-must-be-named`):
 *   bun --env-file=../../.env run scripts/smoke-native-leg-exec-amend.ts \
 *     okx --account=<uuid> --fill
 *   bun --env-file=../../.env run scripts/smoke-native-leg-exec-amend.ts \
 *     bitget --account=<uuid> --symbol=ETH-USDT-PERP --fill
 *
 * `--keep` skips cleanup after the run (left for the browser pass); `--reap`
 * reclaims with the same scope.
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import type { AmendPerpPlanOrderRequest, PositionTpslLeg } from '@hoko/schemas';
import {
  amendPerpPlanOrderRequest,
  amendPerpPositionTpslRequest,
} from '@hoko/schemas';
import { and, eq, isNotNull } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { syncPerpActivity } from '../src/lib/perp-activity';
import {
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import {
  amendPerpPlanOrder,
  cancelPerpPlanOrder,
  placePerpPlanOrder,
} from '../src/lib/perp-plan';
import { amendPerpPositionTpsl } from '../src/lib/perp-position-tpsl';
import { perpRuleListColumns } from './lib/rule-list-template';

const { exchangeAccounts, tpslTemplates } = schema;

const EXCHANGE = (process.argv[2] ?? 'okx') as 'okx' | 'bitget';
const SYMBOL =
  process.argv.find((a) => a.startsWith('--symbol='))?.split('=')[1] ??
  'BTC-USDT-PERP';
const FILL = process.argv.includes('--fill');
const KEEP = process.argv.includes('--keep');
const REAP = process.argv.includes('--reap');
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
/**
 * Required, and a **hard exit** rather than a hint (memory
 * `smoke-account-must-be-named`): the same exchange may have several demo
 * trading account rows bound; without it `findFirst` picks whichever, and
 * phase 3 **really opens a position** — on someone else's account.
 */
if (!ACCOUNT_ID) {
  console.error(
    '必须用 --account=<exchange_accounts.id> 指认账户行（不指认会落到随便哪条模拟盘账户上，而阶段 3 会真开仓）',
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
  where: and(
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.status, 'active'),
    eq(exchangeAccounts.simulated, true),
    eq(exchangeAccounts.id, ACCOUNT_ID),
  ),
});
if (!account) {
  console.error(`没有绑定的 ${EXCHANGE} 模拟盘账户（id=${ACCOUNT_ID}）`);
  process.exit(1);
}
// Redundant assertion: where already restricts this, but this line is the
// last gate for "never run on live"
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(1);
}
const userId = account.userId;
console.log(
  `=== ${EXCHANGE} 模拟盘 ${SYMBOL} account=${account.id} fill=${FILL} ===\n`,
);

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker({
  exchange: EXCHANGE,
  marketType: 'perp',
  symbol: SYMBOL,
});
const mark = Number(ticker.markPrice ?? ticker.last);
if (!(mark > 0)) {
  console.error('取不到标记价');
  process.exit(1);
}
const priceDp = String(meta.tickSize).split('.')[1]?.length ?? 0;
const lot = meta.lotSize || meta.minTradeSize;
const lotDp = String(lot).split('.')[1]?.length ?? 0;
const px = (v: number) =>
  (Math.round(v / meta.tickSize) * meta.tickSize).toFixed(priceDp);
/**
 * Size by **notional**: both exchanges have a "minimum order value" gate,
 * which the minimum qty doesn't necessarily clear
 */
const qtyFor = (notionalUsd: number, price: number) => {
  const steps = Math.max(1, Math.ceil(notionalUsd / price / lot));
  return (Math.max(meta.minTradeSize, steps * lot) + Number.EPSILON).toFixed(
    lotDp,
  );
};
console.log(
  `tick=${meta.tickSize} lot=${lot} min=${meta.minTradeSize} 标记价=${mark}\n`,
);

const client = getAdapter(EXCHANGE).createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  { simulated: true },
);
/**
 * What this plan order looks like on the exchange right now (acceptance only
 * trusts the exchange read-back)
 */
async function readPlan(planOrderId: string) {
  const rows = await client.getOpenConditionalOrders('perp');
  return rows.find((r) => r.conditionalOrderId === planOrderId);
}
async function readLegs(orderId: string): Promise<PositionTpslLeg[]> {
  const groups = (await client.getPositionTpsl?.('perp')) ?? [];
  return groups.flatMap((g) => g.legs).filter((l) => l.orderId === orderId);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// =====================================================================
// Phase 1: input layer (doesn't touch the exchange, no side effects)
// =====================================================================
console.log('--- 阶段 1：入参层 ---');
{
  const base = { exchange: EXCHANGE, symbol: SYMBOL, planOrderId: 'p1' };
  check(
    '计划委托：只改执行方式收得下',
    amendPerpPlanOrderRequest.safeParse({ ...base, execution: 'market' })
      .success,
  );
  check(
    '计划委托：改成限价必须带委托价',
    !amendPerpPlanOrderRequest.safeParse({ ...base, execution: 'limit' })
      .success,
  );
  check(
    '计划委托：改成市价不许带委托价（草稿里的陈旧值不能静默采纳）',
    !amendPerpPlanOrderRequest.safeParse({
      ...base,
      execution: 'market',
      price: '100',
    }).success,
  );

  const tbase = { exchange: EXCHANGE, symbol: SYMBOL, orderId: 'o1' };
  check(
    '保护腿：只改执行方式收得下',
    amendPerpPositionTpslRequest.safeParse({
      ...tbase,
      takeProfitExecution: 'market',
    }).success,
  );
  check(
    '保护腿：改成限价必须带委托价',
    !amendPerpPositionTpslRequest.safeParse({
      ...tbase,
      stopLossExecution: 'limit',
    }).success,
  );
  check(
    '保护腿：改成市价不许带委托价',
    !amendPerpPositionTpslRequest.safeParse({
      ...tbase,
      takeProfitExecution: 'market',
      takeProfitOrderPrice: '100',
    }).success,
  );
  /**
   * The trigger price source is now unlocked (this used to pin "no entry
   * point", and pinned the wrong field name `takeProfitSource` — that name
   * was never in the schema, so this assertion was always green and
   * verified nothing). Both exchanges accept all three sources; see the
   * adapter's bitgetTriggerBy.
   */
  check(
    '保护腿：触发价格源收得下三源',
    (['last', 'mark', 'index'] as const).every(
      (v) =>
        amendPerpPositionTpslRequest.safeParse({
          ...tbase,
          takeProfitTriggerSource: v,
        }).success,
    ),
  );
  check(
    '保护腿：非法源被拒（字段确实在被校验，不是收下就丢）',
    !amendPerpPositionTpslRequest.safeParse({
      ...tbase,
      takeProfitTriggerSource: 'bogus',
    }).success,
  );
  check(
    '保护腿：只送源也算一次改动（不必连带改价）',
    amendPerpPositionTpslRequest.safeParse({
      ...tbase,
      stopLossTriggerSource: 'mark',
    }).success,
  );
}

let planOrderId: string | undefined;
let opened = false;
try {
  // ===================================================================
  // Phase 2: plan order execution-mode amend (no position opened)
  // ===================================================================
  console.log('\n--- 阶段 2：计划委托 限价 ↔ 市价 ---');
  const t0 = px(mark * 0.6);
  const p0 = px(mark * 0.55);
  const q0 = qtyFor(12, Number(p0));
  const placed = await placePerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    quantity: q0,
    triggerPrice: t0,
    triggerSource: 'mark',
    execution: 'limit',
    price: p0,
    marginMode: 'cross',
  });
  if (!('ok' in placed) || !placed.ok) {
    console.log(`  ❌ 挂单被拒：${JSON.stringify(placed)}`);
    process.exit(1);
  }
  planOrderId = placed.result.planOrderId;
  console.log(
    `  planOrderId=${planOrderId} trigger=${t0} px=${p0} qty=${q0}（限价执行）`,
  );
  // The amend backfills unchanged fields from the local snapshot
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account.id,
  });

  console.log('\n【2.1】限价 → 市价');
  const toMarket = await amendPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    execution: 'market',
  });
  check('受理', toMarket.ok, JSON.stringify(toMarket));
  await sleep(800);
  const afterMkt = await readPlan(planOrderId);
  console.log(`  回读：${JSON.stringify(afterMkt?.request)}`);
  check(
    '交易所侧已是市价执行',
    afterMkt?.request.execution.type === 'market',
    String(afterMkt?.request.execution.type),
  );
  check(
    '触发价一动不动（只改执行方式不该顺手改价）',
    Math.abs(Number(afterMkt?.request.trigger.price) - Number(t0)) <
      meta.tickSize,
    `${afterMkt?.request.trigger.price} vs ${t0}`,
  );
  check(
    '数量一动不动',
    Number(afterMkt?.request.quantity) === Number(q0),
    `${afterMkt?.request.quantity} vs ${q0}`,
  );

  console.log('\n【2.2】同一个目标再送一次 → 本地 no_changes');
  const again = await amendPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    execution: 'market',
  });
  check(
    '与现值相同不算改动（不打到交易所换一句原文报错）',
    !again.ok && again.error === 'no_changes',
    JSON.stringify(again),
  );

  console.log('\n【2.2b】换触发价格源（三源两所都支持）');
  const planBefore = await readPlan(planOrderId);
  // The adapter's ConditionalOrder keeps the source in the raw-param
  // read-back, not a top-level field
  const planSrcBefore = planBefore?.request.trigger.source;
  const srcTarget = planSrcBefore === 'mark' ? 'last' : 'mark';
  const srcOnly = await amendPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    triggerSource: srcTarget,
  });
  check('只换源（不带价、不带数量）受理', srcOnly.ok, JSON.stringify(srcOnly));
  await sleep(1200);
  const afterSrc = await readPlan(planOrderId);
  check(
    '源已换',
    afterSrc?.request.trigger.source === srcTarget,
    `${planSrcBefore} → ${afterSrc?.request.trigger.source}`,
  );
  check(
    '触发价一动不动（换源不连带改价）',
    afterSrc?.request.trigger.price === planBefore?.request.trigger.price,
    `${planBefore?.request.trigger.price} → ${afterSrc?.request.trigger.price}`,
  );
  const srcSame = await amendPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    triggerSource: srcTarget,
  });
  check(
    '同一个源再送一次 → no_changes',
    !srcSame.ok && srcSame.error === 'no_changes',
    JSON.stringify(srcSame),
  );
  // Index price: both exchanges accept it (Bitget's docs only list
  // market/mark; measured three sources, see bitgetTriggerBy)
  const toIndex = await amendPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    triggerSource: 'index',
  });
  check('换成指数价受理', toIndex.ok, JSON.stringify(toIndex));
  await sleep(1200);
  const idxRead = await readPlan(planOrderId);
  check(
    '指数价已落交易所并回读',
    idxRead?.request.trigger.source === 'index',
    String(idxRead?.request.trigger.source),
  );
  /**
   * Restore the source to what it was at placement: one of the later steps
   * pins "source kept as is when triggerPxType isn't sent", and that
   * assertion starts from here. A smoke test shouldn't leave state for later
   * steps.
   */
  if (planSrcBefore) {
    await amendPerpPlanOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      planOrderId,
      triggerSource: planSrcBefore,
    });
    await sleep(1200);
    check(
      '复原成挂单时的源（不给后续步骤留状态）',
      (await readPlan(planOrderId))?.request.trigger.source === planSrcBefore,
      String(planSrcBefore),
    );
  }

  console.log('\n【2.3】改成限价却不给委托价 → 本地拒');
  const noPx = await amendPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    // The schema's refine stops this at the route layer; here we hit the
    // implementation directly to test the second gate
    execution: 'limit',
  } as AmendPerpPlanOrderRequest);
  check(
    '改成限价没给价被拦下',
    !noPx.ok && noPx.error === 'plan_limit_price_required',
    JSON.stringify(noPx),
  );

  console.log('\n【2.4】市价 → 限价（带委托价）');
  const p1 = px(mark * 0.56);
  const toLimit = await amendPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    execution: 'limit',
    price: p1,
  });
  check('受理', toLimit.ok, JSON.stringify(toLimit));
  await sleep(800);
  const afterLmt = await readPlan(planOrderId);
  console.log(`  回读：${JSON.stringify(afterLmt?.request)}`);
  check(
    '交易所侧已是限价执行',
    afterLmt?.request.execution.type === 'limit',
    String(afterLmt?.request.execution.type),
  );
  check(
    '委托价已落地',
    Math.abs(Number(afterLmt?.request.execution.price) - Number(p1)) <
      meta.tickSize,
    `${afterLmt?.request.execution.price} vs ${p1}`,
  );
  check(
    '触发价仍然没动',
    Math.abs(Number(afterLmt?.request.trigger.price) - Number(t0)) <
      meta.tickSize,
    `${afterLmt?.request.trigger.price} vs ${t0}`,
  );
  check(
    '触发源仍是标记价（没送的字段原样保留）',
    afterLmt?.request.trigger.source === 'mark',
    String(afterLmt?.request.trigger.source),
  );

  if (!KEEP) {
    const canceled = await cancelPerpPlanOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      planOrderId,
    });
    check('计划委托撤掉', canceled.ok, JSON.stringify(canceled));
    planOrderId = undefined;
  }

  // ===================================================================
  // Phase 3: exchange protection leg execution-mode amend (really opens a
  // position)
  // ===================================================================
  if (!FILL) {
    console.log('\n--- 阶段 3 跳过（加 --fill 才跑，它会真开一笔最小仓）---');
  } else {
    console.log('\n--- 阶段 3：交易所保护腿 市价 ↔ 限价 ---');
    /**
     * Startup gate: cleanup closes the contract's whole position and must not
     * touch existing ones (memory `scoped-sweeps-not-blanket`).
     */
    const existing = (await client.getPositions('perp')).filter(
      (p) => p.ref.symbol === SYMBOL && Math.abs(Number(p.quantity)) > 0,
    );
    if (existing.length) {
      console.error(
        `启动闸：${SYMBOL} 已有持仓（${existing.map((p) => `${p.side} ${p.quantity}`).join(' / ')}），拒跑`,
      );
      process.exit(1);
    }

    const template = await ensureTemplate(userId);
    const openQty = qtyFor(12, mark);
    const open = await placePerpOrder(userId, {
      idempotencyKey: `smoke-exec-open-${Date.now()}`,
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side: 'buy',
      type: 'market',
      quantity: openQty,
      marginMode: 'cross',
      templateId: template.id,
    });
    if ('error' in open) {
      console.log(`  ❌ 开仓被拒：${JSON.stringify(open)}`);
      throw new Error('开仓失败');
    }
    opened = true;
    console.log(`  已开仓 ${openQty}`);

    let groups = (await client.getPositionTpsl?.('perp')) ?? [];
    if (!groups.length) {
      await sleep(1500);
      groups = (await client.getPositionTpsl?.('perp')) ?? [];
    }
    const group = groups.find((g) => g.symbol === SYMBOL);
    const tp0 = group?.legs.find((l) => l.leg === 'takeProfit');
    const sl0 = group?.legs.find((l) => l.leg === 'stopLoss');
    console.log(`  在途保护腿：${JSON.stringify(group?.legs)}`);
    check(
      '读到两条保护腿',
      Boolean(tp0 && sl0),
      `${group?.legs.length ?? 0} 条`,
    );
    if (!tp0 || !sl0) throw new Error('没有两条腿可改，中止阶段 3');
    check(
      '模板挂出来的是市价执行（后面几步的起点）',
      tp0.execution === 'market' && sl0.execution === 'market',
      `tp=${tp0.execution} sl=${sl0.execution}`,
    );

    console.log('\n【3.1】止盈 市价 → 限价（委托价略低于触发价，平多是卖出）');
    const tpLimitPx = px(Number(tp0.triggerPrice) * 0.995);
    const r1 = await amendPerpPositionTpsl(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: tp0.orderId,
      takeProfitExecution: 'limit',
      takeProfitOrderPrice: tpLimitPx,
    });
    check('受理', r1.ok, JSON.stringify(r1));
    await sleep(1200);
    const legs1 = await readLegs(tp0.orderId);
    const tp1 = legs1.find((l) => l.leg === 'takeProfit');
    const sl1 = legs1.find((l) => l.leg === 'stopLoss');
    console.log(`  回读：${JSON.stringify(legs1)}`);
    check(
      '止盈已是限价执行',
      tp1?.execution === 'limit',
      String(tp1?.execution),
    );
    check(
      '止盈委托价已落地',
      Math.abs(Number(tp1?.orderPrice) - Number(tpLimitPx)) < meta.tickSize,
      `${tp1?.orderPrice} vs ${tpLimitPx}`,
    );
    check(
      '止盈触发价一动不动（只改执行方式不该顺手改价）',
      Math.abs(Number(tp1?.triggerPrice) - Number(tp0.triggerPrice)) <
        meta.tickSize,
      `${tp1?.triggerPrice} vs ${tp0.triggerPrice}`,
    );
    /**
     * The costliest check in this script: Bitget's modify "rewrites by the
     * fields sent" — what happens when one leg fewer is sent
     */
    check(
      '止损腿原封不动（价、执行方式都没变）—— 只改止盈之后止损还在',
      Number(sl1?.triggerPrice) === Number(sl0.triggerPrice) &&
        sl1?.execution === sl0.execution,
      `原 ${sl0.triggerPrice}/${sl0.execution}，现 ${sl1?.triggerPrice ?? '不见了'}/${sl1?.execution ?? '-'}`,
    );

    console.log('\n【3.2】同一个目标再送一次 → 本地 no_changes');
    const same = await amendPerpPositionTpsl(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: tp0.orderId,
      takeProfitExecution: 'limit',
      takeProfitOrderPrice: tpLimitPx,
    });
    check(
      '与现值相同不算改动',
      !same.ok && same.error === 'no_changes',
      JSON.stringify(same),
    );

    console.log('\n【3.3】改成限价却不给委托价 → 本地拒');
    const noPx2 = await amendPerpPositionTpsl(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: tp0.orderId,
      stopLossExecution: 'limit',
    });
    check(
      '改成限价没给价被拦下',
      !noPx2.ok && noPx2.error === 'sl_order_price_required',
      JSON.stringify(noPx2),
    );

    console.log('\n【3.4】止盈 触发价 + 执行方式一起改回市价');
    const tpNext = px(Number(tp0.triggerPrice) * 1.01);
    const r2 = await amendPerpPositionTpsl(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: tp0.orderId,
      takeProfitTriggerPrice: tpNext,
      takeProfitExecution: 'market',
    });
    check('受理', r2.ok, JSON.stringify(r2));
    await sleep(1200);
    const legs2 = await readLegs(tp0.orderId);
    const tp2 = legs2.find((l) => l.leg === 'takeProfit');
    const sl2 = legs2.find((l) => l.leg === 'stopLoss');
    console.log(`  回读：${JSON.stringify(legs2)}`);
    check(
      '止盈已回到市价执行',
      tp2?.execution === 'market',
      String(tp2?.execution),
    );
    check(
      '委托价被整体丢掉（切回市价时那个价不该还留着）',
      tp2?.orderPrice === undefined,
      String(tp2?.orderPrice),
    );
    check(
      '止盈触发价已改成新值',
      Math.abs(Number(tp2?.triggerPrice) - Number(tpNext)) < meta.tickSize,
      `${tp2?.triggerPrice} vs ${tpNext}`,
    );
    check(
      '止损腿仍然原封不动',
      Number(sl2?.triggerPrice) === Number(sl0.triggerPrice) &&
        sl2?.execution === sl0.execution,
      `${sl2?.triggerPrice ?? '不见了'}/${sl2?.execution ?? '-'}`,
    );

    console.log('\n【3.5】止损 市价 → 限价（平多是卖出，委托价略低于触发价）');
    const slLimitPx = px(Number(sl0.triggerPrice) * 0.995);
    const r3 = await amendPerpPositionTpsl(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: tp0.orderId,
      stopLossExecution: 'limit',
      stopLossOrderPrice: slLimitPx,
    });
    check('受理', r3.ok, JSON.stringify(r3));
    await sleep(1200);
    const legs3 = await readLegs(tp0.orderId);
    const tp3 = legs3.find((l) => l.leg === 'takeProfit');
    const sl3 = legs3.find((l) => l.leg === 'stopLoss');
    console.log(`  回读：${JSON.stringify(legs3)}`);
    check(
      '止损已是限价执行',
      sl3?.execution === 'limit',
      String(sl3?.execution),
    );
    check(
      '止损委托价已落地',
      Math.abs(Number(sl3?.orderPrice) - Number(slLimitPx)) < meta.tickSize,
      `${sl3?.orderPrice} vs ${slLimitPx}`,
    );
    check(
      '止盈腿这次原封不动（反过来再验一遍「只送一条腿」）',
      tp3?.execution === 'market' &&
        Math.abs(Number(tp3?.triggerPrice) - Number(tpNext)) < meta.tickSize,
      `${tp3?.triggerPrice}/${tp3?.execution}`,
    );

    /**
     * The shape of review #1: the SL is currently a **limit** leg, and this
     * step names only the TP. Before the fix `legExec` would also judge the
     * unnamed leg by "limit must have a price" — harmless when the order
     * price can be read back, but when it can't (`PositionTpslLeg.orderPrice`
     * is optional by design) the whole submit 422s on
     * `sl_order_price_required`. That reading can't be fabricated, so this
     * pins the shape "when only one leg is named, the other doesn't take
     * part in the check".
     */
    console.log('\n【3.5b】换止盈腿的触发价格源（不连带改价）');
    const legsB = await readLegs(tp0.orderId);
    const tpB = legsB.find((l) => l.leg === 'takeProfit');
    const slB = legsB.find((l) => l.leg === 'stopLoss');
    const tgt = tpB?.source === 'mark' ? 'last' : 'mark';
    const rSrc = await amendPerpPositionTpsl(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: tp0.orderId,
      takeProfitTriggerSource: tgt,
    });
    check('只换源受理', rSrc.ok, JSON.stringify(rSrc));
    await sleep(1200);
    const legsC = await readLegs(tp0.orderId);
    const tpC = legsC.find((l) => l.leg === 'takeProfit');
    const slC = legsC.find((l) => l.leg === 'stopLoss');
    check(
      '止盈腿的源已换',
      tpC?.source === tgt,
      `${tpB?.source} → ${tpC?.source}`,
    );
    check(
      '止盈触发价一动不动',
      tpC?.triggerPrice === tpB?.triggerPrice,
      `${tpB?.triggerPrice} → ${tpC?.triggerPrice}`,
    );
    // "Amending one leg mustn't break its sibling" — the costliest failure on
    // this path; the source-switch dimension must be verified too
    check(
      '止损腿的源与执行方式原封不动',
      slC?.source === slB?.source && slC?.execution === slB?.execution,
      `${slB?.source}/${slB?.execution} → ${slC?.source}/${slC?.execution}`,
    );
    const srcSame2 = await amendPerpPositionTpsl(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: tp0.orderId,
      takeProfitTriggerSource: tgt,
    });
    check(
      '同一个源再送一次 → no_changes',
      !srcSame2.ok && srcSame2.error === 'no_changes',
      JSON.stringify(srcSame2),
    );

    console.log(
      '\n【3.6】止损是限价时只改止盈触发价 → 不该被兄弟腿的委托价闸拦下',
    );
    const tpAgain = px(Number(tpNext) * 1.005);
    const r4 = await amendPerpPositionTpsl(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: tp0.orderId,
      takeProfitTriggerPrice: tpAgain,
    });
    check(
      '受理（没有被 sl_order_price_required 顶回来）',
      r4.ok,
      JSON.stringify(r4),
    );
    await sleep(1200);
    const legs4 = await readLegs(tp0.orderId);
    const tp4 = legs4.find((l) => l.leg === 'takeProfit');
    const sl4 = legs4.find((l) => l.leg === 'stopLoss');
    check(
      '止盈触发价已改',
      Math.abs(Number(tp4?.triggerPrice) - Number(tpAgain)) < meta.tickSize,
      `${tp4?.triggerPrice} vs ${tpAgain}`,
    );
    check(
      '限价的止损腿原封不动（价与委托价都在）',
      sl4?.execution === 'limit' &&
        Math.abs(Number(sl4?.orderPrice) - Number(slLimitPx)) < meta.tickSize,
      `${sl4?.execution}/${sl4?.orderPrice}`,
    );

    if (KEEP) {
      console.log(
        `\n  --keep：仓位与保护单留着（orderId=${tp0.orderId}）。` +
          `回收：bun --env-file=../../.env run scripts/smoke-native-leg-exec-amend.ts ${EXCHANGE} --account=${account.id} --symbol=${SYMBOL} --reap`,
      );
    }
  }
} finally {
  if (KEEP && !REAP) {
    console.log('\n【清理】--keep：跳过收尾');
  } else {
    console.log('\n【清理】');
    if (planOrderId) {
      const r = await cancelPerpPlanOrder(userId, {
        exchange: EXCHANGE,
        symbol: SYMBOL,
        planOrderId,
      }).catch((e) => ({ ok: false, error: String(e) }));
      console.log(`  撤计划委托 ${planOrderId}: ${JSON.stringify(r)}`);
    }
    // A standalone --reap run has no opened marker; reclaim by "the
    // contract's current position" (same scope as normal cleanup)
    const live = (await client.getPositions('perp')).filter(
      (p) => p.ref.symbol === SYMBOL && Math.abs(Number(p.quantity)) > 0,
    );
    if (opened || REAP) {
      for (const p of live) {
        const r = await closePerpPosition(userId, {
          exchange: EXCHANGE,
          symbol: SYMBOL,
          positionSide: p.side,
          execution: 'market',
        }).catch((e) => ({ ok: false, error: String(e) }));
        console.log(`  平回 ${p.side} ${p.quantity}: ${JSON.stringify(r)}`);
      }
      const left = (await client.getPositions('perp')).filter(
        (p) => p.ref.symbol === SYMBOL && Math.abs(Number(p.quantity)) > 0,
      );
      console.log(`  剩余仓位: ${JSON.stringify(left)}`);
    }
    await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account.id,
    }).catch(() => undefined);
  }
  await client.close().catch(() => {});
}

console.log(`\n=== ${EXCHANGE}: ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed === 0 ? 0 : 1);

/**
 * Smoke-test-only template: tiers at ±10%, which won't trigger during these
 * few minutes of smoke testing
 */
async function ensureTemplate(uid: string) {
  const name = 'smoke 原生腿执行方式改单';
  const found = await db.query.tpslTemplates.findFirst({
    where: and(
      eq(tpslTemplates.userId, uid),
      eq(tpslTemplates.scope, 'perp'),
      eq(tpslTemplates.name, name),
      // A row from before #1491 phase ④ (single legs) is refused at
      // placement: create a rule-list one beside it
      isNotNull(tpslTemplates.rules),
    ),
  });
  if (found) return found;
  const [created] = await db
    .insert(tpslTemplates)
    .values({
      userId: uid,
      name,
      scope: 'perp',
      mode: 'all',
      // The rule list (#1491 phase ④), the same strategy
      ...perpRuleListColumns({
        takeProfit: {
          triggerType: 'market_trigger',
          value: '10',
          execution: 'market',
        },
        stopLoss: {
          triggerType: 'market_trigger',
          value: '10',
          execution: 'market',
        },
      }),
    })
    .returning();
  if (!created) throw new Error('模板创建失败');
  return created;
}
