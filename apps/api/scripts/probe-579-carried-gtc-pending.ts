/**
 * Probe: Issue #579 — when engine, across triggers, re-claims a GTC close
 * order that is **still resting**, it treats it as "not closed", returns
 * `carried_short`, bumps the generation and places another full-size order.
 *
 * Runs on **real demo trading** (OKX / Bitget) with engine's
 * `ConditionalExecutor` as is (real lock, real position query, real order,
 * real read-back); only the "outcome unknown" step is fabricated by hand:
 *
 * 1. Open: market-buy the minimum size via the product path `placePerpOrder`
 *    (with `--batches=2`, buy twice; the second stands for "another batch" on
 *    the same contract).
 * 2. Fabricate a whole-leg (ratio 100) limit stop-loss leg, source order =
 *    the first open order, generation N=1.
 * 3. First trigger: `executeClose(attempt=N)`; the executor places a
 *    reduceOnly GTC limit sell at the base price. The base price is **current
 *    price × 1.5** — the sell rests above market, guaranteeing it rests
 *    unfilled (the real scenario is a gap down through the limit offset,
 *    where the order likewise rests with zero fills; the executor only looks
 *    at status and filled quantity, not why it didn't fill).
 * 4. Revert that child order's local row to "outcome unknown" (pending +
 *    ack_unknown, order id cleared) — equivalent to the first ack being lost
 *    and reconciliation retries exhausted, so the leg returns to active
 *    without a generation bump (#530), carriedAttempt=N.
 * 5. Next trigger: `executeClose(attempt=N, carried=true)`.
 *    - Before the fix: re-claims the resting order (0 filled) → remaining =
 *      full size → `carried_short`;
 *    - After the fix: the resting unfilled remainder is deducted as in-flight
 *      → settles as placed, no generation bump.
 * 6. Only when step 5 returns carried_short: bump the generation as monitor
 *    does, `executeClose(attempt=N+1)`, and observe the consequence — single
 *    batch: `nothing_closable` (the resting order takes up all closable
 *    size); two batches: **another full-size order is placed** (coexisting
 *    with the old one; if both fill, they close the other batch).
 *    Criterion: in-flight close size under this leg ≤ the leg's target size.
 *
 * `--grow` (with `--batches=3`): before step 5, double the source order's
 * filled quantity to simulate "the source order filled some more between the
 * two triggers" — the resting old order can't cover the new target. After the
 * fix: cancel the old order first, carried_short, next generation tops up 2x;
 * before the fix: old order not canceled, next generation places another 2x →
 * 3x in flight. (Only the local source row is changed; the position really is
 * 3 batches, so closable size is unconstrained and stacking becomes visible.)
 *
 * Cleanup: cancel by this script's own clientOrderId, close the position this
 * script opened (the startup gate guarantees the contract had no long
 * position at start), and finalize the leg and child order rows.
 *
 * Usage: cd apps/api && bun --env-file=../../.env run scripts/probe-579-carried-gtc-pending.ts \
 *         <okx|bitget> --account=<exchange_accounts.id> [--symbol=ETH-USDT-PERP] [--batches=1|2|3] [--grow]
 */
import { schema } from '@hoko/db';
import type { ConditionalExecution } from '@hoko/schemas';
import { and, eq, inArray, like } from 'drizzle-orm';
import { ConditionalExecutor } from '../../engine/src/conditional-orders/executor';
import {
  type AccountRow,
  privateClientFor,
} from '../../engine/src/lib/clients';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import {
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';

const { conditionalOrders, exchangeAccounts, orders } = schema;

const EXCHANGE = (process.argv.slice(2).find((a) => !a.startsWith('--')) ??
  'bitget') as 'bitget' | 'okx';
const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const ACCOUNT_ID = arg('account');
const SYMBOL = arg('symbol') ?? 'ETH-USDT-PERP';
const BATCHES = Number(arg('batches') ?? 2);
const GROW = process.argv.includes('--grow');
/**
 * Generation of the first trigger (only >0 takes the `r1` suffix, matching
 * the shape of real legs that have been retried)
 */
const N = 1;

if (!ACCOUNT_ID) {
  console.error('必须 --account=<uuid> 指认账户行');
  process.exit(1);
}

let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (!ok) failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const account = (await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.id, ACCOUNT_ID),
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.status, 'active'),
  ),
})) as AccountRow | undefined;
if (account?.simulated !== true) {
  console.error('账户不存在、不是该所、或不是模拟盘——拒跑');
  process.exit(1);
}
const userId = account.userId;
const ref = { exchange: EXCHANGE, marketType: 'perp' as const, symbol: SYMBOL };
console.log(
  `=== #579 ${EXCHANGE} 模拟盘 account=${account.id} ${SYMBOL} batches=${BATCHES} ===\n`,
);

