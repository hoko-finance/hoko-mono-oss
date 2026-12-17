/**
 * Smoke test: both perp **amend** paths, run on real demo trading.
 *
 * Covers "amend", not "place":
 * 1. `amendPerpPlanOrder` — amend a resting plan order's trigger price /
 *    post-trigger order price / qty (OKX `/trade/amend-algos`'s newTriggerPx
 *    group, Bitget `/trade/modify-strategy-order`'s triggerPrice group);
 * 2. `amendPerpPositionTpsl` — amend the trigger price of the protection
 *    order currently resting on the exchange (OKX's
 *    newTpTriggerPx/newSlTriggerPx, Bitget's takeProfit/stopLoss).
 *
 * **Why it must be run for real**: both endpoints' parameter names were read
 * from the docs, and this path's failure mode is especially costly — turning
 * "change a price" into "protection gone". Above all the assertion in item 2:
 * after amending only the TP, **the SL must still be there**. The Bitget
 * endpoint "rewrites by the fields sent"; whether sending one leg fewer
 * clears it has no measured sample to vouch for it; the adapter therefore
 * commits to "always send both legs", and this is its acceptance test.
 *
 * Safety boundaries (same as smoke-perp-tpsl-attach):
 * - Runs only on accounts with `simulated=true`, asserted before running;
 *   exits if not met;
 * - Phase 1 only places **limit trigger orders at 60% of the current price**,
 *   which neither trigger nor fill;
 * - Only phase 2 (`--fill`) really opens a position, with the **minimum
 *   orderable quantity**, closing the same quantity right after;
 * - Every step's orders are cancelled in finally as a fallback;
 * - Prints no key material.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/smoke-perp-tpsl-amend.ts --exchange=bitget
 *   bun --env-file=../../.env run scripts/smoke-perp-tpsl-amend.ts --exchange=okx --fill
 *   (optional: `--account=<uuid>` names the account row,
 *   `--symbol=ETH-USDT-PERP` switches the contract)
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { stepDecimals } from '@hoko/schemas';
import { and, eq } from 'drizzle-orm';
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

const EXCHANGE = (process.argv
  .find((a) => a.startsWith('--exchange='))
  ?.split('=')[1] ?? 'bitget') as 'okx' | 'bitget';
/**
 * BTC by default, changeable (`--symbol=ETH-USDT-PERP`): the shared smoke
 * account has long had positions and plan orders from outside this platform
 * on BTC, and running with `--fill` would run into them (the carrier mutual
 * exclusion gate and other-client sell occupancy both count them) — those
 * aren't for the script to touch (memory scoped-sweeps-not-blanket); run on
 * a clean contract instead.
 */
const SYMBOL =
  process.argv
    .find((a) => a.startsWith('--symbol='))
    ?.slice('--symbol='.length) ?? 'BTC-USDT-PERP';
/**
 * Phase 2 must **really open a position** to get position-level protection
 * legs: on an unfilled resting order, preset protection is only an order
 * attribute on both exchanges and won't appear in the in-flight protection
 * order list. So it's off by default and requires an explicit `--fill`.
 */
const FILL = process.argv.includes('--fill');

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

/**
 * The same exchange may have several demo trading account rows bound
 * (different users / master vs sub-account); just taking the first one may
 * hit an account you didn't mean to test. Name it with `--account=<uuid>`.
 */
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(schema.exchangeAccounts.exchange, EXCHANGE),
    eq(schema.exchangeAccounts.status, 'active'),
    eq(schema.exchangeAccounts.simulated, true),
    ...(ACCOUNT_ID ? [eq(schema.exchangeAccounts.id, ACCOUNT_ID)] : []),
  ),
});
if (!account) {
  console.error(`没有绑定的 ${EXCHANGE} 模拟盘账户`);
  process.exit(1);
}
// Redundant assertion: where already restricts this, but this line is the
// last gate for "never run on live"
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(1);
}
const userId = account.userId;
console.log(`=== ${EXCHANGE} 模拟盘 account=${account.id} ===\n`);

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker({
  exchange: EXCHANGE,
  marketType: 'perp',
  symbol: SYMBOL,
});
const mark = Number(ticker.markPrice ?? ticker.last);
// stepDecimals rather than counting digits after '.': OKX DOGE's tick is 1e-7,
// String() gives scientific notation, counting 0 digits, the limit price gets
// pinned to "0" → limit_price_required (bound to hit when switching to a
// low-priced contract)
const priceDp = stepDecimals(meta.tickSize);
const lot = meta.lotSize || meta.minTradeSize;
const lotDp = stepDecimals(lot);
const px = (v: number) =>
  (Math.round(v / meta.tickSize) * meta.tickSize).toFixed(priceDp);
