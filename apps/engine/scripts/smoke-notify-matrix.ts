/**
 * Smoke test: send one of **every engine-side notification scenario**, with
 * real DB writes and real Telegram sends.
 *
 * Usage: bun --env-file=.env run apps/engine/scripts/smoke-notify-matrix.ts
 *
 * Division of labor with `smoke-conditional-notify.ts`: that script verifies
 * the **trigger chain** (CAS → executeClose → retry → close-out) works on
 * real OKX demo trading; this one verifies **copy and delivery** — what each
 * kind of event looks like, whether the PnL line is right, whether the
 * message really reached Telegram. So it doesn't touch the exchange and calls
 * the named functions in `lib/notify-events` directly.
 *
 * ## Criteria
 * 1. Each scenario persists exactly one row in `notifications` (unique
 *    dedupe key);
 * 2. The body contains / omits the PnL line as expected (**when it can't be
 *    computed, not a word**);
 * 3. Scenarios with a grouping key persist one row in
 *    `telegram_thread_anchors` — the only evidence obtainable in code that
 *    "the message really went out" (`fanoutTelegram` writes the anchor only
 *    on `outcome.ok`; raw in the SDK's return object is always null and
 *    proves nothing else; see telegram.ts);
 * 4. After everything runs, `telegram_bindings` still has `failure_count` 0
 *    and `last_error_at` empty — a delivery failure would change them; this
 *    is the only fallback criterion for the scenarios without a grouping key.
 *
 * Deletes every row this script created when done (notification rows, anchor
 * rows, temporary position snapshots). The Telegram messages are left for
 * people to look at.
 */
import { schema } from '@hoko/db';
import {
  claimedChildPositionThread,
  perpPositionKey,
  positionThreadKey,
  resolvePositionThreadKey,
  warmTelegramOutbound,
} from '@hoko/notifications';
import { and, eq, inArray, like } from 'drizzle-orm';
import { db } from '../src/lib/db';
import {
  notifyConditionalExecuted,
  notifyConditionalExpired,
  notifyConditionalFailed,
  notifyCopyFailure,
  notifyExchangeTriggerExecuted,
  notifyLiquidationRisk,
} from '../src/lib/notify-events';

const {
  notifications,
  perpPositionEpochs,
  perpPositions,
  telegramThreadAnchors,
} = schema;

const RUN = Date.now().toString(36);
/**
 * A contract name that can't collide with real positions yet is still
 * recognized by the USD-quoted check (BASE-QUOTE-PERP)
 */
const SYMBOL = 'SMOKE-USDT-PERP';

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

const bindingRow = await db.query.telegramBindings.findFirst({
  where: eq(schema.telegramBindings.enabled, true),
});
if (!bindingRow) {
  console.error('没有启用中的 Telegram 绑定，外发那一半就测不了了');
  process.exit(1);
}
// Rebound so the hoisted function declarations below see it non-null
const binding = bindingRow;
const userId = binding.userId;
const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(schema.exchangeAccounts.userId, userId),
    eq(schema.exchangeAccounts.status, 'active'),
  ),
});
if (!account) {
  console.error('该用户没有绑定中的交易所账户');
  process.exit(1);
}
const acct = {
  exchange: account.exchange,
  apiKeyMasked: account.apiKeyMasked,
  simulated: account.simulated,
};

console.log(
  `=== engine 通知全场景冒烟 run=${RUN} user=${userId} telegram=${binding.displayName} account=${account.exchange}${account.simulated ? '(模拟盘)' : ''} ===\n`,
);

/**
 * Warm up outbound (the SDK must initialize before its first send; without
 * waiting, assertions run while messages are still in the queue)
 */
warmTelegramOutbound();
await new Promise((r) => setTimeout(r, 3_000));

const rowOf = (dedupeKey: string) =>
  db.query.notifications.findFirst({
    where: and(
      eq(notifications.userId, userId),
      eq(notifications.dedupeKey, dedupeKey),
    ),
  });
