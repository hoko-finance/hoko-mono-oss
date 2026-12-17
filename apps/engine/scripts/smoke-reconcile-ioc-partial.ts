/**
 * Smoke test #430: close orders recovered by reconciliation must pass the IOC
 * fully-filled check (OKX demo trading, real orders).
 *
 * ## What it proves
 * Close leg placement outcome unknown → when the next round recovers it by
 * clientOrderId (`placePerpCloseOrder`'s existing branch → `reconcile`
 * really queries the exchange → `closeFromReconciled`):
 *   A. Target persisted for that attempt is 2 units, the exchange actually
 *      filled only 1 → `ioc_partial`, not placed
 *   B. Target 1 unit, filled 1 → placed + closeComplete
 *   C. The local row already has an exchange order id (reconcile doesn't
 *      look it up) → looked up by order id, likewise closed out by the
 *      fully-filled check
 *
 * ## How the window is reconstructed
 * "IOC filled only partly and then hit an ack timeout" never happens on
 * demand in demo trading, so it's built by hand: first persist a local close
 * order row (qty = target), then use **the same clientOrderId** to really
 * place a smaller IOC reduce-only market order on the exchange — to the
 * executor, that is exactly "last round placed an order, outcome unknown, not
 * fully filled".
 *
 * ## Result (2026-09-24, smoke-okx-master 028abcd5, BTC-USDT-PERP, 0.0001
 * per unit)
 * 9/9 passed: A recovered as `ioc_partial:0.0001/0.0002` with the local row
 * written back from the exchange; B judged placed with closeComplete and
 * filledBase matching the exchange; C, looked up by order id, likewise judged
 * not fully filled; A and C each persisted one fill notification. Demo
 * trading occasionally throws ECONNRESET (B's first round broke on the
 * read-back), so the read-back now retries.
 * The notification title being "已成交" (Filled) rather than "部分成交"
 * (Partially filled) is a by-product of how the window is built: the
 * exchange order itself was placed for 1 unit with status filled; in a real
 * scenario the order qty equals the target and the status would be partially
 * filled / cancelled.
 *
 * ## Safety boundaries
 * - Runs only on okx + simulated=true account rows, which must be named with
 *   `--account=<uuid>`
 * - Before running, the account must have **no position** on SYMBOL, or it
 *   refuses (never touches someone else's position)
 * - Opens only a 2-unit long at the minimum grid and only ever reduces what
 *   it opened; finally deletes the local and notification rows it created
 *   and closes out any of its own remaining position
 *
 * Usage: bun --env-file=.env run apps/engine/scripts/smoke-reconcile-ioc-partial.ts --account=<uuid>
 */
import { schema } from '@hoko/db';
import { and, eq, inArray, like, or } from 'drizzle-orm';
import { ConditionalExecutor } from '../src/conditional-orders/executor';
import { marketEnvFor, privateClientFor } from '../src/lib/clients';
import { db } from '../src/lib/db';
import { decStr, sleep } from '../src/lib/util';

const { exchangeAccounts, notifications, orders } = schema;
const SYMBOL = 'BTC-USDT-PERP';

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) pass++;
  else failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}

const accountId = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
if (!accountId) {
  console.error(
    '需要 --account=<uuid>（凭据取自 exchange_accounts，不是 .env）',
  );
  process.exit(1);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: eq(exchangeAccounts.id, accountId),
});
if (account?.exchange !== 'okx' || account.simulated !== true) {
  console.error('该账户行不是 okx 模拟盘（拒绝在实盘上运行）');
  process.exit(1);
}

const ref = {
  exchange: 'okx' as const,
  marketType: 'perp' as const,
  symbol: SYMBOL,
};
const client = privateClientFor(account);
const ex = new ConditionalExecutor();
const exAny = ex as any;

const RUN = `sk430${Date.now().toString(36)}`;
const localIds: string[] = [];
let opened = 0;

