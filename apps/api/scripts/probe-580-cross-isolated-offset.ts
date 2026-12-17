/**
 * Probe: Issue #580 — when **cross and isolated coexist on the same contract
 * in net mode**, does the lot ledger record "cross open long" as "close the
 * isolated short", so that the claim's "offset-only, no open" exclusion (#565)
 * rules out the real main order?
 *
 * Three things to measure, in dependency order:
 * - F1 (exchange fact): under OKX net mode (net_mode), with an existing
 *   isolated short Q, a cross buy of Q opens a separate cross long position
 *   (the two coexist) rather than offsetting the isolated short. The repo only
 *   had a comment as evidence, never measured; if F1 doesn't hold, #580
 *   doesn't hold.
 * - F2 (ledger): when the snapshot lags behind that cross buy (product path
 *   `catchUpPerpFills`: the attach gate catches up fills in place, projecting
 *   with the previous round's snapshot), the projection does FIFO by
 *   (contract, side) regardless of margin mode, and records the cross buy as
 *   offsetting the isolated short lot; a later full sync round doesn't
 *   correct it.
 * - F3 (claim criterion): under the same definition as claim-orders'
 *   offsetOnlyParents (account known to be net mode, order placed after since,
 *   offset qty ≥ filled qty), this cross long order P gets excluded — after its
 *   attached SL triggers, the child order can't be claimed back to P. The
 *   criterion calls `offsetOnlyParentIds` exported by claim-orders directly
 *   (when that function didn't exist before the fix, computes it in place using
 *   the pre-fix definition).
 *
 * Product path throughout: `placePerpOrder` to place,
 * `syncPerpActivity` / `catchUpPerpFills` to sync. P carries a wide SL
 * (default −5%, won't be hit) solely to make it a "parent candidate with an
 * attached leg".
 *
 * ## Safety boundary
 * - Only runs on explicitly named account rows with `simulated=true`; the
 *   adapter must read net mode;
 * - Startup gate: no position, no resting order, no algo order on the
 *   contract — cleanup closes both positions on the contract and cancels its
 *   algo orders, and only a clean start guarantees everything touched belongs
 *   to this script;
 * - Opens minimal size; prints no key material.
 *
 * Usage: cd apps/api && bun --env-file=../../.env run scripts/probe-580-cross-isolated-offset.ts \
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
import { perpRuleListColumns } from './lib/rule-list-template';

const {
  exchangeAccounts,
  fills,
  orders,
  positionLotCloses,
  positionLots,
  tpslTemplates,
} = schema;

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

// —— Preflight ——
const mode = await client.getPerpPositionMode?.();
console.log(
  `=== #580 okx 模拟盘 account=${account.id} ${SYMBOL} 持仓模式=${mode} ===\n`,
);
if (mode !== 'one_way') {
  console.error('adapter 读到的不是单向持仓，拒跑（#580 只在单向持仓下成立）');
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

const TPL_NAME = 'probe-580 宽止损 5%（原生随单）';
const tpl =
  (await db.query.tpslTemplates.findFirst({
    where: and(
      eq(tpslTemplates.userId, userId),
      eq(tpslTemplates.scope, 'perp'),
      eq(tpslTemplates.name, TPL_NAME),
    ),
  })) ??
  (
    await db
      .insert(tpslTemplates)
      .values({
        userId,
        name: TPL_NAME,
        scope: 'perp',
        mode: 'all',
        // The rule list (#1491 phase ④): single-leg rows are refused at placement
        ...perpRuleListColumns({
          stopLoss: {
            triggerType: 'market_trigger',
            execution: 'market',
            value: '5',
          },
        }),
      })
      .returning()
  )[0];
if (!tpl) throw new Error('模板创建失败');

const sync = () =>
  syncPerpActivity(userId, EXCHANGE, { force: true, accountId: account.id });

async function main(): Promise<void> {
  // Establish perp_position_mode = one_way and since first (since must predate
  // the two orders below)
  await sync();
  await claim.refreshPerpPositionMode(account, client).catch(() => undefined);
  const acc0 = await db.query.exchangeAccounts.findFirst({
    where: eq(exchangeAccounts.id, account.id),
    columns: { perpPositionMode: true, perpPositionModeSince: true },
  });
  console.log(
    `  库里 perp_position_mode=${acc0?.perpPositionMode} since=${acc0?.perpPositionModeSince?.toISOString()}`,
  );
  await sleep(1000);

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
  await sleep(2000);
  await sync();
  const sLots = await db.query.positionLots.findMany({
    where: and(
      eq(positionLots.exchangeAccountId, account.id),
      eq(positionLots.orderId, s.result.orderId),
    ),
  });
  console.log(
    `  S order=${s.result.orderId} 批次=${sLots.map((l) => `${l.side}:${l.remainingQty}:${l.marginMode}`).join(',')}`,
  );

  // —— P: cross buy Q with attached SL; **no sync**, the snapshot stays at the
  // round with only the isolated short ——
  console.log('\n--- P：全仓开多（带随单止损），快照不刷新 ---');
  const p = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: Q,
    marginMode: 'cross',
    leverage: LEV,
    templateId: tpl!.id,
  });
  if (!p.ok) {
    check('P 受理', false, JSON.stringify(p));
    return;
  }
  await sleep(2500);

  // —— F1 ——
  const pos = await symPositions();
  console.log(
    `  交易所仓位：${pos.map((x) => `${x.marginMode}:${x.side}:${x.quantity}`).join(' ')}`,
  );
  const f1 =
    pos.some((x) => x.marginMode === 'cross' && x.side === 'long') &&
    pos.some((x) => x.marginMode === 'isolated' && x.side === 'short');
  check('F1 单向持仓下全仓多与逐仓空并存（全仓买入没有对冲逐仓空）', f1);
  if (!f1) return;

  // —— F2: in-place catch-up at the attach gate (previous round's snapshot) ——
  await catchUpPerpFills(account, client);
  const pFills = await db.query.fills.findMany({
    where: and(
      eq(fills.exchangeAccountId, account.id),
      eq(fills.orderId, p.result.orderId),
    ),
  });
  const closeRows = pFills.length
    ? await db.query.positionLotCloses.findMany({
        where: inArray(
          positionLotCloses.closeFillId,
          pFills.map((f) => f.id),
        ),
      })
    : [];
  const closed = closeRows.reduce((n, c) => n + Number(c.qty), 0);
  const closedLots = new Set(closeRows.map((c) => c.lotId));
  check(
    'F2 快照落后时，全仓买入被记成核销逐仓空批次',
    closed > 0 && sLots.some((l) => closedLots.has(l.id)),
    `P 成交 ${pFills.reduce((n, f) => n + Number(f.quantity), 0)}、核销行合计 ${closed}`,
  );

  // After a full sync round (snapshot sees both sides), is the offset row
  // still there?
  await sync();
  const closeAfter = pFills.length
    ? await db.query.positionLotCloses.findMany({
        where: inArray(
          positionLotCloses.closeFillId,
          pFills.map((f) => f.id),
        ),
      })
    : [];
  console.log(
    `  完整同步后核销行合计 ${closeAfter.reduce((n, c) => n + Number(c.qty), 0)}`,
  );

  // —— F3: claim criterion ——
  const pRow = await db.query.orders.findFirst({
    where: eq(orders.id, p.result.orderId),
  });
  const acc = await db.query.exchangeAccounts.findFirst({
    where: eq(exchangeAccounts.id, account.id),
    columns: { perpPositionMode: true, perpPositionModeSince: true },
  });
  const inWindow =
    acc?.perpPositionMode === 'one_way' &&
    acc.perpPositionModeSince !== null &&
    pRow !== undefined &&
    pRow.createdAt.getTime() >= acc.perpPositionModeSince.getTime();
  let excluded: boolean;
  const fn = (claim as Record<string, unknown>).offsetOnlyParentIds as
    | ((a: unknown) => Promise<Set<string>>)
    | undefined;
  if (fn) {
    const set = await fn({
      account: { id: account.id },
      marketType: 'perp',
      positionMode: acc?.perpPositionModeSince
        ? { mode: acc.perpPositionMode, since: acc.perpPositionModeSince }
        : undefined,
      parents: pRow ? [pRow] : [],
    });
    excluded = pRow ? set.has(pRow.id) : false;
  } else {
    // Pre-fix definition (claim-orders offsetOnlyParents verbatim): offset
    // qty ≥ filled qty
    const filled = Number(pRow?.filledQuantity ?? 0);
    excluded =
      inWindow &&
      filled > 0 &&
      closeAfter.reduce((n, c) => n + Number(c.qty), 0) >= filled * (1 - 1e-9);
  }
  console.log(
    `  判据输入：mode=${acc?.perpPositionMode} since=${acc?.perpPositionModeSince?.toISOString()} P.createdAt=${pRow?.createdAt.toISOString()} P.filled=${pRow?.filledQuantity} 判据来源=${fn ? 'offsetOnlyParentIds' : '修复前口径'}`,
  );
  check(
    'F3 真主单 P 不被「只对冲、没开仓」排除',
    !excluded,
    excluded ? 'P 被排除 → 它的随单止损子单认不回来' : 'ok',
  );
}

async function cleanup(): Promise<void> {
  console.log('\n--- 收尾 ---');
  // Guaranteed by the startup gate: the algo orders and positions on this
  // contract right now all belong to this script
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
  await sleep(2000);
  await sync().catch(() => undefined);
  const left = await symPositions().catch(() => []);
  console.log(`  收尾后该合约仓位 ${left.length} 条`);
}

try {
  await main();
} catch (e) {
  failed++;
  console.error('探针异常', e);
} finally {
  await cleanup();
  await client.close().catch(() => {});
}
console.log(`\n${failed ? `❌ ${failed} 项不成立` : '✅ 全部成立'}`);
process.exit(failed ? 1 : 0);