async function longQty(): Promise<number> {
  const c = privateClientFor(account as AccountRow);
  try {
    const ps = await c.getPositions('perp');
    return ps
      .filter((p) => p.ref.symbol === SYMBOL && p.side === 'long')
      .reduce((s, p) => s + Number(p.quantity), 0);
  } finally {
    await c.close().catch(() => {});
  }
}

// Startup gate: cleanup closes the position this script opens, so there must
// be no long position at start (never touch existing positions)
if ((await longQty()) > 0) {
  console.error(`${SYMBOL} 上已有多头仓位，拒跑（换 --symbol 或换账户）`);
  process.exit(1);
}

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker(
  ref,
);
const mark = Number(ticker.markPrice ?? ticker.last);
const qty = String(
  Number(
    (
      Math.ceil(Math.max(8 / mark, meta.minTradeSize) / meta.lotSize) *
      meta.lotSize
    ).toFixed(8),
  ),
);
const restingPx = String(
  Number((Math.floor((mark * 1.5) / meta.tickSize) * meta.tickSize).toFixed(8)),
);
console.log(`标记价=${mark} 每批数量=${qty} 挂单基准价=${restingPx}\n`);

const LEG_CLORD = `hk579${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
const execution: ConditionalExecution = { type: 'limit' };
const createdOrders = new Set<string>();
let legId: string | undefined;
let opened = 0;

async function main(): Promise<void> {
  // —— 1 Open ——
  const sources: string[] = [];
  for (let i = 0; i < BATCHES; i++) {
    const r = await placePerpOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side: 'buy',
      type: 'market',
      quantity: qty,
      marginMode: 'cross',
    });
    if (!r.ok) {
      check(`开仓 #${i + 1}`, false, JSON.stringify(r));
      return;
    }
    createdOrders.add(r.result.orderId);
    sources.push(r.result.orderId);
    opened += Number(qty);
  }
  await sleep(1500);
  const src = await db.query.orders.findFirst({
    where: eq(orders.id, sources[0] as string),
  });
  const pos = await longQty();
  console.log(
    `  开仓完成：源单成交=${src?.filledQuantity} 实时多头=${pos}（期望 ${opened}）`,
  );
  if (!(Number(src?.filledQuantity) > 0)) {
    check('源单成交量已回写', false, String(src?.filledQuantity));
    return;
  }

  // —— 2 Fabricate leg: whole-leg limit stop-loss, source order = batch 1 ——
  const [leg] = await db
    .insert(conditionalOrders)
    .values({
      userId,
      exchangeAccountId: account!.id,
      exchange: EXCHANGE,
      marketType: 'perp',
      symbol: SYMBOL,
      kind: 'sl',
      status: 'triggered',
      groupId: src!.id,
      sourceOrderId: src!.id,
      clientOrderId: LEG_CLORD,
      spec: {
        kind: 'sl',
        ratioPct: '100',
        positionSide: 'long',
        marginMode: 'cross',
        execution,
        trigger: { source: 'perp_mark', price: String(mark * 0.5) },
      },
      state: { attempts: N, carriedAttempt: N },
    } as typeof conditionalOrders.$inferInsert)
    .returning();
  if (!leg) throw new Error('腿写入失败');
  legId = leg.id;

  const exec = new ConditionalExecutor();
  const run = async (attempt: number, carried: boolean) => {
    const row = await db.query.conditionalOrders.findFirst({
      where: eq(conditionalOrders.id, leg.id),
    });
    return exec.executeClose({
      row: row!,
      account: account!,
      ratioPct: 100,
      execution,
      premiumBasePx: restingPx,
      attempt,
      carried,
      reason: 'sl',
    });
  };

  // —— 3 First trigger: place the GTC ——
  console.log('\n--- 第一次触发（世代 N）：执行器挂 GTC 限价平仓单 ---');
  const first = await run(N, false);
  console.log(`  回执 ${JSON.stringify(first)}`);
  const child = await db.query.orders.findFirst({
    where: eq(orders.clientOrderId, `${LEG_CLORD}r${N}`),
  });
  if (child) createdOrders.add(child.id);
  check(
    '世代 N 的 GTC 挂出且挂着未成交',
    first.ok === true &&
      'placed' in first &&
      first.placed === true &&
      child?.status === 'open' &&
      Number(child.filledQuantity) === 0,
    `status=${child?.status} filled=${child?.filledQuantity} px=${child?.price}`,
  );
  if (!child) return;

  // —— 4 Fabricate "outcome unknown": ack lost, reconciliation exhausted, leg
  // back to active without a generation bump ——
  await db
    .update(orders)
    .set({
      status: 'pending',
      rejectReason: 'ack_unknown',
      exchangeOrderId: null,
    })
    .where(eq(orders.id, child.id));

  // —— Source order filled some more (--grow) ——
  let legTarget = Number(src!.filledQuantity);
  if (GROW) {
    legTarget = Number(src!.filledQuantity) * 2;
    await db
      .update(orders)
      .set({ quantity: String(legTarget), filledQuantity: String(legTarget) })
      .where(eq(orders.id, src!.id));
    console.log(`  （--grow）源单成交量改为 ${legTarget}`);
  }

  // —— 5 Next trigger: the carried-over generation ——
  console.log('\n--- 再次触发（carried，仍是世代 N）---');
  const second = await run(N, true);
  console.log(`  回执 ${JSON.stringify(second)}`);
  const childAfter = await db.query.orders.findFirst({
    where: eq(orders.id, child.id),
  });
  console.log(
    `  认回后子单 status=${childAfter?.status} filled=${childAfter?.filledQuantity} exOrdId=${childAfter?.exchangeOrderId}`,
  );
  const short =
    second.ok === false && String(second.error).startsWith('carried_short');
  if (GROW) {
    check(
      '盖不住新目标量：先撤掉挂着的旧单（本地行已是终态）',
      !['pending', 'open', 'partiallyFilled'].includes(
        String(childAfter?.status),
      ),
      `status=${childAfter?.status}`,
    );
  } else {
    check(
      '认回仍挂着的 GTC：按在途扣掉，不判 carried_short',
      !short,
      short ? String((second as { error?: string }).error) : 'ok',
    );
  }

  // —— 6 Pre-fix consequence: bump the generation as monitor does and retry ——
  if (short) {
    console.log(
      '\n--- 换代（世代 N+1），monitor 在 carried_short 之后就是这么做的 ---',
    );
    const third = await run(N + 1, false);
    console.log(`  回执 ${JSON.stringify(third)}`);
    const next = await db.query.orders.findFirst({
      where: eq(orders.clientOrderId, `${LEG_CLORD}r${N + 1}`),
    });
    if (next) createdOrders.add(next.id);
    const live = await db.query.orders.findMany({
      where: and(
        like(orders.clientOrderId, `${LEG_CLORD}%`),
        inArray(orders.status, ['pending', 'open', 'partiallyFilled']),
      ),
      columns: { clientOrderId: true, quantity: true, status: true },
    });
    const liveQty = live.reduce((s, o) => s + Number(o.quantity), 0);
    console.log(
      `  这条腿名下在途平仓单：${live.map((o) => `${o.clientOrderId}:${o.quantity}:${o.status}`).join(' ')}（合计 ${liveQty}，腿的目标 ${legTarget}）`,
    );
    check(
      '这条腿名下在途平仓量不超过它的目标量',
      liveQty <= legTarget + 1e-12,
      `${liveQty} vs ${legTarget}`,
    );
  }
}

