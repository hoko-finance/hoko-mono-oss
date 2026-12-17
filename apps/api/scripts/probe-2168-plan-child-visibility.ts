/**
 * Probe (#2168): after a Bitget **plan order** (`type=trigger`) fires, which
 * read sees its child order first — and can `strategy-sub-orders` link the
 * plan to the child before order history does?
 *
 * ## Why
 * Production 2026-12-10, SKHY-USDT-PERP: the child's fills reached the fills
 * endpoint ~12s before the child showed in order history. Claim reads order
 * history, so the fills were stored as other-client with no margin mode and
 * the lot ledger guessed `cross` (fixed downstream by #2167). #2168 wants
 * the link made before the fills are stored: ask
 * `GET /api/v3/trade/strategy-sub-orders?orderId=<plan id>` for `subOrderId`,
 * then `order-info` for the authoritative row.
 *
 * The 2026-09-10 probe (docs "Perp Tpsl Template Exchange Probe") found that
 * endpoint's **status fields** wrong for tpsl / trailing children
 * (`live`, `cumExecQty=0` for a filled order) — but the id pointed at the
 * right order. That was never checked for `type=trigger`; this is.
 *
 * ## What each round records (ms after the plan order is placed)
 * - `gone`: the plan left `unfilled-strategy-orders` (= fired);
 * - `sub`: `strategy-sub-orders` first returned a `subOrderId`, with its
 *   status / cumExecQty as returned;
 * - `info`: `order-info(subOrderId)` first answered, with its marginMode /
 *   status / filled qty;
 * - `fill`: the fills endpoint first had a fill of that order;
 * - `hist`: order history first listed it.
 * Pass criteria: `subOrderId` equals the fills' orderId, `info` carries the
 * plan's margin mode, and `sub`/`info` come no later than `fill` (otherwise
 * the link can't be made before fills are stored).
 *
 * ## Safety
 * - demo rows only: `--account` via scripts/lib/script-accounts.ts (live rows
 *   refused without `--allow-live`, which this probe never wants);
 * - refuses to run if the account already holds a position on the symbol;
 * - each round: one isolated plan order for ~20 USDT, triggered `--bps`
 *   above last price (Bitget infers the direction from the price); after the
 *   round it closes **exactly the qty it opened** (reduce-only), and cancels
 *   only its own plan id if it never fired.
 *
 * Usage (from apps/api):
 *   bun --env-file=../../.env run scripts/probe-2168-plan-child-visibility.ts --account=<uuid> [--symbol=ETH-USDT-PERP] [--rounds=3] [--bps=1] [--wait-min=8]
 */
import { createHmac } from 'node:crypto';
import {
  type ExchangeCredentials,
  getAdapter,
  type InstrumentRef,
} from '@hoko/exchange-adapters';
import { decryptCredentials } from '../src/lib/crypto';
import { requireScriptAccounts } from './lib/script-accounts';

const USAGE =
  'bun --env-file=../../.env run scripts/probe-2168-plan-child-visibility.ts --account=<uuid> [--symbol=ETH-USDT-PERP] [--rounds=3] [--bps=1] [--wait-min=8]';
const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const SYMBOL = arg('symbol') ?? 'ETH-USDT-PERP';
const ROUNDS = Number(arg('rounds') ?? 3);
const POLL_MS = 300;
/**
 * How long to wait for the trigger before giving the round up. A trigger one
 * tick above last didn't fire within 2 minutes in three rounds on demo
 * (2026-12-10) although last moved 0.1–0.4 every few seconds; the plan
 * smoke's 1bp / 8-minute setting is what has fired before
 */
const TRIGGER_BUDGET_MS = Number(arg('wait-min') ?? 8) * 60_000;
const BPS = Number(arg('bps') ?? 1);
/** After the plan fires, how long to keep watching for the slower reads */
const AFTER_BUDGET_MS = 40_000;

const [account] = await requireScriptAccounts({
  usage: USAGE,
  exchanges: ['bitget'],
});
if (!account?.simulated) {
  console.error('只在模拟盘账户行上跑');
  process.exit(1);
}
const cred = decryptCredentials<ExchangeCredentials>(account) as unknown as {
  apiKey: string;
  apiSecret: string;
  passphrase: string;
};
const adapter = getAdapter('bitget');
const client = adapter.createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  { simulated: true },
);
const pub = adapter.createPublicClient({ simulated: true });
const ref: InstrumentRef = {
  exchange: 'bitget',
  marketType: 'perp',
  symbol: SYMBOL,
};

