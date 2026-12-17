/**
 * Smoke test: **the tp/sl label of standalone trailing orders**, run on real
 * demo trading.
 *
 * ## What part it verifies
 * Legs built via the "止盈止损" (TP/SL) dialog → "新挂保护" (New protection)
 * → "自定义规则" (Custom rules) by clicking "+ 移动止盈" (+ Trailing TP) were
 * previously **always persisted as `kind: 'sl'`** — `perpTrailOrderRequest`
 * had no field able to express tp/sl at all (`positionSide` is the position
 * direction, not the leg type), `placePerpTrailOrder` hardcoded kind as
 * 'sl', and the frontend's trailing branch never read `r.side`. So the user
 * said TP, the system recorded SL, the panel labelled it "止损" (SL), and the
 * push said "止损已执行" (SL executed).
 *
 * Assertions one by one (all reading back the `conditional_orders` row and
 * the panel list):
 * - `kind: 'tp'` lands in **both spec.kind and the row's kind column** (the
 *   two feed different consumers: spec feeds `platformTpslViewLegs`'s leg
 *   attribution, the column feeds notification titles and panel rows);
 * - The panel row (`listConditionalOrders`, the data source of the table in
 *   the "止盈止损" (TP/SL) tab) reads 'tp';
 * - `platformTpslViewLegs` attributes it as `leg: 'takeProfit'`;
 * - **The default is still 'sl'**: calls without kind (existing calls and the
 *   "跟踪止损" (Trailing stop) entry) are unchanged to the letter.
 *
 * Phase 2's ⑥ additionally verifies the **activation basis** (unrelated to
 * kind; pinned along the same path): an order whose activation condition is
 * already met at placement (no activation price passed, or one already
 * crossed) must be pre-activated on persist, with the ack
 * `immediateActivation: true`. Previously only "not passed" was recognized;
 * passing an already-crossed price persisted as "waiting" — while engine
 * activates it on the first round, so ack and behavior disagreed.
 *
 * The notification branch isn't sent here — really sending would write the
 * notifications table and push to the user's phone. It's pinned by
 * `apps/engine/src/lib/notify-events.test.ts`: the title for kind='tp' says
 * "止盈" (TP). The three notify calls in monitor pass exactly the `row.kind`
 * this script asserts.
 *
 * ## ⚠️ Premise: this changes the label, not the behavior
 * "Trailing TP" and "trailing SL" run **exactly the same** — in this system a
 * trailing leg's activation price is always on the favorable side (the
 * trailing comment in tpsl-template.ts and `trailingSpec`'s
 * `favorUp = side === 'buy'` are both independent of kind). Both places in
 * engine that branch on kind require `row.groupId`, and a standalone
 * trailing order's groupId is always null. So this script **asserts no
 * behavioral difference**: asserting "the tp leg and the sl leg have the same
 * trigger direction / activation price algorithm" is this run's criterion.
 *
 * ## Safety boundaries (same as smoke-platform-leg-exec-amend)
 * - Runs only on accounts with `simulated=true`, asserted before running;
 *   exits if not met;
 * - **The contract must have no position at startup**: cleanup closes the
 *   contract's whole position, and this gate guarantees it only closes the
 *   part the script itself opened (memory `scoped-sweeps-not-blanket`);
 * - The activation price is **explicitly set far away** (long +10%): left
 *   empty = activates on placement, and any market move during these few
 *   minutes of smoke testing might really close the position;
 * - Phase 1 opens no position (pure schema checks); phase 2 requires an
 *   explicit `--fill`;
 * - Cleanup: every conditional order created this run is finalized + the
 *   position is closed, with a fallback in finally, **then self-verified
 *   after a dozen-odd seconds** (there's a lag between an ok close ack and
 *   exchange settlement / snapshot rebuild; checking too fast shows the
 *   illusion of "still there");
 * - Prints no key material.
 *
 * Usage (`--account` required, memory `smoke-account-must-be-named`):
 *   bun --env-file=../../.env run scripts/smoke-perp-trail-tp-kind.ts \
 *     okx --account=<uuid> --symbol=ETH-USDT-PERP --fill
 *
 * Both exchanges use `--symbol=ETH-USDT-PERP` (BTC has the user's existing
 * position; the startup gate would refuse to run).
 */