/**
 * Size by **notional**, not as a multiple of lots: both exchanges have a
 * "minimum order value" gate (Bitget 25613 Minimum order value not met),
 * which is a different thing from the minimum order qty — minimum qty × a
 * trigger price discounted 40% doesn't clear it in value.
 */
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
 * What this plan order looks like on the exchange right now (amend
 * acceptance only trusts the exchange read-back)
 */
async function readPlan(planOrderId: string) {
  const rows = await client.getOpenConditionalOrders('perp');
  return rows.find((r) => r.conditionalOrderId === planOrderId);
}
async function readLegs(orderId: string) {
  const groups = (await client.getPositionTpsl?.('perp')) ?? [];
  return groups.flatMap((g) => g.legs).filter((l) => l.orderId === orderId);
}

let planOrderId: string | undefined;
let opened = false;
try {
  // ================= Phase 1: plan order amend =================
  console.log('【1】挂一张不会触发的计划委托（触发价 = 现价 60%，限价执行）');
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
    `  planOrderId=${planOrderId} trigger=${placed.result.triggerPrice} px=${placed.result.price} qty=${placed.result.quantity}`,
  );

  console.log(
    '\n【2】同步一轮，让本地快照有这张单（改单要从快照回填完整状态）',
  );
  const synced = await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account.id,
  });
  console.log(`  sync: ${JSON.stringify(synced)}`);
  const snap = await db.query.perpPlanOrders.findFirst({
    where: and(
      eq(schema.perpPlanOrders.exchangeAccountId, account.id),
      eq(schema.perpPlanOrders.planOrderId, planOrderId),
    ),
  });
  check('本地快照里有这张计划委托', Boolean(snap), snap ? '' : '同步没认领到');
  if (!snap) throw new Error('快照缺失，后面的改单必然 order_gone，中止');

  console.log('\n【3】改触发价 + 委托价 + 数量');
  const t1 = px(mark * 0.62);
  const p1 = px(mark * 0.57);
  const q1 = qtyFor(26, Number(p1));
  const amended = await amendPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    triggerPrice: t1,
    price: p1,
    quantity: q1,
  });
  check('改单受理', amended.ok, JSON.stringify(amended));

  const after = await readPlan(planOrderId);
  console.log(
    `  交易所回读：trigger=${after?.request.trigger.price} px=${after?.request.execution.price} qty=${after?.request.quantity}`,
  );
  check(
    '交易所侧触发价已变',
    Number(after?.request.trigger.price) === Number(t1),
    `期望 ${t1}`,
  );
  check(
    '交易所侧触发后委托价已变',
    Number(after?.request.execution.price) === Number(p1),
    `期望 ${p1}`,
  );
  check(
    '交易所侧数量已变',
    Number(after?.request.quantity) === Number(q1),
    `期望 ${q1}`,
  );

  const snap2 = await db.query.perpPlanOrders.findFirst({
    where: and(
      eq(schema.perpPlanOrders.exchangeAccountId, account.id),
      eq(schema.perpPlanOrders.planOrderId, planOrderId),
    ),
  });
  // Compare to within "half a tick": locally we write the value aligned by
  // alignTriggerAway, and aligning to the tick grid carries float noise
  // (48685.1 → 48685.100000000006), while the exchange read-back is clean.
  // Off by a whole tick means it didn't change; off by 1e-11 is just two
  // spellings of the same price.
  const halfTick = meta.tickSize / 2;
  check(
    '本地快照已同步改成新值（同步失败时列表也不该显示旧价）',
    Math.abs(Number(snap2?.data.triggerPrice) - Number(t1)) < halfTick &&
      Number(snap2?.data.quantity) === Number(q1),
    `snapshot trigger=${snap2?.data.triggerPrice} qty=${snap2?.data.quantity}`,
  );

  /**
   * Audit M1 (2026-09-02): the path **limit plan order, amend only the
   * trigger price** had never been run before — step 3 amends all three,
   * step 4 is stopped locally by no_changes, step 5 hits order_gone after
   * cancel. And on Bitget it was **really broken**: `modify-strategy-order`
   * with only the trigger price for a limit order returns `25200 orderPrice
   * illegal validation error` outright, i.e. "can't amend a limit plan
   * order's trigger price on Bitget" was a functional gap, while the smoke
   * test stayed all green.
   *
   * The fix has the API layer send back the current order price too (taking
   * the exchange's live value, not the local snapshot — see M2), so this step
   * pins two things at once: the amend succeeds, and the order price isn't
   * corrupted by the value sent back.
   */
  console.log('\n【3b】只改触发价，不动委托价（审计 M1：此前 Bitget 直接拒）');
  const t1b = px(mark * 0.63);
  const onlyTrigger = await amendPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    triggerPrice: t1b,
  });
  check('只改触发价被受理', onlyTrigger.ok, JSON.stringify(onlyTrigger));
  const after3b = await readPlan(planOrderId);
  check(
    '触发价已改',
    Math.abs(Number(after3b?.request.trigger.price) - Number(t1b)) <
      meta.tickSize,
    `${after3b?.request.trigger.price} vs ${t1b}`,
  );
  check(
    '委托价原样保留（回送的是实时值，没把它改坏）',
    Math.abs(Number(after3b?.request.execution.price) - Number(p1)) <
      meta.tickSize,
    `${after3b?.request.execution.price} vs ${p1}`,
  );
  check(
    '执行方式仍是限价、数量不变（Bitget 不会因为字段没送就退回默认）',
    after3b?.request.execution.type === 'limit' &&
      Number(after3b?.request.quantity) === Number(q1),
    `exec=${after3b?.request.execution.type} qty=${after3b?.request.quantity}`,
  );
  check(
    '触发源仍是标记价（审计 M4 担心的 triggerBy 退回默认，实测不会）',
    after3b?.request.trigger.source === 'mark',
    String(after3b?.request.trigger.source),
  );

  // [3b] pushed the trigger price to t1b; step 4's "exactly the same value"
  // has to follow it
  console.log('\n【4】再发一次完全相同的值 → 应被本地拦成 no_changes');
  const same = await amendPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    triggerPrice: t1b,
    quantity: q1,
  });
  check(
    '无变化的改单被拦下（不该打到交易所换回一句原文报错）',
    !same.ok && same.error === 'no_changes',
    JSON.stringify(same),
  );

  console.log(
    '\n【4b】同步一轮（快照被换成交易所的干净值）后再发同一个价 → 仍应是 no_changes',
  );
  /**
   * This step is a **regression test**, not filler: locally we write the
   * aligned value with float noise (48685.100000000006), and one sync round
   * replaces it with the exchange's 48685.1. If the user then submits 48685.1
   * again, the server aligns it once more and gets that noisy string back —
   * a strict comparison would judge it "changed", sending an unchanged value
   * to amend and getting back the exchange's "same as the original order".
   * The criterion is half a tick.
   */
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account.id,
  });
  const againAfterSync = await amendPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    triggerPrice: t1b,
  });
  check(
    '同步后重发同一个触发价仍判为没改（浮点毛刺不算改动）',
    !againAfterSync.ok && againAfterSync.error === 'no_changes',
    JSON.stringify(againAfterSync),
  );

  console.log('\n【5】撤单后再改 → 应收口成 order_gone');
  const canceled = await cancelPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
  });
  check('撤单成功', canceled.ok, JSON.stringify(canceled));
  const gone = await amendPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
    triggerPrice: px(mark * 0.63),
  });
  check(
    '已撤销的单改不动，且收口成 order_gone',
    !gone.ok && gone.error === 'order_gone',
    JSON.stringify(gone),
  );
  planOrderId = undefined;

  // ================= Phase 2: position protection leg amend =================
  if (!FILL) {
    console.log(
      '\n【6】跳过仓位保护腿改单（加 --fill 才跑，它会真开一笔最小仓）',
    );
  } else {
    console.log('\n【6】市价开一笔最小仓，带止盈止损模板');
    const template = await ensureTemplate(userId);
    const openQty = qtyFor(12, mark);
    const open = await placePerpOrder(userId, {
      idempotencyKey: `smoke-amend-open-${Date.now()}`,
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
    console.log(
      `  已开仓 ${openQty}，回执 tpsl=${JSON.stringify(open.result.tpsl)}`,
    );

    // Protection legs take a moment to register on the exchange; give it two
    // chances
    let groups = (await client.getPositionTpsl?.('perp')) ?? [];
    if (!groups.length) {
      await new Promise((r) => setTimeout(r, 1500));
      groups = (await client.getPositionTpsl?.('perp')) ?? [];
    }
    const group = groups.find((g) => g.symbol === SYMBOL);
    console.log(`  在途保护单：${JSON.stringify(group)}`);
    check(
      '读到仓位级保护腿',
      Boolean(group?.legs.length),
      `${group?.legs.length ?? 0} 条`,
    );
    const tp = group?.legs.find((l) => l.leg === 'takeProfit');
    const sl = group?.legs.find((l) => l.leg === 'stopLoss');
    if (!tp || !sl) throw new Error('没有两条腿可改，中止阶段 2');

    console.log('\n【7】只改止盈触发价 → 止损必须原样还在（本脚本的核心断言）');
    const newTp = px(Number(tp.triggerPrice) * 1.02);
    const r1 = await amendPerpPositionTpsl(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: tp.orderId,
      takeProfitTriggerPrice: newTp,
    });
    check('改止盈受理', r1.ok, JSON.stringify(r1));
    await new Promise((r) => setTimeout(r, 1200));
    const legs2 = await readLegs(tp.orderId);
    const tp2 = legs2.find((l) => l.leg === 'takeProfit');
    const sl2 = legs2.find((l) => l.leg === 'stopLoss');
    console.log(`  回读：${JSON.stringify(legs2)}`);
    check(
      '止盈触发价已变',
      Number(tp2?.triggerPrice) === Number(newTp),
      `期望 ${newTp}，实际 ${tp2?.triggerPrice}`,
    );
    check(
      '止损腿没被清掉、价也没变（只送一条腿会不会清空另一条 —— 这就是答案）',
      Number(sl2?.triggerPrice) === Number(sl.triggerPrice),
      `原 ${sl.triggerPrice}，现 ${sl2?.triggerPrice ?? '不见了'}`,
    );

    console.log(
      '\n【8】把多头止损设到现价上方 → 应被服务端拦成 sl_trigger_side_invalid',
    );
    const bad = await amendPerpPositionTpsl(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: tp.orderId,
      stopLossTriggerPrice: px(mark * 1.05),
    });
    check(
      '会挂上即触发的止损价被拦下',
      !bad.ok && bad.error === 'sl_trigger_side_invalid',
      JSON.stringify(bad),
    );

    console.log('\n【9】改一个不存在的保护单 → order_gone');
    const nosuch = await amendPerpPositionTpsl(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: '999999999999999',
      takeProfitTriggerPrice: newTp,
    });
    check(
      '不存在的保护单收口成 order_gone',
      !nosuch.ok && nosuch.error === 'order_gone',
      JSON.stringify(nosuch),
    );
  }
} finally {
  console.log('\n【清理】');
  if (planOrderId) {
    const r = await cancelPerpPlanOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      planOrderId,
    }).catch((e) => ({ ok: false, error: String(e) }));
    console.log(`  撤计划委托 ${planOrderId}: ${JSON.stringify(r)}`);
  }
  if (opened) {
    const r = await closePerpPosition(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      positionSide: 'long',
      marginMode: 'cross',
      execution: 'market',
    }).catch((e) => ({ ok: false, error: String(e) }));
    console.log(`  市价平回去: ${JSON.stringify(r)}`);
    const left = (await client.getPositions('perp')).filter(
      (p) => p.ref.symbol === SYMBOL && Number(p.quantity) > 0,
    );
    console.log(`  剩余仓位: ${JSON.stringify(left)}`);
  }
  await client.close().catch(() => {});
}

console.log(`\n=== ${EXCHANGE}: ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed === 0 ? 0 : 1);

/**
 * TP/SL template dedicated to the smoke test (reused if it exists, not a new
 * pile created every run)
 */
async function ensureTemplate(uid: string) {
  const name = 'smoke 改单 tpsl';
  const found = await db.query.tpslTemplates.findFirst({
    where: and(
      eq(schema.tpslTemplates.userId, uid),
      eq(schema.tpslTemplates.scope, 'perp'),
      eq(schema.tpslTemplates.name, name),
    ),
  });
  if (found) return found;
  const [created] = await db
    .insert(schema.tpslTemplates)
    .values({
      userId: uid,
      name,
      scope: 'perp',
      mode: 'all',
      takeProfit: {
        triggerType: 'market_trigger',
        value: '10',
        execution: 'market',
      },
      stopLoss: {
        triggerType: 'market_trigger',
        value: '5',
        execution: 'market',
      },
    })
    .returning();
  if (!created) throw new Error('模板创建失败');
  return created;
}
