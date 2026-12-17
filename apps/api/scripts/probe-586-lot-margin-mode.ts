/**
 * Probe: Issue #586 — after the lot ledger is bucketed by margin mode, **cross
 * and isolated coexisting on the same instrument in net mode** no longer
 * offset each other across modes. The scenario reuses #580's probe (same
 * account, same path), with assertions flipped:
 *
 * - F1 (exchange fact, rechecked): with an existing isolated short Q, placing
 *   a cross buy Q makes the exchange open a separate cross long; the two
 *   coexist;
 * - F2 (ledger, this Issue's fix): with the snapshot still at the "only
 *   isolated short" round, fills are caught up in place (`catchUpPerpFills`);
 *   the cross buy does **not** offset the isolated short lot but opens a
 *   `long/cross` lot; the isolated short lot's remainder is unchanged;
 * - F3 (reconciliation no longer adds a fake genesis): after one full sync
 *   round, the instrument has no genesis lot at all, and both lots still have
 *   remainder Q;
 * - F4 (attribution when cleanup is a same-mode close): after each of the two
 *   positions is closed reduceOnly in its own mode, each lot is offset by
 *   exactly its own close fill, `pnl_basis='attributed'`, still no genesis.
 *
 * Product paths throughout: `placePerpOrder` to place, `syncPerpActivity` /
 * `catchUpPerpFills` to sync, cleanup via the adapter's reduceOnly market
 * close followed by a sync.
 *
 * ## Safety boundary
 * - Runs only on account rows with `simulated=true` that are explicitly named;
 *   the adapter must read net mode;
 * - Start gate: no position, no resting order, no algo order on the
 *   instrument — cleanup closes both positions on the instrument and cancels
 *   its algo orders, so only a clean start guarantees everything touched
 *   belongs to this script;
 * - Opens with minimum size; never prints key material.
 *
 * Usage: cd apps/api && bun --env-file=../../.env run scripts/probe-586-lot-margin-mode.ts \
 *         --account=<uuid> [--symbol=SOL-USDT-PERP] [--lev=5]
 */
import { schema } from '@hoko/db';
import type { ExchangeCredentials } from '@hoko/exchange-adapters';
import { getAdapter } from '@hoko/exchange-adapters';
import { and, eq, inArray } from 'drizzle-orm';
import * as claim from '../src/lib/claim-orders';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { optionAdapterConfig } from '../src/lib/option-order';
import { catchUpPerpFills, syncPerpActivity } from '../src/lib/perp-activity';
import { perpInstrumentMeta, placePerpOrder } from '../src/lib/perp-order';

const { exchangeAccounts, fills, positionLotCloses, positionLots } = schema;

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const EXCHANGE = 'okx' as const;
const ACCOUNT_ID = arg('account');
const SYMBOL = arg('symbol') ?? 'SOL-USDT-PERP';
const LEV = Number(arg('lev') ?? '5');

if (!ACCOUNT_ID) {
  console.error('必须 --account=<uuid> 指认账户行');
  process.exit(1);
}
const found = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.id, ACCOUNT_ID),
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.status, 'active'),
    eq(exchangeAccounts.simulated, true),
  ),
});
if (found?.simulated !== true) {
  console.error('找不到该 active 的 OKX 模拟盘账户行；拒跑');
  process.exit(1);
}
const account = found;
const userId = account.userId;
const client = getAdapter(EXCHANGE).createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  optionAdapterConfig(EXCHANGE),
);
const ref = { exchange: EXCHANGE, marketType: 'perp' as const, symbol: SYMBOL };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (!ok) failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}

async function symPositions() {
  return (await client.getPositions('perp')).filter(
    (p) => p.ref.symbol === SYMBOL && Number(p.quantity) > 0,
  );
}
async function symConditionals() {
  return (await client.getOpenConditionalOrders('perp')).filter(
    (o) => o.ref.symbol === SYMBOL,
  );
}
async function symLots() {
  return db.query.positionLots.findMany({
    where: and(
      eq(positionLots.exchangeAccountId, account.id),
      eq(positionLots.symbol, SYMBOL),
    ),
  });
}
const fmtLots = (
  rows: {
    side: string;
    marginMode: string;
    remainingQty: string;
    source: string;
  }[],
) =>
  rows
    .map((l) => `${l.side}/${l.marginMode}:${l.remainingQty}(${l.source})`)
    .join(' ');

