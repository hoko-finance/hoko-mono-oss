/**
 * Probe: besides `market` (last price) / `mark` (mark price), does Bitget's
 * **TP/SL trigger source** support index price `index`?
 *
 * ## Why test it
 * The docs list only two sources **everywhere** (complete evidence; all four
 * tables checked):
 * - Preset on order: `references/trade-orders.md:86` (place-order's
 *   tpTriggerBy/slTriggerBy)
 * - Amend preset: `references/trade-orders.md:149` (modify-order, "omit = no
 *   change")
 * - Position-level protection leg: `references/trade-strategy.md:44`
 *   (place-strategy-order variant tpsl)
 * - Amend protection leg: `references/trade-strategy.md:174`
 *   (modify-strategy-order)
 *
 * But **the same docs also list only two sources for the plan order's
 * `triggerBy`, yet measurement shows index is supported** (2026-09-08, SKILL
 * measurements section; three layers of local blocking were removed on that
 * basis). So "the docs list only two sources" is not a conclusion on Bitget,
 * only a suspicion.
 *
 * ## Conclusion (2026-09-10 demo): **all four carriers support index**
 * Sending `index` was accepted everywhere and read back verbatim; the invalid
 * value `bogus_src` always returned 40020. Accordingly:
 * - the adapter's `bitgetPresetTriggerBy`, which accepted only two sources and
 *   threw on index, has been deleted; all four carriers now go through
 *   `bitgetTriggerBy`;
 * - the folding of `attached.source` in the attach chain
 *   (`perp-position-tpsl.ts`) has been removed; it's passed through as-is.
 *
 * Rerun this probe before changing either of these — the conclusion comes from
 * it, not from the docs.
 *
 * ## Criterion: three-shot control, none optional
 * Each carrier gets three shots differing only in the triggerBy field:
 * - `mark` positive control — proves **the read-back channel works** (the value
 *   we send really comes back). If it can't be placed or read back, the whole
 *   case is "undecidable", and the other two shots are never used to conclude;
 * - `index` under test;
 * - `bogus_src` negative control — must be rejected. **If an invalid value is
 *   also accepted, the field isn't validated at all**, so index being
 *   "accepted" proves nothing (accept-then-discard is behavior Bitget has
 *   shown; see the same-shaped pitfall with OKX option attachAlgoOrds in the
 *   SKILL).
 *
 * Four outcomes:
 * - index accepted + read back `index`        → ✅ supported
 * - index accepted + read back **not** index  → ⚠️ silent downgrade (more
 *   dangerous than rejection: a protection line the user set on index price is
 *   placed on a different price track, while the UI shows success)
 * - index rejected + bogus rejected           → ❌ unsupported (field is
 *   validated; conclusion trustworthy)
 * - index accepted + bogus also accepted      → ❓ field not validated; this
 *   round is invalid
 *
 * ## Safety boundary
 * Runs only on account rows with `simulated=true` (asserted before running);
 * credentials come from `exchange_accounts`; order prices are 40%+ away from
 * the current price, so nothing triggers or fills; each step's finally cancels
 * only **orderIds it placed itself** (never "cancel all of the account's
 * in-flight orders"); never prints keys.
 *
 * The `--fill` section really opens a minimal position (notional about 5~6
 * USDT) and then closes it: position-level tpsl strategy orders are rejected
 * with 31008 on an empty position, so P3/P4 can't be tested without opening.
 * Off by default.
 *
 * Usage:
 *   cd apps/api
 *   bun --env-file=../../.env run scripts/probe-bitget-tpsl-trigger-source.ts --account=<uuid>
 *   bun --env-file=../../.env run scripts/probe-bitget-tpsl-trigger-source.ts --account=<uuid> --fill
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const CATEGORY = 'USDT-FUTURES';
const arg = (k: string): string | undefined =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const SYMBOL = arg('symbol') ?? 'BTCUSDT';
const WITH_FILL = process.argv.includes('--fill');

const accountId = arg('account');
if (!accountId) {
  console.error(
    '需要 --account=<uuid>（凭据取自 exchange_accounts，不是 .env）',
  );
  process.exit(1);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (account?.exchange !== 'bitget' || account.simulated !== true) {
  console.error('该账户行不是 bitget 模拟盘（拒绝在实盘上运行）');
  process.exit(1);
}
const credentials = decryptCredentials<ExchangeCredentials>(account);
const client = getAdapter('bitget').createPrivateClient(credentials, {
  simulated: true,
});
type Row = Record<string, string>;
/**
 * The adapter's signed GET/POST are private methods; the probe borrows them
 * as-is instead of copying the auth logic
 */
