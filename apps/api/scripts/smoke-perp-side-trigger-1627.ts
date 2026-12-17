/**
 * Smoke test (#1627): a perp rule-list template whose fixed TP and fixed SL
 * sit on **different trigger price types** reaches the exchange that way.
 *
 * Opens a small market long with a template of TP +5% on **last** and SL −5%
 * on **mark** (`tp_trigger_price_type` / `sl_trigger_price_type`, strategy
 * type mark), reads the position's TP/SL back from the exchange and checks
 * the two legs' trigger types differ as asked (OKX `tpTriggerPxType` /
 * `slTriggerPxType`, Bitget `tpTriggerBy` / `slTriggerBy`, both surfaced by
 * the adapters as the leg's `source`). Then cancels the legs and closes the
 * position.
 *
 * Demo accounts only; `--account` is required (scripts/lib/script-accounts).
 *
 *   bun --env-file=../../.env run scripts/smoke-perp-side-trigger-1627.ts \
 *     --account=<id> [--symbol=ETH-USDT-PERP] [--qty=0.01]
 *
 * Refuses to run when the symbol already holds a position: the cleanup
 * closes the whole position.
 */
import { schema } from '@hoko/db';
import { deriveTemplateFlags, type PerpTpslRule } from '@hoko/schemas';
import { and, eq } from 'drizzle-orm';
import {
  type AccountRow,
  privateClientFor,
} from '../../engine/src/lib/clients';
import { db } from '../src/lib/db';
import { closePerpPosition, placePerpOrder } from '../src/lib/perp-order';
import { cancelPerpPositionTpsl } from '../src/lib/perp-position-tpsl';
import { requireScriptAccounts } from './lib/script-accounts';

const { tpslTemplates } = schema;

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
    'bun --env-file=../../.env run scripts/smoke-perp-side-trigger-1627.ts --account=<id> [--symbol=ETH-USDT-PERP] [--qty=0.01]',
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

async function ensureTemplate(): Promise<string> {
  const name = 'smoke #1627 止盈最新价 +5% / 止损标记价 −5%';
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
      tpTriggerPriceType: 'last',
      slTriggerPriceType: 'mark',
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
  console.log('--- 随单带「止盈 last / 止损 mark」开仓 ---');
  const placed = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    accountId: ACC,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: arg('qty') ?? '0.01',
    marginMode: 'cross',
    templateId: await ensureTemplate(),
  });
  check('开仓受理', placed.ok, placed.ok ? '' : JSON.stringify(placed));
  if (!placed.ok) return;
  let got: Leg[] = [];
  for (let i = 0; i < 10; i++) {
    got = await legs();
    if (got.length >= 2) break;
    await sleep(2_000);
  }
  const tp = got.find((l) => l.side === 'tp');
  const sl = got.find((l) => l.side === 'sl');
  console.log(`    读回：${JSON.stringify(got)}`);
  check('读回止盈腿触发类型 = last', tp?.source === 'last');
  check('读回止损腿触发类型 = mark', sl?.source === 'mark');
}

async function cleanup(): Promise<void> {
  console.log('\n--- 收尾 ---');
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
