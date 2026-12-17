/**
 * Smoke test (#1628): a TP added to a position with the new default — **last
 * price + limit, empty order price = at the trigger price** — reaches the
 * exchange that way.
 *
 * Opens a small market long, then submits the request the position
 * protection-set editor sends for a new "+ 止盈" card with the new defaults
 * (`legOfDraft` of `newRule('tp', 'fixed')` with only a trigger and size
 * typed: `src: 'last'`, `exec: { type: 'limit', price: <trigger> }` —
 * `limitOrderPrice` fills an empty cell with the trigger price). Reads the
 * position's TP back from the exchange: trigger type last, order price =
 * trigger price. Then cancels it and closes the position.
 *
 * Demo accounts only; `--account` is required (scripts/lib/script-accounts).
 *
 *   bun --env-file=../../.env run scripts/smoke-perp-new-tp-default-1628.ts \
 *     --account=<id> [--symbol=ETH-USDT-PERP] [--qty=0.01]
 *
 * Refuses to run when the symbol already holds a position: the cleanup
 * closes the whole position.
 */
import { schema } from '@hoko/db';
import { perpProtectionSetRequest } from '@hoko/schemas';
import { eq } from 'drizzle-orm';
import {
  type AccountRow,
  privateClientFor,
} from '../../engine/src/lib/clients';
import { db } from '../src/lib/db';
import { syncPerpActivity } from '../src/lib/perp-activity';
import { closePerpPosition, placePerpOrder } from '../src/lib/perp-order';
import { cancelPerpPlanOrder } from '../src/lib/perp-plan';
import { cancelPerpPositionTpsl } from '../src/lib/perp-position-tpsl';
import { setPerpPositionProtection } from '../src/lib/perp-protection-set';
import { requireScriptAccounts } from './lib/script-accounts';

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1];
const SYMBOL = arg('symbol') ?? 'ETH-USDT-PERP';

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) pass++;
  else failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const [account] = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/smoke-perp-new-tp-default-1628.ts --account=<id> [--symbol=ETH-USDT-PERP] [--qty=0.01]',
  exchanges: ['okx', 'bitget'],
});
if (account?.simulated !== true || account.status !== 'active') {
  console.error('只在状态正常的模拟盘账户上运行');
  process.exit(1);
}
const EXCHANGE = account.exchange as 'okx' | 'bitget';
const userId = account.userId;
const ACC = account.id;
console.log(`=== ${EXCHANGE} 模拟盘 ${SYMBOL} account=${ACC} ===\n`);

interface Leg {
  orderId: string;
  side: 'tp' | 'sl';
  triggerPrice: string;
  orderPrice?: string;
  source?: string;
}
async function legs(): Promise<Leg[]> {
  const client = privateClientFor(account as AccountRow);
  try {
    const out: Leg[] = [];
    for (const g of (await client.getPositionTpsl?.('perp')) ?? []) {
      if (g.symbol !== SYMBOL) continue;
      for (const l of g.legs) {
        out.push({
          orderId: l.orderId,
          side: l.leg === 'takeProfit' ? 'tp' : 'sl',
          triggerPrice: l.triggerPrice,
          ...(l.orderPrice ? { orderPrice: l.orderPrice } : {}),
          ...(l.source ? { source: l.source } : {}),
        });
      }
    }
    return out;
  } finally {
    await client.close().catch(() => {});
  }
}
async function livePosition() {
  const client = privateClientFor(account as AccountRow);
  try {
    return (await client.getPositions('perp')).find(
      (x) => x.ref.symbol === SYMBOL && Number(x.quantity) > 0,
    );
  } finally {
    await client.close().catch(() => {});
  }
}