async function myLong(): Promise<number> {
  const positions = await client.getPositions('perp');
  return positions
    .filter((p) => p.ref.symbol === SYMBOL && p.side === 'long')
    .reduce((s, p) => s + Number(p.quantity), 0);
}

/** Persist a local row for "the previous round's close attempt" */
async function seedAttempt(
  clientOrderId: string,
  targetQty: number,
  exchangeOrderId?: string,
): Promise<string> {
  const [row] = await db
    .insert(orders)
    .values({
      userId: account!.userId,
      exchangeAccountId: account!.id,
      exchange: 'okx',
      simulated: true,
      marketType: 'perp',
      symbol: SYMBOL,
      clientOrderId,
      side: 'sell',
      type: 'market',
      timeInForce: 'ioc',
      reduceOnly: true,
      marginMode: 'cross',
      quantity: decStr(targetQty),
      status: 'pending',
      ...(exchangeOrderId ? { exchangeOrderId } : {}),
    })
    .returning({ id: orders.id });
  if (!row) throw new Error('seed failed');
  localIds.push(row.id);
  return row.id;
}

/**
 * Really place an IOC reduce-only sell on the exchange with the given
 * clientOrderId, and wait for it to settle
 */
async function realIocClose(clientOrderId: string, qty: number) {
  const placed = await client.placeOrder({
    ref,
    side: 'sell',
    type: 'market',
    quantity: decStr(qty),
    timeInForce: 'ioc',
    reduceOnly: true,
    marginMode: 'cross',
    clientOrderId,
  });
  await sleep(1500);
  return readBack(placed.orderId);
}

/**
 * Demo trading occasionally throws ECONNRESET: retry the read-back a few
 * times so one disconnect doesn't abort the whole smoke run
 */
async function readBack(orderId: string) {
  let last: unknown;
  for (let i = 0; i < 4; i++) {
    try {
      return await client.getOrder(ref, { orderId });
    } catch (e) {
      last = e;
      await sleep(1000);
    }
  }
  throw last;
}

/**
 * Take the executor's real recovery path: existing branch → reconcile →
 * closeFromReconciled
 */
function reconcileClose(attemptBase: string, qtyNow: number) {
  return exAny.placePerpCloseOrder(
    client,
    {
      row: { id: 'smoke', clientOrderId: attemptBase },
      account,
      attempt: 1,
      reason: 'smoke-430',
    },
    ref,
    qtyNow,
    { side: 'sell', type: 'market', tif: 'ioc', marginMode: 'cross' },
  );
}