/** Self-signed GET for the one endpoint the adapter doesn't wrap */
async function rawGet(
  path: string,
  query: Record<string, string>,
): Promise<{ code: string; msg: string; data?: unknown }> {
  const qs = `?${new URLSearchParams(query)}`;
  const ts = Date.now().toString();
  const sign = createHmac('sha256', cred.apiSecret)
    .update(`${ts}GET${path}${qs}`)
    .digest('base64');
  const res = await fetch(`https://api.bitget.com${path}${qs}`, {
    headers: {
      'ACCESS-KEY': cred.apiKey,
      'ACCESS-SIGN': sign,
      'ACCESS-TIMESTAMP': ts,
      'ACCESS-PASSPHRASE': cred.passphrase,
      'Content-Type': 'application/json',
      locale: 'en-US',
      paptrading: '1',
    },
  });
  return (
    ((await res.json().catch(() => null)) as {
      code: string;
      msg: string;
      data?: unknown;
    } | null) ?? { code: `http${res.status}`, msg: 'no json' }
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const held = (await client.getPositions('perp')).filter(
  (p) => p.ref.symbol === SYMBOL && Number(p.quantity) > 0,
);
if (held.length) {
  console.error(`${SYMBOL} 上已有仓位，拒跑（换 --symbol）`);
  process.exit(1);
}
const inst = (await pub.getInstruments('perp')).find(
  (i) => i.ref.symbol === SYMBOL,
);
if (!inst) throw new Error(`模拟盘没有 ${SYMBOL}`);
const tick = Number(inst.tickSize);
const lot = Number(inst.lotSize);
const priceDp = String(inst.tickSize).split('.')[1]?.length ?? 0;
const qtyDp = String(inst.lotSize).split('.')[1]?.length ?? 4;

interface RoundResult {
  planId: string;
  fired: boolean;
  goneMs?: number;
  subMs?: number;
  subOrderId?: string;
  subStatus?: string;
  subExec?: string;
  infoMs?: number;
  infoMarginMode?: string;
  infoStatus?: string;
  infoFilled?: string;
  fillMs?: number;
  fillOrderIds?: string[];
  histMs?: number;
}
const results: RoundResult[] = [];

for (let round = 1; round <= ROUNDS; round++) {
  const ticker = await pub.getTicker(ref);
  const last = Number(ticker.last ?? ticker.mark);
  const qty = (
    Math.ceil(Math.max(Number(inst.minTradeSize), 20 / last) / lot) * lot
  ).toFixed(qtyDp);
  const trigger = (
    Math.round((last * (1 + BPS / 10_000)) / tick) * tick
  ).toFixed(priceDp);
  const t0 = Date.now();
  const placed = await client.placeConditionalOrder({
    ref,
    side: 'buy',
    quantity: qty,
    trigger: { source: 'last', price: trigger, direction: 'risesTo' },
    execution: { type: 'market' },
    marginMode: 'isolated',
    clientOrderId: `hk2168${Date.now().toString(36)}`,
  });
  const planId = placed.conditionalOrderId;
  const r: RoundResult = { planId, fired: false };
  console.log(
    `\n第 ${round} 轮：计划委托 ${planId} 买 ${qty} 逐仓，触发价 ${trigger}（现价 ${last}）`,
  );
  try {
    // Wait for it to fire
    let lastLog = t0;
    while (Date.now() - t0 < TRIGGER_BUDGET_MS) {
      if (Date.now() - lastLog > 15_000) {
        lastLog = Date.now();
        const tk = await pub.getTicker(ref);
        console.log(
          `  ${Math.round((Date.now() - t0) / 1000)}s 现价 ${tk.last} / 触发价 ${trigger}`,
        );
      }
      const open = await client.getOpenConditionalOrders('perp');
      if (!open.some((o) => o.conditionalOrderId === planId)) {
        r.goneMs = Date.now() - t0;
        r.fired = true;
        break;
      }
      await sleep(POLL_MS);
    }
    if (!r.fired) {
      console.log('  预算内没触发，撤单');
      continue;
    }
    // Watch every read until all have seen the child (or the budget ends)
    const tFire = Date.now();
    while (Date.now() - tFire < AFTER_BUDGET_MS) {
      if (r.subMs === undefined) {
        const sub = await rawGet('/api/v3/trade/strategy-sub-orders', {
          orderId: planId,
        });
        const row = ((
          sub.data as { list?: Record<string, string>[] } | undefined
        )?.list ?? [])[0];
        if (row?.subOrderId) {
          r.subMs = Date.now() - t0;
          r.subOrderId = row.subOrderId;
          r.subStatus = row.status;
          r.subExec = row.cumExecQty;
        } else if (sub.code !== '00000') {
          console.log(`  strategy-sub-orders ${sub.code} ${sub.msg}`);
        }
      }
      if (r.subOrderId && r.infoMs === undefined) {
        const o = await client
          .getOrder(ref, { orderId: r.subOrderId })
          .catch(() => undefined);
        if (o) {
          r.infoMs = Date.now() - t0;
          r.infoMarginMode = o.marginMode ?? '(无)';
          r.infoStatus = o.status;
          r.infoFilled = o.filledQuantity;
        }
      }
      if (r.fillMs === undefined) {
        const fills = (await client.getFills({ since: t0 - 5_000 })).filter(
          (f) => f.ref.symbol === SYMBOL && f.side === 'buy',
        );
        if (fills.length) {
          r.fillMs = Date.now() - t0;
          r.fillOrderIds = [...new Set(fills.map((f) => f.orderId))];
        }
      }
      if (r.histMs === undefined && r.subOrderId) {
        const hist = await client.getOrderHistory({ since: t0 - 5_000 });
        if (hist.some((o) => o.orderId === r.subOrderId)) {
          r.histMs = Date.now() - t0;
        }
      }
      if (
        r.subMs !== undefined &&
        r.infoMs !== undefined &&
        r.fillMs !== undefined &&
        r.histMs !== undefined
      ) {
        break;
      }
      await sleep(POLL_MS);
    }
    console.log(
      `  离开在途 ${r.goneMs}ms｜sub-orders ${r.subMs ?? '—'}ms（id ${r.subOrderId ?? '—'} status=${r.subStatus ?? '—'} exec=${r.subExec ?? '—'}）` +
        `｜order-info ${r.infoMs ?? '—'}ms（${r.infoMarginMode ?? '—'} ${r.infoStatus ?? '—'} filled=${r.infoFilled ?? '—'}）` +
        `｜fills ${r.fillMs ?? '—'}ms（orderId ${r.fillOrderIds?.join(',') ?? '—'}）｜history ${r.histMs ?? '—'}ms`,
    );
  } catch (e) {
    console.error(`  本轮中断：${errText(e)}`);
  } finally {
    if (!r.fired) {
      await client
        .cancelConditionalOrder(ref, planId)
        .catch((e) => console.error(`  撤 ${planId} 失败：${errText(e)}`));
    } else {
      // Close exactly what this round opened
      await client
        .placeOrder({
          ref,
          side: 'sell',
          type: 'market',
          quantity: qty,
          reduceOnly: true,
          marginMode: 'isolated',
          clientOrderId: `hk2168c${Date.now().toString(36)}`,
        })
        .then(() => console.log(`  已平掉本轮开的 ${qty}`))
        .catch((e) => console.error(`  平仓失败（请手工处理）：${errText(e)}`));
      // Bitget demo rejects back-to-back market closes on one contract
      await sleep(3_000);
    }
    results.push(r);
  }
}

const left = (await client.getPositions('perp')).filter(
  (p) => p.ref.symbol === SYMBOL && Number(p.quantity) > 0,
);
console.log(
  left.length
    ? `\n⚠️ ${SYMBOL} 收尾后仍有仓位：${left.map((p) => `${p.side} ${p.quantity}`).join(', ')}`
    : `\n${SYMBOL} 已无仓位`,
);

console.log('\n=== 判定 ===');
for (const r of results.filter((x) => x.fired)) {
  const idOk =
    r.subOrderId !== undefined && (r.fillOrderIds ?? []).includes(r.subOrderId);
  const early =
    r.subMs !== undefined &&
    r.infoMs !== undefined &&
    r.fillMs !== undefined &&
    r.infoMs <= r.fillMs + POLL_MS;
  console.log(
    `${r.planId}: subOrderId 与成交的 orderId ${idOk ? '一致 ✅' : '不一致 / 缺 ❌'}；` +
      `order-info 模式 ${r.infoMarginMode === 'isolated' ? 'isolated ✅' : `${r.infoMarginMode ?? '—'} ❌`}；` +
      `先于（或同时）成交可见 ${early ? '✅' : '❌'}；订单历史比成交晚 ${r.histMs !== undefined && r.fillMs !== undefined ? `${r.histMs - r.fillMs}ms` : '—'}`,
  );
}
await client.close().catch(() => {});
await pub.close?.().catch(() => {});
process.exit(0);
