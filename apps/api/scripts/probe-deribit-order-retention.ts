/**
 * Probe (#541): on Deribit Test, "how long an order remains queryable" and
 * what adapter.getOrder actually throws.
 *
 * Read-only throughout (no placing, no canceling). Samples come from the
 * account's historical orders in the local orders table (with an order id and
 * label = clientOrderId), bucketed by "filled / canceled unfilled / canceled
 * partially filled" × age.
 *
 * R1 retention matrix: for each sample, hit
 *    - raw `private/get_order_state` (by order id)
 *    - raw `private/get_order_state_by_label` (by label)
 *    - raw `private/get_order_history_by_instrument` historical=true, count=100
 *      (the adapter's current param) and count=1000, to see whether the target
 *      order is there and at what rank
 *    - adapter.getOrder results by order id / by label
 *    The docs say the first two only return orders closed within 30 minutes;
 *    last round's measurement found an order filled 88 days ago still
 *    queryable by order id. By label was never measured — rows without an
 *    order id can only be queried by label.
 * R2 fault injection: make the history endpoint throw a transient error, then
 *    call adapter.getOrder (by label / by order id) to see whether it still
 *    throws OrderGoneError (the #541 symptom).
 * R3 (`--e2e`) engine end-to-end: pick an **old filled order**, temporarily
 *    change its local row to "in flight, no order id, 0 filled, TTL expired"
 *    (enters ttlScan's no-order-id expiry branch), inject history endpoint
 *    failure, and call the engine's `ttlExpireOrphan`. Before the fix: by-label
 *    query empty + history failure → OrderGone → treated as "the exchange truly
 *    has no such order", written as expired with 0 filled; after the fix: the
 *    row stays in flight. Remove the fault and run another round, which writes
 *    back the real fill from history. **Afterwards write this row's original
 *    values back column by column** (it is a real historical order on the
 *    account). The cancel is cancel_by_label; the order closed long ago, so no
 *    side effect on the exchange. Faults are injected on the adapter factory;
 *    the same script run on pre-fix main serves as the control group.
 *
 * Usage: bun --env-file=../../.env run scripts/probe-deribit-order-retention.ts \
 *         --account=<deribit demo exchange_accounts.id> [--per-bucket=2]
 */
import { schema } from '@hoko/db';
import {
  type ExchangeCredentials,
  getAdapter,
  NetworkError,
  NormalizedError,
  OrderGoneError,
} from '@hoko/exchange-adapters';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import {
  deribitCurrencyForSymbol,
  symbolToDeribitOptionName,
} from '../../../packages/exchange-adapters/src/adapters/deribit/map';
import { ConditionalExecutor } from '../../engine/src/conditional-orders/executor';
import { ConditionalOrderMonitor } from '../../engine/src/conditional-orders/monitor';
import type { AccountRow } from '../../engine/src/lib/clients';
import { PriceBus } from '../../engine/src/market-data/price-bus';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const arg = (n: string) =>
  process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const accountId = arg('account');
const PER_BUCKET = Number(arg('per-bucket') ?? 2);
const E2E = process.argv.includes('--e2e');
if (!accountId) {
  console.error('需要 --account=<uuid>');
  process.exit(1);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (account?.exchange !== 'deribit' || account.simulated !== true) {
  console.error('该账户行不是 deribit 模拟盘（拒绝在实盘上运行）');
  process.exit(1);
}
const c = getAdapter('deribit').createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  { simulated: true },
);
const raw = c as unknown as {
  tradeCall: <T>(m: string, p?: Record<string, string>) => Promise<T>;
};
const origTradeCall = raw.tradeCall.bind(raw);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errInfo = (e: unknown) =>
  e instanceof NormalizedError
    ? `${e.constructor.name}(${e.raw?.code ?? '-'})`
    : e instanceof Error
      ? `${e.constructor.name}: ${e.message.slice(0, 60)}`
      : String(e);

type RawOrder = {
  order_id: string;
  label?: string;
  order_state: string;
  filled_amount?: number;
};

