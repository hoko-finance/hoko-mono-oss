/**
 * Smoke test: sends one of **every api-side notification scenario**, really
 * writing to the DB and really sending Telegram.
 *
 * Usage: bun --env-file=.env run apps/api/scripts/smoke-notify-matrix.ts
 *
 * Paired with the same-named engine-side script (that one covers conditional
 * orders / liquidation alerts; this one covers fill reports, claimed child
 * orders, expiry reminders, positionless reaping, and the separate "发送测试通知"
 * (Send test notification) path). The checks are isomorphic case by case too;
 * see the file header of `apps/engine/scripts/smoke-notify-matrix.ts`.
 *
 * Both side effects of fabricating data are deleted in finally:
 * - One **temporary position snapshot** for `SMOKE-USDT-PERP` (the PnL line
 *   takes the position's average entry price from it);
 * - Two `orders` rows (the fill report's input is the order row itself). Both
 *   land in the terminal `filled` state, so the sync path's reconcileOrders
 *   won't take them and really query the exchange.
 */
import { schema } from '@hoko/db';
import { deliverToUser, warmTelegramOutbound } from '@hoko/notifications';
import { and, eq, inArray, like } from 'drizzle-orm';
import { db } from '../src/lib/db';
import {
  notifyExchangeTriggerExecuted,
  notifyOptionExpiry,
  notifyOrderFill,
  notifyProtectionLegReaped,
} from '../src/lib/notify-events';

const { notifications, orders, perpPositions, telegramThreadAnchors } = schema;

const RUN = Date.now().toString(36);
const SYMBOL = 'SMOKE-USDT-PERP';
const OPTION_SYMBOL = 'BTC-26DEC25-100000-C';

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

const binding = await db.query.telegramBindings.findFirst({
  where: eq(schema.telegramBindings.enabled, true),
});
if (!binding) {
  console.error('没有启用中的 Telegram 绑定，外发那一半就测不了了');
  process.exit(1);
}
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
  `=== api 通知全场景冒烟 run=${RUN} user=${userId} telegram=${binding.displayName} ===\n`,
);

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
    row ? `${row.title}｜${row.body?.split('\n').join(' / ')}` : dedupeKey,
  );
  if (!row) return;
  if (expectations.titleHas) {
    check(
      `标题含「${expectations.titleHas}」`,
      row.title.includes(expectations.titleHas),
      row.title,
    );
  }
  for (const text of expectations.bodyHas ?? []) {
    check(`正文含「${text}」`, (row.body ?? '').includes(text));
  }
  for (const text of expectations.bodyHasNot ?? []) {
    check(`正文不含「${text}」`, !(row.body ?? '').includes(text));
  }
  /**
   * Whether this send errored. `last_error_at` is cleared by **the next
   * successful send** (that section in emit.ts), so reading it only counts
   * right after sending — which is also why the "overall check" after the
   * run can only see the last one's result; scenarios without a grouping key
   * rely entirely on this.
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
    const anchor = await anchorOf(expectations.threadKey);
    check(
      'Telegram 已投递（锚点落库）',
      Boolean(anchor),
      `message_id=${anchor?.messageId}`,
    );
  }
  console.log('');
}

// Temporary position snapshot (source of the PnL line's average entry price;
// see positionCloseBasis)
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
  },
});

/**
 * Fabricate an order row (the fill report's input). Terminal filled, so the
 * sync path won't take it to query the order
 */
async function makeOrder(opts: {
  side: 'buy' | 'sell';
  reduceOnly: boolean;
  filledQuantity: string;
  avgFillPrice?: string;
}) {
  const [row] = await db
    .insert(orders)
    .values({
      userId,
      exchangeAccountId: account.id,
      exchange: account.exchange,
      simulated: account.simulated,
      marketType: 'perp',
      symbol: SYMBOL,
      clientOrderId: `smoke-${RUN}-${opts.side}-${opts.reduceOnly ? 'ro' : 'open'}`,
      side: opts.side,
      type: 'limit',
      quantity: '2',
      filledQuantity: opts.filledQuantity,
      ...(opts.avgFillPrice ? { avgFillPrice: opts.avgFillPrice } : {}),
      status: 'filled' as const,
      reduceOnly: opts.reduceOnly,
    })
    .returning();
  if (!row) throw new Error('订单行插入失败');
  return row;
}

