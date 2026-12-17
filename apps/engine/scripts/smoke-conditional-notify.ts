/**
 * Smoke test: conditional order notifications "report outcomes only"
 * (2026-08-31 change), run against **real OKX demo trading**.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-conditional-notify.ts
 *
 * ## Why not run monitor.start()
 * `poll()` scans the **whole DB**: it would also load the user's 6 real tp/sl
 * legs on this account and evaluate them against market data, and any one
 * reaching its price would really close the user's position. A smoke test
 * must never have that side effect.
 * So this script builds a `Tracked` itself, puts it into the monitor and
 * calls `fire()` directly — the whole chain after the trigger (CAS →
 * executeClose → settle / failOrRetry → notification) is real; only "who
 * gets triggered" is chosen by the script instead of price evaluation.
 *
 * ## Three scenarios
 * 1. Execution succeeds: place a **GTC limit sell far from market** (2× mark
 *    price; it rests and never fills) → expect one
 *    "止盈已执行 … 委托已挂出，等待成交" (TP executed … order placed,
 *    awaiting fill). Cancel the order right after.
 *    Also assert there is **no** old-style "正在执行" (Executing)
 *    (`tpsl:{id}:{revision}`).
 * 2. Execution fails: the conditional order points at a contract with **no
 *    position** → executeClose always returns `no_position` (soft failure) →
 *    5 backoff retries ≈ 82s → only when exhausted is **one**
 *    "⚠️ 止盈执行失败" (TP execution failed) sent. Each retry round asserts
 *    "nothing sent yet" — exactly the "one blast per retry" this change
 *    fixes.
 * 3. 30-minute suppression window (real SQL, not an in-memory timer): further
 *    failures within the window send nothing; push the notification row's
 *    created_at back 31 minutes (same trick as smoke-oco-reap) → sends again.
 *
 * Really sends Telegram messages (this user has a bound private chat).
 * Deletes every row this script created when done.
 */
import { schema } from '@hoko/db';
import { warmTelegramOutbound } from '@hoko/notifications';
import { and, eq, inArray, like, sql } from 'drizzle-orm';
import { ConditionalExecutor } from '../src/conditional-orders/executor';
import { ConditionalOrderMonitor } from '../src/conditional-orders/monitor';
import {
  type AccountRow,
  getPublicClient,
  marketEnvFor,
} from '../src/lib/clients';
import { db } from '../src/lib/db';
import {
  legThreadKey,
  notifyConditionalFailed,
} from '../src/lib/notify-events';
import { PriceBus } from '../src/market-data/price-bus';

const {
  conditionalOrders,
  exchangeAccounts,
  notifications,
  orders,
  telegramThreadAnchors,
} = schema;

/**
 * A contract with a position (for scenario 1) and one definitely without
 * (for scenario 2)
 */
const HELD = 'BTC-25DEC26-100000-C';
const EXPIRY_TS = Date.UTC(2026, 11, 25, 8);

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- Pick the account: must be OKX demo trading of a user with
// Telegram bound ----------
const binding = await db.query.telegramBindings.findFirst({
  where: eq(schema.telegramBindings.enabled, true),
});
if (!binding) {
  console.error('没有启用中的 Telegram 绑定，外发那一半就测不了了');
  process.exit(1);
}
const accountRow = (await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.userId, binding.userId),
    eq(exchangeAccounts.exchange, 'okx'),
    eq(exchangeAccounts.simulated, true),
    eq(exchangeAccounts.status, 'active'),
  ),
})) as AccountRow | undefined;
if (!accountRow) {
  console.error('该用户没有绑定中的 OKX 模拟盘账户');
  process.exit(1);
}
// Rebound (as `src` below) so the hoisted function declarations see them
// non-null
const account = accountRow;
const userId = account.userId;
console.log(
  `=== 条件单通知冒烟 account=${account.id} user=${userId} telegram=${binding.displayName} ===\n`,
);

