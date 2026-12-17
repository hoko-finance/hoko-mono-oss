/**
 * Smoke test: the **"child order placed by the exchange" claim path** + the
 * deep tier of the history lookback window + fill-nature mapping, run on real
 * demo trading.
 *
 * ## Which user report it verifies
 * "Order history and fill history are not in sync with the exchange" — the
 * only real gap there: when an exchange-side conditional order the user placed
 * on Hoko (attached TP/SL / plan order) triggers, **the exchange itself**
 * generates an execution order to close the position. That order is not in
 * the local orders table and its `clOrdId` is empty, so its fills match no
 * local order row and are tagged as other-client fills, while fill history
 * shows only `source='hoko'` by default. Result: the user's stop-loss closed
 * their position and nothing shows up in the app.
 *
 * ## Stages
 * - **A (read-only, runs by default)**: both exchanges' `getOrderHistory` /
 *   deep-tier `getFills` really work — endpoints reachable, fields parse,
 *   Bitget's 30-day slicing gets across. This part targets "unmeasured is not
 *   a limit": however clear the docs, what an endpoint returns is only known
 *   after hitting it.
 * - **B (`--fill`, moves positions)**: really opens a minimum position + rests
 *   a stop-loss plan order close to last → waits for it to trigger on the
 *   exchange → runs a sync → asserts the child is claimed as
 *   `origin='exchange'`, fill attribution returns to `hoko`, and the ledger
 *   writes a write-off row with `close_order_id`. **This is the only path that
 *   proves the whole chain works**; everything else is a dry run.
 * - **C (read-only)**: settlement booking → lot ledger. Verifiable only with
 *   existing settlement records; without them it honestly reports "dry run" —
 *   an option expiry cannot be manufactured within one smoke run.
 *
 * ## Safety bounds (same as smoke-perp-gone-settle)
 * - Runs only on `simulated=true` accounts, asserted before running; exits if
 *   not satisfied;
 * - stage B uses the **minimum orderable size**; finally falls back to closing
 *   the position + cancelling the plan order placed this run;
 * - cleanup collects only by ids recorded this run, **no sweep across the DB /
 *   account** (memory note `scoped-sweeps-not-blanket`: once mistakenly
 *   cancelled orders the user had placed in the OKX App);
 * - no key material is printed.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/smoke-claim-exchange-orders.ts \
 *     [bitget|okx] --account=<uuid> [--fill]
 */

import { schema } from '@hoko/db';
import type { ExchangeCredentials } from '@hoko/exchange-adapters';
import { getAdapter } from '@hoko/exchange-adapters';
import { and, count, desc, eq, gte, isNotNull } from 'drizzle-orm';
import { claimExchangeOrders } from '../src/lib/claim-orders';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { syncPerpActivity } from '../src/lib/perp-activity';
import {
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { cancelPerpPlanOrder, placePerpPlanOrder } from '../src/lib/perp-plan';
import { projectAccountLots } from '../src/lib/position-lots';

const {
  exchangeAccounts,
  fills,
  optionSettlements,
  orders,
  perpPositions,
  positionLotCloses,
} = schema;

const EXCHANGE = (process.argv[2] ?? 'bitget') as 'bitget' | 'okx';
const SYMBOL = 'BTC-USDT-PERP';
const FILL = process.argv.includes('--fill');
const DAY = 86_400_000;

let pass = 0;
let failed = 0;
/**
 * Argument order is (criterion, label, detail) — consistent with every call
 * site in this file
 */
function check(ok: boolean, label: string, detail = ''): void {
  if (ok) {
    pass++;
    console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}
function note(msg: string): void {
  console.log(`  ·  ${msg}`);
}

/**
 * Smoke tests must name the account row (memory note
 * `smoke-account-must-be-named`)
 */
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.status, 'active'),
    eq(exchangeAccounts.simulated, true),
    ...(ACCOUNT_ID ? [eq(exchangeAccounts.id, ACCOUNT_ID)] : []),
  ),
});
if (!account) {
  console.error(`没有绑定的 ${EXCHANGE} 模拟盘账户`);
  process.exit(1);
}
// Redundant assertion: the where above already restricts it; this line is the
// last gate for "never run on live"
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(1);
}
const userId = account.userId;
const caps = getAdapter(EXCHANGE).capabilities;
console.log(`=== ${EXCHANGE} 模拟盘 account=${account.id} ===\n`);