try {
  if ((await myLong()) > 0) {
    console.error(`该账户在 ${SYMBOL} 上已有多仓，拒跑（不碰别人的仓位）`);
    process.exit(1);
  }
  const grid = await exAny.perpQtyGrid(ref, marketEnvFor('okx', true));
  if (!grid) throw new Error('取不到合约网格');
  const unit = Math.max(Number(grid.minBase), Number(grid.step));
  console.log(`网格 step=${grid.step} minBase=${grid.minBase} → 每份 ${unit}`);

  // -- Open a 2-unit long --
  const open = await client.placeOrder({
    ref,
    side: 'buy',
    type: 'market',
    quantity: decStr(unit * 2),
    marginMode: 'cross',
    clientOrderId: `${RUN}o`,
  });
  await sleep(2000);
  const openFinal = await readBack(open.orderId);
  opened = Number(openFinal.filledQuantity);
  console.log(`开仓 ${openFinal.status} filled=${openFinal.filledQuantity}`);
  if (!(opened >= unit * 2 * 0.999)) throw new Error('开仓没吃满，放弃');

  // -- A: target 2 units, actually filled 1 → ioc_partial --
  console.log('\nA. 落库目标 2 份，交易所只吃到 1 份');
  const baseA = `${RUN}a`;
  const idA = await seedAttempt(`${baseA}r1`, unit * 2);
  const exA = await realIocClose(`${baseA}r1`, unit);
  check(
    '交易所那张 IOC 吃满 1 份',
    Number(exA.filledQuantity) >= unit * 0.999,
    `${exA.status} ${exA.filledQuantity}`,
  );
  const outA = await reconcileClose(baseA, unit);
  check('认回结果不是 placed', outA.ok === false, JSON.stringify(outA));
  check(
    '是可重试的 ioc_partial',
    outA.retriable === true && String(outA.error).startsWith('ioc_partial:'),
    outA.error,
  );
  const rowA = await db.query.orders.findFirst({ where: eq(orders.id, idA) });
  check(
    '本地行按交易所回写了单号与成交量',
    rowA?.exchangeOrderId === exA.orderId &&
      Number(rowA?.filledQuantity) >= unit * 0.999,
    `${rowA?.status} ${rowA?.filledQuantity}`,
  );

  // -- B: target 1 unit, filled 1 → placed + closeComplete --
  console.log('\nB. 落库目标 1 份，交易所吃满 1 份');
  const baseB = `${RUN}b`;
  await seedAttempt(`${baseB}r1`, unit);
  const exB = await realIocClose(`${baseB}r1`, unit);
  const outB = await reconcileClose(baseB, unit);
  check(
    'placed',
    outB.ok === true && outB.placed === true,
    JSON.stringify(outB),
  );
  check('closeComplete === true', outB.closeComplete === true);
  check(
    'filledBase 等于交易所成交量',
    Number(outB.filledBase) === Number(exB.filledQuantity),
    `${outB.filledBase}`,
  );

  // -- C: local row already has an order id → look up by order id (reusing
  //    B's already-final order, no new order) --
  console.log('\nC. 本地已带交易所单号，目标 2 份（reconcile 不查单，走补查）');
  const baseC = `${RUN}c`;
  await seedAttempt(`${baseC}r1`, unit * 2, exB.orderId);
  const outC = await reconcileClose(baseC, unit);
  check(
    '按单号补查后判为没吃满',
    outC.ok === false && String(outC.error).startsWith('ioc_partial:'),
    JSON.stringify(outC),
  );

  // -- Partial fill notifications (one each for A and C; sent
  //    asynchronously, so wait a bit) --
  await sleep(1500);
  const notes = await db
    .select({ key: notifications.dedupeKey, title: notifications.title })
    .from(notifications)
    .where(
      and(
        eq(notifications.userId, account.userId),
        inArray(
          notifications.dedupeKey,
          localIds.map((id) => `fill:${id}:${decStr(unit)}`),
        ),
      ),
    );
  check(
    '没吃满的两次各播了一条成交通知',
    notes.length === 2,
    notes.map((n) => n.title).join(' | '),
  );
} catch (e) {
  failed++;
  console.error('冒烟中断：', e);
} finally {
  // Close only what we opened: opening filled qty minus what's already
  // closed, closed reduce-only
  try {
    const left = Math.min(await myLong(), opened);
    if (left > 1e-12) {
      await client.placeOrder({
        ref,
        side: 'sell',
        type: 'market',
        quantity: decStr(left),
        reduceOnly: true,
        marginMode: 'cross',
        clientOrderId: `${RUN}z`,
      });
      await sleep(1500);
    }
    console.log(`\n收尾：剩余自有多仓 ${decStr(await myLong())}`);
  } catch (e) {
    console.error('收尾平仓失败，请手动检查：', e);
  }
  if (localIds.length > 0) {
    await db
      .delete(notifications)
      .where(
        and(
          eq(notifications.userId, account.userId),
          or(
            ...localIds.map((id) =>
              like(notifications.dedupeKey, `fill:${id}:%`),
            ),
          ),
        ),
      );
    await db.delete(orders).where(inArray(orders.id, localIds));
  }
  await client.close().catch(() => {});
  console.log(`\n${pass} 通过 / ${failed} 失败`);
  process.exit(failed > 0 ? 1 : 0);
}
