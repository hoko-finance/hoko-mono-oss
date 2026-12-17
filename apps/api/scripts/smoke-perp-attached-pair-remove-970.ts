/**
 * Smoke test (#970, epic #954 P2): Bitget's order-attached TP/SL is two legs
 * on one order; deleting one in the inventory page pops a confirmation, and
 * after confirming both go into `remove`. This script covers the half after
 * the UI confirmation — the server endpoint (`setPerpPositionProtection`) on
 * real demo trading:
 *
 * - P1 opens long at market with a "single-tier TP + single-tier SL" strategy
 *   → one order with two legs appears as an attached preset on the exchange;
 * - P2 cancels only one of them (the other stays in legs) → 422
 *   `attached_pair_split_unsupported` (the fallback check is still in place);
 * - P3 puts both into remove → the ack shows both `canceled` / ok → the whole
 *   preset disappears on the exchange;
 * - P4 names the same order for cancel again → 409 `gone` (it's already gone;
 *   not reported as an exchange failure).
 *
 * The UI half (delete one → confirmation dialog → removed contains both,
 * preview "撤销 2" (Revoke 2)) is covered by the component test
 * `perp-protection-set-pane.test.tsx`.
 *
 * ## Safety boundaries
 * - Runs only on a Bitget account with `simulated=true`; `--account` is
 *   required (via scripts/lib/script-accounts);
 * - **The contract must have no position at startup**: cleanup closes the
 *   contract's whole position;
 * - TP/SL ±5% from the current price: real market data won't reach them in
 *   these few minutes;
 * - Creates no platform conditional orders (the attached preset is a native
 *   carrier), so engine doesn't need to be stopped;
 * - Cleanup: cancel the contract's leftover attached presets and close the
 *   position. Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-attached-pair-remove-970.ts \
 *         --account=<uuid> [--symbol=ETH-USDT-PERP]
 */
import { schema } from '@hoko/db';
import {
  deriveTemplateFlags,
  type PerpProtectionSetRequestInput,
  type PerpTpslRule,
  perpProtectionSetRequest,
} from '@hoko/schemas';
import { and, eq } from 'drizzle-orm';
import {
  type AccountRow,
  privateClientFor,
} from '../../engine/src/lib/clients';
import { db } from '../src/lib/db';
import { syncPerpActivity } from '../src/lib/perp-activity';
import { closePerpPosition, placePerpOrder } from '../src/lib/perp-order';
import { cancelPerpPositionTpsl } from '../src/lib/perp-position-tpsl';
import { setPerpPositionProtection } from '../src/lib/perp-protection-set';
import { requireScriptAccounts } from './lib/script-accounts';

const { tpslTemplates } = schema;

const SYMBOL =
  process.argv.find((a) => a.startsWith('--symbol='))?.split('=')[1] ??
  'ETH-USDT-PERP';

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
    'bun --env-file=../../.env run scripts/smoke-perp-attached-pair-remove-970.ts --account=<id> [--symbol=ETH-USDT-PERP]',
  exchanges: ['bitget'],
});
if (account?.simulated !== true || account.status !== 'active') {
  console.error('只在状态正常的模拟盘账户上运行');
  process.exit(1);
}
const userId = account.userId;
const ACC = account.id;
console.log(`=== bitget 模拟盘 ${SYMBOL} account=${ACC} ===\n`);

