/**
 * Smoke test: the **option position protection set** editor
 * (`PUT /options/positions/protection`, #1492 phase 4) against a real demo
 * exchange — Deribit Test by default, OKX demo trading also accepted.
 *
 * What it proves that the real-DB tests (tests/option-protection-set.test.ts,
 * fake exchange client) can't: the live position read (size, average
 * premium) and the live option ticker / chain lot size that the editor reads
 * inside the close lock come from the real adapter, and the rows it writes
 * are the ones engine reads (phase 3 contract: active, no source order, one
 * group incl. the backstop, base = live size, anchor = live average).
 *
 * Steps (each asserted, ✅ / ❌ per line):
 *   1. open a small long call through the **product path**
 *      (`placeProOptionOrder`, IOC across the book, no template — so no
 *      order-scoped legs), sync, read the live position;
 *   2. set TP 50/50 + a 50% stop with breakeven (premium axis, levels taken
 *      off the live premium so none is crossed) → rows: three user legs + the
 *      breakeven backstop, one group, active, no source order, base = live
 *      size, anchor = live average, expiry set, no positionSide / baseLotId;
 *   3. (none since #1492 stage 7: it checked the dual-read 409 on the old
 *      per-position attach, whose route and lib are retired; the numbers
 *      below are kept so old run logs still line up);
 *   4. amend TP1 (seen revision from step 2) → amended in place, every leg
 *      regrouped into the new submission's group, the backstop moved with
 *      them (same row);
 *   5. remove TP2 → cancelled; the rest untouched;
 *   6. cleanup (always, in `finally`): cancel **only the legs this run
 *      wrote**, then close **only the position this run opened** (market,
 *      limit at the bid as fallback), sync.
 *
 * Preconditions / safety (same rules as the other smoke scripts):
 * - `--account=<exchange_accounts.id>` is required (rows via
 *   `scripts/lib/script-accounts.ts`: no account → exit; the production DB is
 *   refused unless `--allow-prod`). **Demo rows only**: a live row is refused
 *   even with `--allow-live` — this script really trades.
 * - Credentials come from the exchange_accounts row, not `.env`.
 * - It really fills: `--fill` must be given explicitly, otherwise it only
 *   prints the contract it would use and exits.
 * - Refuses a contract the account already has a position or resting
 *   orders on (cleanup closes "this contract's position", so the contract
 *   must start clean). `--symbol=` picks one; it must pass the same filters.
 * - api and engine need not run: the editor is called in-process; engine
 *   is not needed for what is asserted (nothing has to trigger). If an
 *   engine is running against the same DB it will start monitoring the legs
 *   — harmless, they are far from the market and cleaned up at the end.
 * - Prints no key material.
 *
 * Usage (from apps/api):
 *   bun --env-file=../../.env run scripts/smoke-option-protection-set.ts \
 *     --account=<uuid> --fill [--symbol=<symbol>]
 */
import { schema } from '@hoko/db';
import { getAdapter } from '@hoko/exchange-adapters';
import type {
  OptionProtectionLeg,
  OptionProtectionSetRequest,
} from '@hoko/schemas';
import { isBreakevenBackstop } from '@hoko/schemas';
import { and, eq, inArray } from 'drizzle-orm';
import { cancelConditionalOrder } from '../src/lib/conditional-orders';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { syncOptionActivity } from '../src/lib/option-activity';
import {
  closeOptionPosition,
  optionAdapterConfig,
  optionPriceTick,
  placeProOptionOrder,
  resolveOptionAccount,
} from '../src/lib/option-order';
import { setOptionPositionProtection } from '../src/lib/option-protection-set';
import { requireScriptAccounts } from './lib/script-accounts';

const { conditionalOrders } = schema;

const USAGE =
  'bun --env-file=../../.env run scripts/smoke-option-protection-set.ts --account=<uuid> --fill [--symbol=<symbol>]';
const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const FILL = process.argv.includes('--fill');
const SYMBOL_OVERRIDE = arg('symbol');

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) pass++;
  else failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