import { schema } from '@hoko/db';
import { type ConditionalSpec, perpTrailOrderRequest } from '@hoko/schemas';
import { and, eq, inArray } from 'drizzle-orm';
import { listConditionalOrders } from '../src/lib/conditional-orders';
import { db } from '../src/lib/db';
import { decimalString } from '../src/lib/decimal';
import { getPublicClient } from '../src/lib/market';
import { syncPerpActivity } from '../src/lib/perp-activity';
import {
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { platformTpslViewLegs } from '../src/lib/perp-tpsl';
import { placePerpTrailOrder } from '../src/lib/perp-trail-order';

const { conditionalOrders, exchangeAccounts } = schema;

const EXCHANGE = (process.argv[2] ?? 'okx') as 'okx' | 'bitget';
const SYMBOL =
  process.argv.find((a) => a.startsWith('--symbol='))?.split('=')[1] ??
  'ETH-USDT-PERP';
const FILL = process.argv.includes('--fill');
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
/**
 * Required, and a hard exit rather than a hint (memory
 * `smoke-account-must-be-named`): phase 2 really opens a position
 */
if (!ACCOUNT_ID) {
  console.error(
    '必须用 --account=<exchange_accounts.id> 指认账户行（不指认会落到随便哪条模拟盘账户上，而阶段 2 会真开仓）',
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
  console.error(`没有绑定的 ${EXCHANGE} 模拟盘账户 ${ACCOUNT_ID}`);
  process.exit(1);
}
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(1);
}
const userId = account.userId;
console.log(
  `=== ${EXCHANGE} 模拟盘 ${SYMBOL} account=${account.id} fill=${FILL} ===\n`,
);

// =====================================================================
// Phase 1: input layer (no position opened, no side effects)
// =====================================================================
console.log('--- 阶段 1：perpTrailOrderRequest 的 kind ---');
{
  const base = {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    triggerSource: 'mark' as const,
    callback: { type: 'pct' as const, value: '3' },
    execution: 'market' as const,
  };
  const parse = (extra: Record<string, unknown>) =>
    perpTrailOrderRequest.safeParse({ ...base, ...extra });

  check('kind: tp 收得下', parse({ kind: 'tp' }).success);
  check('kind: sl 收得下', parse({ kind: 'sl' }).success);
  check('kind 可缺省（存量调用不受影响）', parse({}).success);
  const omitted = parse({});
  check(
    '缺省时 schema 不自己填值（缺省语义由服务端一处决定）',
    omitted.success && omitted.data.kind === undefined,
  );
  check('kind 只收 tp/sl（别的值拒）', !parse({ kind: 'entry' }).success);
  check(
    'kind 与 positionSide 是两回事（两个都能同时给）',
    parse({ kind: 'tp', positionSide: 'long' }).success,
  );
}

// =====================================================================
// Phase 2: real path (open → place two trail legs → read back three places)
// =====================================================================
const createdConditionals = new Set<string>();
/**
 * The **second key** for cleanup: `placePerpTrailOrder` may "insert the row
 * but return an error ack" (resultFrom's guard blew up exactly that way
 * once); then the script never gets the id, `createdConditionals` is empty,
 * and the leg is left on the account.
 *
 * So also record "which conditional orders already exist on this account +
 * this contract before the run", and at cleanup finalize the new rows not on
 * that list. The scope stays narrow — **only the account + contract cell**,
 * not "all of the account's in-flight orders" (memory
 * `scoped-sweeps-not-blanket`: that would wrongly cancel orders the user
 * placed themselves in the app). The cost: if another session runs in
 * parallel on the same account and contract, it gets swept up too; on smoke
 * accounts that's acceptable, and it's exactly why "only one smoke test per
 * contract at a time".
 */
const preexistingConditionals = new Set<string>();
/**
 * Cleanup may sweep "rows that appeared this run" only if the snapshot was
 * **really taken**.
 *
 * An empty set doesn't mean "there were no conditional orders on this
 * contract before the run" — it may also mean that query never ran at all
 * (a DB hiccup, or someone later moving an early return before the
 * snapshot). The two look identical in cleanup, with wildly different
 * consequences: an empty set degrades "anything not on the list is mine"
 * into **finalizing every in-flight conditional order on this account and
 * contract**, including legs the user placed themselves.
 *
 * This is exactly the recurrence shape of the `scoped-sweeps-not-blanket`
 * lesson (last time it wrongly cancelled a SOL order the user placed in the
 * OKX app). Better to miss one leg we created — its id is in the log above,
 * and cleaning it by hand is one command — than to touch someone else's.
 */
let snapshotOk = false;
async function snapshotPreexisting(): Promise<void> {
  const rows = await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.exchangeAccountId, account?.id ?? ''),
      eq(conditionalOrders.symbol, SYMBOL),
    ),
    columns: { id: true },
  });
  for (const r of rows) preexistingConditionals.add(r.id);
  snapshotOk = true;
}

