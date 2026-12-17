/**
 * Diagnostic script: investigates "notifications for the same trade did not
 * chain into one Telegram reply thread".
 *
 * Lists the orders on a symbol, the conditional-order legs they carry, and the
 * threadKey and hashtag **computed with the same logic as production**, to
 * compare directly against the `#hoko_xxxxxxxx` at the end of the Telegram
 * message: same tag = same thread; different = this hop broke, and the table
 * shows which column it broke at.
 *
 * Usage: bun run scripts/diag-notify-thread.ts BTC-15SEP26-77500-P
 */
import { createHash } from 'node:crypto';
import { schema } from '@hoko/db';
import { optionThreadKey, resolvePositionThreadKey } from '@hoko/notifications';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../src/lib/db';

const { conditionalOrders, notifications, orders, perpPositionEpochs } = schema;

const symbol = process.argv[2];
if (!symbol) {
  console.error('用法：bun run scripts/diag-notify-thread.ts <symbol>');
  process.exit(1);
}

const hashtag = (threadKey: string) =>
  `#hoko_${createHash('sha256').update(threadKey).digest('hex').slice(0, 8)}`;

const rows = await db.query.orders.findMany({
  where: and(eq(orders.symbol, symbol)),
  orderBy: (t, { asc }) => asc(t.createdAt),
});

console.log(`\n=== orders (${symbol}) ${rows.length} 行 ===`);
for (const row of rows) {
  // Same logic as orderThreadKey in apps/api/src/lib/notify-events.ts
  let threadKey =
    row.marketType === 'option'
      ? optionThreadKey(row.exchangeAccountId, row.symbol)
      : `order:${row.id}`;
  let legInfo = '-';
  // Options group by symbol, skipping the conditional-order hop (see
  // thread-key.ts)
  if (row.marketType !== 'option' && row.conditionalOrderId) {
    const leg = await db.query.conditionalOrders.findFirst({
      columns: { id: true, kind: true, groupId: true, sourceOrderId: true },
      where: eq(conditionalOrders.id, row.conditionalOrderId),
    });
    if (!leg) {
      legInfo = `leg=${row.conditionalOrderId} **查不到**`;
    } else {
      legInfo = `leg=${leg.id} kind=${leg.kind} group=${leg.groupId ?? 'NULL'} source=${leg.sourceOrderId ?? 'NULL'}`;
      const anchor = leg.groupId ?? leg.sourceOrderId;
      threadKey = `order:${anchor ?? row.id}`;
      if (!anchor) legInfo += ' ⚠️ 两列皆空 → 回落自己';
    }
  }
  console.log(
    [
      `id=${row.id}`,
      `side=${row.side}`,
      `status=${row.status}`,
      `filled=${row.filledQuantity}`,
      `avgPx=${row.avgFillPrice ?? '-'}`,
      `condId=${row.conditionalOrderId ?? 'NULL'}`,
      `created=${row.createdAt.toISOString()}`,
      `\n    ${legInfo}`,
      `\n    threadKey=${threadKey}  ${hashtag(threadKey)}`,
    ].join(' '),
  );
}

// Every leg on this symbol (including ones that have not yet placed a child
// order), to see which order each one points to
const legs = await db.query.conditionalOrders.findMany({
  where: eq(conditionalOrders.symbol, symbol),
  orderBy: (t, { asc }) => asc(t.createdAt),
});
console.log(`\n=== conditional_orders (${symbol}) ${legs.length} 行 ===`);
for (const leg of legs) {
  console.log(
    `id=${leg.id} kind=${leg.kind} status=${leg.status} group=${leg.groupId ?? 'NULL'} source=${leg.sourceOrderId ?? 'NULL'} created=${leg.createdAt.toISOString()}`,
  );
}

// Threads involving this symbol (options: expiry reminders share the fill
// thread; perp position events go on the position round's thread — under the
// Hoko order that opened the round — so list the current round of each slot)
const accountIds = [...new Set(rows.map((r) => r.exchangeAccountId))];
console.log('\n=== 合约线 / 仓位线 ===');
for (const id of accountIds) {
  const opt = optionThreadKey(id, symbol);
  console.log(`期权线（成交 + 到期提醒）  ${opt}  ${hashtag(opt)}`);
  const epochs = await db
    .select()
    .from(perpPositionEpochs)
    .where(sql`${perpPositionEpochs.positionKey} like ${`${id}:${symbol}:%`}`);
  for (const e of epochs) {
    // The producers' own verdict, not a re-derivation of it: the copy of the
    // origin switch that lived here had already drifted — its fallthrough
    // read as "external, muted" where the real one falls through to the
    // epoch thread and sends
    const verdict = await resolvePositionThreadKey(db, e.positionKey);
    const pos = verdict.send ? verdict.threadKey : null;
    console.log(
      `仓位轮（${e.origin}，${e.held ? '持有中' : '已平'}，起于 ${e.epoch.toISOString()}）  ${e.positionKey}  ${
        !verdict.send
          ? '外部开仓：仓位类通知不发'
          : pos
            ? `${pos}  ${hashtag(pos)}`
            : '照发，不分组'
      }`,
    );
  }
}

/**
 * The most direct evidence: `notifications.thread_key` is the **original value
 * at send time**, not recomputed afterwards. The hashtag at the end of the
 * Telegram message is derived from it, so matching the two shows which thread
 * each message landed on, and whether the one that should exist (e.g.
 * "止盈已执行" (take-profit executed)) is there.
 */
const notes = await db.query.notifications.findMany({
  where: sql`${notifications.title} like ${`%${symbol}%`} or ${notifications.body} like ${`%${symbol}%`}`,
  orderBy: (t, { asc }) => asc(t.createdAt),
});
console.log(`\n=== notifications 提到 ${symbol} 的 ${notes.length} 行 ===`);
for (const n of notes) {
  console.log(
    `${n.createdAt.toISOString()} [${n.category}] ${n.title}\n    dedupe=${n.dedupeKey}\n    thread=${n.threadKey ?? 'NULL'} ${n.threadKey ? hashtag(n.threadKey) : ''}`,
  );
}

// Anchor ledger: which threads were actually delivered (an anchor row is the
// only physical evidence of a successful delivery)
const anchors = await db.query.telegramThreadAnchors.findMany();
console.log(`\n=== telegram_thread_anchors ${anchors.length} 行（全表）===`);
for (const a of anchors) {
  console.log(
    `chat=${a.chatId} key=${a.threadKey} ${hashtag(a.threadKey)} msg=${a.messageId}`,
  );
}

process.exit(0);