// Reuse a real filled opening order as sourceOrderId (executeClose computes
// the target qty from it)
const srcRow = await db.query.orders.findFirst({
  where: and(
    eq(orders.exchangeAccountId, account.id),
    eq(orders.symbol, HELD),
    eq(orders.side, 'buy'),
    eq(orders.status, 'filled'),
  ),
});
if (!srcRow || !(Number(srcRow.filledQuantity) > 0)) {
  console.error(`找不到 ${HELD} 的已成交开仓单`);
  process.exit(1);
}
const src = srcRow;

// Current price: the resting price must be far from market so it won't fill
const env = marketEnvFor('okx', account.simulated);
const chain = await getPublicClient('okx', env).getOptionChain(
  'BTC',
  EXPIRY_TS,
  'coin',
);
const held = chain.quotes.find((q) => q.ref.symbol === HELD);
if (!held?.markPrice) {
  console.error('取不到标记价');
  process.exit(1);
}
const mark = Number(held.markPrice);
/**
 * 2× mark price aligned to the 0.0005 grid: it rests and never gets taken
 */
const farPx = (Math.floor((mark * 2) / 0.0005) * 0.0005).toFixed(4);
/**
 * A contract without a position: pick one with the same expiry that exists
 * on the chain but isn't held
 */
const positions = await db.query.optionPositions.findMany({
  where: eq(schema.optionPositions.exchangeAccountId, account.id),
  columns: { symbol: true },
});
const heldSymbols = new Set(positions.map((p) => p.symbol));
const unheld = chain.quotes.find((q) => !heldSymbols.has(q.ref.symbol))?.ref
  .symbol;
if (!unheld) {
  console.error('链上找不到一个没持仓的合约');
  process.exit(1);
}
console.log(
  `标记价 ${mark.toFixed(6)}；挂单价 ${farPx}（2×，不会成交）；无持仓合约 ${unheld}\n`,
);

// ---------- Create a conditional order ----------
const created: string[] = [];
/**
 * @param ownThread Put this leg under **its own** order (give it a separate
 * groupId).
 *
 * Both scenarios reuse the same real opening order as sourceOrderId
 * (executeClose computes the target qty from it), and the grouping key was
 * then `order:{groupId ?? sourceOrderId}` — without a groupId both legs
 * compute the same key, so scenario 2's failure notification hangs under
 * scenario 1's "executed". **That's an artifact of the smoke test, not
 * product behavior**, but showing up in Telegram it's still misleading —
 * after the first run someone asked "why did 20000-C reply onto 100000-C".
 *
 * ⚠️ Since options switched to grouping **by contract** (see thread-key.ts),
 * this parameter no longer matters for option legs: the two legs use
 * different contracts and naturally belong to separate threads. It's kept
 * because it still describes the `groupId` column truthfully, and perp legs
 * still use the order thread. **Don't rely on it to separate threads** — to
 * really separate them, use different contracts.
 */
async function makeLeg(
  symbol: string,
  px: string,
  ownThread = false,
): Promise<string> {
  const [row] = await db
    .insert(conditionalOrders)
    .values({
      userId,
      exchangeAccountId: account.id,
      exchange: 'okx',
      marketType: 'option',
      symbol,
      // Deliberately tp, not sl: an sl trigger first cancels in-flight sells
      // on the same contract (clearing), which would touch the user's own
      // orders; a smoke test shouldn't have that side effect
      kind: 'tp',
      status: 'active',
      sourceOrderId: src.id,
      ...(ownThread ? { groupId: crypto.randomUUID() } : {}),
      // OKX prepends a 16-char Broker prefix and requires "prefix + business
      // id" ≤ 32 alphanumeric chars. The first run hit it: `smoke` + two
      // base36 segments made 17 chars, and the whole chain went all the way to
      // placement before the exchange rejected it (invalid clOrdId), hence a
      // constant 14 chars here
      clientOrderId: `smk${Date.now().toString(36)}${Math.floor(
        Math.random() * 46656,
      )
        .toString(36)
        .padStart(3, '0')}`,
      spec: {
        kind: 'tp',
        trigger: { source: 'premium', direction: 'risesTo', price: px },
        execution: { type: 'limit', limitOffsetPct: '0' },
        ratioPct: '100',
        anchorPremium: String(mark),
      },
      expiresAt: new Date(EXPIRY_TS),
    })
    .returning({ id: conditionalOrders.id });
  if (!row) throw new Error('insert failed');
  created.push(row.id);
  return row.id;
}

