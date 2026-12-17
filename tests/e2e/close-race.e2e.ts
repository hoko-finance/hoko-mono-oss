/**
 * Live e2e for exchange-side "concurrent close": two requests close the same
 * contract at once, verifying there's no oversell.
 *
 *   bun tests/e2e/close-race.e2e.ts --user <userId> --symbol <contract>  # dry run (no orders)
 *   HOKO_E2E_LIVE=1 bun tests/e2e/close-race.e2e.ts --user … --symbol … --yes
 *
 * ── Why a separate script rather than tests/*.test.ts ────────────────────
 * It places **real orders** on the exchange. As a `.test.ts` it would be
 * picked up by `bun test` automatically, and anyone running the full test
 * suite at the repo root could fire real market orders — hence the
 * deliberate `.e2e.ts` suffix: `bun test` won't touch it; it can only be run
 * explicitly with `bun`.
 *
 * ── What it adds (what cross-implementation unit tests can't cover) ──────
 * `tests/lock-cross-impl.test.ts` pins the semantics of the lock itself
 * (real Redis, but the protected critical section is a sleep). Here the
 * critical section is the real `closeOptionPosition`: live position lookup
 * → cancel conflicting orders → price off the book → place IOC → terminal
 * lookup, the whole chain happening for real on the exchange. Only this can
 * verify the end state — **the exchange-side position wasn't closed through
 * into a reverse position**. If the lock fails, this chain still has two
 * defenses, the live position-lookup clamp and reduceOnly, so the script
 * distinguishes three outcomes: the lock blocked it / the lock didn't but
 * the clamp caught it / nothing caught it (oversell); the latter two mean
 * entirely different things.
 *
 * Not covered: the engine conditional-order trigger path (would require
 * constructing conditional-order rows and market trigger conditions); both
 * concurrent paths here start from api — they use the same lock and key as
 * engine; cross-implementation mutual exclusion is guaranteed by the unit
 * test above, and this only verifies the real critical section's end state.
 *
 * ── Prerequisites ────────────────────────────────────────────────────────
 * 1. The repo-root `.env` is readable, and `DATABASE_URL` / `REDIS_URL` /
 *    the credential master key (`CREDENTIALS_MASTER_KEY`, or
 *    `ALLOW_DEV_FALLBACKS=1` for the local derived key) are the same set
 *    used when that account's ciphertext was written — a mismatched master
 *    key can't decrypt the ciphertext, showing up as
 *    `credentials_undecryptable` (not an invalid key).
 * 2. Postgres and Redis are both up (`docker compose up -d`). If Redis is
 *    unreachable the script exits rather than **skipping**: the lock is
 *    fail-open, so a run without Redis is bound to "let both through",
 *    proving nothing about the lock and not counting as a test failure
 *    either — it's just a wasted run.
 * 3. The user given by `--user` has a bound account on that exchange with
 *    **status=active and simulated=true**. Live accounts are always
 *    refused, and there is **no** override switch.
 * 4. That account has a real position on `--symbol` in the `--side`
 *    direction (buy one contract manually on demo trading first, or open a
 *    minimum position from the simple/pro order panel).
 * 5. The network can reach the exchange domains directly (when blocked by a
 *    proxy it shows up as a position-lookup timeout → 502).
 *
 * ── Safety guards ────────────────────────────────────────────────────────
 * · Two switches, `HOKO_E2E_LIVE=1` + `--yes`; missing either means a dry
 *   run only: resolve the account, print the live position and the orders
 *   that would be placed, then exit without touching exchange write
 *   endpoints.
 * · Account `simulated=false` aborts immediately, with no override flag.
 * · `--user` / `--symbol` are required with no defaults — there's no "just
 *   run it" that hits someone else's position.
 * · Position size above `--max-qty` (default 1) aborts: this script verifies
 *   the race with one minimum-size position and must not be used on a
 *   position of any weight.
 * · The account is resolved from the DB by `--user` directly, not via
 *   `resolveOptionAccount` — with `ALLOW_DEV_FALLBACKS=1` the latter
 *   **auto-creates an account row** from .env credentials, a path that
 *   bypasses the simulated check above.
 * · No idempotencyKey: an idempotency key would make the second path reuse
 *   the first path's ack directly, and the race would no longer be tested.
 *
 * Exit codes: 0 = pass (or dry run finished); 1 = assertion failed;
 * 2 = prerequisites not met.
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import type { Position } from '@hoko/schemas';
import { and, eq } from 'drizzle-orm';
import { decryptCredentials } from '../../apps/api/src/lib/crypto';
import { db } from '../../apps/api/src/lib/db';
import { closeLockKey } from '../../apps/api/src/lib/lock';
import {
  closeOptionPosition,
  OPTION_TRADE_EXCHANGES,
  type OptionTradeExchange,
  optionAdapterConfig,
} from '../../apps/api/src/lib/option-order';
import { redis } from '../../apps/api/src/lib/redis';

const { exchangeAccounts } = schema;

// ── Arguments ─────────────────────────────────────────────────────────────

function parseArgs(argv: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok?.startsWith('--')) continue;
    const key = tok.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      out.set(key, 'true'); // boolean switch
    } else {
      out.set(key, next);
      i += 1;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

/**
 * Prerequisites not met: exit 2, distinct from "assertion failed" (exit 1),
 * so CI can handle them separately
 */