// ---------- Samples ----------
const rows = await db.query.orders.findMany({
  where: and(
    eq(schema.orders.exchangeAccountId, account.id),
    eq(schema.orders.marketType, 'option'),
    isNotNull(schema.orders.exchangeOrderId),
  ),
  orderBy: desc(schema.orders.createdAt),
});
const ageDays = (d: Date) => (Date.now() - d.getTime()) / 86_400_000;
const ageBucket = (d: Date) => {
  const a = ageDays(d);
  return a < 1 / 48
    ? '<30m'
    : a < 2
      ? '<2d'
      : a < 7
        ? '2-7d'
        : a < 30
          ? '7-30d'
          : '>30d';
};
const kindOf = (o: (typeof rows)[number]) =>
  o.status === 'filled'
    ? 'filled'
    : Number(o.filledQuantity ?? 0) > 0
      ? 'canceled-partial'
      : o.status === 'canceled' || o.status === 'expired'
        ? 'canceled-unfilled'
        : o.status;
const buckets = new Map<string, (typeof rows)[number][]>();
for (const o of rows) {
  if (!o.clientOrderId) continue;
  const k = `${kindOf(o)} ${ageBucket(o.updatedAt)}`;
  const list = buckets.get(k) ?? [];
  if (list.length < PER_BUCKET) list.push(o);
  buckets.set(k, list);
}
console.log(
  `=== deribit Test account=${account.id} 本地样本 ${rows.length} 行，分桶 ${[...buckets.entries()].map(([k, v]) => `${k}:${v.length}`).join(' / ')} ===\n`,
);

async function tryRaw<T>(m: string, p: Record<string, string>) {
  try {
    return { ok: true as const, v: await origTradeCall<T>(m, p) };
  } catch (e) {
    return { ok: false as const, e };
  }
}

// ---------- R1 retention matrix ----------
console.log('--- R1 保留矩阵 ---');
console.log(
  '桶 | 本地状态 | get_order_state | by_label | 历史 count=100 | 历史 count=1000 | adapter 按单号 | adapter 按 label',
);
const historyCache = new Map<string, RawOrder[] | string>();
async function history(inst: string): Promise<RawOrder[] | string> {
  const hit = historyCache.get(inst);
  if (hit) return hit;
  const r = await tryRaw<RawOrder[]>(
    'private/get_order_history_by_instrument',
    {
      instrument_name: inst,
      count: '1000',
      include_old: 'true',
      historical: 'true',
    },
  );
  const v = r.ok ? r.v : `ERR ${errInfo(r.e)}`;
  historyCache.set(inst, v);
  return v;
}
const summary: string[] = [];
for (const [bucket, list] of [...buckets.entries()].sort()) {
  for (const o of list) {
    const inst = symbolToDeribitOptionName(o.symbol);
    const ccy = deribitCurrencyForSymbol(o.symbol);
    const exId = o.exchangeOrderId as string;
    const st = await tryRaw<RawOrder>('private/get_order_state', {
      order_id: exId,
    });
    const bl = await tryRaw<RawOrder[]>('private/get_order_state_by_label', {
      currency: ccy,
      label: o.clientOrderId,
    });
    const h = await history(inst);
    const idx =
      typeof h === 'string' ? -2 : h.findIndex((x) => x.order_id === exId);
    let byId: string;
    try {
      const g = await c.getOrder(
        { exchange: 'deribit', marketType: 'option', symbol: o.symbol },
        { orderId: exId },
      );
      byId = `${g.status}/${g.filledQuantity}`;
    } catch (e) {
      byId = errInfo(e);
    }
    let byLabel: string;
    try {
      const g = await c.getOrder(
        { exchange: 'deribit', marketType: 'option', symbol: o.symbol },
        { clientOrderId: o.clientOrderId },
      );
      byLabel = `${g.status}/${g.filledQuantity}`;
    } catch (e) {
      byLabel = errInfo(e);
    }
    const line = [
      bucket,
      `${o.status}/${o.filledQuantity}`,
      st.ok ? `有 ${st.v.order_state}` : errInfo(st.e),
      bl.ok
        ? bl.v.length
          ? `有 ${bl.v[0]?.order_state}`
          : '空'
        : errInfo(bl.e),
      typeof h === 'string'
        ? h
        : idx < 0
          ? '无'
          : idx < 100
            ? `#${idx}`
            : '超出',
      typeof h === 'string'
        ? h
        : idx < 0
          ? `无（共 ${h.length}）`
          : `#${idx}/${h.length}`,
      byId,
      byLabel,
    ].join(' | ');
    console.log(line);
    summary.push(line);
    await sleep(150);
  }
}