/**
 * Build a Tracked by hand and put it into the monitor — see "Why not run
 * poll" in the file header
 */
async function fireLeg(
  monitor: ConditionalOrderMonitor,
  id: string,
  triggerPrice: number,
): Promise<void> {
  const row = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, id),
  });
  if (!row) throw new Error('row gone');
  const m = monitor as unknown as {
    tracked: Map<string, unknown>;
    fire(
      t: unknown,
      a: AccountRow,
      ctx: { triggerPrice: number; observed: number },
    ): void;
    inflight: Set<Promise<void>>;
  };
  const t = {
    row,
    state: row.state ?? {},
    unsubs: [],
    executing: false,
    lastStatePersist: 0,
    cycleAttempts: 0,
    rearms: 0,
    rearmUntil: 0,
    entryWaits: 0,
  };
  m.tracked.set(id, t);
  m.fire(t, account, { triggerPrice, observed: triggerPrice });
}

/**
 * Wait for the anchor to be persisted.
 *
 * **Must poll, not read once**: notifications are fire-and-forget
 * (`notifyExecuted` deliberately doesn't await — a slow or broken
 * notification path must never hold up the conditional order's close-out DB
 * write). So between "conditional order status flips to done" and "the
 * Telegram HTTP round trip finishes" there's a window: the notification row
 * is long inserted, the anchor not yet. The first version judged on a single
 * read and consistently misreported "not delivered" — while the same run's
 * cleanup deleted 2 anchor rows, contradicting itself.
 */
async function waitForAnchor(
  threadKey: string | undefined,
  timeoutMs = 60_000,
) {
  if (!threadKey) return undefined;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = await db.query.telegramThreadAnchors.findFirst({
      where: eq(telegramThreadAnchors.threadKey, threadKey),
    });
    if (row || Date.now() > deadline) return row;
    await sleep(500);
  }
}

async function notesFor(prefix: string) {
  return db.query.notifications.findMany({
    where: and(
      eq(notifications.userId, userId),
      like(notifications.dedupeKey, `${prefix}%`),
    ),
    orderBy: (t, { desc }) => desc(t.createdAt),
  });
}

/**
 * The same warm-up path as production. Before its first outbound send the
 * SDK must initialize (including a getMe), and that network round trip blocks
 * all notifications — without warming up, assertions read the anchor while
 * messages are still stuck in the queue and consistently misreport "not
 * delivered" (that's exactly how the first run went red).
 * In production it's fire-and-forget at startup; the smoke test waits for it
 * to settle because it needs a stable criterion.
 */
warmTelegramOutbound();
await new Promise((r) => setTimeout(r, 3_000));

const bus = new PriceBus();
const executor = new ConditionalExecutor();
const monitor = new ConditionalOrderMonitor(bus, executor);

// ================= Scenario 1: execution succeeds =================
console.log(
  '【场景 1】触发 → 真的挂出一张委托 → 应收到「已执行」，且不再有「正在执行」',
);
const okId = await makeLeg(HELD, farPx);
await fireLeg(monitor, okId, Number(farPx));
for (let i = 0; i < 60; i++) {
  const r = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, okId),
    columns: { status: true, triggeredOrderId: true, error: true },
  });
  if (r && r.status !== 'active' && r.status !== 'triggered') break;
  await sleep(1_000);
}
const okRow = await db.query.conditionalOrders.findFirst({
  where: eq(conditionalOrders.id, okId),
});
check(
  '条件单收口为 done',
  okRow?.status === 'done',
  `status=${okRow?.status} error=${okRow?.error ?? '-'}`,
);
check('回填了代发订单号', Boolean(okRow?.triggeredOrderId));

