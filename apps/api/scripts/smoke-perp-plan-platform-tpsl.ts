/**
 * Smoke test: **plan order attached TP/SL · platform takeover** (internal
 * plan "Perp Plan Order Platform Tpsl Plan" §4 / §8), run on real demo
 * trading.
 *
 * ## Which step it verifies
 * Steps 2 and 3.
 *
 * - **A (runs by default) = item ① of plan §8**: place a plan order with a
 *   trigger price far from market carrying a staged template → ledger placed
 *   + legs pending with plan_request_id pointing back + ack
 *   carrier=platform → cancel → legs canceled. Won't trigger, opens no
 *   position.
 * - **B (runs by default)**: an OKX single-tier template still goes native
 *   (the "native whenever possible" half; not a single platform leg built).
 *   Skipped honestly when the exchange can't place native attached TP/SL.
 * - **C (only with `--fill`, really opens a position) = evidence for step 3's
 *   OKX fast path**: place a plan order hugging the current price (`--bps`,
 *   default 1 basis point) carrying a staged template → wait for the
 *   exchange to trigger → `getConditionalOrderChildren` yields `ordIdList` →
 *   `getOrder` fetches the child order → shared claim core
 *   `claimChildOrder` → assert the child order is persisted, ledger
 *   triggered, **legs bound to the source order**. This section is the only
 *   path proving "after an OKX trigger order fires, ordIdList really has
 *   values"; everything else is a no-op. engine's DB-sweep loop doesn't run
 *   here (that needs engine started); this section verifies the data path it
 *   depends on.
 *
 * ## Safety boundaries (same as smoke-claim-exchange-orders)
 * - Runs only on accounts with `simulated=true`, asserted before running;
 *   exits if not met;
 * - **Opens no position**: only ever places one plan order that will never
 *   trigger;
 * - Cleanup cancels only the one order placed this run and deletes only the
 *   strategy built this run, **no DB-wide / account-wide sweep** (memory
 *   `scoped-sweeps-not-blanket`: that approach once wrongly cancelled orders
 *   the user placed on the exchange);
 * - Prints no key material.
 *
 * Usage (`--account` required, memory `smoke-account-must-be-named`):
 *   bun --env-file=../../.env run scripts/smoke-perp-plan-platform-tpsl.ts \
 *     [bitget|okx] --account=<uuid>
 */

import { schema } from '@hoko/db';
import type { ExchangeCredentials } from '@hoko/exchange-adapters';
import { getAdapter } from '@hoko/exchange-adapters';
import { claimChildOrder } from '@hoko/tpsl-domain';
import { and, eq, inArray } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { syncPerpActivity } from '../src/lib/perp-activity';
import { perpInstrumentMeta } from '../src/lib/perp-order';
import { cancelPerpPlanOrder, placePerpPlanOrder } from '../src/lib/perp-plan';
import { perpRuleListColumns } from './lib/rule-list-template';

const {
  conditionalOrders,
  exchangeAccounts,
  orders,
  perpPlanOrderRequests,
  tpslTemplates,
} = schema;

const EXCHANGE = (process.argv[2] ?? 'bitget') as 'bitget' | 'okx';
/**
 * The contract can be specified (`--symbol=ETH-USDT-PERP`), BTC by default.
 * Since the carrier mutual exclusion gate (audit fix 2026-09-14) went live,
 * when the account already has native protection we placed for that
 * contract and direction (reduceOnly plan orders left by attach), a plan
 * order with platform legs is rejected with 422 `carrier_conflict_native` —
 * that's the gate working, not something for the smoke test to cancel
 * (others' protection isn't the smoke cleanup's business). Run on a clean
 * contract instead.
 */
const SYMBOL =
  process.argv
    .find((a) => a.startsWith('--symbol='))
    ?.slice('--symbol='.length) ?? 'BTC-USDT-PERP';
const FILL = process.argv.includes('--fill');

let pass = 0;
let failed = 0;
/**
 * Parameter order is (criterion, label, detail) — consistent with every call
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

const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
if (!ACCOUNT_ID) {
  console.error(
    '必须用 --account=<uuid> 指认账户行（见记忆 smoke-account-must-be-named）',
  );
  process.exit(1);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.id, ACCOUNT_ID),
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.status, 'active'),
  ),
});
if (!account) {
  console.error(
    `账户行 ${ACCOUNT_ID} 不存在 / 不是 active 的 ${EXCHANGE} 账户`,
  );
  process.exit(1);
}
// Redundant assertion: the where above doesn't restrict the environment; this
// line is the only gate for "never run on live"
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(1);
}
const userId = account.userId;
const caps = getAdapter(EXCHANGE).capabilities;
console.log(`=== ${EXCHANGE} 模拟盘 account=${account.id} ===\n`);
note(
  `该所计划委托的原生附带能力 caps.conditional.attachedTpSl=${caps.conditional.attachedTpSl ?? false}`,
);

/**
 * The strategy built and order placed this run; cleanup only reclaims these
 * two
 */