function abort(msg: string): never {
  console.error(`\n✖ ${msg}\n`);
  process.exit(2);
}

const USAGE = `用法：
  bun tests/e2e/close-race.e2e.ts --user <userId> --symbol <合约> [选项]      # 演练
  HOKO_E2E_LIVE=1 bun tests/e2e/close-race.e2e.ts … --yes                    # 实跑

必填：
  --user <id>        users.id（不是 Privy did）
  --symbol <sym>     合约标识，如 BTC-25SEP26-68000-C

可选：
  --exchange <id>    okx | deribit（默认 okx）
  --side <dir>       long | short（默认 long，指**持仓**方向）
  --n <数>           并发平仓请求数（默认 2，上限 5）
  --max-qty <数>     允许操作的持仓量上限，超过即中止（默认 1）
  --settle-ms <ms>   下单后等交易所落账再复查的时长（默认 3000）
  --yes              真的下单（还需 HOKO_E2E_LIVE=1）`;

if (args.has('help') || args.has('h')) {
  console.log(USAGE);
  process.exit(0);
}

const userId = args.get('user');
const symbol = args.get('symbol');
if (!userId || !symbol || userId === 'true' || symbol === 'true') {
  abort(`--user 与 --symbol 必填（无默认值）。\n\n${USAGE}`);
}

const exchangeArg = args.get('exchange') ?? 'okx';
if (!(OPTION_TRADE_EXCHANGES as readonly string[]).includes(exchangeArg)) {
  abort(
    `--exchange 只支持 ${OPTION_TRADE_EXCHANGES.join(' / ')}，收到 ${exchangeArg}`,
  );
}
const exchange = exchangeArg as OptionTradeExchange;

const side = args.get('side') ?? 'long';
if (side !== 'long' && side !== 'short') {
  abort(`--side 只能是 long / short，收到 ${side}`);
}

const concurrency = Number(args.get('n') ?? 2);
if (!Number.isInteger(concurrency) || concurrency < 2 || concurrency > 5) {
  abort('--n 需为 2..5 的整数（少于 2 就不是并发，多于 5 只是刷单）');
}

const maxQty = Number(args.get('max-qty') ?? 1);
if (!(maxQty > 0)) abort('--max-qty 需为正数');

const settleMs = Number(args.get('settle-ms') ?? 3_000);
if (!(settleMs >= 0)) abort('--settle-ms 需为非负数');

const armed = process.env.HOKO_E2E_LIVE === '1' && args.get('yes') === 'true';

