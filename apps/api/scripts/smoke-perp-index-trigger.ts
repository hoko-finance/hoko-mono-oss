/**
 * Smoke test: the **index price trigger source** of perp platform-monitored
 * legs (index), run on real demo trading.
 *
 * ## What part it verifies
 * This path's costliest failure mode is **the panel showing "监控中"
 * (Monitoring) while there's zero actual protection** — the leg is
 * persisted, its status is active, the list prints a trigger price, yet
 * engine reads no price every round, skips evaluation, and sends no close
 * order even when the price crosses. It's green under any static check (the
 * index source was exactly like this before: OKX's `watchTickers` didn't
 * subscribe to `index-tickers`, so `Ticker.indexPrice` was always empty).
 * The phases that verified **a close order really goes out** are gone with
 * the per-lot attach (#1489, see below); what remains checks the price feed
 * and basis.
 *
 * One by one:
 * - Phase 1 (no side effects)
 *   ① Both the REST and WS paths really get the index price, carrying **the
 *      index's own timestamp** (indexTs);
 *   ② Index price ≠ mark price ≠ last price — three different numbers,
 *      proving none is folded from another path;
 *   ③ All three schema gates admit index (lowering / amend input / platform
 *      leg create endpoint);
 *   ④ monitor's price basis: an index source reads indexPrice; a missing
 *      index price **doesn't fall back** to mark/last; a stale indexTs isn't
 *      taken; the worst-case heartbeat (60s, OKX "pushes once a minute when
 *      unchanged") is still usable.
 * - Phases 2–4 (`--fill`: real trigger, index × breakeven, index × trailing
 *   TP) placed their legs through the per-lot attach and were removed with it
 *   in #1489; the price-basis checks above are what remains.
 *
 * ## Why drive the monitor ourselves rather than monitor.start()
 * `poll()` scans the **whole DB**, evaluating every user's in-flight
 * protection legs against market data and really closing on reaching price.
 * So phase 1's price-basis checks build their own Tracked and swap PriceBus
 * for a stub with injectable prices.
 *
 * Usage (`--account` required, memory `smoke-account-must-be-named`):
 *   bun --env-file=../../.env run scripts/smoke-perp-index-trigger.ts \
 *     okx --account=<uuid>
 *   bun --env-file=../../.env run scripts/smoke-perp-index-trigger.ts \
 *     bitget --account=<uuid> --symbol=ETH-USDT-PERP
 */
import { schema } from '@hoko/db';
import {
  conditionalAmendRequest,
  type PerpTpslRule,
  type Ticker,
} from '@hoko/schemas';
import { and, eq } from 'drizzle-orm';
// The single-leg notation / view these checks are written in: test and
// script kit, not runtime (#1619)
import { lowerPerpRules } from '../../../packages/schemas/src/planners/legs-testkit';
import { ConditionalExecutor } from '../../engine/src/conditional-orders/executor';
import { ConditionalOrderMonitor } from '../../engine/src/conditional-orders/monitor';
import type { AccountRow } from '../../engine/src/lib/clients';
import { PriceBus } from '../../engine/src/market-data/price-bus';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';

const { conditionalOrders, exchangeAccounts } = schema;

const EXCHANGE = (process.argv.slice(2).find((a) => !a.startsWith('--')) ??
  'okx') as 'okx' | 'bitget';
const SYMBOL =
  process.argv
    .find((a) => a.startsWith('--symbol='))
    ?.slice('--symbol='.length) ?? 'BTC-USDT-PERP';
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
/**
 * Hard exit (memory `smoke-account-must-be-named`): the price-basis checks
 * read this account's environment
 */