async function livePosition(): Promise<{ side: string; qty: number } | null> {
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account?.id,
  }).catch(() => undefined);
  const rows = await db.query.perpPositions.findMany({
    where: and(
      eq(schema.perpPositions.exchangeAccountId, account?.id ?? ''),
      eq(schema.perpPositions.symbol, SYMBOL),
    ),
  });
  const live = rows.find((r) => Math.abs(Number(r.data.quantity ?? 0)) > 0);
  return live ? { side: live.side, qty: Number(live.data.quantity) } : null;
}

async function cleanup(): Promise<void> {
  console.log('\n--- 收尾 ---');
  // Also account for the rows that appeared this run (including the "inserted
  // but error ack" kind; see preexistingConditionals). Skip the whole section
  // if the snapshot wasn't taken — an empty list would turn this step into a
  // whole-symbol sweep (see snapshotOk)
  if (snapshotOk) {
    const now = await db.query.conditionalOrders.findMany({
      where: and(
        eq(conditionalOrders.exchangeAccountId, account?.id ?? ''),
        eq(conditionalOrders.symbol, SYMBOL),
      ),
      columns: { id: true },
    });
    for (const r of now) {
      if (!preexistingConditionals.has(r.id)) createdConditionals.add(r.id);
    }
  } else {
    console.log(
      '  ⚠️ 开跑前的条件单快照没取成，只收本次拿到 id 的那些（不按合约扫）',
    );
  }
  if (createdConditionals.size) {
    await db
      .update(conditionalOrders)
      .set({ status: 'canceled', error: 'smoke_cleanup' })
      .where(
        and(
          inArray(conditionalOrders.id, [...createdConditionals]),
          inArray(conditionalOrders.status, ['pending', 'active', 'triggered']),
        ),
      );
    console.log(`  条件单终态化 ${createdConditionals.size} 条`);
  }
  const pos = await livePosition();
  if (pos) {
    const r = await closePerpPosition(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      positionSide: pos.side as 'long' | 'short',
      execution: 'market',
    });
    console.log(
      `  平仓 ${pos.side} ${pos.qty}: ${r.ok ? 'ok' : JSON.stringify(r)}`,
    );
  }
  /**
   * **Wait a bit before verifying**: an ok close ack only says the exchange
   * accepted it; settlement and position snapshot rebuild lag a beat, and
   * checking immediately shows the illusion of "still there".
   */
  console.log('  等 18s 让交易所结算 + 快照重建…');
  await new Promise((r) => setTimeout(r, 18_000));
  const still = await livePosition();
  check(
    '收尾自查：仓位已平回',
    still === null,
    still ? JSON.stringify(still) : '',
  );
  const live = createdConditionals.size
    ? await db.query.conditionalOrders.findMany({
        where: and(
          inArray(conditionalOrders.id, [...createdConditionals]),
          inArray(conditionalOrders.status, ['pending', 'active', 'triggered']),
        ),
      })
    : [];
  check(
    '收尾自查：本次建的条件单无在途',
    live.length === 0,
    `残留 ${live.length}`,
  );
}

