/**
 * Smoke test: **attached stop-loss triggers → child order claimed → one
 * "止损已触发" (stop-loss triggered) notification pushed**, run against a real
 * demo trading account.
 *
 * ## Which user report it verifies
 * "TP/SL set when placing the order; the stop-loss triggered but no stop-loss
 * notification was pushed" + "order history has no data for the close after
 * TP/SL". Both share one root cause: attached protection is executed **by the
 * exchange itself** — on trigger it generates an execution order to close the
 * position, and that order
 * - is not in the local `orders` table (we never sent it);
 * - on Bitget, both id keys fail (`clientOid` is an exchange-generated numeric
 *   id, and there is no `algoClOrdId`), and it is **not** in the plan order
 *   ledger either (an attached preset is not a standalone strategy order), so
 *   none of the first three keys can claim it back;
 * - so on our side there is neither an order row nor any notification.
 *
 * This change adds a **fourth key** (intent matching against the native
 * attached legs the parent order declared; see matchAttachedParent in
 * lib/claim-orders.ts) and **notify on claim** (notifyClaimed →
 * notifyExchangeTriggerExecuted). This script runs the whole chain for real.
 *
 * ## Stages
 * - **A (read-only, runs by default)**: the measured `delegateType` enum maps
 *   to the conditional order kind (`pos_loss_market` is not in the docs; see
 *   bitgetOrderKind), and the order history endpoint works.
 * - **B (`--fill`, really opens a position)**: create a temporary
 *   "stop-loss −0.3%" strategy → market-open a minimum position with it
 *   attached → wait for the exchange to stop it out → run sync → assert the
 *   child order lands as `origin='exchange'` and is matched to the parent,
 *   fill attribution goes back to hoko, and the notification is persisted with
 *   copy that says "止损" (stop-loss).
 *
 * ## Safety boundaries (same as smoke-claim-exchange-orders)
 * - Runs only on `simulated=true` accounts; asserted up front, exits otherwise;
 * - stage B uses the minimum orderable quantity; finally cleans up by **the
 *   ids recorded in this run** (close the leftover position, delete the
 *   temporary strategy), no DB-wide/account-wide sweeps (memory
 *   `scoped-sweeps-not-blanket`);
 * - never prints any key material.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/smoke-attached-tpsl-claim.ts \
 *     [bitget|okx] --account=<uuid> [--fill] [--pct=0.3] [--side=buy|sell] \
 *     [--symbol=ETH-USDT-PERP]
 */

import { randomUUID } from 'node:crypto';
import { schema } from '@hoko/db';
import type { ExchangeCredentials } from '@hoko/exchange-adapters';
import {
  bitgetOrderKind,
  bitgetTriggerLeg,
  getAdapter,
} from '@hoko/exchange-adapters';
import { and, desc, eq, gte, like } from 'drizzle-orm';
import { claimExchangeOrders } from '../src/lib/claim-orders';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { optionAdapterConfig } from '../src/lib/option-order';
import { syncPerpActivity } from '../src/lib/perp-activity';
import {
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { perpRuleListColumns } from './lib/rule-list-template';

const { exchangeAccounts, fills, notifications, orders, tpslTemplates } =
  schema;

const EXCHANGE = (process.argv[2] ?? 'bitget') as 'bitget' | 'okx';
/**
 * Defaults to BTC, can be changed (`--symbol=ETH-USDT-PERP`): the shared smoke
 * account permanently holds non-platform positions and plan orders on BTC, and
 * a `--fill` run would hit them (both the carrier mutual-exclusion gate and
 * other-client sell order occupancy count them) — the script must not touch
 * those (memory scoped-sweeps-not-blanket), so run on a clean contract.
 */
const SYMBOL =
  process.argv
    .find((a) => a.startsWith('--symbol='))
    ?.slice('--symbol='.length) ?? 'BTC-USDT-PERP';
const FILL = process.argv.includes('--fill');
/**
 * Stop-loss distance (%). Must be close enough to actually be hit within a
 * few minutes — if it isn't hit, this stage just idles
 */
const SL_PCT =
  process.argv.find((a) => a.startsWith('--pct='))?.slice('--pct='.length) ??
  '0.3';
/**
 * Open direction. **Defaults to long, but what really decides success is
 * "which way the market is moving"** — the stop-loss must be hit for all later
 * assertions to be verified, and only opening against the current move gets
 * it hit. In a flat/favorable market this stage idles into a red "not hit";
 * that is not a code problem (the script says so plainly) — rerun with the
 * other side.
 */
const SIDE = (process.argv
  .find((a) => a.startsWith('--side='))
  ?.slice('--side='.length) ?? 'buy') as 'buy' | 'sell';

let pass = 0;
let failed = 0;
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
 * Smoke tests must name the account row (memory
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
// Redundant assertion: the where above already restricts this; this line is
// the last gate for "never run on live"
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(1);
}
const userId = account.userId;
/**
 * The client must carry the adapter config (Broker Code) just like the
 * **product path**. Omitting it isn't omitting an optional: OKX's Broker Code
 * is the clOrdId prefix, and the report side relies on it to strip back the
 * pure business id; without it we only read the prefixed `algoClOrdId` — the
 * first claim key doesn't match, and the smoke test reports it as "claim
 * failed", which after long digging turns out to be the script differing from
 * production (hit in a 2026-09-15 run).
 */
const client = getAdapter(EXCHANGE).createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  optionAdapterConfig(EXCHANGE),
);
console.log(`=== ${EXCHANGE} 模拟盘 account=${account.id} ===\n`);