async function run(): Promise<void> {
  const before = await livePosition();
  if (before) {
    console.error(`${SYMBOL} 已有持仓：先平掉再跑（收尾平的是整仓）`);
    process.exit(1);
  }
  console.log('--- 开仓（不带止盈止损）---');
  const qty = arg('qty') ?? '0.01';
  const placed = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    accountId: ACC,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: qty,
    marginMode: 'cross',
  });
  check('开仓受理', placed.ok, placed.ok ? '' : JSON.stringify(placed));
  if (!placed.ok) return;
  let pos = await livePosition();
  for (let i = 0; i < 5 && !pos; i++) {
    await sleep(2_000);
    pos = await livePosition();
  }
  if (!pos) {
    check('读到持仓', false);
    return;
  }
  // The protection set reads the position from the local rows
  await syncPerpActivity(userId, EXCHANGE, { force: true, accountId: ACC });
  const entry = Number(pos.entryPrice);
  // +5% off entry on the tick grid of the price we read (both demo ETH
  // contracts tick at 0.01)
  const trigger = (Math.round(entry * 1.05 * 100) / 100).toFixed(2);
  console.log(
    `\n--- 持仓里加一条止盈（新缺省：最新价 + 限价，委托价空 = 触发价 ${trigger}）---`,
  );
  const req = perpProtectionSetRequest.parse({
    exchange: EXCHANGE,
    accountId: ACC,
    symbol: SYMBOL,
    positionSide: 'long',
    marginMode: 'cross',
    breakeven: false,
    idempotencyKey: `smoke-1628-${Date.now()}`,
    legs: [
      {
        ref: 'new-tp',
        side: 'tp',
        kind: 'fixed',
        trigger,
        qty: pos.quantity,
        exec: { type: 'limit', price: trigger },
        src: 'last',
        origin: { type: 'new' },
      },
    ],
    remove: [],
  });
  const r = await setPerpPositionProtection(userId, req);
  console.log(`    → ${JSON.stringify(r).slice(0, 300)}`);
  check('保护集受理', r.ok && r.receipt.ok);
  if (!r.ok) return;
  const item = r.receipt.items.find((i) => i.ref === 'new-tp');
  console.log(`    载体：${item?.carrier}`);
  if (item?.carrier === 'platform' && item.id) {
    // Hoko platform leg: the stored spec is what engine fires on. Limit with
    // no offset = a limit order at the trigger price
    const row = await db.query.conditionalOrders.findFirst({
      where: eq(schema.conditionalOrders.id, item.id),
    });
    const spec = row?.spec as
      | {
          trigger?: { price?: string; source?: string };
          execution?: {
            type?: string;
            limitOffsetPct?: string;
            limitOffsetAbs?: string;
          };
        }
      | undefined;
    console.log(`    读回（平台腿）：${JSON.stringify(spec ?? null)}`);
    check('平台腿触发类型 = last', spec?.trigger?.source === 'last');
    check(
      '平台腿 = 限价、无偏移（按触发价挂），触发价不变',
      spec?.execution?.type === 'limit' &&
        !Number(spec.execution.limitOffsetPct ?? 0) &&
        !Number(spec.execution.limitOffsetAbs ?? 0) &&
        Number(spec.trigger?.price) === Number(trigger),
    );
    return;
  }
  if (item?.carrier === 'plan' && item.id) {
    // Reduce-only plan order on the exchange (Bitget's position TP)
    planIds.add(item.id);
    const client = privateClientFor(account as AccountRow);
    try {
      const o = (await client.getOpenConditionalOrders('perp')).find(
        (x) => x.conditionalOrderId === item.id,
      );
      console.log(
        `    读回（计划委托）：${JSON.stringify(o?.request ?? null)}`,
      );
      const ex = o?.request.execution;
      check('计划委托触发类型 = last', o?.request.trigger.source === 'last');
      check(
        '计划委托限价委托价 = 触发价',
        ex?.type === 'limit' &&
          'price' in ex &&
          Number(ex.price) === Number(trigger) &&
          Number(o?.request.trigger.price) === Number(trigger),
      );
    } finally {
      await client.close().catch(() => {});
    }
    return;
  }
  let tp: Leg | undefined;
  for (let i = 0; i < 10 && !tp; i++) {
    tp = (await legs()).find((l) => l.side === 'tp');
    if (!tp) await sleep(2_000);
  }
  console.log(`    读回（交易所）：${JSON.stringify(tp ?? null)}`);
  check('读回止盈触发类型 = last', tp?.source === 'last');
  check(
    '读回止盈限价委托价 = 触发价',
    tp !== undefined &&
      Number(tp.orderPrice) === Number(trigger) &&
      Number(tp.triggerPrice) === Number(trigger),
  );
}

/** Plan orders this run placed (cleanup cancels exactly these) */
const planIds = new Set<string>();

async function cleanup(): Promise<void> {
  console.log('\n--- 收尾 ---');
  for (const planOrderId of planIds) {
    const r = await cancelPerpPlanOrder(userId, {
      exchange: EXCHANGE,
      accountId: ACC,
      symbol: SYMBOL,
      planOrderId,
    });
    console.log(
      `  撤计划委托 ${planOrderId}: ${r.ok ? 'ok' : JSON.stringify(r)}`,
    );
  }
  for (const orderId of new Set((await legs()).map((l) => l.orderId))) {
    const r = await cancelPerpPositionTpsl(userId, {
      exchange: EXCHANGE,
      accountId: ACC,
      symbol: SYMBOL,
      orderId,
    });
    console.log(`  撤止盈止损 ${orderId}: ${r.ok ? 'ok' : JSON.stringify(r)}`);
  }
  // OKX demo reads positions a few seconds late (memory: demo-e2e-runbook)
  for (let i = 0; i < 3; i++) {
    const pos = await livePosition();
    if (!pos) break;
    const r = await closePerpPosition(userId, {
      exchange: EXCHANGE,
      accountId: ACC,
      symbol: SYMBOL,
      positionSide: pos.side as 'long' | 'short',
      execution: 'market',
    });
    console.log(
      `  平仓 ${pos.side} ${pos.quantity}: ${r.ok ? 'ok' : JSON.stringify(r)}`,
    );
    await sleep(5_000);
  }
  check('收尾：无持仓', (await livePosition()) === undefined);
  check('收尾：无止盈止损', (await legs()).length === 0);
}

try {
  await run();
} catch (e) {
  failed++;
  console.error(`脚本异常：${e instanceof Error ? (e.stack ?? e.message) : e}`);
} finally {
  await cleanup().catch((e) => {
    failed++;
    console.error(`收尾异常：${e instanceof Error ? e.message : e}`);
  });
  console.log(`\n结果：${pass} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
}