const j = (v: unknown) => JSON.stringify(v);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- Account (named, demo only) ----------
const [account] = await requireScriptAccounts({
  usage: USAGE,
  exchanges: ['deribit', 'okx'],
});
if (!account) process.exit(2);
if (!account.simulated) {
  // Stricter than script-accounts' --allow-live: this script opens and
  // closes a real position, so it never runs on a live key
  console.error('本脚本会真实成交，只对模拟盘账户行运行（实盘一律拒绝）');
  process.exit(2);
}
const EXCHANGE = account.exchange as 'deribit' | 'okx';
const userId = account.userId;
const resolved = await resolveOptionAccount(userId, EXCHANGE, account.id);
if ('ok' in resolved) {
  console.error(j(resolved));
  process.exit(1);
}
const client = getAdapter(EXCHANGE).createPrivateClient(
  resolved.credentials,
  optionAdapterConfig(EXCHANGE),
);
const pub = getPublicClient(EXCHANGE, { simulated: true });
console.log(`=== ${EXCHANGE} 模拟盘 account=${account.id} fill=${FILL} ===\n`);

// ---------- Pick a contract: BTC coin call, openable and closable ----------
const dirty = new Set<string>();
for (const p of await client.getPositions('option')) {
  if (Number(p.quantity) !== 0) dirty.add(p.ref.symbol);
}
for (const o of await client.getOpenOrders('option')) dirty.add(o.ref.symbol);
const index = Number(await pub.getIndexPrice('BTC'));
const now = Date.now();
const cands = (await pub.getInstruments('option'))
  .filter((i) => {
    const parts = i.ref.symbol.split('-');
    if (parts[0] !== 'BTC' || parts.length !== 4 || parts[3] !== 'C') {
      return false;
    }
    if (dirty.has(i.ref.symbol)) return false;
    if (SYMBOL_OVERRIDE) return i.ref.symbol === SYMBOL_OVERRIDE;
    const exp = i.option?.expiryTs ?? 0;
    const strike = Number(parts[2]);
    // Deep OTM is where closable contracts are on demo books (see
    // smoke-option-order-types' contract picker)
    return (
      exp - now > 5 * 86_400_000 &&
      exp - now < 90 * 86_400_000 &&
      strike > index * 1.05 &&
      strike < index * 4
    );
  })
  .sort(
    (a, b) =>
      (a.option?.expiryTs ?? 0) - (b.option?.expiryTs ?? 0) ||
      Number(a.ref.symbol.split('-')[2]) - Number(b.ref.symbol.split('-')[2]),
  );
type Picked = {
  symbol: string;
  expiryTs: number;
  tick: number;
  tickSteps: { abovePrice: number; tickSize: number }[];
  lotSize: number;
  multiplier: number;
};
let picked: Picked | undefined;
for (const inst of cands.slice(0, 30)) {
  const ref = {
    exchange: EXCHANGE,
    marketType: 'option' as const,
    symbol: inst.ref.symbol,
  };
  const bk = await pub.getOrderBook(ref, 3).catch(() => undefined);
  const bid = Number(bk?.bids?.[0]?.[0] ?? 0);
  const ask = Number(bk?.asks?.[0]?.[0] ?? 0);
  if (!(bid > 0 && ask > 0)) continue;
  const band = pub.getPriceLimit
    ? await pub.getPriceLimit(ref).catch(() => undefined)
    : undefined;
  const minSell = Number(
    (band as { minSell?: string } | undefined)?.minSell ?? 0,
  );
  const maxBuy = Number((band as { maxBuy?: string } | undefined)?.maxBuy ?? 0);
  if ((maxBuy > 0 && ask > maxBuy) || (minSell > 0 && bid < minSell)) continue;
  picked = {
    symbol: inst.ref.symbol,
    expiryTs: inst.option?.expiryTs ?? 0,
    tick: Number(inst.tickSize),
    tickSteps: (inst.tickSizeSteps ?? []).map((s) => ({
      abovePrice: Number(s.abovePrice),
      tickSize: Number(s.tickSize),
    })),
    lotSize: Number(inst.lotSize),
    multiplier: Number(
      inst.contractMultiplier ?? (EXCHANGE === 'deribit' ? 1 : 0.01),
    ),
  };
  break;
}
if (!picked) {
  console.error('找不到可开可平、且本账户上干净的合约（或 --symbol 不满足）');
  process.exit(2);
}
const P = picked;
console.log(`  合约: ${P.symbol} lot=${P.lotSize} mult=${P.multiplier}`);
if (!FILL) {
  console.log(
    `\n未给 --fill：本脚本会真实成交，确认后加 --fill 重跑\n${USAGE}`,
  );
  process.exit(0);
}

const ref = {
  exchange: EXCHANGE,
  marketType: 'option' as const,
  symbol: P.symbol,
};
const tickAt = (p: number) =>
  optionPriceTick({ tickSize: P.tick, tickSizeSteps: P.tickSteps }, p) ||
  P.tick;