if (!ACCOUNT_ID) {
  console.error(
    '必须用 --account=<exchange_accounts.id> 指认账户行（不指认会落到随便哪条模拟盘账户上）',
  );
  process.exit(1);
}

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    pass++;
    console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.status, 'active'),
    eq(exchangeAccounts.simulated, true),
    eq(exchangeAccounts.id, ACCOUNT_ID),
  ),
});
if (!account) {
  console.error(`没有绑定的 ${EXCHANGE} 模拟盘账户（id=${ACCOUNT_ID}）`);
  process.exit(1);
}
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(1);
}
console.log(`=== ${EXCHANGE} 模拟盘 ${SYMBOL} account=${account.id} ===\n`);

const publicClient = getPublicClient(EXCHANGE, { simulated: true });
const ref = { exchange: EXCHANGE, marketType: 'perp' as const, symbol: SYMBOL };

// =====================================================================
// Phase 1: price feeds and price basis (no side effects)
// =====================================================================
console.log('--- 阶段 1：指数价喂价与取价口径 ---');

const rest = await publicClient.getTicker(ref);
const mark = Number(rest.markPrice ?? rest.last);
const idx = Number(rest.indexPrice);
if (!(mark > 0)) {
  console.error('取不到标记价');
  process.exit(1);
}
check('① REST getTicker 带指数价', idx > 0, `index=${rest.indexPrice}`);
check(
  '① REST 的指数价带着自己的时刻（indexTs）',
  Number(rest.indexTs) > 0,
  `indexTs=${rest.indexTs}`,
);
/**
 * The three prices all differing is the criterion for "not folded". They're
 * of the same magnitude (all near the underlying's price), so we can only
 * judge by "not exactly equal" — should the implementation fold index back
 * into mark, this shows immediately. In very quiet periods two prices
 * occasionally happen to be equal, so mark/last are each compared with index
 * once, and it fails only if both are equal.
 */
check(
  '① 指数价与标记价/最新价不是同一个数（没被折叠）',
  idx > 0 && (idx !== mark || idx !== Number(rest.last)),
  `index=${idx} mark=${mark} last=${rest.last}`,
);

// WS: really subscribe once and see whether the index price enters that stream
// (OKX used to be always empty for lack of exactly this subscription)
const WS_WAIT_MS = 20_000;
/**
 * The timeout must be a **timer**, not a `Date.now() > deadline` in the loop
 * body: that line only runs when a frame arrives, and what we're trying to
 * falsify is precisely "not a single frame comes" — when the channel can't be
 * subscribed, `for await` hangs forever and the script sits on this line,
 * looking stuck rather than failed. (Subscribing index-tickers with the wrong
 * instId has exactly this shape, which is what this run verifies.)
 */
const wsTicker = await (async (): Promise<Ticker | undefined> => {
  const sub = publicClient.watchTickers([ref]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), WS_WAIT_MS);
  });
  const firstIndexFrame = (async (): Promise<Ticker | undefined> => {
    for await (const t of sub) {
      if (Number(t.indexPrice) > 0) return t;
    }
    return undefined;
  })();
  try {
    return await Promise.race([firstIndexFrame, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    // Unsubscribe before closing the iterator: otherwise, after the timeout
    // path is taken, for await still hangs on this subscription and the
    // process won't exit before the script ends
    sub.unsubscribe();
    void firstIndexFrame.catch(() => undefined);
  }
})();
check(
  `① WS watchTickers ${WS_WAIT_MS / 1000}s 内推出带指数价的帧`,
  Number(wsTicker?.indexPrice) > 0,
  wsTicker ? `index=${wsTicker.indexPrice}` : '没等到',
);
check(
  '① WS 的指数价也带 indexTs（新鲜度门槛的唯一依据）',
  Number(wsTicker?.indexTs) > 0,
  `indexTs=${wsTicker?.indexTs} ts=${wsTicker?.ts}`,
);

