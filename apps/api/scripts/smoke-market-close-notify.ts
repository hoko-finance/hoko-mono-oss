/**
 * Smoke test #428: a successful market close must produce a fill notification
 * (OKX demo trading, real orders).
 *
 * ## What it proves
 * Market close goes IOC; `doClosePerp` reads back the terminal state within
 * the request and writes the filled quantity on the spot — reconciliation
 * only scans in-flight rows and never sees "0 → N". Before the fix this fill
 * **never** sent a notification; after the fix it's sent as soon as the
 * request writes the DB (notifyInlineFill). This goes through the real api
 * entry `closePerpPosition` and asserts:
 *   1. Ack ok, terminal filled, filled qty = the 1 unit opened
 *   2. notifications gets a `fill:{local order id}:{qty}` row, title "已成交"
 *      (Filled), body containing "永续卖出" (Perp sell) and the fill price
 *   3. Look again after a round: still only one row for the same fill (not
 *      re-sent because reconciliation sees it again)
 *   4. Sync the position snapshot once before closing; the body must contain
 *      "本笔盈亏" (PnL for this fill) and match
 *      (avg close price − snapshot avg entry price) × qty
 *
 * ## Results (2026-09-24, smoke-okx-master 028abcd5, BTC-USDT-PERP, 0.0001)
 * - main (with #429): 5/5 passed — ack filled 0.0001 @ 84133.3, one row
 *   `fill:{id}:0.0001` "已成交 · BTCUSDT / 永续卖出 0.0001 @ 84133.3", still one
 *   row 5 seconds later.
 * - Control, before #429 (66ccce9): the close fills just the same, but **not
 *   a single notification** (1/5) — exactly the symptom the user reported.
 * - The first script version's body had no PnL line: PnL takes the avg price
 *   from the local position snapshot, and the script opened directly with no
 *   sync path to build a snapshot. It now force-runs syncPerpPositions once
 *   before closing.
 * - After adding the sync (same day): snapshot entry 84150.9 → close 84150.8,
 *   PnL −0.00001, body printed "本笔盈亏 -0.0000 USDT" — a signed zero.
 *   pnlLine has since changed to "亏损不足 0.0001" (loss under 0.0001); rerun
 *   8/8 (entry 84149.1 → 84148.7, "本笔盈亏 亏损不足 0.0001 USDT").
 *
 * ## Safety boundaries
 * - Runs only on an okx + simulated=true + active account row; `--account=
 *   <uuid>` is required; and the user must have only this one active okx row
 *   (closePerpPosition picks the account by user; with several it may land on
 *   another row)
 * - Refuses to run if the contract already has a long position; opens only 1
 *   unit of the minimum grid and closes only what it opened
 * - Notification and order rows are both **kept**: they're things that really
 *   happened (real order, real fill), and keeping them lets you see them
 *   directly in the in-app list
 *
 * Usage: bun --env-file=.env run apps/api/scripts/smoke-market-close-notify.ts --account=<uuid>
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { and, eq, like } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { syncPerpPositions } from '../src/lib/perp-activity';
import { closePerpPosition } from '../src/lib/perp-order';

const { exchangeAccounts, notifications, perpPositions } = schema;
const SYMBOL = 'BTC-USDT-PERP';
const UNIT = '0.0001';

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) pass++;
  else failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
if (
  account?.exchange !== 'okx' ||
  account.simulated !== true ||
  account.status !== 'active'
) {
  console.error('该账户行不是 active 的 okx 模拟盘（拒绝运行）');
  process.exit(1);
}
const siblings = await db.query.exchangeAccounts.findMany({
  where: and(
    eq(exchangeAccounts.userId, account.userId),
    eq(exchangeAccounts.exchange, 'okx'),
    eq(exchangeAccounts.status, 'active'),
  ),
});
if (siblings.length !== 1) {
  console.error('该用户名下 active 的 okx 行不止一条，平仓可能落到别的行上');
  process.exit(1);
}

const ref = {
  exchange: 'okx' as const,
  marketType: 'perp' as const,
  symbol: SYMBOL,
};
const client = getAdapter('okx').createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  { simulated: true },
);

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 4; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await sleep(1000);
    }
  }
  throw last;
}

async function myLong(): Promise<number> {
  const positions = await withRetry(() => client.getPositions('perp'));
  return positions
    .filter((p) => p.symbol === SYMBOL && p.side === 'long')
    .reduce((s, p) => s + Number(p.quantity), 0);
}

let opened = 0;
let closed = 0;
let entry = Number.NaN;
try {
  if ((await myLong()) > 0) {
    console.error(`该账户在 ${SYMBOL} 上已有多仓，拒跑（不碰别人的仓位）`);
    process.exit(1);
  }
  const open = await client.placeOrder({
    ref,
    side: 'buy',
    type: 'market',
    quantity: UNIT,
    marginMode: 'cross',
    clientOrderId: `sk428${Date.now().toString(36)}`,
  });
  await sleep(2000);
  const openFinal = await withRetry(() =>
    client.getOrder(ref, { orderId: open.orderId }),
  );
  opened = Number(openFinal.filledQuantity);
  console.log(`开仓 ${openFinal.status} filled=${openFinal.filledQuantity}`);
  if (!(opened > 0)) throw new Error('开仓没成交，放弃');

  /**
   * Sync the position snapshot once before closing: the notification's PnL
   * line takes the avg entry price from the local snapshot **before the
   * close** (positionCloseBasis). In the product, scheduled sync covers it;
   * the script opens directly, so without this step there is no snapshot and
   * the PnL line is (correctly) omitted.
   */
  console.log('\n同步仓位快照（syncPerpPositions，force）');
  const synced = await syncPerpPositions(account.userId, 'okx', {
    accountId: account.id,
    force: true,
  });
  const snap = await db.query.perpPositions.findMany({
    columns: { data: true, syncedAt: true, marginMode: true },
    where: and(
      eq(perpPositions.exchangeAccountId, account.id),
      eq(perpPositions.symbol, SYMBOL),
      eq(perpPositions.side, 'long'),
    ),
  });
  entry = Number(
    (snap[0]?.data as { entryPrice?: string } | undefined)?.entryPrice,
  );
  check(
    '快照里恰好一行多仓且带开仓均价',
    !synced.error && snap.length === 1 && entry > 0,
    `rows=${snap.length} entry=${entry} mode=${snap[0]?.marginMode ?? '-'}${synced.error ? ` err=${synced.error}` : ''}`,
  );

  console.log('\n市价平仓（api closePerpPosition）');
  const r = await closePerpPosition(account.userId, {
    exchange: 'okx',
    symbol: SYMBOL,
    positionSide: 'long',
    marginMode: 'cross',
    execution: 'market',
    quantity: UNIT,
  });
  if (!r.ok) throw new Error(`平仓失败：${JSON.stringify(r)}`);
  const res = r.result;
  closed = Number(res.filledQuantity ?? 0);
  check(
    '回执 filled、成交 1 份',
    res.status === 'filled' && closed === Number(UNIT),
    `${res.status} ${res.filledQuantity} @ ${res.avgFillPrice ?? '-'}`,
  );

  // Notifications don't wait on the outbound send (notifyInlineFill); poll the
  // DB
  const key = like(notifications.dedupeKey, `fill:${res.orderId}:%`);
  let rows: { title: string; body: string | null; key: string }[] = [];
  for (let i = 0; i < 20 && rows.length === 0; i++) {
    await sleep(500);
    rows = await db
      .select({
        title: notifications.title,
        body: notifications.body,
        key: notifications.dedupeKey,
      })
      .from(notifications)
      .where(and(eq(notifications.userId, account.userId), key));
  }
  const note = rows[0];
  check('落了一条成交通知', rows.length === 1, note?.key ?? '没有');
  check('标题「已成交」', !!note?.title.startsWith('已成交'), note?.title);
  check(
    '正文带「永续卖出」与成交价',
    !!note?.body?.includes('永续卖出') &&
      !!res.avgFillPrice &&
      !!note.body.includes(res.avgFillPrice),
    note?.body?.replaceAll('\n', ' | ') ?? '',
  );

  // The PnL line: exchange basis, (avg close − avg entry) × closed qty,
  // excluding fees
  const pnl = (Number(res.avgFillPrice) - entry) * closed;
  const abs = Math.abs(pnl);
  const decimals = 4;
  const expected =
    abs > 0 && Number(abs.toFixed(decimals)) === 0
      ? `本笔盈亏 ${pnl > 0 ? '盈利' : '亏损'}不足 0.0001 USDT`
      : `本笔盈亏 ${pnl > 0 ? '+' : pnl < 0 ? '-' : ''}${abs.toFixed(decimals)} USDT`;
  check(
    '正文带盈亏那一行且数对得上',
    !!note?.body?.includes(expected),
    `期望「${expected}」（entry ${entry} → close ${res.avgFillPrice}）`,
  );
  // A criterion independent of the formula above: a signed zero (-0.0000 /
  // +0.00) reads like "lost 0"
  check(
    '正文没有带符号的零',
    !/[+-]0\.0+ /.test(note?.body ?? ''),
    note?.body?.replaceAll('\n', ' | ') ?? '',
  );

  // Reconciliation (if the dev api is running) or another path sees the same
  // fill again: must still be one row
  await sleep(5000);
  const again = await db
    .select({ key: notifications.dedupeKey })
    .from(notifications)
    .where(and(eq(notifications.userId, account.userId), key));
  check('5 秒后仍只有一行（不重发）', again.length === 1, `${again.length}`);
} catch (e) {
  failed++;
  console.error('冒烟中断：', e);
} finally {
  try {
    const left = Math.min(await myLong(), Math.max(0, opened - closed));
    if (left > 1e-12) {
      await client.placeOrder({
        ref,
        side: 'sell',
        type: 'market',
        quantity: String(left),
        reduceOnly: true,
        marginMode: 'cross',
        clientOrderId: `sk428z${Date.now().toString(36)}`,
      });
      await sleep(1500);
    }
    console.log(`\n收尾：剩余自有多仓 ${await myLong()}`);
  } catch (e) {
    console.error('收尾平仓失败，请手动检查：', e);
  }
  await client.close().catch(() => {});
  console.log(`\n${pass} 通过 / ${failed} 失败`);
  process.exit(failed > 0 ? 1 : 0);
}