type AttachedLeg = {
  orderId: string;
  side: 'tp' | 'sl';
  triggerPrice: string;
  quantity?: string;
  orderPrice?: string;
  source?: 'last' | 'mark' | 'index';
};
async function attachedLegs(): Promise<AttachedLeg[]> {
  const client = privateClientFor(account as AccountRow);
  try {
    const out: AttachedLeg[] = [];
    for (const g of (await client.getPositionTpsl?.('perp')) ?? []) {
      if (g.symbol !== SYMBOL) continue;
      for (const l of g.legs) {
        out.push({
          orderId: l.orderId,
          side: l.leg === 'takeProfit' ? 'tp' : 'sl',
          triggerPrice: l.triggerPrice,
          ...(l.quantity ? { quantity: l.quantity } : {}),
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

const originOf = (l: AttachedLeg) => ({
  type: 'existing' as const,
  carrier: 'exchange' as const,
  orderId: l.orderId,
  seen: {
    triggerPrice: l.triggerPrice,
    ...(l.quantity ? { quantity: l.quantity } : {}),
    ...(l.orderPrice ? { orderPrice: l.orderPrice } : {}),
    ...(l.source ? { source: l.source } : {}),
  },
});
let keySeq = 0;
async function submit(
  body: Pick<PerpProtectionSetRequestInput, 'legs' | 'remove'>,
) {
  const req = perpProtectionSetRequest.parse({
    exchange: 'bitget',
    accountId: ACC,
    symbol: SYMBOL,
    positionSide: 'long',
    marginMode: 'cross',
    breakeven: false,
    idempotencyKey: `smoke-970-${Date.now()}-${keySeq++}`,
    ...body,
  });
  const r = await setPerpPositionProtection(userId, req);
  console.log(`    → ${JSON.stringify(r)}`);
  return r;
}

async function ensureTemplate(): Promise<string> {
  const name = 'smoke #970 单档止盈 +5% / 止损 −5%';
  const rules: PerpTpslRule[] = [
    {
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value: '5',
      ratio: '100',
      exec: 'market',
    },
    {
      kind: 'fixed',
      side: 'sl',
      basis: 'change',
      value: '5',
      ratio: '100',
      exec: 'market',
    },
  ];
  const found = await db.query.tpslTemplates.findFirst({
    where: and(
      eq(tpslTemplates.userId, userId),
      eq(tpslTemplates.scope, 'perp'),
      eq(tpslTemplates.name, name),
    ),
  });
  if (found) return found.id;
  const [row] = await db
    .insert(tpslTemplates)
    .values({
      userId,
      name,
      scope: 'perp',
      mode: 'all',
      breakevenAfterTp: false,
      rules,
      triggerPriceType: 'mark',
      ...deriveTemplateFlags({ rules }),
    })
    .returning();
  if (!row) throw new Error('模板创建失败');
  return row.id;
}

async function run(): Promise<void> {
  if (await livePosition()) {
    console.error(`${SYMBOL} 已有持仓：先平掉再跑（收尾平的是整仓）`);
    process.exit(1);
  }

  console.log('--- P1 随单带两腿开仓 ---');
  const placed = await placePerpOrder(userId, {
    exchange: 'bitget',
    accountId: ACC,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity:
      process.argv.find((a) => a.startsWith('--qty='))?.split('=')[1] ?? '0.01',
    marginMode: 'cross',
    templateId: await ensureTemplate(),
  });
  check('P1 开仓受理', placed.ok, placed.ok ? '' : JSON.stringify(placed));
  if (!placed.ok) return;
  let legs: AttachedLeg[] = [];
  for (let i = 0; i < 10; i++) {
    legs = await attachedLegs();
    if (legs.length >= 2) break;
    await sleep(2_000);
  }
  // The endpoint finds the position via the local position snapshot: force a
  // sync round after opening, or it returns no_position
  await syncPerpActivity(userId, 'bitget', { force: true, accountId: ACC });
  const tp = legs.find((l) => l.side === 'tp');
  const sl = legs.find((l) => l.side === 'sl');
  check(
    'P1 交易所侧随单预设：一张单两条腿',
    tp !== undefined && sl !== undefined && tp.orderId === sl.orderId,
    JSON.stringify(legs),
  );
  if (!tp || !sl) return;

  console.log('\n--- P2 只撤止盈、止损留着（兜底判定）---');
  const split = await submit({
    legs: [
      {
        ref: 'keep-sl',
        side: 'sl',
        kind: 'fixed',
        trigger: sl.triggerPrice,
        qty: sl.quantity ?? '0',
        exec: { type: 'market' },
        src: sl.source ?? 'mark',
        origin: originOf(sl),
      },
    ],
    remove: [{ ref: 'rm-tp', side: 'tp', origin: originOf(tp) }],
  });
  check(
    'P2 → 422 attached_pair_split_unsupported',
    !split.ok && split.error === 'attached_pair_split_unsupported',
  );
  check('P2 两条腿都还在', (await attachedLegs()).length === 2);

  console.log('\n--- P3 两条一起撤（界面确认之后的请求）---');
  const both = await submit({
    legs: [],
    remove: [
      { ref: 'rm-tp', side: 'tp', origin: originOf(tp) },
      { ref: 'rm-sl', side: 'sl', origin: originOf(sl) },
    ],
  });
  check(
    'P3 回执两条都 canceled / ok',
    both.ok &&
      both.receipt.ok &&
      both.receipt.items.length === 2 &&
      both.receipt.items.every((i) => i.action === 'canceled' && i.ok),
  );
  let left: AttachedLeg[] = [];
  for (let i = 0; i < 5; i++) {
    left = (await attachedLegs()).filter((l) => l.orderId === tp.orderId);
    if (left.length === 0) break;
    await sleep(2_000);
  }
  check('P3 交易所侧这张预设整张消失', left.length === 0, JSON.stringify(left));

  console.log('\n--- P4 再点名撤同一张 ---');
  const again = await submit({
    legs: [],
    remove: [
      { ref: 'rm-tp', side: 'tp', origin: originOf(tp) },
      { ref: 'rm-sl', side: 'sl', origin: originOf(sl) },
    ],
  });
  check(
    'P4 → 409 gone（不当成交易所故障）',
    !again.ok &&
      again.status === 409 &&
      (again.gone ?? []).includes('rm-tp') &&
      (again.gone ?? []).includes('rm-sl'),
    JSON.stringify(again),
  );
}

async function cleanup(): Promise<void> {
  console.log('\n--- 收尾 ---');
  const orderIds = new Set((await attachedLegs()).map((l) => l.orderId));
  for (const orderId of orderIds) {
    const r = await cancelPerpPositionTpsl(userId, {
      exchange: 'bitget',
      accountId: ACC,
      symbol: SYMBOL,
      orderId,
    });
    console.log(`  撤随单预设 ${orderId}: ${r.ok ? 'ok' : JSON.stringify(r)}`);
  }
  const pos = await livePosition();
  if (pos) {
    const r = await closePerpPosition(userId, {
      exchange: 'bitget',
      accountId: ACC,
      symbol: SYMBOL,
      positionSide: pos.side as 'long' | 'short',
      execution: 'market',
    });
    console.log(
      `  平仓 ${pos.side} ${pos.quantity}: ${r.ok ? 'ok' : JSON.stringify(r)}`,
    );
  }
  await sleep(5_000);
  check('收尾：无持仓', (await livePosition()) === undefined);
  check('收尾：无随单预设', (await attachedLegs()).length === 0);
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