let templateId: string | undefined;
let nativeTemplateId: string | undefined;
let fillTemplateId: string | undefined;
let orphanTemplateId: string | undefined;
let planOrderId: string | undefined;
let ledgerId: string | undefined;
/**
 * The position section C really opened; cleanup closes this qty (only this
 * run's one)
 */
let closeQty: string | undefined;

try {
  // ─── Staged TP template (a shape native can't place; both exchanges should
  // land platform legs) ───
  const [tpl] = await db
    .insert(tpslTemplates)
    .values({
      userId,
      name: `smoke-plan-platform-${Date.now()}`,
      scope: 'perp',
      // The rule list (#1491 phase ④), the same strategy
      ...perpRuleListColumns({
        takeProfit: {
          triggerType: 'market_trigger',
          execution: 'staged',
          stages: [
            { value: '10', ratio: '50' },
            { value: '20', ratio: '50' },
          ],
        },
        stopLoss: {
          triggerType: 'market_trigger',
          value: '3',
          execution: 'market',
        },
      }),
    })
    .returning();
  if (!tpl) throw new Error('策略建不出来');
  templateId = tpl.id;
  note(`策略 ${tpl.id}（分批止盈 10%/50 + 20%/50，止损 3%）`);

  // ─────────────── Place a plan order that will never trigger ───────────────
  const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
  const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker(
    {
      exchange: EXCHANGE,
      marketType: 'perp',
      symbol: SYMBOL,
    },
  );
  const last = Number(ticker.last ?? ticker.markPrice);
  const dp = String(meta.tickSize).split('.')[1]?.length ?? 0;
  // 60% of the current price: buys only on a drop to there; can't trigger
  // during this smoke run
  const trigger = (
    Math.round((last * 0.6) / meta.tickSize) * meta.tickSize
  ).toFixed(dp);
  const lot = meta.lotSize || meta.minTradeSize;
  const lotDp = String(lot).split('.')[1]?.length ?? 0;
  const qty = (
    Math.max(meta.minTradeSize, Math.ceil(8 / last / lot) * lot) +
    Number.EPSILON
  ).toFixed(lotDp);

  const placed = await placePerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    quantity: qty,
    triggerPrice: trigger,
    triggerSource: 'last',
    execution: 'market',
    marginMode: 'cross',
    templateId: tpl.id,
  });
  check(
    'ok' in placed && placed.ok,
    `挂计划委托 trigger=${trigger}（现价 ${last}，永不触发）qty=${qty}`,
    'ok' in placed && placed.ok
      ? placed.result.planOrderId
      : JSON.stringify(placed),
  );
  if (!('ok' in placed && placed.ok)) {
    throw new Error('计划委托没挂上，后续无从验起');
  }
  planOrderId = placed.result.planOrderId;

  // ─────────────────────────────── Ack ───────────────────────────────
  const tpsl = placed.result.tpsl;
  check(
    tpsl?.carrier === 'platform',
    '回执标了平台载体（carrier=platform）',
    `carrier=${tpsl?.carrier ?? '-'}`,
  );
  check(
    tpsl?.attached.length === 3,
    '回执带出三条腿（两档止盈 + 一条止损）',
    `${tpsl?.attached.length ?? 0} 条：${tpsl?.attached.map((l) => `${l.leg}${l.stageIndex !== undefined ? `#${l.stageIndex}` : ''}@${l.triggerPrice}`).join(' ')}`,
  );
  check(
    tpsl?.attached.every((l) => l.registered === true) === true,
    '每条腿都标了 registered=true（落库与台账占位同一事务）',
  );
  check(
    tpsl?.attached.every((l) => l.carrier === 'platform') === true,
    '腿级 carrier 也是 platform（面板据此出「平台监控」徽标）',
  );

  // ─────────────────────── Ledger and legs (real DB) ───────────────────────
  const ledger = await db.query.perpPlanOrderRequests.findFirst({
    where: and(
      eq(perpPlanOrderRequests.exchangeAccountId, account.id),
      eq(perpPlanOrderRequests.planOrderId, planOrderId),
    ),
  });
  check(
    ledger?.status === 'placed',
    '台账行落到 placed',
    `status=${ledger?.status}`,
  );
  if (!ledger) throw new Error('台账行没找到，后续无从验起');
  ledgerId = ledger.id;

  const legs = await db.query.conditionalOrders.findMany({
    where: eq(conditionalOrders.planRequestId, ledger.id),
  });
  check(
    legs.length === 3,
    '三条平台腿落库，plan_request_id 回指台账行',
    `${legs.length} 条`,
  );
  check(
    legs.every((l) => l.status === 'pending'),
    '腿都是 pending（等触发认领回来的子单有成交才激活）',
    legs.map((l) => `${l.kind}:${l.status}`).join(' '),
  );
  check(
    legs.every((l) => l.sourceOrderId === null),
    'source_order_id 留空（源单要等触发认领才出现）',
  );
  check(
    legs.every((l) => l.groupId === ledger.id),
    'group_id 取台账行 id（保本棘轮与分批收割按它找兄弟腿）',
  );
  /**
   * The key to carrier mutual exclusion: there should be **not a single
   * native attached leg** on the exchange side. OKX especially needs
   * verifying — it can accept attachAlgoOrds, and a miswritten split would
   * end up with "native + platform" coexisting, each closing once after
   * trigger.
   */
  check(
    placed.result.tpsl?.carrier !== 'native',
    '没有走原生附带（两套并存会重复平仓）',
  );

  // ─────────────────────────── Cancel cascade ───────────────────────────
  const canceled = await cancelPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId,
  });
  check(
    'ok' in canceled && canceled.ok,
    '撤掉计划委托',
    JSON.stringify(canceled),
  );
  if ('ok' in canceled && canceled.ok) planOrderId = undefined;

  const afterCancel = await db.query.conditionalOrders.findMany({
    where: eq(conditionalOrders.planRequestId, ledger.id),
  });
  check(
    afterCancel.every((l) => l.status === 'canceled'),
    '三条腿跟着收口成 canceled（pending 且未绑源单）',
    afterCancel.map((l) => `${l.kind}:${l.status}`).join(' '),
  );
  check(
    afterCancel.every((l) => l.error === 'plan_canceled'),
    '收口带上了拒因（面板与审计要说得出为什么没了）',
  );
  check(
    afterCancel.every((l) => l.revision === 1),
    'revision +1（让并发的 amend CAS 落空，而不是「改成功了但腿已经被撤」）',
    afterCancel.map((l) => String(l.revision)).join(' '),
  );
  ledgerId = undefined;

  // ───── Single-tier template still goes native (the "native whenever
  // possible" half) ─────
  /**
   * This section verifies **the half that didn't change**: OKX single-tier
   * TP/SL still goes via `attachAlgoOrds`, building not a single platform
   * leg. With the carrier split reversed, OKX users' single-tier protection
   * would quietly degrade from "exchange-side native, no window" to "Hoko
   * monitored, with one sync cycle of delay" — invisible in the ack, showing
   * only when engine is down.
   */
  if (!caps.conditional.attachedTpSl) {
    note(
      '该所的计划委托本就挂不出原生附带，「单档仍走原生」这一段在这边无从验起（跳过）',
    );
  } else {
    const [singleTpl] = await db
      .insert(tpslTemplates)
      .values({
        userId,
        name: `smoke-plan-native-${Date.now()}`,
        scope: 'perp',
        // The rule list (#1491 phase ④), the same strategy
        ...perpRuleListColumns({
          takeProfit: {
            triggerType: 'market_trigger',
            value: '10',
            execution: 'market',
          },
          stopLoss: {
            triggerType: 'market_trigger',
            value: '3',
            execution: 'market',
          },
        }),
      })
      .returning();
    if (!singleTpl) throw new Error('单档策略建不出来');
    nativeTemplateId = singleTpl.id;

    const nativePlaced = await placePerpPlanOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side: 'buy',
      quantity: qty,
      triggerPrice: trigger,
      triggerSource: 'last',
      execution: 'market',
      marginMode: 'cross',
      templateId: singleTpl.id,
    });
    check(
      'ok' in nativePlaced && nativePlaced.ok,
      '单档策略的计划委托挂得出去',
      'ok' in nativePlaced && nativePlaced.ok
        ? nativePlaced.result.planOrderId
        : JSON.stringify(nativePlaced),
    );
    if ('ok' in nativePlaced && nativePlaced.ok) {
      planOrderId = nativePlaced.result.planOrderId;
      check(
        nativePlaced.result.tpsl?.carrier === 'native',
        '单档 → carrier=native（原生附带，没有平台侧窗口）',
        `carrier=${nativePlaced.result.tpsl?.carrier ?? '-'}`,
      );
      const nativeLedger = await db.query.perpPlanOrderRequests.findFirst({
        where: and(
          eq(perpPlanOrderRequests.exchangeAccountId, account.id),
          eq(perpPlanOrderRequests.planOrderId, planOrderId),
        ),
        columns: { id: true },
      });
      const nativeLegs = nativeLedger
        ? await db.query.conditionalOrders.findMany({
            where: eq(conditionalOrders.planRequestId, nativeLedger.id),
          })
        : [];
      check(
        nativeLegs.length === 0,
        '一条平台腿都没建（原生那条路一行未改）',
        `${nativeLegs.length} 条`,
      );
      const nativeCanceled = await cancelPerpPlanOrder(userId, {
        exchange: EXCHANGE,
        symbol: SYMBOL,
        planOrderId,
      });
      check(
        'ok' in nativeCanceled && nativeCanceled.ok,
        '撤掉单档那张计划委托',
        JSON.stringify(nativeCanceled),
      );
      if ('ok' in nativeCanceled && nativeCanceled.ok) planOrderId = undefined;
    }
  }
  // ───── D: user cancels in the exchange app → sync-side reaping of orphan
  // platform legs (§6 item 2) ─────
  /**
   * This section simulates the path **completely invisible** within the
   * product: the user bypasses Hoko and cancels the plan order directly in
   * the exchange app. The cancel cascade is never invoked, and the legs stay
   * pending forever — and the carrier mutual exclusion gate counts pending
   * legs as "this direction already has platform protection", so the user can
   * never attach anything on this contract and direction again.
   *
   * The method is to **cancel directly via the adapter** (bypassing
   * cancelPerpPlanOrder, which cascades on the spot), then run a real sync
   * round and see whether reaping takes the legs down.
   */
  {
    console.log('\nD. 交易所侧撤单 → 同步收割孤儿平台腿');
    const [orphanTpl] = await db
      .insert(tpslTemplates)
      .values({
        userId,
        name: `smoke-plan-orphan-${Date.now()}`,
        scope: 'perp',
        // The rule list (#1491 phase ④), the same strategy
        ...perpRuleListColumns({
          stopLoss: {
            triggerType: 'market_trigger',
            value: '3',
            execution: 'market',
          },
          takeProfit: {
            triggerType: 'market_trigger',
            execution: 'staged',
            stages: [
              { value: '10', ratio: '50' },
              { value: '20', ratio: '50' },
            ],
          },
        }),
      })
      .returning();
    if (!orphanTpl) throw new Error('孤儿用策略建不出来');
    orphanTemplateId = orphanTpl.id;

    const orphanPlaced = await placePerpPlanOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side: 'buy',
      quantity: qty,
      triggerPrice: trigger,
      triggerSource: 'last',
      execution: 'market',
      marginMode: 'cross',
      templateId: orphanTpl.id,
    });
    check(
      'ok' in orphanPlaced && orphanPlaced.ok,
      '挂一张带平台腿的计划委托（待会儿绕过产品去撤）',
      'ok' in orphanPlaced && orphanPlaced.ok
        ? orphanPlaced.result.planOrderId
        : JSON.stringify(orphanPlaced),
    );
    if ('ok' in orphanPlaced && orphanPlaced.ok) {
      planOrderId = orphanPlaced.result.planOrderId;
      const orphanLedger = await db.query.perpPlanOrderRequests.findFirst({
        where: and(
          eq(perpPlanOrderRequests.exchangeAccountId, account.id),
          eq(perpPlanOrderRequests.planOrderId, planOrderId),
        ),
        columns: { id: true },
      });
      if (!orphanLedger) throw new Error('孤儿单的台账行没找到');
      ledgerId = orphanLedger.id;

      /**
       * Candidates have a 60s grace period (same as OCO_REAP_GRACE_MS): the
       * exchange's in-flight list has visibility delay, so a just-placed
       * order being "not in the list" means nothing. So we must really wait
       * it out — otherwise reaping doesn't touch a single leg, and the
       * assertions stay green and lie (memory `perp-gone-settle-done`: smoke
       * tests must rebuild the window by hand, otherwise they're no-ops).
       */
      note('等过 60s 宽限期（不等的话收割不会动，断言会绿着骗人）…');
      await new Promise((r) => setTimeout(r, 65_000));

      // **Bypass cancelPerpPlanOrder**: that path cascades leg cancellation
      // on the spot, so reaping wouldn't be tested
      const direct = getAdapter(EXCHANGE).createPrivateClient(
        decryptCredentials<ExchangeCredentials>(account),
      );
      try {
        await direct.cancelConditionalOrder(
          { exchange: EXCHANGE, marketType: 'perp', symbol: SYMBOL },
          planOrderId,
        );
        note(`已在交易所侧直接撤掉 ${planOrderId}（产品内毫不知情）`);
        planOrderId = undefined;
      } finally {
        await direct.close().catch(() => {});
      }

      const beforeSync = await db.query.conditionalOrders.findMany({
        where: eq(conditionalOrders.planRequestId, orphanLedger.id),
      });
      check(
        beforeSync.every((l) => l.status === 'pending'),
        '同步之前腿还都是 pending（产品内确实不知道单没了）',
        beforeSync.map((l) => `${l.kind}:${l.status}`).join(' '),
      );

      const synced = await syncPerpActivity(userId, EXCHANGE, {
        force: true,
        accountId: account.id,
      });
      check(!synced.error, '跑一轮真实同步', JSON.stringify(synced));

      const afterSync = await db.query.conditionalOrders.findMany({
        where: eq(conditionalOrders.planRequestId, orphanLedger.id),
      });
      check(
        afterSync.length > 0 && afterSync.every((l) => l.status === 'canceled'),
        '孤儿腿被同步侧收割（否则载体互斥闸门会永久挡住该方向的补挂）',
        afterSync.map((l) => `${l.kind}:${l.status}`).join(' '),
      );
      check(
        afterSync.every((l) => l.error === 'plan_canceled'),
        '收口带上了拒因',
      );
      ledgerId = undefined;
    }
  }

  // ───── C: really trigger once → OKX fast-path data chain (only with
  // --fill) ─────
  if (!FILL) {
    console.log(
      '\nC. 触发 → 快路径认领：**跳过**（加 --fill 才跑；它会真开一笔最小仓）',
    );
  } else {
    console.log('\nC. 触发 → 认领 → 激活 → 重锚（会真开仓，收尾自动平掉）');
    const [fillTpl] = await db
      .insert(tpslTemplates)
      .values({
        userId,
        name: `smoke-plan-fill-${Date.now()}`,
        scope: 'perp',
        // The rule list (#1491 phase ④), the same strategy
        ...perpRuleListColumns({
          takeProfit: {
            triggerType: 'market_trigger',
            execution: 'staged',
            stages: [
              { value: '10', ratio: '50' },
              { value: '20', ratio: '50' },
            ],
          },
          stopLoss: {
            triggerType: 'market_trigger',
            value: '3',
            execution: 'market',
          },
        }),
      })
      .returning();
    if (!fillTpl) throw new Error('触发用策略建不出来');
    fillTemplateId = fillTpl.id;

    /**
     * Trigger price hugging the current price **`--bps` above (default 1
     * basis point)**: a buy triggers on breaking upward, close enough to
     * really hit within minutes — if it doesn't hit, this section is a no-op
     * (memory `perp-gone-settle-done`: smoke tests must rebuild the window
     * by hand, otherwise they report a false green).
     */
    const bps = Number(
      process.argv
        .find((a) => a.startsWith('--bps='))
        ?.slice('--bps='.length) ?? 1,
    );
    const live = await getPublicClient(EXCHANGE, { simulated: true }).getTicker(
      {
        exchange: EXCHANGE,
        marketType: 'perp',
        symbol: SYMBOL,
      },
    );
    const px = Number(live.last ?? live.markPrice);
    const nearTrigger = (
      Math.round((px * (1 + bps / 10_000)) / meta.tickSize) * meta.tickSize
    ).toFixed(dp);

    const fillPlaced = await placePerpPlanOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side: 'buy',
      quantity: qty,
      triggerPrice: nearTrigger,
      triggerSource: 'last',
      execution: 'market',
      marginMode: 'cross',
      templateId: fillTpl.id,
    });
    check(
      'ok' in fillPlaced && fillPlaced.ok,
      `挂贴价计划委托 trigger=${nearTrigger}（现价 ${px}，+${bps}bp）`,
      'ok' in fillPlaced && fillPlaced.ok
        ? fillPlaced.result.planOrderId
        : JSON.stringify(fillPlaced),
    );
    if (!('ok' in fillPlaced && fillPlaced.ok)) {
      throw new Error('贴价计划委托没挂上');
    }
    planOrderId = fillPlaced.result.planOrderId;
    closeQty = qty;
    const fillLedger = await db.query.perpPlanOrderRequests.findFirst({
      where: and(
        eq(perpPlanOrderRequests.exchangeAccountId, account.id),
        eq(perpPlanOrderRequests.planOrderId, planOrderId),
      ),
    });
    if (!fillLedger) throw new Error('贴价单的台账行没找到');
    ledgerId = fillLedger.id;

    /**
     * **Run a sync round first so the snapshot sees this order** — not to
     * make the assertions look good, but to reproduce a production
     * precondition.
     *
     * Bitget claims triggered child orders by converging on "intent triple
     * + **just disappeared from the in-flight list this round**" (its child
     * orders don't carry our clientOid, so both id keys fail). And "just
     * disappeared" is computed as **the previous round's snapshot** minus
     * **this round's in-flight set** — a plan order never seen by any sync
     * round between placement and trigger never makes it into that
     * difference, so candidates fall back to the loose criterion, collide
     * with a pile of same-parameter historical rows on this account, aren't
     * unique, and fail closed without a claim.
     *
     * In production, scheduled sync runs every 60s (from step 4 on,
     * "accounts with in-flight plan orders" also join the scan set), so a
     * resting plan order is bound to be seen. In the smoke test only a
     * minute passes between placement and trigger; without this extra
     * round we'd be testing a timing that doesn't exist in production. The
     * first run on 2026-09-14 tripped on exactly this.
     */
    await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account.id,
    });
    note(
      '已跑一轮同步让快照记住这张单（Bitget 的意图匹配靠「本轮刚消失」收敛）',
    );

    /**
     * Wait for trigger: **poll the very method the fast path uses** — what
     * this section proves is that it returns `ordIdList` after a real
     * trigger. Poll interval set to 10s (that endpoint allows 20 per 2s,
     * plenty).
     */
    const client = getAdapter(EXCHANGE).createPrivateClient(
      decryptCredentials<ExchangeCredentials>(account),
    );
    /**
     * Only OKX has a fast path (Bitget can't be asked for child orders; it
     * claims via api sync's intent matching)
     */
    const fastPath = typeof client.getConditionalOrderChildren === 'function';
    try {
      /**
       * Wait for trigger: **judge by position**, works for both exchanges
       * (the fast path's `ordIdList` is OKX-only). The position going from 0
       * to something means that market plan order really triggered and
       * filled.
       */
      const deadline = Date.now() + 8 * 60_000;
      let triggered = false;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10_000));
        const held = (await client.getPositions('perp')).find(
          (pp) => pp.ref.symbol === SYMBOL && pp.marginMode === 'cross',
        );
        process.stdout.write(
          `\r     等触发… 全仓多头 ${held?.quantity ?? 0}（${Math.round((deadline - Date.now()) / 1000)}s）   `,
        );
        if (Number(held?.quantity ?? 0) > 0) {
          triggered = true;
          break;
        }
      }
      process.stdout.write('\n');
      check(
        triggered,
        '计划委托在交易所侧触发并成交（仓位从 0 变成有）',
        triggered
          ? ''
          : '等待窗内没打到（行情太平）——不是代码问题，加大 --bps 或重跑',
      );
      if (triggered) {
        // Keep a copy of the exchange-side id first: planOrderId gets cleared
        // below (already triggered, no need to cancel), while the fast path
        // still needs it to ask for child orders
        const planOrderId2 = planOrderId;
        planOrderId = undefined;
        closeQty = qty;
        let claimedOk = false;
        if (fastPath) {
          /**
           * OKX: engine's fast path (§5.1) — ask for child orders itself and
           * claim on the spot
           */
          const found = await client.getConditionalOrderChildren?.(
            { exchange: EXCHANGE, marketType: 'perp', symbol: SYMBOL },
            planOrderId2,
          );
          check(
            !!found?.childOrderIds.length,
            'OKX 的 trigger 单触发后 ordIdList 真有值（快路径的全部前提）',
            found
              ? `state=${found.state} ordIdList=${found.childOrderIds.join(',')}`
              : '读不到',
          );
          const childId = found?.childOrderIds[0];
          if (childId) {
            const c = await client.getOrder(
              { exchange: EXCHANGE, marketType: 'perp', symbol: SYMBOL },
              { orderId: childId },
            );
            check(
              Number(c.filledQuantity) > 0,
              '按 ordIdList[0] getOrder 拿得到子单且有成交量',
              `${c.orderId} filled=${c.filledQuantity} @${c.avgFillPrice ?? '-'}`,
            );
            const outcome = await claimChildOrder(
              db,
              {
                id: account.id,
                userId,
                exchange: EXCHANGE,
                simulated: account.simulated,
              },
              { order: c, planRequestId: fillLedger.id },
            );
            check(
              outcome.claimed === 1,
              '共享认领内核把子单插进 orders（origin=exchange）',
              `claimed=${outcome.claimed} ledger=${outcome.ledgerAdvanced} legs=${outcome.legsBound}`,
            );
            check(outcome.ledgerAdvanced === 1, '台账推进到 triggered');
            check(
              outcome.legsBound === 3,
              '三条平台腿当场绑上源单',
              `legsBound=${outcome.legsBound}`,
            );
            claimedOk = outcome.claimed === 1;
          }
        } else {
          /**
           * Bitget: no fast path; claim via the **api sync path** (the third
           * key: converge on intent triple + "just disappeared this round").
           * Run two rounds — the fills endpoint is often slower than the
           * order history endpoint, so the first round may not claim
           * everything (same basis as smoke-claim-exchange-orders).
           */
          note('该所问不出子单，改跑 api 同步链路的认领（意图匹配）');
          for (let i = 0; i < 2; i++) {
            const out = await syncPerpActivity(userId, EXCHANGE, {
              force: true,
              accountId: account.id,
            });
            if (out.error) note(`同步 ${i + 1}：error=${out.error}`);
            await new Promise((r) => setTimeout(r, 3_000));
          }
          const ledgerNow = await db.query.perpPlanOrderRequests.findFirst({
            where: eq(perpPlanOrderRequests.id, fillLedger.id),
            columns: { status: true },
          });
          check(
            ledgerNow?.status === 'triggered',
            'api 同步把台账推进到 triggered（意图匹配认回了子单）',
            `status=${ledgerNow?.status}`,
          );
          const childRow = await db.query.orders.findFirst({
            where: eq(orders.planRequestId, fillLedger.id),
          });
          check(
            !!childRow && childRow.origin === 'exchange',
            '子单落成 origin=exchange 的委托行',
            childRow
              ? `${childRow.exchangeOrderId} filled=${childRow.filledQuantity}`
              : '没找到',
          );
          claimedOk = !!childRow;
        }

        const boundLegs = await db.query.conditionalOrders.findMany({
          where: eq(conditionalOrders.planRequestId, fillLedger.id),
        });
        check(
          claimedOk && boundLegs.every((l) => l.sourceOrderId !== null),
          '三条平台腿绑上源单（engine 下一轮巡库即可激活）',
          boundLegs
            .map((l) => `${l.kind}:${l.sourceOrderId ? 'bound' : '-'}`)
            .join(' '),
        );
        check(
          boundLegs.every((l) => l.sourceOrderId !== null),
          'source_order_id 逐条落到那张子单上',
          boundLegs
            .map((l) => `${l.kind}:${l.sourceOrderId ? 'bound' : '-'}`)
            .join(' '),
        );
        check(
          boundLegs.every((l) => l.revision === 1),
          '绑源单带 revision +1（并发的 amend CAS 该落空）',
        );
        check(
          boundLegs.every((l) => l.status === 'pending'),
          '绑源单不改状态（激活仍由 engine 按成交量判）',
        );

        /**
         * —— E: engine really activates the legs and re-anchors on the avg
         * fill price (second half of item ② in plan §8) ——
         *
         * **Drives only this run's legs, without starting the whole
         * engine.** The reason is scope narrowing (memory
         * `scoped-sweeps-not-blanket`): `ConditionalOrderMonitor.start()`
         * sweeps **the whole DB's** active conditional orders, and the dev
         * DB holds dozens of other people's option legs — any active ones
         * whose trigger condition is already met would really send close
         * orders on other people's demo accounts. A smoke test shouldn't
         * spill over like that.
         *
         * It runs **the production code itself** (real
         * `ConditionalOrderMonitor` + real `ConditionalExecutor`, real
         * `checkActivation`), only bypassing the 3-second timer and swapping
         * the tracked rows for ours.
         */
        const { PriceBus } = await import(
          '../../engine/src/market-data/price-bus'
        );
        const { ConditionalExecutor } = await import(
          '../../engine/src/conditional-orders/executor'
        );
        const { ConditionalOrderMonitor } = await import(
          '../../engine/src/conditional-orders/monitor'
        );
        const monitor = new ConditionalOrderMonitor(
          new PriceBus(),
          new ConditionalExecutor(),
        );
        const engineAccount = await db.query.exchangeAccounts.findFirst({
          where: eq(exchangeAccounts.id, account.id),
        });
        for (const leg of boundLegs) {
          // checkActivation is private: the smoke test deliberately reaches
          // in, so as to drive only this one leg
          await (
            monitor as unknown as {
              checkActivation: (t: unknown, a: unknown) => Promise<void>;
            }
          ).checkActivation(
            {
              row: leg,
              state: leg.state ?? {},
              unsubs: [],
              executing: false,
              lastStatePersist: 0,
              cycleAttempts: 0,
              rearms: 0,
              rearmUntil: 0,
              entryWaits: 0,
            },
            engineAccount,
          );
        }
        const activated = await db.query.conditionalOrders.findMany({
          where: eq(conditionalOrders.planRequestId, fillLedger.id),
        });
        check(
          activated.every((l) => l.status === 'active'),
          'engine 把三条腿激活（源单有成交量 → pending → active）',
          activated.map((l) => `${l.kind}:${l.status}`).join(' '),
        );
        /**
         * Re-anchoring: a leg is anchored at the **trigger price** when
         * built (the best estimate of the fill price at that moment), and
         * switched to the **real avg fill price** on activation. Without
         * re-anchoring "SL −3%" is computed off the trigger price, while
         * the real entry is the avg fill price — the larger the slippage of
         * a market trigger, the further off this line drifts.
         */
        /**
         * The avg fill price comes from the **local child order row**, not
         * the `child` variable above: only one of the two claim paths (fast
         * path / api sync) has it, and the re-anchoring section must verify
         * both.
         */
        const srcRow = await db.query.orders.findFirst({
          where: eq(orders.planRequestId, fillLedger.id),
          columns: { avgFillPrice: true },
        });
        const avg = Number(srcRow?.avgFillPrice ?? 0);
        const rescaled = activated.filter((l) => {
          const anchor = Number(
            (l.spec as { anchorPremium?: string }).anchorPremium ?? 0,
          );
          return anchor > 0 && Math.abs(anchor - avg) / avg < 1e-6;
        });
        check(
          avg > 0 && rescaled.length === activated.length,
          '触发价按成交均价重锚（锚点从触发价换成真实成交均价）',
          `成交均价 ${srcRow?.avgFillPrice} / 锚点 ${activated
            .map((l) => (l.spec as { anchorPremium?: string }).anchorPremium)
            .join(',')}`,
        );
      }
    } finally {
      await client.close().catch(() => {});
    }
  }
} catch (e) {
  failed++;
  console.log(`  ❌ 冒烟中断：${e instanceof Error ? e.message : e}`);
} finally {
  console.log('\n收尾');
  // Cancel only the one placed this run (never "cancel all of the account's
  // in-flight orders")
  if (planOrderId) {
    const r = await cancelPerpPlanOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      planOrderId,
    }).catch((e) => ({ ok: false, error: String(e) }));
    note(`兜底撤单 ${planOrderId}：${JSON.stringify(r)}`);
  }
  // If legs are still resting (when the cancel failed), close them out on the
  // spot; don't leave pending legs for engine's DB sweep
  if (ledgerId) {
    const left = await db
      .update(conditionalOrders)
      .set({ status: 'canceled', error: 'smoke_cleanup' })
      .where(
        and(
          eq(conditionalOrders.planRequestId, ledgerId),
          inArray(conditionalOrders.status, ['pending', 'active']),
        ),
      )
      .returning({ id: conditionalOrders.id })
      .catch(() => []);
    if (left.length) note(`兜底收口残留腿 ${left.length} 条`);
  }
  /**
   * The position section C really opened: **close only this run's one**
   * (never "flatten the account", memory `scoped-sweeps-not-blanket` — the
   * smoke account still has someone else's isolated long sitting on it).
   *
   * **Deliberately bypasses `closePerpPosition`**, sending a reduceOnly
   * market order directly via the adapter. That product path's precondition
   * check reads the **local position snapshot**, while this position was
   * opened by the exchange at the moment of trigger with no sync run this
   * round — the snapshot either lacks it (`no_position`) or has only the
   * previous round's two old rows (`margin_mode_required` without naming
   * marginMode). Both runs on 2026-09-14 tripped on this, leaving the
   * position on the exchange to be closed by hand.
   *
   * Cleanup shouldn't depend on the freshness of the product read model: all
   * it needs is "close the 0.0002 I just opened".
   */
  if (closeQty) {
    const closer = getAdapter(EXCHANGE).createPrivateClient(
      decryptCredentials<ExchangeCredentials>(account),
    );
    try {
      const r = await closer.placeOrder({
        ref: { exchange: EXCHANGE, marketType: 'perp', symbol: SYMBOL },
        side: 'sell',
        type: 'market',
        quantity: closeQty,
        marginMode: 'cross',
        reduceOnly: true,
        clientOrderId: `smokeclose${Date.now()}`,
      });
      note(
        `兜底平仓 ${closeQty}（cross reduceOnly）：${r.orderId} ${r.status}`,
      );
    } catch (e) {
      note(`兜底平仓失败：${e instanceof Error ? e.message : e}`);
    }
    /**
     * **Whether it closed must be verified on the spot; failing counts as
     * a smoke failure.**
     *
     * The previous two runs both "reported one cleanup failure line, total
     * still 0 failures" — a green light that left a real position on the
     * exchange. Among a smoke test's duties, "leave nothing behind" matters
     * as much as the assertions.
     */
    try {
      const left = (await closer.getPositions('perp')).find(
        (p) => p.ref.symbol === SYMBOL && p.marginMode === 'cross',
      );
      check(
        !left || Number(left.quantity) === 0,
        '收尾把本次开出来的仓位平干净了（逐仓那条是别人的，不动）',
        left ? `残留 ${left.quantity}` : '无残留',
      );
    } catch (e) {
      check(
        false,
        '收尾核实仓位',
        `读不到：${e instanceof Error ? e.message : e}`,
      );
    }
    await closer.close().catch(() => {});
  }
  // Soft-delete the strategy (keeps attribution, same basis as in-product
  // deletion)
  for (const id of [
    templateId,
    nativeTemplateId,
    fillTemplateId,
    orphanTemplateId,
  ].filter(Boolean)) {
    await db
      .update(tpslTemplates)
      .set({ deletedAt: new Date() })
      .where(eq(tpslTemplates.id, id as string))
      .catch(() => {});
    note(`策略 ${id} 已软删`);
  }
}

console.log(`\n=== ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed === 0 ? 0 : 1);