try {
  // ---------- 1. Fill report · partial fill (opening order, no PnL) ----------
  const openOrder = await makeOrder({
    side: 'buy',
    reduceOnly: false,
    filledQuantity: '0',
  });
  await scenario(
    '1 · 成交回报（开仓 · 部分成交）',
    `fill:${openOrder.id}:1`,
    () =>
      notifyOrderFill(openOrder, {
        filledQuantity: '1',
        avgFillPrice: '3000',
        status: 'partially_filled',
      }),
    {
      titleHas: '部分成交',
      bodyHas: ['永续买入 1 @ 3000'],
      bodyHasNot: ['盈亏'],
      threadKey: `order:${openOrder.id}`,
    },
  );

  // ---------- 2. Fill report · close order filled (with PnL; the platform
  // limit TP's loop closes on this one) ----------
  const closeOrder = await makeOrder({
    side: 'sell',
    reduceOnly: true,
    filledQuantity: '0',
  });
  await scenario(
    '2 · 成交回报（平仓 · 已成交）',
    `fill:${closeOrder.id}:2`,
    () =>
      notifyOrderFill(closeOrder, {
        filledQuantity: '2',
        avgFillPrice: '3100',
        status: 'filled',
      }),
    {
      titleHas: '已成交',
      bodyHas: ['永续卖出 2 @ 3100', '本笔盈亏 +200.0000 USDT（价格'],
      threadKey: `order:${closeOrder.id}`,
    },
  );

  // ---------- 3. Claimed exchange child order · TP triggered ----------
  await scenario(
    '3 · 交易所止盈已触发（认领）',
    `tpsl:exchange-exec:${account.id}:smoke-${RUN}-tp`,
    () =>
      notifyExchangeTriggerExecuted({
        userId,
        exchangeAccountId: account.id,
        exchange: account.exchange,
        simulated: account.simulated,
        marketType: 'perp',
        symbol: SYMBOL,
        exchangeOrderId: `smoke-${RUN}-tp`,
        leg: 'tp',
        reduceOnly: true,
        side: 'sell',
        filledQuantity: '2',
        avgFillPrice: '3150',
        parentOrderId: openOrder.id,
      }),
    {
      titleHas: '止盈已触发',
      bodyHas: ['交易所已按策略平仓 2 @ 3150', '本笔盈亏 +300.0000 USDT'],
      threadKey: `order:${openOrder.id}`,
    },
  );

  // ---------- 4. Claimed exchange child order · SL triggered (loss) ----------
  await scenario(
    '4 · 交易所止损已触发（认领）',
    `tpsl:exchange-exec:${account.id}:smoke-${RUN}-sl`,
    () =>
      notifyExchangeTriggerExecuted({
        userId,
        exchangeAccountId: account.id,
        exchange: account.exchange,
        simulated: account.simulated,
        marketType: 'perp',
        symbol: SYMBOL,
        exchangeOrderId: `smoke-${RUN}-sl`,
        leg: 'sl',
        reduceOnly: true,
        side: 'sell',
        filledQuantity: '2',
        avgFillPrice: '2850',
        parentOrderId: openOrder.id,
      }),
    {
      titleHas: '止损已触发',
      bodyHas: ['本笔盈亏 -300.0000 USDT'],
      threadKey: `order:${openOrder.id}`,
    },
  );

  // ---------- 5. Claim · other reduce-only order whose leg can't be
  // identified (degrades to "保护单" (protection order)) ----------
  await scenario(
    '5 · 交易所保护单已触发（认不出腿别）',
    `tpsl:exchange-exec:${account.id}:smoke-${RUN}-unknown`,
    () =>
      notifyExchangeTriggerExecuted({
        userId,
        exchangeAccountId: account.id,
        exchange: account.exchange,
        simulated: account.simulated,
        marketType: 'perp',
        symbol: SYMBOL,
        exchangeOrderId: `smoke-${RUN}-unknown`,
        reduceOnly: true,
        side: 'sell',
        filledQuantity: '1',
        avgFillPrice: '3000',
      }),
    {
      titleHas: '保护单已触发',
      // Closed at cost: PnL is exactly 0, and it **must still be written** (0
      // is a conclusion, not a default)
      bodyHas: ['本笔盈亏 0.0000 USDT'],
    },
  );

  // ---------- 6. Claim · coin-margined option (can't convert to USD → no
  // PnL, grouped by contract) ----------
  await scenario(
    '6 · 交易所止盈已触发（币本位期权）',
    `tpsl:exchange-exec:${account.id}:smoke-${RUN}-opt`,
    () =>
      notifyExchangeTriggerExecuted({
        userId,
        exchangeAccountId: account.id,
        exchange: account.exchange,
        simulated: account.simulated,
        marketType: 'option',
        symbol: OPTION_SYMBOL,
        exchangeOrderId: `smoke-${RUN}-opt`,
        leg: 'tp',
        reduceOnly: true,
        side: 'sell',
        filledQuantity: '0.1',
        avgFillPrice: '0.0312',
      }),
    {
      titleHas: '止盈已触发',
      bodyHasNot: ['盈亏'],
      threadKey: `option:${account.id}:${OPTION_SYMBOL}`,
    },
  );

  // ---------- 7. Positionless protection leg auto-cancelled ----------
  await scenario(
    '7 · 保护单已自动撤销（无仓收割）',
    `tpsl:reaped:smoke-${RUN}-plan`,
    () =>
      notifyProtectionLegReaped({
        userId,
        exchangeAccountId: account.id,
        exchange: account.exchange,
        simulated: account.simulated,
        symbol: SYMBOL,
        planOrderId: `smoke-${RUN}-plan`,
        positionSide: 'long',
        triggerPrice: '3300',
      }),
    {
      titleHas: '保护单已自动撤销',
      bodyHas: ['多头仓位已不在', '已撤销触发价 3300 的那条'],
    },
  );

  // ---------- 8. Option nearing expiry ----------
  await scenario(
    '8 · 期权临近到期（24h 档）',
    `expiry:${account.id}:${OPTION_SYMBOL}:24h`,
    () =>
      notifyOptionExpiry({
        userId,
        exchangeAccountId: account.id,
        symbol: OPTION_SYMBOL,
        bucketHours: 24,
        account: acct,
      }),
    {
      titleHas: '期权临近到期',
      bodyHas: ['到期后将自动结算'],
      threadKey: `option:${account.id}:${OPTION_SYMBOL}`,
    },
  );

  // ---------- 9. "发送测试通知" (Send test notification): not persisted, no
  // dedupe key, sent even in do-not-disturb ----------
  console.log('【9 · 发送测试通知（设置页那个按钮）】');
  const before = await db.query.notifications.findMany({
    where: eq(notifications.userId, userId),
  });
  await deliverToUser(
    db,
    userId,
    {
      title: '测试通知',
      body: '如果你看到这条，说明通知链路是通的。',
      category: 'fill',
      url: '/notifications',
      tag: `smoke-test-${RUN}`,
      timestamp: Date.now(),
    },
    { ignorePreferences: true },
  );
  const after = await db.query.notifications.findMany({
    where: eq(notifications.userId, userId),
  });
  check(
    '测试通知不进站内列表',
    after.length === before.length,
    `${before.length} → ${after.length}`,
  );
  console.log('');

  // ---------- Delivery fallback checks ----------
  console.log('【投递总检】');
  const bindingAfter = await db.query.telegramBindings.findFirst({
    where: eq(schema.telegramBindings.id, binding.id),
  });
  check(
    'Telegram 绑定没有攒下失败（failure_count=0 且 last_error_at 为空）',
    bindingAfter?.failureCount === 0 && !bindingAfter?.lastErrorAt,
    `failureCount=${bindingAfter?.failureCount} lastErrorAt=${bindingAfter?.lastErrorAt ?? '-'} enabled=${bindingAfter?.enabled}`,
  );
} finally {
  const rows = await db.query.notifications.findMany({
    columns: { id: true, threadKey: true },
    where: and(
      eq(notifications.userId, userId),
      like(notifications.dedupeKey, `%${RUN}%`),
    ),
  });
  const orderRows = await db.query.orders.findMany({
    columns: { id: true },
    where: and(
      eq(orders.exchangeAccountId, account.id),
      eq(orders.symbol, SYMBOL),
    ),
  });
  // The fill report's dedupe key is `fill:{orderId}:{qty}` without RUN —
  // collect those separately by order id
  const fillRows = orderRows.length
    ? await db.query.notifications.findMany({
        columns: { id: true, threadKey: true },
        where: and(
          eq(notifications.userId, userId),
          inArray(
            notifications.dedupeKey,
            orderRows.flatMap((o) => [`fill:${o.id}:1`, `fill:${o.id}:2`]),
          ),
        ),
      })
    : [];
  const all = [...rows, ...fillRows];
  if (all.length) {
    await db.delete(notifications).where(
      inArray(
        notifications.id,
        all.map((r) => r.id),
      ),
    );
  }
  const threads = all
    .map((r) => r.threadKey)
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
  if (orderRows.length) {
    await db.delete(orders).where(
      inArray(
        orders.id,
        orderRows.map((o) => o.id),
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
  console.log(
    `\n清理：通知行 ${all.length}、锚点 ${threads.length}、订单行 ${orderRows.length}、临时仓位快照 1\n`,
  );
}

console.log(`=== ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed === 0 ? 0 : 1);