const decs = (t: number) =>
  String(t).includes('e') ? 8 : (String(t).split('.')[1]?.length ?? 4);
const toTick = (p: number, dir: 'floor' | 'ceil' = 'floor') => {
  const t = tickAt(p);
  const steps =
    dir === 'floor' ? Math.floor(p / t + 1e-9) : Math.ceil(p / t - 1e-9);
  return (steps * t).toFixed(decs(t)).replace(/0+$/, '').replace(/\.$/, '');
};
/**
 * Two exchange lots: the smallest position a 50/50 TP split and a 50% stop
 * can land on the contract's grid (one lot each half)
 */
const LOTS = String(
  (2 * (P.lotSize > 0 ? P.lotSize : EXCHANGE === 'deribit' ? 0.1 : 1)) /
    (EXCHANGE === 'deribit' ? 1 : P.multiplier || 1),
);
const sync = () =>
  syncOptionActivity(userId, EXCHANGE, { force: true, accountId: account.id });

const runTag = Date.now().toString(36);
let keySeq = 0;
const key = () => `smoke-ops-${runTag}-${++keySeq}`;
/** Every conditional order id a receipt of this run named */
const ours = new Set<string>();
let opened = false;

const setProtection = async (req: OptionProtectionSetRequest) => {
  const r = await setOptionPositionProtection(userId, req);
  if (r.ok) {
    for (const it of r.receipt.items) if (it.id) ours.add(it.id);
  }
  return r;
};
const rowsOf = async (groupId: string) =>
  db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.userId, userId),
      eq(conditionalOrders.groupId, groupId),
    ),
  });