const anchorOf = (threadKey: string) =>
  db.query.telegramThreadAnchors.findFirst({
    where: and(
      eq(telegramThreadAnchors.chatId, binding.chatId),
      eq(telegramThreadAnchors.threadKey, threadKey),
    ),
  });

/**
 * One scenario: send → assert persisted → assert body → assert delivered
 * (when there's a grouping key)
 */
async function scenario(
  label: string,
  dedupeKey: string,
  emit: () => Promise<void>,
  expectations: {
    titleHas?: string;
    bodyHas?: string[];
    bodyHasNot?: string[];
    threadKey?: string;
  } = {},
): Promise<void> {
  console.log(`【${label}】`);
  await emit();
  const row = await rowOf(dedupeKey);
  check(
    '落库',
    Boolean(row),
    row ? `${row.title}｜${row.body?.split('\n')[0]}` : dedupeKey,
  );
  if (!row) return;
  if (expectations.titleHas) {
    check(
      `标题含「${expectations.titleHas}」`,
      row.title.includes(expectations.titleHas),
    );
  }
  for (const text of expectations.bodyHas ?? []) {
    check(`正文含「${text}」`, (row.body ?? '').includes(text), row.body ?? '');
  }
  for (const text of expectations.bodyHasNot ?? []) {
    check(
      `正文不含「${text}」`,
      !(row.body ?? '').includes(text),
      row.body ?? '',
    );
  }
  /**
   * Whether this send errored. `last_error_at` is cleared by **the next
   * success** (that part of emit.ts), so reading it only counts right after
   * the send — which is also why the final "overall check" only sees the last
   * result, and scenarios without a grouping key rely entirely on this.
   */
  const sent = await db.query.telegramBindings.findFirst({
    where: eq(schema.telegramBindings.id, binding.id),
  });
  check(
    'Telegram 这一发没有报错',
    !sent?.lastErrorAt,
    sent?.lastErrorAt ? `lastErrorAt=${sent.lastErrorAt.toISOString()}` : '',
  );
  if (expectations.threadKey) {
    // Several scenarios share one thread, so the anchor below only proves
    // delivery for the first of them; which thread a row went on is checked
    // on the row itself
    check(
      `归入线程 ${expectations.threadKey}`,
      row.threadKey === expectations.threadKey,
      row.threadKey ?? '(未分组)',
    );
    const anchor = await anchorOf(expectations.threadKey);
    check(
      'Telegram 已投递（锚点落库）',
      Boolean(anchor),
      `message_id=${anchor?.messageId}`,
    );
  }
  console.log('');
}

/**
 * Temporary position rounds (perp_position_epochs, #1346): every position
 * notice resolves its thread through the slot's round, so each slot the
 * scenarios speak for gets one. Without them the alerts would go out
 * ungrouped and the "delivered" check (an anchor row) would have nothing to
 * look at.
 * - a Hoko-opened round: notices reply under the opening order's thread;
 * - a legacy round (held before rounds existed): the epoch thread.
 */
const OPEN_THREAD = `order:smoke-${RUN}-open`;
const LIQ_KEY = `smoke-${RUN}:${SYMBOL}:long:cross`;
const LIQ_LEGACY_KEY = `smoke-${RUN}b:${SYMBOL}:long:cross`;
const LIQ_LEGACY_EPOCH = new Date();
const CHILD_KEY = perpPositionKey(account.id, SYMBOL, 'long', 'cross');
await db.insert(perpPositionEpochs).values([
  {
    positionKey: LIQ_KEY,
    epoch: new Date(),
    origin: 'hoko',
    anchorThreadKey: OPEN_THREAD,
  },
  {
    positionKey: LIQ_LEGACY_KEY,
    epoch: LIQ_LEGACY_EPOCH,
    origin: 'legacy',
  },
  {
    positionKey: CHILD_KEY,
    epoch: new Date(),
    origin: 'hoko',
    anchorThreadKey: OPEN_THREAD,
  },
]);