// —— Precheck ——
const mode = await client.getPerpPositionMode?.();
console.log(
  `=== #586 okx 模拟盘 account=${account.id} ${SYMBOL} 持仓模式=${mode} ===\n`,
);
if (mode !== 'one_way') {
  console.error('adapter 读到的不是单向持仓，拒跑（#586 只在单向持仓下成立）');
  process.exit(1);
}
const openOrders = (await client.getOpenOrders('perp')).filter(
  (o) => o.ref.symbol === SYMBOL,
);
if (
  (await symPositions()).length ||
  openOrders.length ||
  (await symConditionals()).length
) {
  console.error(`${SYMBOL} 上已有仓位 / 挂单 / 策略单，拒跑（换 --symbol）`);
  process.exit(1);
}

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker(
  ref,
);
const mark = Number(ticker.markPrice ?? ticker.last);
const Q = String(
  Number(
    (
      Math.ceil(Math.max(20 / mark, meta.minTradeSize) / meta.lotSize) *
      meta.lotSize
    ).toFixed(8),
  ),
);
console.log(`标记价=${mark} Q=${Q}\n`);

const sync = () =>
  syncPerpActivity(userId, EXCHANGE, { force: true, accountId: account.id });

let sOrderId: string | undefined;
let pOrderId: string | undefined;
const startedAt = Date.now();

async function main(): Promise<void> {
  await sync();
  await claim.refreshPerpPositionMode(account, client).catch(() => undefined);
  await sleep(1000);
  // At start the instrument should have no leftover lots (any would be another
  // session's ledger and would pollute the assertions)
  const stale = await symLots();
  if (stale.some((l) => Number(l.remainingQty) > 0)) {
    check('启动闸：该合约无遗留批次', false, fmtLots(stale));
    return;
  }

  // —— S: isolated short Q ——
  console.log('\n--- S：逐仓开空 ---');
  const s = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'sell',
    type: 'market',
    quantity: Q,
    marginMode: 'isolated',
    leverage: LEV,
  });
  if (!s.ok) {
    check('S 受理', false, JSON.stringify(s));
    return;
  }
  sOrderId = s.result.orderId;
  await sleep(2000);
  await sync();
  const sLots = (await symLots()).filter((l) => l.orderId === sOrderId);
  console.log(`  S order=${sOrderId} 批次=${fmtLots(sLots)}`);
  check(
    'S 的批次是 short/isolated',
    sLots.length === 1 && sLots[0]?.marginMode === 'isolated',
  );

  // —— P: cross buy Q; **no sync**, snapshot stays at the only-isolated-short
  // round ——
  console.log('\n--- P：全仓开多，快照不刷新 ---');
  const p = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: Q,
    marginMode: 'cross',
    leverage: LEV,
  });
  if (!p.ok) {
    check('P 受理', false, JSON.stringify(p));
    return;
  }
  pOrderId = p.result.orderId;
  await sleep(2500);

  // —— F1 ——
  const pos = await symPositions();
  console.log(
    `  交易所仓位：${pos.map((x) => `${x.marginMode}:${x.side}:${x.quantity}`).join(' ')}`,
  );
  const f1 =
    pos.some((x) => x.marginMode === 'cross' && x.side === 'long') &&
    pos.some((x) => x.marginMode === 'isolated' && x.side === 'short');
  check('F1 单向持仓下全仓多与逐仓空并存', f1);
  if (!f1) return;

  // —— F2: in-place catch-up by the attach gate (previous-round snapshot) ——
  await catchUpPerpFills(account, client);
  const pFills = await db.query.fills.findMany({
    where: and(
      eq(fills.exchangeAccountId, account.id),
      eq(fills.orderId, pOrderId),
    ),
  });
  check(
    'P 的成交行带 margin_mode=cross（冻结自订单）',
    pFills.length > 0 && pFills.every((f) => f.marginMode === 'cross'),
    pFills.map((f) => `${f.quantity}@${f.marginMode}`).join(','),
  );
  const closeRows = pFills.length
    ? await db.query.positionLotCloses.findMany({
        where: inArray(
          positionLotCloses.closeFillId,
          pFills.map((f) => f.id),
        ),
      })
    : [];
  const after = await symLots();
  console.log(
    `  追平后批次=${fmtLots(after.filter((l) => Number(l.remainingQty) > 0))}`,
  );
  const pLot = after.find((l) => l.orderId === pOrderId);
  const sLotNow = after.find((l) => l.orderId === sOrderId);
  check(
    'F2 快照落后时，全仓买入没有核销逐仓空批次',
    closeRows.length === 0,
    closeRows.length
      ? `核销行 ${closeRows.map((c) => `${c.lotId}:${c.qty}`).join(',')}`
      : 'ok',
  );
  check(
    'F2 P 开出 long/cross 批次、余量 = Q',
    pLot?.side === 'long' &&
      pLot.marginMode === 'cross' &&
      Number(pLot.remainingQty) === Number(Q),
    pLot ? `${pLot.side}/${pLot.marginMode}:${pLot.remainingQty}` : '无批次',
  );
  check(
    'F2 S 的逐仓空批次余量不变',
    Number(sLotNow?.remainingQty) === Number(Q),
    sLotNow?.remainingQty ?? '无批次',
  );

  // —— F3: no fake genesis after one full sync round (snapshot sees both
  // sides) ——
  await sync();
  const afterSync = await symLots();
  console.log(
    `  完整同步后批次=${fmtLots(afterSync.filter((l) => Number(l.remainingQty) > 0))}`,
  );
  // Look only at rows produced by this run (the start gate already guarantees
  // no lot with remainder > 0 before; older historical lots are unrelated to
  // this scenario)
  const fresh = afterSync.filter((l) => l.openedAt.getTime() >= startedAt);
  check(
    'F3 完整同步后没有补 genesis 批次',
    !fresh.some((l) => l.source === 'genesis'),
    fmtLots(fresh),
  );
  check(
    'F3 两条批次余量都还是 Q',
    fresh.length === 2 &&
      fresh.every((l) => Number(l.remainingQty) === Number(Q)),
    fmtLots(fresh),
  );
}