const raw = client as unknown as {
  get: <T>(p: string, q?: Record<string, string>) => Promise<T>;
  post: <T>(p: string, body: unknown) => Promise<T>;
};
const get = raw.get.bind(raw);
const post = raw.post.bind(raw);
const rowsOf = (v: unknown): Row[] =>
  Array.isArray(v)
    ? (v as Row[])
    : (((v as { list?: Row[] })?.list ?? []) as Row[]);
/**
 * order-info's shape isn't specified in the docs: array / {list} / bare object
 * have all been seen
 */
const firstRow = (v: unknown): Row | undefined => {
  const rows = rowsOf(v);
  if (rows.length > 0) return rows[0];
  if (v && typeof v === 'object' && !Array.isArray(v) && !('list' in v)) {
    return v as Row;
  }
  return undefined;
};
const errText = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).replace(/^bitget /, '');

// ---------- Contract params and prices ----------
const meta =
  rowsOf(
    await get<unknown>('/api/v3/market/instruments', {
      category: CATEGORY,
      symbol: SYMBOL,
    }),
  )[0] ?? {};
// Field names per measured payloads: steps are priceMultiplier /
// quantityMultiplier; pricePrecision is a decimal count, not a step
const tickSz = Number(meta.priceMultiplier ?? 0.1);
const qtyStep = Number(meta.quantityMultiplier ?? 0.0001);
const minQty = Number(meta.minOrderQty ?? 0.0001);
/**
 * Minimum order amount (in quote): a gate independent of minOrderQty; passing
 * the qty check can still be rejected with 45110
 */
const minAmount = Number(meta.minOrderAmount ?? 5);
const last = Number(
  rowsOf(
    await get<unknown>('/api/v3/market/tickers', {
      category: CATEGORY,
      symbol: SYMBOL,
    }),
  )[0]?.lastPrice,
);
if (!(last > 0)) throw new Error(`拿不到 ${SYMBOL} 现价`);
const priceDp = String(tickSz).split('.')[1]?.length ?? 0;
const qtyDp = String(qtyStep).split('.')[1]?.length ?? 4;
const px = (v: number) => (Math.round(v / tickSz) * tickSz).toFixed(priceDp);
/**
 * Meet the notional floor based on "which price this order will use", with a
 * 15% margin against price drift
 */
const qtyFor = (price: number): string => {
  const need = Math.max(minQty, (minAmount * 1.15) / price);
  return (Math.ceil(need / qtyStep) * qtyStep).toFixed(qtyDp);
};
// Order price: 60% of current, can't fill; preset SL goes further down (below
// the order price, so the direction is valid)
const ENTRY = px(last * 0.6);
const TP_FAR = px(last * 1.3);
const SL_FAR = px(last * 0.5);
const ENTRY_QTY = qtyFor(Number(ENTRY));

const settings = await get<{ holdMode?: string } | null>(
  '/api/v3/account/settings',
);
const hedge = settings?.holdMode === 'hedge_mode';
const posSideLong = hedge ? { posSide: 'long' } : {};

console.log(
  `=== bitget 模拟盘 account=${account.id} ${SYMBOL} 现价 ${last} tick ${tickSz}\n` +
    `    挂单 ${ENTRY_QTY} @${ENTRY}（不成交） tp=${TP_FAR} sl=${SL_FAR} holdMode=${settings?.holdMode} ===\n`,
);

// ---------- Three-shot control executor ----------
const CONTROL = 'mark';
const PROBE = 'index';
const BOGUS = 'bogus_src';

interface Attempt {
  value: string;
  accepted: boolean;
  /** Trigger source read back; undefined if accepted but not readable */
  echo?: string;
  error?: string;
}
interface CaseResult {
  name: string;
  verdict: string;
  detail: string;
}
const results: CaseResult[] = [];

/**
 * `run` only "places one order with this triggerBy value and reads it back";
 * it handles its own cleanup. Returning undefined means accepted but the row
 * wasn't found on read-back (judged as "read-back channel broken").
 */
type Runner = (triggerBy: string) => Promise<string | undefined>;