// ── Pre-checks ────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Redis must be present. The lock is fail-open, so a run without Redis proves
 * nothing → treated as prerequisites not met
 */
try {
  await Promise.race([
    redis.ping(),
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3_000)),
  ]);
} catch (e) {
  abort(
    `Redis 不可达（${e instanceof Error ? e.message : e}）。平仓锁是 fail-open 的，` +
      'Redis 不在时两路请求都会被放行——这一跑既证明不了锁有效也不算失败。' +
      '先 docker compose up -d redis。',
  );
}

const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.userId, userId),
    eq(exchangeAccounts.exchange, exchange),
    eq(exchangeAccounts.status, 'active'),
  ),
});
if (!account) {
  abort(`用户 ${userId} 在 ${exchange} 没有 active 的绑定账户`);
}
if (!account.simulated) {
  abort(
    `账户 ${account.id} 是**实盘**（simulated=false）。本脚本只在模拟盘运行，没有覆盖开关。` +
      '需要验证请另绑一个模拟盘账户。',
  );
}
if (account.lastCheck && !account.lastCheck.permissions.trade) {
  abort(`账户 ${account.id} 的 Key 没有交易权限`);
}

let credentials: ExchangeCredentials;
try {
  credentials = decryptCredentials<ExchangeCredentials>(account);
} catch (e) {
  abort(
    `账户 ${account.id} 的凭证密文解不开（${e instanceof Error ? e.message : e}）：` +
      '多半是主密钥与写入时不一致，不是 Key 失效。见文件头前置条件 1。',
  );
}

const client = getAdapter(exchange).createPrivateClient(
  credentials,
  optionAdapterConfig(exchange),
);

interface Snapshot {
  long: number;
  short: number;
  raw: Position[];
}

async function snapshot(): Promise<Snapshot> {
  const all = await client.getPositions('option');
  const mine = all.filter((p) => p.ref.symbol === symbol);
  const qtyOf = (dir: 'long' | 'short') =>
    mine
      .filter((p) => p.side === dir)
      .reduce((acc, p) => acc + Number(p.quantity), 0);
  return { long: qtyOf('long'), short: qtyOf('short'), raw: mine };
}

let before: Snapshot;
try {
  before = await snapshot();
} catch (e) {
  abort(`查仓失败：${e instanceof Error ? e.message : e}`);
}

const targetQty = before[side];
const oppositeSide = side === 'long' ? 'short' : 'long';
if (!(targetQty > 0)) {
  abort(
    `账户 ${account.id} 在 ${symbol} 上没有 ${side} 方向的持仓` +
      `（当前 long=${before.long} short=${before.short}）。先手动开一张最小仓。`,
  );
}
if (targetQty > maxQty) {
  abort(
    `持仓量 ${targetQty} 超过 --max-qty ${maxQty}。这脚本是拿最小仓验证竞态的，` +
      '要在更大仓位上跑请显式调高 --max-qty，并且清楚它会被市价全平。',
  );
}

// ── Dry-run output ────────────────────────────────────────────────────────

console.log('');
console.log('并发平仓 e2e · 执行计划');
console.log(
  `  账户        ${account.id}（${exchange}，模拟盘，${account.apiKeyMasked}）`,
);
console.log(`  合约        ${symbol}`);
console.log(`  当前持仓    long=${before.long} short=${before.short}`);
console.log(
  `  将要执行    ${concurrency} 路并发「市价全平 ${side} ${targetQty}」`,
);
console.log(`  锁键        ${closeLockKey(account.id, symbol)}`);
console.log('');

if (!armed) {
  console.log(
    '演练结束，未调用交易所写接口。确认无误后加 HOKO_E2E_LIVE=1 与 --yes 实跑。',
  );
  process.exit(0);
}

// ── Live run ──────────────────────────────────────────────────────────────