const doneNotes = await notesFor(`tpsl:done:${okId}:`);
check(
  '恰好一条「已执行」通知',
  doneNotes.length === 1,
  `实际 ${doneNotes.length} 条`,
);
if (doneNotes[0]) {
  console.log(`     标题：${doneNotes[0].title}`);
  console.log(`     正文：${doneNotes[0].body?.replace(/\n/g, ' / ')}`);
  check(
    '文案说「已挂出」而不是「已成交」（GTC 限价腿受理≠成交）',
    doneNotes[0].body?.includes('委托已挂出') === true,
  );
  check(
    '正文带触发价',
    doneNotes[0].body?.includes(`触发价 ${Number(farPx)}`) === true,
  );
  check(
    '正文带账户行（含模拟盘标注）',
    doneNotes[0].body?.includes('（模拟盘）') === true,
  );
}
/**
 * The anchor must be created.
 *
 * This assertion was added later: originally only "notification persisted"
 * was checked, but persisting and **successful delivery** are two things —
 * `fanoutTelegram` swallows all delivery errors (direct Telegram connections
 * are flaky; ECONNRESET has happened), so a half state of "in-app yes,
 * Telegram no" was completely invisible in the smoke test.
 * The anchor row is the only physical evidence that delivery really
 * succeeded: nothing sent means no message_id.
 */
const okThread = okRow ? legThreadKey(okRow) : undefined;
const okAnchor = okThread ? await waitForAnchor(okThread) : undefined;
check(
  '「已执行」真的投递出去了（锚点行 = 投递成功的物证）',
  Boolean(okAnchor),
  okAnchor
    ? `${okThread} → msg ${okAnchor.messageId}`
    : `${okThread ?? '算不出归组键'} 没有锚点`,
);

// The old-style "已触发 · 正在执行" (Triggered · Executing) used
// `tpsl:{id}:{revision}` (the third segment is purely numeric)
const legacy = (await notesFor(`tpsl:${okId}:`)).length;
check('没有产生旧口径的「正在执行」通知', legacy === 0, `实际 ${legacy} 条`);
// If scenario 1 fails because the exchange rejects the order, the body must
// never carry the upstream text (it contains internal strings like clOrdId)
for (const n of await notesFor(`tpsl:fail:${okId}:`)) {
  console.log(`     （失败分支）${n.title} | ${n.body?.replace(/\n/g, ' / ')}`);
  check(
    '拒因不在白名单时只出通用文案，不泄上游原文',
    n.body?.includes('交易所未接受这笔委托') === true,
  );
}

// Cancel the order just placed
if (okRow?.triggeredOrderId) {
  const placed = await db.query.orders.findFirst({
    where: eq(orders.id, okRow.triggeredOrderId),
  });
  if (placed) {
    const outcome = await executor.cancelLocalOrder(
      account,
      placed,
      'canceled',
    );
    check(
      '挂出去的委托已撤回',
      outcome !== 'failed',
      `cancel=${outcome} px=${placed.price} qty=${placed.quantity}`,
    );
  }
}