// ---- ③ Three gates: lowering / amend input ----
const indexRules: PerpTpslRule[] = [
  {
    kind: 'fixed',
    side: 'tp',
    basis: 'change',
    value: '8',
    ratio: '40',
    exec: 'market',
  },
  {
    kind: 'fixed',
    side: 'tp',
    basis: 'change',
    value: '12',
    ratio: '60',
    exec: 'market',
  },
  {
    kind: 'fixed',
    side: 'sl',
    basis: 'change',
    value: '8',
    ratio: '100',
    exec: 'market',
  },
];
const lowered = lowerPerpRules({
  rules: indexRules,
  triggerPriceType: 'index',
});
check(
  '③ 分批 + index 降格放行，且源原样带出（此前 index_requires_native）',
  lowered.ok && lowered.triggerSource === 'index',
  JSON.stringify(lowered).slice(0, 120),
);
/**
 * Removing `index_requires_native` **newly allowed exactly three
 * combinations** (that gate blocked index × must-go-platform, and
 * "must go platform" = staged / trailing / breakeven). All three must lower,
 * and engine's handling of them must not drop index — the same-axis criterion
 * (`isFillAxisSource`) once hardcoded premium/last/mark, and dropping index
 * meant fill re-anchoring changed only the anchor and not the trigger price,
 * and the breakeven ratchet was skipped entirely, both silently.
 */
const newlyReachable: [string, PerpTpslRule[]][] = [
  [
    '移动',
    [
      {
        kind: 'trailing',
        side: 'tp',
        actBasis: 'change',
        act: '5',
        cbMode: 'ratio',
        cb: '1',
        ratio: '100',
      },
    ],
  ],
  [
    '保本',
    [
      {
        kind: 'fixed',
        side: 'tp',
        basis: 'change',
        value: '5',
        ratio: '50',
        exec: 'market',
      },
      {
        kind: 'fixed',
        side: 'tp',
        basis: 'change',
        value: '9',
        ratio: '50',
        exec: 'market',
      },
      {
        kind: 'fixed',
        side: 'sl',
        basis: 'change',
        value: '8',
        ratio: '100',
        exec: 'market',
      },
      { kind: 'breakeven', side: 'sl' },
    ],
  ],
];
for (const [name, rules] of newlyReachable) {
  const r = lowerPerpRules({ rules, triggerPriceType: 'index' });
  check(
    `③ index × ${name} 降格放行（撤掉 index_requires_native 后新放出来的组合）`,
    r.ok && r.triggerSource === 'index',
    JSON.stringify(r).slice(0, 100),
  );
}
check(
  '③ 改单入参收 index（平台腿的第三个源）',
  conditionalAmendRequest.safeParse({
    expectedRevision: 1,
    triggerSource: 'index',
  }).success,
);
check(
  '③ 盘口源仍然收不下（engine 求值不了 = 死腿）',
  !conditionalAmendRequest.safeParse({
    expectedRevision: 1,
    triggerSource: 'bid',
  }).success,
);

// ---- ④ monitor's price basis (pure checks, nothing persisted) ----
const bus = new PriceBus();
let stub: Ticker | undefined;
const busStub = bus as unknown as {
  lastTicker: (...a: unknown[]) => unknown;
  subscribeTicker: (...a: unknown[]) => () => void;
};
/**
 * The stub must **implement the freshness threshold itself**: the real
 * PriceBus's `lastTicker(env, ref, maxAgeMs)` judges by the feed's receive
 * time, which the stub doesn't have, so it can only use the frame's ts
 * instead. Without implementing it, ④'s stale case is always green — exactly
 * what this script means to falsify.
 */
busStub.lastTicker = (
  _env: unknown,
  _ref: unknown,
  maxAgeMs = 30_000 as number,
) => (stub && Date.now() - stub.ts <= (maxAgeMs as number) ? stub : undefined);
busStub.subscribeTicker = () => () => {};