async function phase2(): Promise<void> {
  console.log('\n--- 阶段 2：真实 trail 腿的 kind 落库与回读 ---');

  await snapshotPreexisting();
  const before = await livePosition();
  if (before) {
    console.error(
      `启动闸：${SYMBOL} 已有持仓（${before.side} ${before.qty}），拒跑——收尾平的是整仓，不能动存量`,
    );
    process.exit(1);
  }

  const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
  const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker(
    {
      exchange: EXCHANGE,
      marketType: 'perp',
      symbol: SYMBOL,
    },
  );
  const mark = Number(ticker.markPrice ?? ticker.last);
  if (!(mark > 0)) {
    check('取标记价', false);
    return;
  }
  const snapPx = (v: number): string =>
    decimalString(Math.round(v / meta.tickSize) * meta.tickSize);
  console.log(
    `  tick=${meta.tickSize} lot=${meta.lotSize} 标记价=${mark}（激活价放 +10%）`,
  );

  const lots = Math.max(1, Math.ceil(20 / (mark * meta.lotSize)));
  const qty = Number((lots * meta.lotSize).toFixed(8));
  const placed = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: String(qty),
    marginMode: 'cross',
  });
  if (!placed.ok) {
    check('开仓', false, JSON.stringify(placed));
    return;
  }
  check('开仓成交', true, `${qty} order=${placed.result.orderId}`);
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account?.id,
  });

  /**
   * A long's favorable direction is up: +10% is out of reach during these few
   * minutes of smoke testing, so the leg won't really activate
   */
  const activation = snapPx(mark * 1.1);
  const trailReq = {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    triggerSource: 'mark' as const,
    activationPrice: activation,
    callback: { type: 'pct' as const, value: '3' },
    execution: 'market' as const,
  };

  // ---- ① Trailing TP: kind passed all the way through ----
  const tp = await placePerpTrailOrder(userId, { ...trailReq, kind: 'tp' });
  if (!tp.ok) {
    check('挂移动止盈腿', false, JSON.stringify(tp));
    return;
  }
  const tpId = tp.result.conditionalId;
  createdConditionals.add(tpId);
  const tpRow = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, tpId),
  });
  if (!tpRow) {
    check('回读移动止盈腿', false);
    return;
  }
  const tpSpec = tpRow.spec as ConditionalSpec;
  check(
    '① spec.kind === tp（leg 归因读这里）',
    tpSpec.kind === 'tp',
    tpSpec.kind,
  );
  check(
    '① 行的 kind 列 === tp（通知标题与面板行读这里）',
    tpRow.kind === 'tp',
    tpRow.kind,
  );
  check(
    '① 未激活（激活价在远处）',
    // #1487: the activation price lives only in trailing.activationPrice
    tpSpec.trailing?.activationPrice === activation &&
      (tpRow.state as { trailingActivated?: boolean } | null)
        ?.trailingActivated !== true,
    `activation=${tpSpec.trailing?.activationPrice} mark=${mark}`,
  );

  // ---- ② Default is still sl: calls without kind unchanged to the letter
  // ----
  const sl = await placePerpTrailOrder(userId, trailReq);
  if (!sl.ok) {
    check('挂缺省（移动止损）腿', false, JSON.stringify(sl));
    return;
  }
  const slId = sl.result.conditionalId;
  createdConditionals.add(slId);
  const slRow = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, slId),
  });
  if (!slRow) {
    check('回读缺省腿', false);
    return;
  }
  const slSpec = slRow.spec as ConditionalSpec;
  check(
    '② 不带 kind → 仍落 sl（存量调用与「跟踪止损」入口不受影响）',
    slSpec.kind === 'sl' && slRow.kind === 'sl',
    `spec=${slSpec.kind} row=${slRow.kind}`,
  );

  // ---- ③ Panel label: data source of the table in the "止盈止损" (TP/SL)
  // tab ----
  const view = await listConditionalOrders(userId, {
    marketType: 'perp',
    symbol: SYMBOL,
    limit: 50,
  });
  const tpView = view.items.find((i) => i.id === tpId);
  const slView = view.items.find((i) => i.id === slId);
  check(
    '③ 面板行读出 tp（perp-positions-panel 据此印「止盈」）',
    tpView?.kind === 'tp',
    `kind=${tpView?.kind}`,
  );
  check('③ 缺省腿面板行仍是 sl', slView?.kind === 'sl', `kind=${slView?.kind}`);
  check(
    '③ 两条都是 trailing 腿（面板走「移动」渲染分支）',
    Boolean(tpView?.trailing) && Boolean(slView?.trailing),
  );

  // ---- ④ Leg attribution: spec → takeProfit / stopLoss ----
  const legs = platformTpslViewLegs([tpSpec, slSpec]);
  check(
    '④ platformTpslViewLegs 归成 takeProfit / stopLoss',
    legs[0]?.leg === 'takeProfit' && legs[1]?.leg === 'stopLoss',
    legs.map((l) => l.leg).join(','),
  );

  // ---- ⑤ Behavior unchanged beyond the label: both legs' trigger direction
  // / activation price identical ----
  check(
    '⑤ tp 腿与 sl 腿的触发方向一致（移动止盈的激活价同样在有利方向）',
    tpSpec.trigger?.direction === slSpec.trigger?.direction &&
      tpSpec.trigger?.direction === 'risesTo',
    `tp=${tpSpec.trigger?.direction} sl=${slSpec.trigger?.direction}`,
  );
  check(
    '⑤ 激活价与回调参数逐字相同（改 kind 没有改任何算法）',
    tpSpec.trailing?.activationPrice === slSpec.trailing?.activationPrice &&
      JSON.stringify(tpSpec.trailing) === JSON.stringify(slSpec.trailing),
  );
  check(
    '⑤ 独立跟踪委托的 groupId 恒 null（engine 的 tp/sl 分叉都要它，故不会被激活）',
    tpRow.groupId === null && slRow.groupId === null,
    `tp=${tpRow.groupId} sl=${slRow.groupId}`,
  );

  // ---- ⑥ Order whose activation condition is already met: pre-activated +
  // ack says so honestly ----
  /**
   * The activation price is put **on the already-crossed side** (below the
   * current price for a long). Previously such orders: not pre-activated on
   * persist, ack returned `immediateActivation: false`, frontend toast
   * printed "激活价 2203.58" (Activation price 2203.58) — all three saying
   * "it will wait", while engine's first round `price >= activation price`
   * holds on the spot and tracking starts immediately.
   *
   * Note this leg **is tracking as soon as it's placed**, not "waiting far
   * away": a 3% callback would really close the position. So it goes at the
   * end of the phase and is finalized by cleanup right after; the window is
   * only a few seconds.
   */
  const crossed = snapPx(mark * 0.92);
  const now = await placePerpTrailOrder(userId, {
    ...trailReq,
    activationPrice: crossed,
    /**
     * Callback set to 50% (not trailReq's 3%): this leg **is tracking as
     * soon as it's placed**, and a 3% callback line hugs the current price;
     * any market jump between the smoke test and cleanup would really
     * close the position. ⑥ only verifies persistence and the ack, so the
     * callback value doesn't matter; pick one that can't possibly be
     * reached in these few minutes to zero the risk.
     */
    callback: { type: 'pct', value: '50' },
    kind: 'sl',
  });
  if (!now.ok) {
    check('挂「激活价已被越过」的腿', false, JSON.stringify(now));
    return;
  }
  createdConditionals.add(now.result.conditionalId);
  const nowRow = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, now.result.conditionalId),
  });
  check(
    '⑥ 回执如实说「挂上即激活」（此前恒 false，toast 印「激活价 X」像是会等）',
    now.result.immediateActivation === true,
    `activation=${now.result.activationPrice} mark=${mark}`,
  );
  check(
    '⑥ 落库就预激活，不靠 engine 首轮再判一次价（同审计 H5 的窗口）',
    (nowRow?.state as { trailingActivated?: boolean } | null)
      ?.trailingActivated === true,
    JSON.stringify(nowRow?.state),
  );
  check(
    '⑥ 极值起点 = 创建时参照价（从这一刻起算回撤）',
    Number(
      (nowRow?.state as { trailingExtreme?: string } | null)?.trailingExtreme ??
        0,
    ) > 0,
    JSON.stringify(
      (nowRow?.state as { trailingExtreme?: string } | null)?.trailingExtreme,
    ),
  );
  check(
    '⑥ 没被越过的激活价照旧「要等」（①那条腿不受本次放宽影响）',
    tp.result.immediateActivation === false &&
      (tpRow.state as { trailingActivated?: boolean } | null)
        ?.trailingActivated !== true,
  );
}

try {
  if (FILL) await phase2();
  else console.log('\n（未加 --fill：跳过真实开仓的阶段 2）');
} finally {
  if (FILL) await cleanup();
  console.log(`\n=== ${pass} pass / ${failed} fail ===`);
  process.exit(failed > 0 ? 1 : 0);
}