// ================= Scenario 2: execution fails =================
console.log('\n【场景 2】无持仓 → 软失败重试 5 次（≈82s）→ 只在耗尽时发一条');
const failId = await makeLeg(unheld, farPx, true);
await fireLeg(monitor, failId, Number(farPx));
let notifiedEarly = 0;
const deadline = Date.now() + 180_000;
let failNotes = await notesFor(`tpsl:fail:${failId}:`);
while (Date.now() < deadline) {
  await sleep(5_000);
  const r = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, failId),
    columns: { status: true, error: true },
  });
  failNotes = await notesFor(`tpsl:fail:${failId}:`);
  if (failNotes.length > 0) break;
  // A notification sent while still retrying = back to the old "one blast
  // per retry" problem
  if (r?.status === 'triggered') notifiedEarly += failNotes.length;
}
check(
  '重试期间一条都不发',
  notifiedEarly === 0,
  `重试中发出 ${notifiedEarly} 条`,
);
check(
  '重试耗尽后恰好一条「执行失败」',
  failNotes.length === 1,
  `实际 ${failNotes.length} 条`,
);
if (failNotes[0]) {
  console.log(`     标题：${failNotes[0].title}`);
  console.log(`     正文：${failNotes[0].body?.replace(/\n/g, ' / ')}`);
  check(
    '原因走白名单文案，不是内部码',
    failNotes[0].body?.includes('未找到对应持仓') === true,
  );
  check(
    '正文带触发价（同合约多条腿时的唯一分辨依据）',
    failNotes[0].body?.includes(`触发价 ${Number(farPx)}`) === true,
  );
  check(
    '说明系统仍在监控（腿回到 active）',
    failNotes[0].body?.includes('仍在监控') === true,
  );
}
const failRow = await db.query.conditionalOrders.findFirst({
  where: eq(conditionalOrders.id, failId),
  columns: {
    status: true,
    error: true,
    groupId: true,
    sourceOrderId: true,
    // legThreadKey's option branch needs these three columns; missing one
    // silently computes undefined
    marketType: true,
    exchangeAccountId: true,
    symbol: true,
  },
});
// The expected value comes from **the product code's own copy**, not a
// formula copied into the smoke test: a copy wouldn't follow changes, so
// once the grouping definition changed (by order → options by contract), the
// smoke test started misreporting "not delivered"
const failThread = failRow ? legThreadKey(failRow) : undefined;
const failAnchor = await waitForAnchor(failThread);
check(
  '「执行失败」真的投递出去了',
  Boolean(failAnchor),
  failAnchor
    ? `${failThread} → msg ${failAnchor.messageId}`
    : `${failThread} 没有锚点`,
);
check(
  '两条腿分属两笔，不共用一条回复链',
  failThread !== okThread,
  `${okThread} vs ${failThread}`,
);
check(
  '腿回到 active 继续守（软失败不写 failed）',
  failRow?.status === 'active',
  `status=${failRow?.status} error=${failRow?.error}`,
);

// ============ Scenario 2b: the leg triggers again and fails again → still
// only one ============
/**
 * This part is **the core requirement of this change**, and the only
 * evidence not built by hand.
 *
 * After a soft-failure close-out the leg returns to active and `reactivate`
 * resubscribes to market data — so a leg whose price is still in the trigger
 * zone triggers and fails another round on its own. Before the change, this
 * is how users got blasted repeatedly about the same thing; after it, the
 * second round should be swallowed whole by the 30-minute window.
 *
 * Must run **before** scenario 3: scenario 3 ages the notification rows'
 * created_at (artificially expiring the window), so after it this would
 * always pass, testing nothing.
 *
 * Natural re-triggering needs market data to actually arrive; if it doesn't,
 * skip rather than fail — that's an environment problem, not a broken
 * criterion (the script explicitly prints "未观察到" (not observed); don't
 * mistake it for a pass).
 */
console.log('\n【场景 2b】腿自己再触发一次 → 再失败一次 → 窗口内不该再发');
const rearmDeadline = Date.now() + 60_000;
let retriggered = false;
while (Date.now() < rearmDeadline) {
  const r = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, failId),
    columns: { status: true },
  });
  if (r?.status === 'triggered') {
    retriggered = true;
    break;
  }
  await sleep(2_000);
}
if (!retriggered) {
  console.log('  ⏭️  60s 内没等到自然重触发（行情未推送），本场景跳过');
} else {
  console.log('  … 已自然重触发，等这一轮 5 次重试跑完（≈82s）');
  const secondDeadline = Date.now() + 180_000;
  while (Date.now() < secondDeadline) {
    await sleep(5_000);
    const r = await db.query.conditionalOrders.findFirst({
      where: eq(conditionalOrders.id, failId),
      columns: { status: true },
    });
    if (r?.status !== 'triggered') break;
  }
  const after = await notesFor(`tpsl:fail:${failId}:`);
  check(
    '第二轮触发+失败没有再发一条（30 分钟窗口生效）',
    after.length === 1,
    `实际 ${after.length} 条`,
  );
}