try {
  // ---- 1. Open a small long call through the product path ----
  console.log('\n--- 1 产品路径开仓（IOC 穿越盘口，无模板） ---');
  const bk0 = await pub.getOrderBook(ref, 5);
  const ask = Number(bk0.asks?.[0]?.[0] ?? 0);
  const band = pub.getPriceLimit
    ? await pub.getPriceLimit(ref).catch(() => undefined)
    : undefined;
  const maxBuy = Number((band as { maxBuy?: string } | undefined)?.maxBuy ?? 0);
  const px = toTick(
    maxBuy > 0 ? Math.min(ask * 1.05, maxBuy) : ask * 1.05,
    'ceil',
  );
  const b1 = await placeProOptionOrder(userId, {
    exchange: EXCHANGE,
    accountId: account.id,
    underlying: 'BTC',
    settle: 'coin',
    expiryTs: P.expiryTs,
    symbol: P.symbol,
    quantity: LOTS,
    priceOption: 'custom',
    customPrice: px,
    orderType: 'limit',
    timeInForce: 'ioc',
    cancelConflicts: true,
  } as never);
  check('1 下单受理', b1.ok, j(b1).slice(0, 300));
  if (!b1.ok || 'scheduled' in b1) throw new Error('开仓失败');
  const filled = Number(
    (b1.result as { filledQuantity?: string }).filledQuantity ?? 0,
  );
  opened = filled > 0;
  check('1 回执带成交量（受理≠成交）', opened, `filled=${filled}@${px}`);
  if (!opened) throw new Error('零成交，后续无意义：重跑或换合约');
  await sleep(1000);
  await sync();
  const live = (await client.getPositions('option')).filter(
    (p) => p.ref.symbol === P.symbol && p.side === 'long',
  );
  const qty = live.reduce((n, p) => n + Number(p.quantity), 0);
  const avg =
    live.reduce((n, p) => n + Number(p.quantity) * Number(p.entryPrice), 0) /
    qty;
  check('1 实时仓位存在', qty > 0 && avg > 0, `qty=${qty} avg=${avg}`);
  const ticker = await pub.getTicker(ref);
  const mark = Number(ticker.markPrice ?? ticker.last ?? avg);
  const half = String(qty / 2);

  // ---- 2. TP 50/50 + a 50% stop, breakeven on ----
  console.log('\n--- 2 设置 TP 50/50 + 50% 止损 + 保本 ---');
  const hi = Math.max(avg, mark);
  const lo = Math.min(avg, mark);
  const leg = (
    ref: string,
    side: 'tp' | 'sl',
    trigger: string,
  ): OptionProtectionLeg => ({
    ref,
    side,
    kind: 'fixed',
    trigger,
    qty: half,
    exec: { type: 'market' },
    src: 'premium',
    origin: { type: 'new' },
  });
  const r2 = await setProtection({
    exchange: EXCHANGE,
    accountId: account.id,
    symbol: P.symbol,
    legs: [
      leg('tp1', 'tp', toTick(hi * 1.5, 'ceil')),
      leg('tp2', 'tp', toTick(hi * 2, 'ceil')),
      leg('sl', 'sl', toTick(lo * 0.5)),
    ],
    remove: [],
    breakeven: true,
    idempotencyKey: key(),
  });
  check('2 回执 ok', r2.ok && r2.receipt.ok, j(r2).slice(0, 400));
  if (!r2.ok || !r2.receipt.groupId) throw new Error('设置失败');
  const g1 = r2.receipt.groupId;
  const rows2 = await rowsOf(g1);
  for (const r of rows2) ours.add(r.id);
  const user2 = rows2.filter((r) => !isBreakevenBackstop(r.spec));
  const backstop2 = rows2.find((r) => isBreakevenBackstop(r.spec));
  check(
    '2 三条用户腿 + 保本兜底',
    user2.length === 3 && !!backstop2,
    j(rows2.map((r) => r.kind)),
  );
  check(
    '2 全部 active、无源单、无计划单',
    rows2.every(
      (r) =>
        r.status === 'active' &&
        r.sourceOrderId === null &&
        r.planRequestId === null,
    ),
  );
  check(
    '2 base = 实时仓位、anchor = 实时均价、有到期',
    rows2.every((r) => {
      const s = r.spec as { baseQty?: string; anchorPremium?: string };
      return (
        Math.abs(Number(s.baseQty) - qty) <= qty * 1e-9 &&
        Math.abs(Number(s.anchorPremium) - avg) <= avg * 1e-9 &&
        r.expiresAt !== null
      );
    }),
    j(
      rows2.map((r) => [
        (r.spec as { baseQty?: string }).baseQty,
        (r.spec as { anchorPremium?: string }).anchorPremium,
      ]),
    ),
  );
  check(
    '2 spec 无 positionSide / baseLotId',
    rows2.every((r) => !('positionSide' in r.spec) && !('baseLotId' in r.spec)),
  );

  // ---- 4. Amend TP1 ----
  console.log('\n--- 4 改 TP1 触发价 ---');
  const seed = (
    r: (typeof rows2)[number],
    refName: string,
    trigger?: string,
  ) => {
    const s = r.spec as { trigger?: { price?: string } };
    return {
      ...leg(
        refName,
        r.kind as 'tp' | 'sl',
        trigger ?? (s.trigger?.price as string),
      ),
      origin: {
        type: 'existing' as const,
        carrier: 'platform' as const,
        conditionalId: r.id,
        seen: { revision: r.revision },
      },
    };
  };
  const byPrice = (kind: string) =>
    user2
      .filter((r) => r.kind === kind)
      .sort(
        (a, b) =>
          Number((a.spec as { trigger?: { price?: string } }).trigger?.price) -
          Number((b.spec as { trigger?: { price?: string } }).trigger?.price),
      );
  const [tp1, tp2] = byPrice('tp');
  const [sl] = byPrice('sl');
  if (!tp1 || !tp2 || !sl) throw new Error('腿不全');
  const tp1New = toTick(hi * 1.6, 'ceil');
  const r4 = await setProtection({
    exchange: EXCHANGE,
    accountId: account.id,
    symbol: P.symbol,
    legs: [seed(tp1, 'tp1', tp1New), seed(tp2, 'tp2'), seed(sl, 'sl')],
    remove: [],
    breakeven: true,
    idempotencyKey: key(),
  });
  check('4 回执 ok', r4.ok && r4.receipt.ok, j(r4).slice(0, 400));
  if (!r4.ok || !r4.receipt.groupId) throw new Error('改单失败');
  const rows4 = await rowsOf(r4.receipt.groupId);
  const tp1After = rows4.find((r) => r.id === tp1.id);
  check(
    '4 TP1 原地改价、revision+1',
    Number(
      (tp1After?.spec as { trigger?: { price?: string } })?.trigger?.price,
    ) === Number(tp1New) && tp1After?.revision === tp1.revision + 1,
  );
  check(
    '4 全部腿并入新组，兜底随组（同一行）',
    rows4.filter((r) => r.status === 'active').length === 4 &&
      rows4.some((r) => r.id === backstop2?.id),
    j(rows4.map((r) => r.id.slice(-6))),
  );

  // ---- 5. Remove TP2 ----
  console.log('\n--- 5 删 TP2 ---');
  const tp2Now = rows4.find((r) => r.id === tp2.id);
  const tp1Now = rows4.find((r) => r.id === tp1.id);
  const slNow = rows4.find((r) => r.id === sl.id);
  if (!tp2Now || !tp1Now || !slNow) throw new Error('TP2 不在新组');
  // The request carries the whole remaining set, as the editor sends it:
  // with breakeven on, the breakeven rules (needs a stop and a TP) are
  // checked against the named legs, the same contract as the perp set
  const r5 = await setProtection({
    exchange: EXCHANGE,
    accountId: account.id,
    symbol: P.symbol,
    legs: [seed(tp1Now, 'tp1'), seed(slNow, 'sl')],
    remove: [
      {
        ref: 'tp2',
        side: 'tp',
        origin: {
          type: 'existing',
          carrier: 'platform',
          conditionalId: tp2Now.id,
          seen: { revision: tp2Now.revision },
        },
      },
    ],
    breakeven: true,
    idempotencyKey: key(),
  });
  check('5 回执 ok', r5.ok && r5.receipt.ok, j(r5).slice(0, 300));
  const after5 = await db.query.conditionalOrders.findMany({
    where: inArray(conditionalOrders.id, [tp1.id, tp2.id, sl.id]),
  });
  check(
    '5 TP2 已撤，TP1 / SL 仍 active',
    after5.find((r) => r.id === tp2.id)?.status === 'canceled' &&
      after5.filter((r) => r.id !== tp2.id).every((r) => r.status === 'active'),
    j(after5.map((r) => [r.kind, r.status])),
  );
  // The stop still covers 50% with breakeven on, so the backstop must have
  // followed into this submission's group, still active (#1488)
  const rows5 =
    r5.ok && r5.receipt.groupId ? await rowsOf(r5.receipt.groupId) : [];
  check(
    '5 兜底随组、仍 active',
    rows5.some((r) => isBreakevenBackstop(r.spec) && r.status === 'active'),
    j(rows5.map((r) => [r.kind, r.status, isBreakevenBackstop(r.spec)])),
  );
} catch (e) {
  console.error(`  ⚠️ 中止: ${e instanceof Error ? e.message : e}`);
  failed++;
} finally {
  console.log('\n--- 6 收尾：只撤本轮写的腿、只平本轮开的仓 ---');
  for (const id of ours) {
    const r = await cancelConditionalOrder(userId, id).catch((e: Error) => ({
      ok: false as const,
      error: e.message,
    }));
    console.log(`  撤腿 ${id.slice(-6)}: ${r.ok ? 'ok' : r.error}`);
  }
  if (opened) {
    const pos = (await client.getPositions('option')).filter(
      (p) => p.ref.symbol === P.symbol && p.side === 'long',
    );
    const q = pos.reduce((n, p) => n + Number(p.quantity), 0);
    if (q > 0) {
      const cl = await closeOptionPosition(userId, {
        exchange: EXCHANGE,
        accountId: account.id,
        symbol: P.symbol,
        positionSide: 'long',
        baseQty: String(q),
        execution: 'market',
      } as never);
      console.log(`  市价平仓: ${j(cl).slice(0, 200)}`);
      const done = cl.ok
        ? Number((cl.result as { filledQuantity?: string }).filledQuantity ?? 0)
        : 0;
      if (done < q - 1e-9) {
        const bk = await pub.getOrderBook(ref, 3);
        const bid = Number(bk.bids?.[0]?.[0] ?? 0);
        if (bid > 0) {
          const l2 = await closeOptionPosition(userId, {
            exchange: EXCHANGE,
            accountId: account.id,
            symbol: P.symbol,
            positionSide: 'long',
            baseQty: String(q - done),
            execution: 'limit',
            price: toTick(bid),
          } as never);
          console.log(`  兜底限价平仓@${toTick(bid)}: ${j(l2).slice(0, 200)}`);
        }
      }
      await sleep(1500);
    }
    await sync();
    const left = (await client.getPositions('option')).filter(
      (p) => p.ref.symbol === P.symbol && Number(p.quantity) !== 0,
    );
    check('6 本轮仓位已平', left.length === 0, j(left.map((p) => p.quantity)));
  }
  await client.close?.().catch(() => {});
  console.log(`\n=== 通过 ${pass} / 失败 ${failed} ===`);
  process.exit(failed ? 1 : 0);
}