// ---------- R2 fault injection: history endpoint transiently fails ----------
console.log('\n--- R2 历史端点注入暂时性失败后的 adapter.getOrder ---');
raw.tradeCall = (<T>(m: string, p?: Record<string, string>) =>
  m === 'private/get_order_history_by_instrument'
    ? Promise.reject(
        new NetworkError('deribit', 'probe #541 injected history timeout'),
      )
    : origTradeCall<T>(m, p)) as typeof raw.tradeCall;
const pick = (pred: (o: (typeof rows)[number]) => boolean) =>
  rows.find((o) => o.clientOrderId && ageDays(o.updatedAt) > 1 && pred(o));
const targets = [
  ['已成交老单', pick((o) => o.status === 'filled')],
  ['已撤未成交老单', pick((o) => kindOf(o) === 'canceled-unfilled')],
] as const;
for (const [label, o] of targets) {
  if (!o) {
    console.log(`${label}：本地无样本，跳过`);
    continue;
  }
  const ref = {
    exchange: 'deribit' as const,
    marketType: 'option' as const,
    symbol: o.symbol,
  };
  for (const [how, id] of [
    ['按 label', { clientOrderId: o.clientOrderId }],
    ['按单号', { orderId: o.exchangeOrderId as string }],
  ] as const) {
    try {
      const g = await c.getOrder(ref, id);
      console.log(`${label} ${how}：读到 ${g.status}/${g.filledQuantity}`);
    } catch (e) {
      console.log(
        `${label} ${how}：${errInfo(e)}${e instanceof OrderGoneError ? '  ← 历史没问到却报「查无此单」' : ''}`,
      );
    }
  }
}
raw.tradeCall = origTradeCall;