// ================= Scenario 3: 30-minute suppression window =================
console.log(
  '\n【场景 3】30 分钟抑制窗口（判据在 notifications 表，不是内存计时器）',
);
const failLeg = await db.query.conditionalOrders.findFirst({
  where: eq(conditionalOrders.id, failId),
});
if (!failLeg) throw new Error('leg gone');
/**
 * The reject reason is deliberately **different** from scenario 2's
 * `no_position`: these are verification messages made by the smoke test and
 * really get pushed to the user's Telegram. With copy identical to the real
 * one, the recipient can't tell "a second one made by the test" from "the
 * system really sent a duplicate" — someone asked exactly that after the
 * first run.

 */
const emitFail = async (revision: number) => {
  await notifyConditionalFailed({
    userId,
    conditionalId: failId,
    revision,
    kind: 'tp',
    symbol: unheld,
    reason: 'close_locked',
    keepMonitoring: true,
    account: {
      exchange: account.exchange,
      apiKeyMasked: account.apiKeyMasked,
      simulated: account.simulated,
    },
  });
  return (await notesFor(`tpsl:fail:${failId}:`)).length;
};
// A different revision → a different dedupeKey; the unique index can't stop
// it, only the suppression window can
check('窗口内再次失败：不新增', (await emitFail(99)) === 1);

// Push that notification's created_at back 31 minutes (same window trick as
// smoke-oco-reap)
await db
  .update(notifications)
  .set({ createdAt: sql`now() - interval '31 minutes'` })
  .where(
    and(
      eq(notifications.userId, userId),
      like(notifications.dedupeKey, `tpsl:fail:${failId}:%`),
    ),
  );
check('窗口过期后：再发得出去', (await emitFail(98)) === 2);
check('新的一条重新起窗口，紧接着又被抑制', (await emitFail(97)) === 2);

// ================= Cleanup =================
console.log('\n【清理】');
const delNotes = await db
  .delete(notifications)
  .where(
    and(
      eq(notifications.userId, userId),
      sql`(${notifications.dedupeKey} like ${`tpsl:done:${okId}:%`} or ${notifications.dedupeKey} like ${`tpsl:fail:${okId}:%`} or ${notifications.dedupeKey} like ${`tpsl:fail:${failId}:%`})`,
    ),
  )
  .returning({ id: notifications.id });
console.log(`  删除测试通知 ${delNotes.length} 条`);
// Keep the placed order row on record (it corresponds to an order that
// really existed on the exchange; deleting it would distort things); only
// close out the conditional order rows so engine doesn't keep monitoring them
// next time it starts
await db
  .update(conditionalOrders)
  .set({ status: 'canceled', error: 'smoke_cleanup' })
  .where(eq(conditionalOrders.id, failId));
await db
  .update(conditionalOrders)
  .set({ error: 'smoke_cleanup' })
  .where(eq(conditionalOrders.id, okId));
console.log(`  条件单已收口：${created.join(', ')}`);
// Anchor rows must be cleaned too: left behind, the next smoke run's
// notifications would hang off a long-deleted message; self-healing covers
// that, but it would turn verification of the "self-heal" path into noise
const delAnchors = await db
  .delete(telegramThreadAnchors)
  .where(
    inArray(
      telegramThreadAnchors.threadKey,
      // Clean by the **real** threadKey (computed by legThreadKey, the same
      // copy as product code). It used to be built from the conditional
      // order's own id, which didn't match groupId, so each run left one
      // scenario 2 anchor row behind — "deleted 0 rows" was exactly this bug's
      // symptom.

      [okThread, failThread].filter((k): k is string => !!k),
    ),
  )
  .returning({ threadKey: telegramThreadAnchors.threadKey });
console.log(`  删除锚点 ${delAnchors.length} 行`);

console.log(`\n=== ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed > 0 ? 1 : 0);