console.log(`发起 ${concurrency} 路并发平仓…`);
const started = performance.now();
const results = await Promise.all(
  Array.from({ length: concurrency }, () =>
    // No idempotencyKey: an idempotency key would make later requests reuse
    // the previous path's ack, flattening the race away
    closeOptionPosition(userId, {
      exchange,
      symbol,
      positionSide: side,
      baseQty: String(targetQty),
      execution: 'market',
    }),
  ),
);
console.log(`全部返回，耗时 ${Math.round(performance.now() - started)}ms`);
console.log('');

results.forEach((r, i) => {
  if (r.ok) {
    const { exchangeOrderId, status, quantity, filledQuantity } = r.result;
    console.log(
      `  [${i}] ok   order=${exchangeOrderId} status=${status} ` +
        `委托=${quantity} 成交=${filledQuantity ?? '(回查失败)'}`,
    );
  } else {
    console.log(`  [${i}] fail ${r.status} ${r.error}`);
  }
});

console.log('');
console.log(`等待 ${settleMs}ms 让交易所落账后复查持仓…`);
await sleep(settleMs);

let after: Snapshot;
try {
  after = await snapshot();
} catch (e) {
  abort(`复查持仓失败，无法判定终态：${e instanceof Error ? e.message : e}`);
}
console.log(`  平仓后持仓  long=${after.long} short=${after.short}`);
console.log('');

// ── Verdict ───────────────────────────────────────────────────────────────

const checks: { pass: boolean; label: string; note?: string }[] = [];

const okCount = results.filter((r) => r.ok).length;
checks.push({
  pass: okCount === 1,
  label: `恰有 1 路下单成功（实际 ${okCount} 路）`,
  note:
    okCount > 1
      ? '多路同时下出了平仓单——锁没起作用，钳制也没拦住，这是最严重的形态'
      : okCount === 0
        ? '一路都没成功：可能是网络/权限问题而非竞态问题，看上面的失败码'
        : undefined,
});

const losers = results.filter((r) => !r.ok);
const blockedByLock = losers.filter(
  (r) => !r.ok && r.error === 'close_in_progress',
).length;
checks.push({
  pass: losers.length > 0 && blockedByLock === losers.length,
  label: `落败的 ${losers.length} 路都被锁挡在门外（close_in_progress ${blockedByLock} 路）`,
  note:
    losers.length > 0 && blockedByLock < losers.length
      ? '有请求带着别的错误码返回：说明它**进了**临界区（锁没拦住），' +
        '只是被实时查仓钳制/交易所 reduceOnly 兜住了。仓位是安全的，但锁本身要查。'
      : undefined,
});

// The typical shape of an oversell: the close order closes through the
// position and opens a new one in the opposite direction
const oppositeGrew = after[oppositeSide] > before[oppositeSide] + 1e-9;
checks.push({
  pass: !oppositeGrew,
  label: `没有平穿成反向仓（${oppositeSide}：${before[oppositeSide]} → ${after[oppositeSide]}）`,
  note: oppositeGrew
    ? '⚠️ 出现了反向持仓 = 真的超卖了。立刻手动平掉，并停用相关下单入口。'
    : undefined,
});

const sameNotGrown = after[side] <= before[side] + 1e-9;
checks.push({
  pass: sameNotGrown,
  label: `原方向持仓没有增加（${side}：${before[side]} → ${after[side]}）`,
});

console.log('判定');
for (const c of checks) {
  console.log(`  ${c.pass ? '✅' : '❌'} ${c.label}`);
  if (c.note) console.log(`       ${c.note}`);
}
console.log('');

const failed = checks.filter((c) => !c.pass).length;
if (after[side] > 1e-9) {
  console.log(
    `提示：${side} 方向仍有 ${after[side]} 未平（IOC 只吃当下盘口，部分成交是正常结果，不计入判定）。`,
  );
}
console.log(failed === 0 ? '结论：PASS' : `结论：FAIL（${failed} 项未通过）`);

await redis.quit().catch(() => {});
process.exit(failed === 0 ? 0 : 1);