// ---------- R3 engine end-to-end (--e2e) ----------
let e2eFailed = 0;
if (E2E) {
  console.log(
    '\n--- R3 engine 无单号到期行：已成交老单 + 历史查询暂时失败 ---',
  );
  const check = (label: string, ok: boolean, detail: string) => {
    if (!ok) e2eFailed += 1;
    console.log(`  ${ok ? '✅' : '❌'} ${label} — ${detail}`);
  };
  // Injected on the adapter factory: the engine's privateClientFor takes
  // exactly this singleton
  let failHistory = false;
  let historyHits = 0;
  const factory = getAdapter('deribit') as unknown as {
    createPrivateClient: (...a: unknown[]) => Record<string, unknown>;
  };
  const origCreate = factory.createPrivateClient.bind(factory);
  factory.createPrivateClient = (...a: unknown[]) => {
    const cl = origCreate(...a);
    const tc = (cl.tradeCall as (...x: unknown[]) => Promise<unknown>).bind(cl);
    cl.tradeCall = (m: string, p?: unknown) => {
      if (failHistory && m === 'private/get_order_history_by_instrument') {
        historyHits += 1;
        return Promise.reject(
          new NetworkError('deribit', 'probe #541 injected history timeout'),
        );
      }
      return tc(m, p);
    };
    return cl;
  };
  const target = rows.find(
    (o) =>
      o.status === 'filled' &&
      Number(o.filledQuantity ?? 0) > 0 &&
      o.clientOrderId &&
      ageDays(o.updatedAt) > 1,
  );
  if (!target) {
    console.log('  本地没有已成交且超过 1 天的老单样本，跳过');
  } else {
    const snapshot = {
      status: target.status,
      exchangeOrderId: target.exchangeOrderId,
      filledQuantity: target.filledQuantity,
      avgFillPrice: target.avgFillPrice,
      ttlMinutes: target.ttlMinutes,
      createdAt: target.createdAt,
      updatedAt: target.updatedAt,
    };
    console.log(
      `  样本 ${target.id} ${target.symbol} label=${target.clientOrderId} 原值 ${JSON.stringify(snapshot)}`,
    );
    const monitor = new ConditionalOrderMonitor(
      new PriceBus(),
      new ConditionalExecutor(),
    );
    // The TTL sweeper the monitor owns (order-ttl-sweeper.ts, #1482)
    const m = (
      monitor as unknown as {
        ttlSweeper: {
          ttlExpireOrphan(r: unknown, a: AccountRow): Promise<void>;
          notifyTtlExpired: (...a: unknown[]) => Promise<void>;
        };
      }
    ).ttlSweeper;
    // This is a real historical order on the account: the pre-fix path would
    // write it as expired; don't send the user another expiry notification
    m.notifyTtlExpired = async () => {};
    const read = () =>
      db.query.orders.findFirst({ where: eq(schema.orders.id, target.id) });
    try {
      await db
        .update(schema.orders)
        .set({
          status: 'open',
          exchangeOrderId: null,
          filledQuantity: '0',
          avgFillPrice: null,
          ttlMinutes: 1,
        })
        .where(eq(schema.orders.id, target.id));
      failHistory = true;
      const r0 = await read();
      if (r0) await m.ttlExpireOrphan(r0, account as AccountRow);
      failHistory = false;
      const a = await read();
      check(
        'R3 注入的历史查询故障打到了（场景前提）',
        historyHits > 0,
        `hits=${historyHits}`,
      );
      check(
        'R3a 历史没问到时不当成「交易所确无此单」：行保持在途、成交量不动',
        a?.status === 'open' && a.exchangeOrderId === null,
        `status=${a?.status} filled=${a?.filledQuantity} exOrdId=${a?.exchangeOrderId}`,
      );
      // Real ttlScan only reselects rows "still in flight, still without an
      // order id"
      const eligible = a?.status === 'open' && a.exchangeOrderId === null;
      if (eligible && a) await m.ttlExpireOrphan(a, account as AccountRow);
      const b = await read();
      check(
        'R3b 故障撤掉后下一轮按历史回写真实成交与单号',
        eligible &&
          b?.status === 'filled' &&
          Number(b.filledQuantity) === Number(snapshot.filledQuantity) &&
          b.exchangeOrderId === snapshot.exchangeOrderId,
        eligible
          ? `status=${b?.status} filled=${b?.filledQuantity} exOrdId=${b?.exchangeOrderId}`
          : `上一轮已写成 ${a?.status}，ttlScan 不会再选中它：成交 ${snapshot.filledQuantity} 丢失`,
      );
    } finally {
      failHistory = false;
      factory.createPrivateClient = origCreate;
      await db
        .update(schema.orders)
        .set(snapshot)
        .where(eq(schema.orders.id, target.id));
      const back = await read();
      const same =
        back?.status === snapshot.status &&
        back.exchangeOrderId === snapshot.exchangeOrderId &&
        back.filledQuantity === snapshot.filledQuantity &&
        back.avgFillPrice === snapshot.avgFillPrice &&
        back.ttlMinutes === snapshot.ttlMinutes &&
        back.updatedAt.getTime() === snapshot.updatedAt.getTime();
      check(
        'R3 样本行已按原值写回',
        same,
        JSON.stringify(
          back && {
            status: back.status,
            exchangeOrderId: back.exchangeOrderId,
            filledQuantity: back.filledQuantity,
            ttlMinutes: back.ttlMinutes,
          },
        ),
      );
    }
  }
}

await c.close().catch(() => {});
process.exit(e2eFailed ? 1 : 0);