// Temporary position snapshot: PnL for the exchange-placed child order takes
// the entry price from the snapshot (see positionCloseBasis)
await db.insert(perpPositions).values({
  userId,
  exchangeAccountId: account.id,
  exchange: account.exchange,
  symbol: SYMBOL,
  side: 'long',
  marginMode: 'cross',
  data: {
    ref: { exchange: account.exchange, marketType: 'perp', symbol: SYMBOL },
    side: 'long',
    quantity: '2',
    entryPrice: '3000',
    markPrice: '3100',
    unrealizedPnl: '200',
    marginMode: 'cross',
    ts: Date.now(),
  },
});

try {
  // ---- 1. Platform leg: TP executed (market fully filled, PnL +) ----
  await scenario(
    '1 · 止盈已执行（市价成交）',
    `tpsl:done:c-${RUN}-1:1:o-${RUN}-1`,
    () =>
      notifyConditionalExecuted({
        userId,
        conditionalId: `c-${RUN}-1`,
        revision: 1,
        kind: 'tp',
        symbol: SYMBOL,
        marketType: 'perp',
        localOrderId: `o-${RUN}-1`,
        triggerPrice: 3100,
        filledBase: '2',
        positionSide: 'long',
        entryPrice: '3000',
        avgFillPrice: '3100',
        threadKey: `order:smoke-${RUN}-1`,
        account: acct,
      }),
    {
      titleHas: '止盈已执行',
      bodyHas: ['已成交 2', '本笔盈亏 +200.0000 USDT（价格'],
      threadKey: `order:smoke-${RUN}-1`,
    },
  );

  // ---- 2. Platform leg: SL executed (loss, sign must be negative) ----
  await scenario(
    '2 · 止损已执行（亏损）',
    `tpsl:done:c-${RUN}-2:1:o-${RUN}-2`,
    () =>
      notifyConditionalExecuted({
        userId,
        conditionalId: `c-${RUN}-2`,
        revision: 1,
        kind: 'sl',
        symbol: SYMBOL,
        marketType: 'perp',
        localOrderId: `o-${RUN}-2`,
        triggerPrice: 2900,
        filledBase: '2',
        positionSide: 'long',
        entryPrice: '3000',
        avgFillPrice: '2900',
        threadKey: `order:smoke-${RUN}-2`,
        account: acct,
      }),
    {
      titleHas: '止损已执行',
      bodyHas: ['本笔盈亏 -200.0000 USDT'],
      threadKey: `order:smoke-${RUN}-2`,
    },
  );

  // ---- 3. Platform leg: limit TP placed but unfilled (no fill price
  // → no PnL) ----
  await scenario(
    '3 · 止盈已执行（限价挂出，未成交）',
    `tpsl:done:c-${RUN}-3:1:o-${RUN}-3`,
    () =>
      notifyConditionalExecuted({
        userId,
        conditionalId: `c-${RUN}-3`,
        revision: 1,
        kind: 'tp',
        symbol: SYMBOL,
        marketType: 'perp',
        localOrderId: `o-${RUN}-3`,
        triggerPrice: 3100,
        positionSide: 'long',
        entryPrice: '3000',
        threadKey: `order:smoke-${RUN}-3`,
        account: acct,
      }),
    {
      bodyHas: ['委托已挂出，等待成交'],
      bodyHasNot: ['盈亏'],
      threadKey: `order:smoke-${RUN}-3`,
    },
  );

  // ---- 4. Platform leg: plan order executed (opening, no PnL) ----
  await scenario(
    '4 · 计划委托已执行（开仓）',
    `tpsl:done:c-${RUN}-4:1:o-${RUN}-4`,
    () =>
      notifyConditionalExecuted({
        userId,
        conditionalId: `c-${RUN}-4`,
        revision: 1,
        kind: 'entry',
        symbol: SYMBOL,
        marketType: 'perp',
        localOrderId: `o-${RUN}-4`,
        triggerPrice: 3050,
        filledBase: '2',
        avgFillPrice: '3050',
        threadKey: `order:smoke-${RUN}-4`,
        account: acct,
      }),
    {
      titleHas: '计划委托已执行',
      bodyHasNot: ['盈亏'],
      threadKey: `order:smoke-${RUN}-4`,
    },
  );

  // ---- 5. Platform leg: timed close executed + follow-up failure
  // warning line ----
  await scenario(
    '5 · 定时平仓已执行（善后失败）',
    `tpsl:done:c-${RUN}-5:1:o-${RUN}-5`,
    () =>
      notifyConditionalExecuted({
        userId,
        conditionalId: `c-${RUN}-5`,
        revision: 1,
        kind: 'timed_close',
        symbol: SYMBOL,
        marketType: 'perp',
        localOrderId: `o-${RUN}-5`,
        filledBase: '1',
        positionSide: 'long',
        entryPrice: '3000',
        avgFillPrice: '3012.5',
        postWorkFailed: true,
        threadKey: `order:smoke-${RUN}-5`,
        account: acct,
      }),
    {
      titleHas: '定时平仓已执行',
      bodyHas: ['本笔盈亏 +12.5000 USDT', '未能自动挂出'],
      threadKey: `order:smoke-${RUN}-5`,
    },
  );

  // ---- 6. Platform leg: execution failed (known reject reason +
  // keeps monitoring) ----
  await scenario(
    '6 · 止盈执行失败（继续监控）',
    `tpsl:fail:c-${RUN}-6:1:${Math.floor(Date.now() / (30 * 60_000))}`,
    () =>
      notifyConditionalFailed({
        userId,
        conditionalId: `c-${RUN}-6`,
        revision: 1,
        kind: 'tp',
        symbol: SYMBOL,
        marketType: 'perp',
        reason: 'no_liquidity',
        keepMonitoring: true,
        triggerPrice: 3100,
        threadKey: `order:smoke-${RUN}-6`,
        account: acct,
      }),
    {
      titleHas: '止盈执行失败',
      bodyHas: ['盘口暂时没有可成交的对手价', '系统仍在监控'],
      threadKey: `order:smoke-${RUN}-6`,
    },
  );

  // ---- 7. Platform leg: execution failed (unknown reject reason →
  // fallback copy + stops monitoring) ----
  await scenario(
    '7 · 止损执行失败（已停止）',
    `tpsl:fail:c-${RUN}-7:1:${Math.floor(Date.now() / (30 * 60_000))}`,
    () =>
      notifyConditionalFailed({
        userId,
        conditionalId: `c-${RUN}-7`,
        revision: 1,
        kind: 'sl',
        symbol: SYMBOL,
        marketType: 'perp',
        reason: 'some_unmapped_code',
        keepMonitoring: false,
        triggerPrice: 2900,
        threadKey: `order:smoke-${RUN}-7`,
        account: acct,
      }),
    {
      titleHas: '止损执行失败',
      // A reject reason outside the allowlist **never** puts upstream text in
      // the body (it may contain account fragments); use the fallback sentence
      bodyHas: ['交易所未接受这笔委托', '请手动检查持仓'],
      bodyHasNot: ['some_unmapped_code'],
      threadKey: `order:smoke-${RUN}-7`,
    },
  );

  // ---- 8. 30-minute suppression window for failure notifications ----
  console.log('【8 · 30 分钟抑制窗口】');
  await notifyConditionalFailed({
    userId,
    conditionalId: `c-${RUN}-7`,
    revision: 2,
    kind: 'sl',
    symbol: SYMBOL,
    marketType: 'perp',
    reason: 'no_position',
    keepMonitoring: false,
    account: acct,
  });
  const suppressed = await db.query.notifications.findMany({
    where: and(
      eq(notifications.userId, userId),
      like(notifications.dedupeKey, `tpsl:fail:c-${RUN}-7:%`),
    ),
  });
  check(
    '同一条腿 30 分钟内只发一条',
    suppressed.length === 1,
    `实际 ${suppressed.length} 条`,
  );
  console.log('');

  // ---------- 9. Plan order expired and voided ----------
  await scenario(
    '9 · 计划委托到期作废',
    `tpsl:expired:c-${RUN}-9`,
    () =>
      notifyConditionalExpired({
        userId,
        conditionalId: `c-${RUN}-9`,
        kind: 'entry',
        symbol: 'BTC-26DEC25-100000-C',
        marketType: 'option',
        triggerPrice: '0.0185',
        threadKey: `order:smoke-${RUN}-9`,
        account: acct,
      }),
    {
      titleHas: '计划委托已失效',
      bodyHas: ['合约已到期', '不会再下单'],
      threadKey: `order:smoke-${RUN}-9`,
    },
  );

  // ---------- 10. Liquidation alert ----------
  await scenario(
    '10 · 爆仓预警（缓冲消耗 70% 档）',
    `liq:smoke-${RUN}:${SYMBOL}:long:cross:70:${new Date().toISOString().slice(0, 10)}`,
    () =>
      notifyLiquidationRisk({
        userId,
        positionKey: LIQ_KEY,
        symbol: SYMBOL,
        bucketPct: 70,
        distancePct: 9.4,
        bufferUsedPct: 72.3,
        liquidationPrice: '2710.5',
        account: acct,
      }),
    {
      titleHas: '爆仓预警',
      bodyHas: ['保证金缓冲已消耗约 72%', '还有 9.4%', '2710.5'],
      threadKey: OPEN_THREAD,
    },
  );

  // ---- 10b. Liquidation alert · covered by an effective SL
  // (downgraded, only this one a day) ----
  await scenario(
    '10b · 爆仓预警（有效止损 → 降级档）',
    `liq:sl:smoke-${RUN}:${SYMBOL}:long:cross:${new Date().toISOString().slice(0, 10)}`,
    () =>
      notifyLiquidationRisk({
        userId,
        positionKey: LIQ_KEY,
        symbol: SYMBOL,
        bucketPct: 85,
        distancePct: 6.2,
        bufferUsedPct: 86.4,
        liquidationPrice: '2710.5',
        // The shape passing all five criteria (the judgement itself is pinned
        // by @hoko/position-risk's tests)
        protection: { effective: true, triggerPrice: 2850, flaws: [] },
        account: acct,
      }),
    {
      titleHas: '爆仓预警',
      bodyHas: ['你的止损在 2850', '会先于爆仓触发'],
      // The downgraded one doesn't urge "add margin": the user already did
      // what they should
      bodyHasNot: ['请补充保证金或减仓'],
      threadKey: OPEN_THREAD,
    },
  );

  // ---- 10c. Liquidation alert · SL placed but can't save it (every
  // bucket as usual + names the reason) ----
  await scenario(
    '10c · 爆仓预警（部分覆盖 → 正常档 + 点名原因）',
    `liq:smoke-${RUN}b:${SYMBOL}:long:cross:50:${new Date().toISOString().slice(0, 10)}`,
    () =>
      notifyLiquidationRisk({
        userId,
        positionKey: LIQ_LEGACY_KEY,
        symbol: SYMBOL,
        bucketPct: 50,
        distancePct: 18.3,
        bufferUsedPct: 52.1,
        liquidationPrice: '2710.5',
        protection: {
          effective: false,
          coveredPct: 30,
          flaws: ['partial_coverage'],
        },
        account: acct,
      }),
    {
      titleHas: '爆仓预警',
      bodyHas: ['只覆盖约 30% 的仓位', '请补充保证金或减仓'],
      threadKey: positionThreadKey(LIQ_LEGACY_KEY, LIQ_LEGACY_EPOCH),
    },
  );

  // ---- 11. Exchange-placed child order claimed by engine's fast path
  // (with PnL, entry price from the snapshot) ----
  await scenario(
    '11 · 交易所保护单已触发（engine 快路径）',
    `tpsl:exchange-exec:${account.id}:smoke-${RUN}-child`,
    async () =>
      notifyExchangeTriggerExecuted({
        userId,
        exchangeAccountId: account.id,
        symbol: SYMBOL,
        exchangeOrderId: `smoke-${RUN}-child`,
        reduceOnly: true,
        side: 'sell',
        filledQuantity: '2',
        avgFillPrice: '3150',
        // Protection on a Hoko-opened round: replies under its opening order
        positionThread: await resolvePositionThreadKey(db, CHILD_KEY),
        account: acct,
      }),
    {
      titleHas: '保护单已触发',
      bodyHas: ['交易所已按策略平仓 2 @ 3150', '本笔盈亏 +300.0000 USDT'],
      threadKey: OPEN_THREAD,
    },
  );

  // ---- 12. Exchange-placed entry child order (opening → no PnL) ----
  await scenario(
    '12 · 交易所计划委托已触发（建仓）',
    `tpsl:exchange-exec:${account.id}:smoke-${RUN}-entry`,
    async () =>
      notifyExchangeTriggerExecuted({
        userId,
        exchangeAccountId: account.id,
        symbol: SYMBOL,
        exchangeOrderId: `smoke-${RUN}-entry`,
        reduceOnly: false,
        side: 'buy',
        filledQuantity: '2',
        avgFillPrice: '3000',
        // The real claim path: an entry adding to the held Hoko round keeps
        // that round's anchor (the claimed row id only names its own thread
        // when it opens the round)
        positionThread: await claimedChildPositionThread(db, {
          slot: {
            exchangeAccountId: account.id,
            symbol: SYMBOL,
            side: 'long',
            marginMode: 'cross',
          },
          reduceOnly: false,
          filledQuantity: '2',
          claimedOrderId: `smoke-${RUN}-entry-row`,
          filledAt: Date.now(),
          placedAt: Date.now(),
        }),
        account: acct,
      }),
    {
      titleHas: '计划委托已触发',
      bodyHas: ['建仓'],
      bodyHasNot: ['盈亏'],
      threadKey: OPEN_THREAD,
    },
  );

  // ---- 13. Copy-trading failure (function in place, no in-app caller
  // yet) ----
  await scenario(
    '13 · 跟单已自动暂停',
    `copy:smoke-${RUN}:3`,
    () =>
      notifyCopyFailure({
        userId,
        followId: `smoke-${RUN}`,
        traderName: 'SmokeTrader',
        consecutiveFailures: 3,
        maxFailures: 3,
        reason: '账户可用保证金不足',
        account: acct,
      }),
    { titleHas: '跟单已自动暂停' },
  );

  // ---------- Delivery fallback criterion ----------
  console.log('【投递总检】');
  const after = await db.query.telegramBindings.findFirst({
    where: eq(schema.telegramBindings.id, binding.id),
  });
  check(
    'Telegram 绑定没有攒下失败（failure_count=0 且 last_error_at 为空）',
    after?.failureCount === 0 && !after?.lastErrorAt,
    `failureCount=${after?.failureCount} lastErrorAt=${after?.lastErrorAt ?? '-'} enabled=${after?.enabled}`,
  );
} finally {
  // ---------- Cleanup: leave none of the rows this script created ----------

  const keys = await db.query.notifications.findMany({
    columns: { id: true, threadKey: true },
    where: and(
      eq(notifications.userId, userId),
      like(notifications.dedupeKey, `%${RUN}%`),
    ),
  });
  if (keys.length) {
    await db.delete(notifications).where(
      inArray(
        notifications.id,
        keys.map((k) => k.id),
      ),
    );
  }
  const threads = keys
    .map((k) => k.threadKey)
    .filter((t): t is string => Boolean(t));
  if (threads.length) {
    await db
      .delete(telegramThreadAnchors)
      .where(
        and(
          eq(telegramThreadAnchors.chatId, binding.chatId),
          inArray(telegramThreadAnchors.threadKey, threads),
        ),
      );
  }
  await db
    .delete(perpPositions)
    .where(
      and(
        eq(perpPositions.exchangeAccountId, account.id),
        eq(perpPositions.symbol, SYMBOL),
      ),
    );
  await db
    .delete(perpPositionEpochs)
    .where(
      inArray(perpPositionEpochs.positionKey, [
        LIQ_KEY,
        LIQ_LEGACY_KEY,
        CHILD_KEY,
      ]),
    );
  console.log(
    `\n清理：通知行 ${keys.length}、锚点 ${threads.length}、临时仓位快照 1、临时仓位轮次 3\n`,
  );
}

console.log(`=== ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed === 0 ? 0 : 1);