const executor = new ConditionalExecutor();
const monitor = new ConditionalOrderMonitor(bus, executor);
type Tracked = {
  row: typeof conditionalOrders.$inferSelect;
  state: Record<string, unknown>;
  unsubs: (() => void)[];
  executing: boolean;
  lastStatePersist: number;
  cycleAttempts: number;
  rearms: number;
  rearmUntil: number;
  entryWaits: number;
};
const m = monitor as unknown as {
  tracked: Map<string, Tracked>;
  inflight: Set<Promise<void>>;
  evaluate(t: Tracked, a: AccountRow): void;
  currentPrice(t: Tracked, a: AccountRow): number | undefined;
  applyBreakeven(groupId: string, tpRowId: string): Promise<void>;
};

/** Fabricate an in-memory leg just for "price basis"; not persisted */
const probeTracked = (source: string): Tracked =>
  ({
    row: {
      exchange: EXCHANGE,
      marketType: 'perp',
      symbol: SYMBOL,
      spec: {
        kind: 'sl',
        trigger: { source, direction: 'fallsTo', price: '1' },
        execution: { type: 'market' },
      },
    },
    state: {},
    unsubs: [],
    executing: false,
    lastStatePersist: 0,
    cycleAttempts: 0,
    rearms: 0,
    rearmUntil: 0,
    entryWaits: 0,
  }) as unknown as Tracked;

const frame = (over: Partial<Ticker> = {}): Ticker =>
  ({
    ref,
    last: '100',
    bid: '100',
    ask: '100',
    markPrice: '101',
    indexPrice: '102',
    indexTs: Date.now(),
    volume24h: '0',
    change24hPct: '0',
    ts: Date.now(),
    ...over,
  }) as Ticker;

const priceOf = (source: string, t: Ticker | undefined): number | undefined => {
  stub = t;
  return m.currentPrice(probeTracked(source), account as AccountRow);
};

check(
  '④ index 源取 indexPrice（不是 mark、不是 last）',
  priceOf('index', frame()) === 102,
  String(priceOf('index', frame())),
);
check(
  '④ mark / last 两源不受影响',
  priceOf('mark', frame()) === 101 && priceOf('last', frame()) === 100,
);
check(
  '④ 没有指数价时**不回落**到 mark/last（顶替会把触发方向判反）',
  priceOf('index', frame({ indexPrice: undefined })) === undefined,
);
/**
 * OKX's index-tickers "push once a minute when unchanged": a 60s frame is a
 * **perfectly normal** heartbeat; keeping the default 30s threshold would
 * judge it stale and the leg would never trigger — merely moving the failure
 * point from "can't read a price" to "price too old".
 */
const oldFrame = (ageMs: number) =>
  frame({ ts: Date.now() - ageMs, indexTs: Date.now() - ageMs });
check(
  '④ 心跳最坏值（60s）仍可用（30s 默认门槛会把正常心跳判成超龄）',
  priceOf('index', oldFrame(60_000)) === 102,
);
check(
  '④ 真超龄（120s > 90s 门槛）不取（陈旧指数价不许触发）',
  priceOf('index', oldFrame(120_000)) === undefined,
);
/**
 * The merged-frame trap: tickers/mark-price keep pushing, so the whole
 * Ticker's `ts` stays fresh, while the indexPrice inside may already be
 * expired. So the criterion must be indexTs, not ts.
 */
check(
  '④ 帧新但 indexTs 旧 → 不取（合并帧的 ts 不为指数价作证）',
  priceOf('index', frame({ indexTs: Date.now() - 120_000 })) === undefined,
);

// Removed in #1489: phases 2–4 (a staged index-sourced set firing a real
// close, index × breakeven ratchet, index × trailing TP) placed their legs
// through the per-lot attach (POST /perps/positions/tpsl), which is gone.
// Bringing them back means placing the legs through the protection set
// (`setPerpPositionProtection`, per-leg `src: 'index'`); note that fixed legs
// without breakeven land there on native plan orders, not on the platform
// legs these phases drove the monitor over.

console.log(`\n=== ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed > 0 ? 1 : 0);