const started = Date.now();
/**
 * Temporary strategy created in this run: deleted in finally, never left in
 * the user's strategy list
 */
let templateId: string | undefined;
/** Position opened in this run: closed as a fallback in finally */
let opened = false;

try {
  // ──────────── A: kind mapping and history endpoint (read-only) ────────────
  console.log('A. 子单性质映射与历史委托端点（只读）');
  const history = await client.getOrderHistory?.({
    since: Date.now() - 7 * 86_400_000,
    type: 'perp',
  });
  check(
    Array.isArray(history),
    '历史委托拉得回来',
    `${history?.length ?? 0} 行`,
  );
  const triggers = (history ?? []).filter((o) => o.kind === 'trigger');
  note(
    `其中条件单触发的子单 ${triggers.length} 行；带腿别（止盈/止损）的 ${
      (history ?? []).filter((o) => o.triggerLeg).length
    } 行`,
  );
  if (EXCHANGE === 'bitget') {
    /**
     * The **measured basis** for this fix, hitting the mapping function
     * directly: the child order produced when a Bitget attached preset
     * stop-loss triggers has `delegateType` `pos_loss_market` — yet the docs
     * say `position_stop_loss_market`. The docs' prefix table can't classify
     * it, `kind` ends up undefined, and the first claim criterion ("this is a
     * child order triggered by a conditional order") never holds.
     *
     * The assertion targets the pure function, not "whether history has such
     * a row": the latter depends on what this account has run before, and
     * without one it degrades to idling — and an idle green light is worse
     * than no check at all.
     */
    check(
      bitgetOrderKind({ delegateType: 'pos_loss_market' }) === 'trigger',
      '实测枚举 pos_loss_market 判成条件单触发（文档里没有这个值）',
    );
    check(
      bitgetTriggerLeg({ delegateType: 'pos_loss_market' }) === 'sl' &&
        bitgetTriggerLeg({ delegateType: 'pos_profit_market' }) === 'tp',
      '腿别（止损 / 止盈）也从 delegateType 判得出来——通知文案要它',
    );
    note(
      `本账户历史里带腿别的行：${
        (history ?? [])
          .filter((o) => o.triggerLeg)
          .map((o) => o.triggerLeg)
          .join(',') || '（无）'
      }`,
    );
  }

  // ─────── B: attached stop-loss → real trigger → claim + notification ───────
  if (!FILL) {
    console.log(
      '\nB. 随单附带止损触发 → 认领 + 通知：**跳过**（加 --fill 才跑；它会真开一笔最小仓）',
    );
  } else {
    console.log(
      '\nB. 随单附带止损触发 → 认领 + 通知（会真开仓，收尾自动平掉）',
    );

    const existing = (await client.getPositions('perp')).find(
      (p) => p.ref.symbol === SYMBOL && Number(p.quantity) > 0,
    );
    if (existing) {
      // This stage relies entirely on "position goes to zero = stop-loss hit"
      // to detect the trigger; an existing position would break that check
      console.error(
        `该账户 ${SYMBOL} 上已有持仓（${existing.side} ${existing.quantity}），请先平掉再跑`,
      );
      process.exit(1);
    }

    const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
    const lot = meta.lotSize || meta.minTradeSize;
    const lotDp = String(lot).split('.')[1]?.length ?? 0;
    const ticker = await getPublicClient(EXCHANGE, {
      simulated: true,
    }).getTicker({ exchange: EXCHANGE, marketType: 'perp', symbol: SYMBOL });
    const last = Number(ticker.last ?? ticker.markPrice);
    // Bitget has a 5 USDT minimum notional; use 8 USDT for headroom (same as
    // smoke-claim-exchange-orders)
    const qty = (
      Math.max(meta.minTradeSize, Math.ceil(8 / last / lot) * lot) +
      Number.EPSILON
    ).toFixed(lotDp);

    /**
     * Temporary strategy: a single **very close** market stop-loss. Don't use
     * the user's existing strategies — their distances are set for real
     * trading (3%/5%), won't be hit within minutes, and the whole stage would
     * idle into a false green.
     */
    templateId = randomUUID();
    await db.insert(tpslTemplates).values({
      id: templateId,
      userId,
      name: `smoke 随单止损 ${SL_PCT}%`,
      scope: 'perp',
      mode: 'all',
      // The rule list (#1491 phase ④): single-leg rows are refused at placement
      ...perpRuleListColumns({
        stopLoss: {
          triggerType: 'market_trigger',
          value: SL_PCT,
          execution: 'market',
        },
      }),
      isDefault: false,
      version: 1,
    });
    note(`临时策略 ${templateId}（止损 −${SL_PCT}%，市价执行）`);

    const placed = await placePerpOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side: SIDE,
      type: 'market',
      quantity: qty,
      marginMode: 'cross',
      leverage: 3,
      templateId,
    });
    const ok = 'ok' in placed && placed.ok;
    check(
      ok,
      `市价${SIDE === 'buy' ? '开多' : '开空'} ${qty} ${SYMBOL}，随单附带止损 ${SL_PCT}%`,
      ok
        ? `${placed.result.exchangeOrderId} @${placed.result.avgFillPrice ?? '-'}`
        : JSON.stringify(placed),
    );
    if (!ok) throw new Error('开仓失败，后续无从验起');
    opened = true;
    const localOrderId = placed.result.orderId;
    const legs = placed.result.tpsl?.attached ?? [];
    check(
      legs.some((l) => l.leg === 'stopLoss'),
      '回执里带着申报出去的止损腿（认领的第四把钥匙就读这一列）',
      legs
        .map((l) => `${l.leg}@${l.triggerPrice}/${l.registered ?? '未核实'}`)
        .join(' '),
    );
    const row = await db.query.orders.findFirst({
      where: eq(orders.id, localOrderId),
      columns: { exchangeAccountId: true },
    });
    check(
      row?.exchangeAccountId === account.id,
      '下单落到了指认的那个账户行上（否则下面的断言查的是别人的数据）',
      `${row?.exchangeAccountId}`,
    );

    // Wait for the trigger: position going to zero means the stop-loss was hit
    const DEADLINE = Date.now() + 10 * 60_000;
    let triggered = false;
    while (Date.now() < DEADLINE) {
      await new Promise((r) => setTimeout(r, 15_000));
      const pos = await client.getPositions('perp');
      const held = Number(
        pos.find((p) => p.ref.symbol === SYMBOL)?.quantity ?? 0,
      );
      process.stdout.write(
        `\r     等止损触发… 剩余仓位 ${held}（${Math.round((DEADLINE - Date.now()) / 1000)}s）   `,
      );
      if (held <= 0) {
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
        : '等待窗内没打到（行情太平），下面的断言无从验起——加大 --pct 反而更难打到，减小它再跑',
    );

    if (triggered) {
      opened = false;
      // Run two sync rounds: the fills endpoint often lags the order history
      // endpoint, so only the second round claims everything
      for (let i = 0; i < 2; i++) {
        const out = await syncPerpActivity(userId, EXCHANGE, {
          force: true,
          accountId: account.id,
        });
        if (out.error) note(`同步 ${i + 1}：error=${out.error}`);
        await new Promise((r) => setTimeout(r, 3_000));
      }
      // The cursor may already have been pushed past by sync; fire one more
      // claim (idempotent; a unique-key hit is skipped)
      await claimExchangeOrders(
        (await db.query.exchangeAccounts.findFirst({
          where: eq(exchangeAccounts.id, account.id),
        })) ?? account,
        client,
        'perp',
      );

      const child = await db.query.orders.findFirst({
        where: and(
          eq(orders.exchangeAccountId, account.id),
          eq(orders.origin, 'exchange'),
          gte(orders.createdAt, new Date(started)),
        ),
        orderBy: desc(orders.createdAt),
      });
      check(
        child !== undefined,
        '交易所代发的止损执行单被认领进 orders（历史委托里从此看得到这笔平仓）',
        child
          ? `${child.exchangeOrderId} ${child.side} ${child.filledQuantity}@${child.avgFillPrice ?? '-'} kind=${child.execKind ?? '-'}`
          : '一行都没有',
      );
      check(
        child?.parentOrderId === localOrderId,
        // Which key matches varies by exchange: OKX uses algoClOrdId on the
        // child order (the first key); Bitget lacks that field and can only
        // intent-match the attached legs the parent declared (the fourth key).
        // The assertion only checks the outcome — whether attribution is
        // right, regardless of which key was used
        '认到了主单（OKX 走 algoClOrdId / Bitget 走附带腿意图匹配）',
        `parent=${child?.parentOrderId ?? '-'} 期望=${localOrderId}`,
      );

      if (child?.exchangeOrderId) {
        const childFills = await db.query.fills.findMany({
          where: and(
            eq(fills.exchangeAccountId, account.id),
            eq(fills.exchangeOrderId, child.exchangeOrderId),
          ),
        });
        check(
          childFills.length > 0 && childFills.every((f) => f.source === 'hoko'),
          '这笔平仓的成交归属回到 hoko（此前被打成他端成交、默认看不到）',
          `${childFills.length} 笔，source=${[...new Set(childFills.map((f) => f.source))].join(',')}`,
        );
      }

      const note_ = await db.query.notifications.findFirst({
        where: and(
          eq(notifications.userId, userId),
          like(notifications.dedupeKey, 'tpsl:exchange-exec:%'),
          gte(notifications.createdAt, new Date(started)),
        ),
        orderBy: desc(notifications.createdAt),
      });
      check(
        note_ !== undefined,
        '推了一条通知出去（用户反馈的「止损触发但没有推送止损消息」）',
        note_ ? `${note_.title} / ${note_.body ?? ''}` : '一条都没有',
      );
      check(
        (note_?.title ?? '').includes('止损'),
        '文案说的是「止损」而不是含糊的「条件单触发」',
        note_?.title ?? '-',
      );
      check(
        note_?.category === 'tpsl' && note_?.url === '/perps',
        '分类与落地页正确（tpsl / /perps）',
        `${note_?.category} ${note_?.url}`,
      );
    }
  }
} finally {
  console.log('\n收尾');
  if (opened) {
    const closed = await closePerpPosition(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      positionSide: SIDE === 'buy' ? 'long' : 'short',
      marginMode: 'cross',
      execution: 'market',
    }).catch((e) => ({ error: String(e) }));
    note(`平掉本次开的仓：${JSON.stringify(closed).slice(0, 160)}`);
  }
  if (templateId) {
    /**
     * **Soft delete** rather than DELETE: the order row records it in
     * `orders.template_id` (strategy attribution, used for grouping by
     * strategy in reviews), so a hard delete hits the foreign key. Soft delete
     * follows the same path as "删除策略" (Delete strategy) in the product — it
     * no longer appears in the list, and historical attribution still resolves.
     */
    await db
      .update(tpslTemplates)
      .set({ deletedAt: new Date() })
      .where(eq(tpslTemplates.id, templateId));
    note(`临时策略已软删 ${templateId}`);
  }
  await client.close().catch(() => {});
}

console.log(`\n=== ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed > 0 ? 1 : 0);