async function runCase(name: string, run: Runner): Promise<void> {
  console.log(`【${name}】`);
  const attempts: Attempt[] = [];
  for (const value of [CONTROL, PROBE, BOGUS]) {
    try {
      const echo = await run(value);
      attempts.push({ value, accepted: true, ...(echo ? { echo } : {}) });
      console.log(
        `  送 ${value.padEnd(9)} → 受理，回读 = ${echo ?? '（读不回来）'}`,
      );
    } catch (e) {
      attempts.push({ value, accepted: false, error: errText(e) });
      console.log(`  送 ${value.padEnd(9)} → 被拒：${errText(e)}`);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  const [control, probe, bogus] = attempts as [Attempt, Attempt, Attempt];
  let verdict: string;
  let detail: string;
  if (!control.accepted) {
    verdict = '❓ 无法判定';
    detail = `正对照 mark 都挂不上（${control.error}）——先修用例本身，别看另外两发`;
  } else if (control.echo !== CONTROL) {
    verdict = '❓ 无法判定';
    detail = `正对照 mark 回读成 ${control.echo ?? '（空）'}，回读通道不可信`;
  } else if (bogus.accepted) {
    verdict = '❓ 判定无效';
    detail = `非法值 ${BOGUS} 也被受理（回读 ${bogus.echo ?? '空'}）——该字段没在被校验，index「受理」什么也不证明`;
  } else if (!probe.accepted) {
    verdict = '❌ 不支持 index';
    detail = `index 被拒（${probe.error}），而非法值同样被拒 → 字段有校验，结论可信`;
  } else if (probe.echo === PROBE) {
    verdict = '✅ 支持 index';
    detail = 'index 受理且原样回读';
  } else {
    verdict = '⚠️ 静默降级';
    detail = `index 受理但回读成 ${probe.echo ?? '（空）'} —— 保护线被挂到了另一条价格轨上，界面却显示成功`;
  }
  results.push({ name, verdict, detail });
  console.log(`  → ${verdict}：${detail}\n`);
}

// ---------- Cleanup registry: cancel only our own orders ----------
const openOrders: string[] = [];
const openStrategies: string[] = [];
const cancelOrder = (orderId: string) =>
  post('/api/v3/trade/cancel-order', { category: CATEGORY, orderId }).catch(
    () => undefined,
  );
const cancelStrategy = (orderId: string) =>
  post('/api/v3/trade/cancel-strategy-order', { orderId }).catch(
    () => undefined,
  );

async function readOrderEcho(
  orderId: string,
  key: 'tpTriggerBy' | 'slTriggerBy' = 'tpTriggerBy',
): Promise<string | undefined> {
  const row = firstRow(
    await get<unknown>('/api/v3/trade/order-info', { orderId }),
  );
  return row?.[key] || undefined;
}
async function readStrategyEcho(
  type: 'tpsl' | 'trigger',
  orderId: string,
  key: string,
): Promise<string | undefined> {
  const rows = rowsOf(
    await get<unknown>('/api/v3/trade/unfilled-strategy-orders', {
      category: CATEGORY,
      type,
    }),
  );
  return rows.find((r) => r.orderId === orderId)?.[key] || undefined;
}

try {
  // ---------- P0 positive control: plan order triggerBy (index known supported) ----------
  // This section isn't to test plan orders again but to **validate this
  // script's decision path itself**: if the three-shot control judges even the
  // known-good case "unsupported", it's a script/environment problem and every
  // conclusion below is void.
  await runCase(
    'P0 正对照：place-strategy-order type=trigger 的 triggerBy',
    async (v) => {
      const placed = await post<{ orderId?: string }>(
        '/api/v3/trade/place-strategy-order',
        {
          category: CATEGORY,
          symbol: SYMBOL,
          type: 'trigger',
          marginMode: 'crossed',
          side: 'buy',
          ...posSideLong,
          qty: ENTRY_QTY,
          triggerPrice: ENTRY,
          triggerBy: v,
          triggerOrderType: 'market',
          clientOid: `probesrc${Date.now()}`,
        },
      );
      const id = placed?.orderId;
      if (!id) throw new Error('受理但没回 orderId');
      openStrategies.push(id);
      const echo = await readStrategyEcho('trigger', id, 'triggerBy');
      await cancelStrategy(id);
      openStrategies.pop();
      return echo;
    },
  );

  // ---------- P1 preset on order: place-order tpTriggerBy / slTriggerBy ----------
  // No position needed: place a limit buy at 60% of current with two preset
  // legs, cancel after reading.
  await runCase(
    'P1 随单预设：place-order 的 tpTriggerBy/slTriggerBy',
    async (v) => {
      const placed = await post<{ orderId?: string }>(
        '/api/v3/trade/place-order',
        {
          category: CATEGORY,
          symbol: SYMBOL,
          side: 'buy',
          ...posSideLong,
          orderType: 'limit',
          timeInForce: 'gtc',
          price: ENTRY,
          qty: ENTRY_QTY,
          marginMode: 'crossed',
          takeProfit: TP_FAR,
          tpTriggerBy: v,
          tpOrderType: 'market',
          stopLoss: SL_FAR,
          slTriggerBy: v,
          slOrderType: 'market',
          clientOid: `probesrc${Date.now()}`,
        },
      );
      const id = placed?.orderId;
      if (!id) throw new Error('受理但没回 orderId');
      openOrders.push(id);
      // Read both legs: testing only one would miss asymmetry like "TP accepts
      // index, SL doesn't"
      const tpEcho = await readOrderEcho(id, 'tpTriggerBy');
      const slEcho = await readOrderEcho(id, 'slTriggerBy');
      await cancelOrder(id);
      openOrders.pop();
      if (tpEcho !== slEcho) {
        console.log(`    ⚠️ 两条腿回读不一致：tp=${tpEcho} sl=${slEcho}`);
      }
      return tpEcho;
    },
  );

  // ---------- P2 amend preset trigger source: modify-order ----------
  // Each shot places its own mark order and then amends it to the target value —
  // the amend must **also change the price**, or it hits 25571 (no change before
  // vs after amend; SKILL measurements section).
  await runCase(
    'P2 改预设：modify-order 的 tpTriggerBy/slTriggerBy',
    async (v) => {
      const placed = await post<{ orderId?: string }>(
        '/api/v3/trade/place-order',
        {
          category: CATEGORY,
          symbol: SYMBOL,
          side: 'buy',
          ...posSideLong,
          orderType: 'limit',
          timeInForce: 'gtc',
          price: ENTRY,
          qty: ENTRY_QTY,
          marginMode: 'crossed',
          takeProfit: TP_FAR,
          tpTriggerBy: CONTROL,
          tpOrderType: 'market',
          stopLoss: SL_FAR,
          slTriggerBy: CONTROL,
          slOrderType: 'market',
          clientOid: `probesrc${Date.now()}`,
        },
      );
      const id = placed?.orderId;
      if (!id) throw new Error('铺底单就没挂上（与被测值无关）');
      openOrders.push(id);
      try {
        await post('/api/v3/trade/modify-order', {
          category: CATEGORY,
          symbol: SYMBOL,
          orderId: id,
          qty: ENTRY_QTY,
          price: px(last * 0.61), // also change price to avoid 25571
          takeProfit: px(last * 1.31),
          tpTriggerBy: v,
          stopLoss: px(last * 0.49),
          slTriggerBy: v,
        });
        return await readOrderEcho(id, 'tpTriggerBy');
      } finally {
        await cancelOrder(id);
        openOrders.splice(openOrders.indexOf(id), 1);
      }
    },
  );

  // ---------- P3 / P4 need a real position ----------
  if (!WITH_FILL) {
    // tpsl on an empty position is rejected with 31008 (measured by probes on
    // both exchanges). But that alone is a weak criterion: if the index shot
    // returns 31008 (business layer) rather than 40020 (param layer), index at
    // least passed param validation. It's weak because the order of the two
    // layers isn't guaranteed, so it's only printed, not included in the summary.
    console.log('【P3/P4 跳过（加 --fill 才跑）：仓位级 tpsl 需要真实仓位】');
    console.log('  顺带打一发空仓位探针（弱判据，仅供参考）：');
    for (const v of [CONTROL, PROBE, BOGUS]) {
      const body = {
        category: CATEGORY,
        symbol: SYMBOL,
        type: 'tpsl',
        marginMode: 'crossed',
        ...posSideLong,
        qty: ENTRY_QTY,
        takeProfit: TP_FAR,
        tpTriggerBy: v,
        tpOrderType: 'market',
        clientOid: `probesrc${Date.now()}`,
      };
      const r = await post<{ orderId?: string }>(
        '/api/v3/trade/place-strategy-order',
        body,
      ).then(
        (x) => `受理（orderId=${x?.orderId}）`,
        (e) => errText(e),
      );
      console.log(`    送 ${v.padEnd(9)} → ${r}`);
      await new Promise((r) => setTimeout(r, 300));
    }
    console.log(
      '\n  读法：三发都回 31008（空仓位）→ index 过了参数校验层；\n' +
        '        只有 index 回 40020/参数类码 → 参数层就把它拒了。\n' +
        '        两层先后顺序无担保，真结论以 --fill 跑出来的 P3 为准。\n',
    );
  } else {
    let opened = false;
    const openQty = qtyFor(last); // market fill price ≈ current price
    try {
      await post('/api/v3/trade/place-order', {
        category: CATEGORY,
        symbol: SYMBOL,
        side: 'buy',
        ...posSideLong,
        orderType: 'market',
        qty: openQty,
        marginMode: 'crossed',
        clientOid: `probeopen${Date.now()}`,
      });
      opened = true;
      await new Promise((r) => setTimeout(r, 1500));
      console.log(`（已开最小多仓 ${openQty}，跑完立刻平掉）\n`);

      // P3 position-level protection leg: place-strategy-order type=tpsl
      await runCase(
        'P3 仓位级保护腿：place-strategy-order type=tpsl 的 tpTriggerBy',
        async (v) => {
          const placed = await post<{ orderId?: string }>(
            '/api/v3/trade/place-strategy-order',
            {
              category: CATEGORY,
              symbol: SYMBOL,
              type: 'tpsl',
              marginMode: 'crossed',
              ...posSideLong,
              qty: openQty,
              takeProfit: TP_FAR,
              tpTriggerBy: v,
              tpOrderType: 'market',
              stopLoss: SL_FAR,
              slTriggerBy: v,
              slOrderType: 'market',
              clientOid: `probesrc${Date.now()}`,
            },
          );
          const id = placed?.orderId;
          if (!id) throw new Error('受理但没回 orderId');
          openStrategies.push(id);
          const echo = await readStrategyEcho('tpsl', id, 'tpTriggerBy');
          await cancelStrategy(id);
          openStrategies.splice(openStrategies.indexOf(id), 1);
          return echo;
        },
      );

      // P4 amend protection leg trigger source: modify-strategy-order
      await runCase(
        'P4 改保护腿：modify-strategy-order 的 tpTriggerBy',
        async (v) => {
          const placed = await post<{ orderId?: string }>(
            '/api/v3/trade/place-strategy-order',
            {
              category: CATEGORY,
              symbol: SYMBOL,
              type: 'tpsl',
              marginMode: 'crossed',
              ...posSideLong,
              qty: openQty,
              takeProfit: TP_FAR,
              tpTriggerBy: CONTROL,
              tpOrderType: 'market',
              clientOid: `probesrc${Date.now()}`,
            },
          );
          const id = placed?.orderId;
          if (!id) throw new Error('铺底腿就没挂上（与被测值无关）');
          openStrategies.push(id);
          try {
            await post('/api/v3/trade/modify-strategy-order', {
              orderId: id,
              qty: openQty,
              takeProfit: px(last * 1.31),
              tpTriggerBy: v,
            });
            return await readStrategyEcho('tpsl', id, 'tpTriggerBy');
          } finally {
            await cancelStrategy(id);
            openStrategies.splice(openStrategies.indexOf(id), 1);
          }
        },
      );
    } finally {
      if (opened) {
        await post('/api/v3/trade/place-order', {
          category: CATEGORY,
          symbol: SYMBOL,
          side: 'sell',
          ...(hedge ? posSideLong : { reduceOnly: 'yes' }),
          orderType: 'market',
          qty: openQty,
          marginMode: 'crossed',
          clientOid: `probeclose${Date.now()}`,
        }).catch((e) => console.log(`  ⚠️ 平仓失败，请手动检查：${errText(e)}`));
        console.log('  已平掉探针开的最小仓');
      }
    }
  }
} finally {
  // Fallback: own orders missed on any error path are canceled again here
  // (only registered ids)
  for (const id of openOrders) await cancelOrder(id);
  for (const id of openStrategies) await cancelStrategy(id);
}

console.log('=== 汇总 ===');
for (const r of results)
  console.log(`  ${r.verdict}  ${r.name}\n      ${r.detail}`);
const p0 = results.find((r) => r.name.startsWith('P0'));
if (p0 && !p0.verdict.startsWith('✅')) {
  console.log(
    '\n⚠️ 正对照 P0（已知支持 index 的计划委托）没判成「支持」——判定路径本身有问题，' +
      '\n   上面 P1~P4 的结论一律不要采信，先修脚本或换个环境重跑。',
  );
}
await client.close().catch(() => {});
process.exit(0);