// The demo-trading flag lives in the credentials (the adapter uses it to
// switch base url / add the demo header), same as the other smoke scripts
const credentials = decryptCredentials<ExchangeCredentials>(account);
const client = getAdapter(EXCHANGE).createPrivateClient(credentials);

const started = Date.now();
/**
 * Id of the plan order placed this run. Cleanup cancels only this one —
 * **never** "cancel all resting orders on the account" (memory note
 * `scoped-sweeps-not-blanket`: that approach once mistakenly cancelled orders
 * the user had placed in the OKX App).
 */
let planOrderId: string | undefined;

try {
  // ──────────────── A: history endpoints really work ────────────────
  console.log('A. 历史回捞端点（只读）');
  check(
    caps.history?.orderHistory === true &&
      typeof client.getOrderHistory === 'function',
    '声明了 history.orderHistory 且 adapter 真的实现了它',
    `声明=${caps.history?.orderHistory} 实现=${typeof client.getOrderHistory}`,
  );

  if (client.getOrderHistory) {
    const shallow = await client.getOrderHistory({
      since: Date.now() - 3 * DAY,
      type: 'perp',
    });
    check(
      Array.isArray(shallow),
      '浅档历史委托拉得回来',
      `${shallow.length} 行`,
    );
    const withAlgo = shallow.filter((o) => o.algoClientOrderId);
    const withKind = shallow.filter((o) => o.kind);
    note(
      `其中带 algoClOrdId（可认领的子单）${withAlgo.length} 行、带性质标注 ${withKind.length} 行`,
    );
    if (withKind.length) {
      note(`性质分布：${[...new Set(withKind.map((o) => o.kind))].join(', ')}`);
    }
    // Field parsing: take any row; size/price/status must be usable values (a
    // wrong mapping shows up here)
    const one = shallow[0];
    if (one) {
      check(
        Number(one.quantity) > 0 && !!one.status && !!one.orderId,
        '历史委托行解析出可用字段（数量/状态/交易所 id）',
        `${one.ref.symbol} ${one.side} ${one.quantity} ${one.status}`,
      );
    } else {
      note('该账户近 3 天没有历史委托，字段解析这一项空转');
    }

    if (caps.history?.orderHistoryDeepWindowMs) {
      const deep = await client.getOrderHistory({
        since: Date.now() - 60 * DAY,
        type: 'perp',
        deep: true,
      });
      check(
        Array.isArray(deep) && deep.length >= shallow.length,
        '深档历史委托（近 3 个月）拉得回来，且不少于浅档',
        `深档 ${deep.length} 行 / 浅档 ${shallow.length} 行`,
      );
    } else {
      note('该所没有深档历史委托端点（能力如实声明），跳过');
    }
  }

  /**
   * Deep-tier fills: this part is the empirical proof of "the lookback window
   * changed from a hard-coded 3 days to each exchange's capability". The
   * Bitget shot also verifies 30-day slicing — a 60-day `since` is cut into
   * two slices; without slicing the exchange rejects outright (which looks
   * like "no fills in this period").
   */
  const deepFills = await client.getFills({
    since: Date.now() - 60 * DAY,
    type: 'perp',
    deep: true,
  });
  check(
    Array.isArray(deepFills),
    `深档成交拉得回来（60 天窗${EXCHANGE === 'bitget' ? '，跨 30 天切片' : ''}）`,
    `${deepFills.length} 笔`,
  );
  const shallowFills = await client.getFills({
    since: Date.now() - 2 * DAY,
    type: 'perp',
  });
  check(
    deepFills.length >= shallowFills.length,
    '深档覆盖面不小于浅档（写死 3 天时丢掉的正是这部分）',
    `深档 ${deepFills.length} / 浅档 ${shallowFills.length}`,
  );
  const kinds = new Set(deepFills.map((f) => f.kind).filter(Boolean));
  const effects = new Set(deepFills.map((f) => f.effect).filter(Boolean));
  note(
    `成交性质映射：kind={${[...kinds].join(',') || '空'}} effect={${[...effects].join(',') || '空'}} 带交易所盈亏 ${deepFills.filter((f) => f.realizedPnl).length} 笔`,
  );
  if (EXCHANGE === 'okx' && deepFills.length > 0) {
    check(
      kinds.size > 0 || effects.size > 0,
      'OKX 成交行带出了 subType 归一后的性质/开平（此前整维没映射）',
      `kind=${[...kinds].join(',')} effect=${[...effects].join(',')}`,
    );
  }
  if (EXCHANGE === 'bitget' && deepFills.length > 0) {
    check(
      effects.size > 0,
      'Bitget 成交行带出了 tradeSide 归一后的开平',
      `effect=${[...effects].join(',')}`,
    );
  }

  /**
   * Runs one round of the claim path.
   *
   * **Clear the cursor first** (lesson from memory note
   * `perp-gone-settle-done`: smoke tests must rebuild the window by hand, or
   * they are dry runs) — after the last run the cursor has advanced to "just
   * now"; without clearing, this shot has since≈now, scans 0 rows and reports
   * green having verified nothing. After clearing it takes exactly the
   * **first-round lookback** path: deep tier + an extra shallow-tier shot,
   * merged — precisely the branch easiest to get wrong.
   */
  await db
    .update(exchangeAccounts)
    .set({ perpsOrdersCursorAt: null })
    .where(eq(exchangeAccounts.id, account.id));
  const fresh = await db.query.exchangeAccounts.findFirst({
    where: eq(exchangeAccounts.id, account.id),
  });
  const claimed = await claimExchangeOrders(fresh ?? account, client, 'perp');
  check(
    claimed.scanned > 0,
    '认领链路跑通（首轮回捞：深档 + 浅档两枪合并 → 回查两把钥匙 → 补归属）',
    `扫 ${claimed.scanned} 行，认领 ${claimed.claimed} 张，补回归属 ${claimed.repaired} 笔`,
  );
  const advanced = await db.query.exchangeAccounts.findFirst({
    where: eq(exchangeAccounts.id, account.id),
  });
  check(
    advanced?.perpsOrdersCursorAt != null,
    '历史委托游标推进了（不推进的话每轮都从窗口起点重拉）',
    String(advanced?.perpsOrdersCursorAt),
  );
  const stamped = await db
    .select({ n: count() })
    .from(orders)
    .where(
      and(eq(orders.exchangeAccountId, account.id), isNotNull(orders.execKind)),
    );
  check(
    Number(stamped[0]?.n ?? 0) > 0,
    '交易所标注的单性质落到了本地委托行上（Bitget 的成交行不带这一维，只能从订单侧来）',
    `${stamped[0]?.n} 行有 exec_kind`,
  );

  // ────────── B: really trigger one exchange-side conditional order ──────────
  if (!FILL) {
    console.log(
      '\nB. 交易所侧触发 → 子单认领：**跳过**（加 --fill 才跑；它会真开一笔最小仓）',
    );
  } else {
    console.log('\nB. 交易所侧触发 → 子单认领（会真开仓，收尾自动平掉）');
    const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
    const ticker = await getPublicClient(EXCHANGE, {
      simulated: true,
    }).getTicker({ exchange: EXCHANGE, marketType: 'perp', symbol: SYMBOL });
    const last = Number(ticker.last ?? ticker.markPrice);
    const dp = String(meta.tickSize).split('.')[1]?.length ?? 0;
    const align = (px: number) =>
      (Math.round(px / meta.tickSize) * meta.tickSize).toFixed(dp);
    const lot = meta.lotSize || meta.minTradeSize;
    const lotDp = String(lot).split('.')[1]?.length ?? 0;
    // Bitget has a 5 USDT minimum notional; use 8 USDT for headroom
    const qty = (
      Math.max(meta.minTradeSize, Math.ceil(8 / last / lot) * lot) +
      Number.EPSILON
    ).toFixed(lotDp);

    const opened = await placePerpOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side: 'buy',
      type: 'market',
      quantity: qty,
      marginMode: 'cross',
      leverage: 3,
    });
    check(
      'ok' in opened && opened.ok,
      `市价开多 ${qty} ${SYMBOL}`,
      'ok' in opened && opened.ok
        ? `${opened.result.exchangeOrderId} @${opened.result.avgFillPrice}`
        : JSON.stringify(opened),
    );
    if (!('ok' in opened && opened.ok)) {
      throw new Error('开仓失败，后续无从验起');
    }

    /**
     * The stop-loss trigger price sits **`--bps` below last (default 1 basis
     * point)**:
     * - it must be on the valid side (a long's stop below last), or OKX
     *   rejects outright with 51277;
     * - yet close enough to really get hit within minutes — if it cannot
     *   trigger, this stage is a dry run (on 2026-09-12 a 3bp run never hit;
     *   the market was flat for five minutes).
     *
     * Not a TP above: a stop-loss being hit is exactly the user-reported
     * scenario ("我设的止损把仓平了，站内看不到" (my stop-loss closed the
     * position and the app shows nothing)).
     */
    const bps = Number(
      process.argv
        .find((a) => a.startsWith('--bps='))
        ?.slice('--bps='.length) ?? 1,
    );
    const trigger = align(last * (1 - bps / 10_000));
    const plan = await placePerpPlanOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side: 'sell',
      quantity: qty,
      triggerPrice: trigger,
      triggerSource: 'last',
      execution: 'market',
      marginMode: 'cross',
      reduceOnly: true,
    });
    check(
      'ok' in plan && plan.ok,
      `挂止损计划委托 trigger=${trigger}（现价 ${last}）`,
      'ok' in plan && plan.ok ? plan.result.planOrderId : JSON.stringify(plan),
    );
    if (!('ok' in plan && plan.ok)) throw new Error('计划委托没挂上');
    planOrderId = plan.result.planOrderId;

    // Wait for the trigger: poll the position snapshot; a position at zero
    // means the stop was hit
    // Upper bound on waiting: with a flat market this stage is a dry run;
    // better wait a few more minutes than report a false green
    const DEADLINE = Date.now() + 8 * 60_000;
    let triggered = false;
    while (Date.now() < DEADLINE) {
      await new Promise((r) => setTimeout(r, 15_000));
      const pos = await client.getPositions('perp');
      const held = pos.find((p) => p.ref.symbol === SYMBOL);
      const heldQty = Number(held?.quantity ?? 0);
      process.stdout.write(
        `\r     等触发… 剩余仓位 ${heldQty}（${Math.round((DEADLINE - Date.now()) / 1000)}s）   `,
      );
      if (heldQty <= 0) {
        triggered = true;
        break;
      }
    }
    process.stdout.write('\n');
    check(
      triggered,
      '止损在交易所侧被触发（仓位归零）',
      triggered
        ? ''
        : '等待窗内没打到（行情太平），下面的断言无从验起——不是代码问题，加大 --bps 或重跑',
    );

    if (triggered) {
      planOrderId = undefined; // Triggered; no need to cancel
      // Run two syncs: the fills endpoint often lags the order-history
      // endpoint, so only the second round claims everything
      for (let i = 0; i < 2; i++) {
        const out = await syncPerpActivity(userId, EXCHANGE, {
          force: true,
          accountId: account.id,
        });
        if (out.error) note(`同步 ${i + 1}：error=${out.error}`);
        await new Promise((r) => setTimeout(r, 3_000));
      }

      const childRows = await db.query.orders.findMany({
        where: and(
          eq(orders.exchangeAccountId, account.id),
          eq(orders.origin, 'exchange'),
          gte(orders.createdAt, new Date(started)),
        ),
        orderBy: desc(orders.createdAt),
      });
      check(
        childRows.length > 0,
        '交易所代发的执行单被认领进 orders（origin=exchange）',
        childRows
          .map((r) => `${r.exchangeOrderId}/${r.execKind ?? '-'}`)
          .join(' '),
      );
      const child = childRows[0];
      if (child) {
        check(
          child.planRequestId !== null || child.parentOrderId !== null,
          '认领带上了归属钥匙（计划委托台账 或 主单）',
          `plan=${child.planRequestId ?? '-'} parent=${child.parentOrderId ?? '-'}`,
        );
        const childFills = await db.query.fills.findMany({
          where: and(
            eq(fills.exchangeAccountId, account.id),
            eq(fills.exchangeOrderId, child.exchangeOrderId ?? ''),
          ),
        });
        check(
          childFills.length > 0 && childFills.every((f) => f.source === 'hoko'),
          '这张子单的成交归属回到 hoko（此前会被打成他端成交、默认看不到）',
          `${childFills.length} 笔，source=${[...new Set(childFills.map((f) => f.source))].join(',')}`,
        );
      }

      await projectAccountLots(account);
      const closes = await db.query.positionLotCloses.findMany({
        where: and(
          eq(positionLotCloses.exchangeAccountId, account.id),
          gte(positionLotCloses.closedAt, new Date(started)),
        ),
        orderBy: desc(positionLotCloses.closedAt),
      });
      check(
        closes.length > 0,
        'lot 台账落下了这次平仓的核销行',
        closes.map((c) => `${c.closeKind}/${c.pnlBasis}/${c.qty}`).join(' '),
      );
      check(
        closes.some((c) => c.closeOrderId !== null),
        '核销行带上了平仓委托（「仓位 ↔ 订单」的下半截）',
        closes.map((c) => c.closeOrderId ?? '-').join(' '),
      );
    }
  }

  // ──────────────── C: settlement booking → lot ledger ────────────────
  console.log('\nC. 期权到期交割入账 → lot 台账（只读，看存量）');
  const settlements = await db.query.optionSettlements.findMany({
    where: eq(optionSettlements.userId, userId),
    orderBy: desc(optionSettlements.settledAt),
    limit: 5,
  });
  if (settlements.length === 0) {
    note(
      '该用户没有交割流水 —— 这一段**空转**。期权到期没法在一次冒烟里造出来，' +
        '真实验证要等一次 08:00 UTC 交割后复跑（判据：下面那条 SQL 出行）',
    );
  } else {
    note(`存量交割流水 ${settlements.length} 条，跑一轮投影看能不能挂上批次`);
    for (const s of settlements) {
      const acc = await db.query.exchangeAccounts.findFirst({
        where: eq(exchangeAccounts.id, s.exchangeAccountId),
      });
      if (acc) await projectAccountLots(acc);
    }
    const settled = await db
      .select()
      .from(positionLotCloses)
      .where(
        and(
          eq(positionLotCloses.userId, userId),
          eq(positionLotCloses.closeKind, 'settlement'),
        ),
      )
      .limit(10);
    check(
      settled.length > 0,
      '交割流水核销到了批次（close_kind=settlement，盈亏不再是「无法归因」）',
      settled
        .map((c) => `${c.symbol} ${c.pnlBasis} ${c.realizedPnlUsd ?? '-'}`)
        .join(' | '),
    );
  }
} finally {
  // ── Cleanup: only by ids recorded this run, never an account-wide sweep ──
  console.log('\n收尾');
  try {
    const residual = await db.query.perpPositions.findMany({
      where: and(
        eq(perpPositions.exchangeAccountId, account.id),
        eq(perpPositions.symbol, SYMBOL),
      ),
    });
    const live = await client.getPositions('perp');
    const held = live.find((p) => p.ref.symbol === SYMBOL);
    if (FILL && held && Number(held.quantity) > 0) {
      const r = await closePerpPosition(userId, {
        exchange: EXCHANGE,
        symbol: SYMBOL,
        execution: 'market',
        side: held.side,
      });
      console.log(
        `  · 残留仓位 ${held.quantity} 已市价平掉：${'ok' in r && r.ok ? r.result.exchangeOrderId : JSON.stringify(r)}`,
      );
    } else if (FILL) {
      console.log(`  · 无残留仓位（本地快照 ${residual.length} 行）`);
    }
  } catch (e) {
    console.log(`  ⚠️ 平仓收尾失败，请手工检查：${String(e)}`);
  }
  if (planOrderId) {
    // The stop-loss that did not trigger: cancel only this run's one
    const r = await cancelPerpPlanOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      planOrderId,
    }).catch((e) => ({ error: String(e) }));
    console.log(`  · 撤掉本次的计划委托 ${planOrderId}：${JSON.stringify(r)}`);
  }
  await client.close().catch(() => {});
}

console.log(`\n=== ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed === 0 ? 0 : 1);