async function cleanupAndVerify(): Promise<void> {
  console.log('\n--- 收尾（各按自己的模式 reduceOnly 平掉）---');
  for (const c of await symConditionals().catch(() => [])) {
    await client
      .cancelConditionalOrder(ref, c.conditionalOrderId)
      .then(() => console.log(`  撤策略单 ${c.conditionalOrderId} ok`))
      .catch((e) => console.log(`  撤策略单 ${c.conditionalOrderId}: ${e}`));
  }
  for (const x of await symPositions().catch(() => [])) {
    await client
      .placeOrder({
        ref,
        side: x.side === 'long' ? 'sell' : 'buy',
        type: 'market',
        quantity: x.quantity,
        marginMode: x.marginMode === 'isolated' ? 'isolated' : 'cross',
        reduceOnly: true,
      })
      .then(() =>
        console.log(`  平 ${x.marginMode}:${x.side}:${x.quantity} ok`),
      )
      .catch((e) => console.log(`  平 ${x.marginMode}:${x.side}: ${e}`));
  }
  await sleep(2500);
  await sync().catch(() => undefined);
  const left = await symPositions().catch(() => []);
  console.log(`  收尾后该合约仓位 ${left.length} 条`);

  // —— F4: attribution of same-mode closes (only meaningful if the main
  // scenario got as far as two lots) ——
  if (!sOrderId || !pOrderId) return;
  const lots = await symLots();
  console.log(
    `  收尾后本次批次=${fmtLots(lots.filter((l) => l.openedAt.getTime() >= startedAt))}`,
  );
  const closes = lots.length
    ? await db.query.positionLotCloses.findMany({
        where: inArray(
          positionLotCloses.lotId,
          lots.map((l) => l.id),
        ),
      })
    : [];
  const byLot = new Map<string, typeof closes>();
  for (const c of closes)
    byLot.set(c.lotId, [...(byLot.get(c.lotId) ?? []), c]);
  const sLot = lots.find((l) => l.orderId === sOrderId);
  const pLot = lots.find((l) => l.orderId === pOrderId);
  const attributedBy = (lot: typeof sLot) => {
    const rows = lot ? (byLot.get(lot.id) ?? []) : [];
    return (
      rows.length === 1 &&
      rows[0]?.pnlBasis === 'attributed' &&
      rows[0]?.closeKind === 'fill' &&
      Number(rows[0]?.qty) === Number(Q)
    );
  };
  check(
    'F4 逐仓空批次由一笔 attributed 成交核销',
    attributedBy(sLot),
    sLot
      ? (byLot.get(sLot.id) ?? [])
          .map((c) => `${c.closeKind}:${c.qty}:${c.pnlBasis}`)
          .join(',')
      : '无批次',
  );
  check(
    'F4 全仓多批次由一笔 attributed 成交核销',
    attributedBy(pLot),
    pLot
      ? (byLot.get(pLot.id) ?? [])
          .map((c) => `${c.closeKind}:${c.qty}:${c.pnlBasis}`)
          .join(',')
      : '无批次',
  );
  check(
    'F4 全程没有补 genesis 批次',
    !lots.some(
      (l) => l.source === 'genesis' && l.openedAt.getTime() >= startedAt,
    ),
  );
}

try {
  await main();
} catch (e) {
  failed++;
  console.error('探针异常', e);
} finally {
  await cleanupAndVerify().catch((e) => {
    failed++;
    console.error('收尾异常', e);
  });
  await client.close().catch(() => {});
}
console.log(`\n${failed ? `❌ ${failed} 项不成立` : '✅ 全部成立'}`);
process.exit(failed ? 1 : 0);