async function cleanup(): Promise<void> {
  console.log('\n--- 收尾 ---');
  const c = privateClientFor(account as AccountRow);
  try {
    const mine = await db.query.orders.findMany({
      where: like(orders.clientOrderId, `${LEG_CLORD}%`),
    });
    for (const o of mine) {
      if (!o.clientOrderId) continue;
      await c
        .cancelOrder(ref, { clientOrderId: o.clientOrderId })
        .then(() => console.log(`  撤单 ${o.clientOrderId} ok`))
        .catch((e) =>
          console.log(
            `  撤单 ${o.clientOrderId}: ${e instanceof Error ? e.message : e}`,
          ),
        );
      createdOrders.add(o.id);
    }
  } finally {
    await c.close().catch(() => {});
  }
  if (legId) {
    await db
      .update(conditionalOrders)
      .set({ status: 'canceled', error: 'probe_cleanup' })
      .where(eq(conditionalOrders.id, legId));
  }
  await sleep(1000);
  const left = await longQty();
  if (left > 0) {
    // The startup gate guarantees no long at start: any long now was opened
    // by this script
    const r = await closePerpPosition(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      positionSide: 'long',
      execution: 'market',
    });
    console.log(`  平仓 ${left}: ${r.ok ? 'ok' : JSON.stringify(r)}`);
  }
  if (createdOrders.size) {
    await db
      .update(orders)
      .set({ status: 'canceled' })
      .where(
        and(
          inArray(orders.id, [...createdOrders]),
          inArray(orders.status, ['pending', 'open', 'partiallyFilled']),
        ),
      );
  }
  await sleep(1000);
  console.log(`  收尾后实时多头=${await longQty()}`);
}

try {
  await main();
} catch (e) {
  failed++;
  console.error('探针异常', e);
} finally {
  await cleanup();
}
console.log(`\n${failed ? `❌ ${failed} 项不成立` : '✅ 全部成立'}`);
process.exit(failed ? 1 : 0);
