/**
 * Probe: Issue #582 — after option Pro `pre_write_timeout` (409, text
 * "可直接重试" (safe to retry directly)), retries with **the same idempotency
 * key** always return the same 409; only a new key gets the order out.
 *
 * The frontend (`pages/options-pro.tsx`) only renews the key when the
 * confirm dialog opens, and after an error "确认下单" (Confirm order) reuses
 * the original key — this measures that premise on the server: does a
 * same-key retry really stay stuck forever.
 *
 * Runs on **real OKX demo trading** via the product path
 * `placeProOptionOrder`. A "pre-write read timeout" can't be produced on a
 * real exchange, so fetch is wrapped in-process: **only the few signed GETs
 * the adapter's private client sends before placing** (instrument table /
 * account config) are delayed past the deadline; all other requests pass
 * through unchanged:
 *   1 key K, pre-read delayed → expect 409 pre_write_timeout (order certainly
 *     not sent);
 *   2 key K, pre-read restored → this is how the frontend retries today: is
 *     it still 409;
 *   3 new key K', pre-read normal → should really be placed (a limit buy far
 *     below best ask, resting unfilled), then canceled right away.
 *
 * Usage: cd apps/api && bun --env-file=../../.env run scripts/probe-582-pro-order-retry-key.ts \
 *         --account=<OKX demo account row uuid>
 */
import { schema } from '@hoko/db';
import type { ExchangeCredentials } from '@hoko/exchange-adapters';
import { getAdapter } from '@hoko/exchange-adapters';
import { and, eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import {
  optionAdapterConfig,
  placeProOptionOrder,
} from '../src/lib/option-order';

const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
const account = ACCOUNT_ID
  ? await db.query.exchangeAccounts.findFirst({
      where: and(
        eq(schema.exchangeAccounts.id, ACCOUNT_ID),
        eq(schema.exchangeAccounts.exchange, 'okx'),
        eq(schema.exchangeAccounts.status, 'active'),
        eq(schema.exchangeAccounts.simulated, true),
      ),
    })
  : undefined;
if (!account) {
  console.error('必须 --account= 指认一条 active 的 OKX 模拟盘账户行');
  process.exit(1);
}
const userId = account.userId;

let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (!ok) failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}

// —— Delay only the "signed pre-write reads" ——
let slowPreWrite = false;
const SLOW_PATHS = ['/api/v5/public/instruments', '/api/v5/account/config'];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const headers = new Headers(init?.headers);
  const signed = headers.has('OK-ACCESS-KEY');
  const method = (init?.method ?? 'GET').toUpperCase();
  if (
    slowPreWrite &&
    signed &&
    method === 'GET' &&
    SLOW_PATHS.some((p) => url.includes(p))
  ) {
    const signal = init?.signal ?? undefined;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, 9_000);
      signal?.addEventListener('abort', () => {
        clearTimeout(t);
        reject(signal.reason ?? new DOMException('aborted', 'AbortError'));
      });
    });
  }
  return realFetch(input, init);
}) as typeof fetch;

// —— Pick a BTC inverse call expiring 7+ days out with strike closest to last
// ——
const pub = getPublicClient('okx', { simulated: true });
const spot = Number(
  (
    await pub.getTicker({
      exchange: 'okx',
      marketType: 'perp',
      symbol: 'BTC-USDT-PERP',
    })
  ).last,
);
const inst = (await pub.getInstruments('option'))
  .filter(
    (i) =>
      i.option?.underlying === 'BTC' &&
      i.option?.settle === 'coin' &&
      i.option?.type === 'call' &&
      (i.option?.expiryTs ?? 0) > Date.now() + 7 * 86_400_000,
  )
  .map((i) => ({ i, d: Math.abs(Number(i.option?.strike) - spot) }))
  .sort((a, b) => a.d - b.d)[0]?.i;
if (!inst?.option) {
  console.error('模拟盘上找不到合适的 BTC 期权');
  process.exit(1);
}
const book = await pub.getTicker(inst.ref);
const bid = Number(book.bid ?? 0);
console.log(
  `=== #582 okx 模拟盘 account=${account.id} ${inst.ref.symbol} bid=${bid} ask=${book.ask} ===\n`,
);
if (!(bid > 0)) {
  console.error('买一为空，挑不到挂着不成交的价');
  process.exit(1);
}

const req = {
  exchange: 'okx' as const,
  underlying: 'BTC' as const,
  settle: 'coin' as const,
  expiryTs: inst.option.expiryTs,
  symbol: inst.ref.symbol,
  quantity: '1',
  orderType: 'limit' as const,
  priceOption: 'custom' as const,
  customPrice: String(bid),
};
const K = crypto.randomUUID();
const summary = (r: unknown) => JSON.stringify(r).slice(0, 200);
let placedExchangeId: string | undefined;

try {
  console.log('--- 1 键 K，写前预读拖到截止点之后 ---');
  slowPreWrite = true;
  const r1 = await placeProOptionOrder(userId, req as never, {
    idempotencyKey: K,
  });
  slowPreWrite = false;
  console.log(`  ${summary(r1)}`);
  check(
    '首发：409 pre_write_timeout（确定没发出去）',
    !r1.ok && r1.status === 409 && r1.error === 'pre_write_timeout',
  );

  console.log('\n--- 2 键 K 不变，预读已恢复（前端同弹窗重试就是这样）---');
  const r2 = await placeProOptionOrder(userId, req as never, {
    idempotencyKey: K,
  });
  console.log(`  ${summary(r2)}`);
  check(
    '同键重试能下出去',
    r2.ok,
    r2.ok ? 'ok' : `仍回 ${r2.status} ${r2.error}——同键永远重放首发那个 409`,
  );
  if (r2.ok && !('scheduled' in r2)) {
    placedExchangeId = (r2.result as { exchangeOrderId?: string })
      .exchangeOrderId;
  }

  if (!r2.ok) {
    console.log('\n--- 3 换新键 K′ ---');
    const r3 = await placeProOptionOrder(userId, req as never, {
      idempotencyKey: crypto.randomUUID(),
    });
    console.log(`  ${summary(r3)}`);
    check('换键之后下得出去（前端换键即可解）', r3.ok);
    if (r3.ok && !('scheduled' in r3)) {
      placedExchangeId = (r3.result as { exchangeOrderId?: string })
        .exchangeOrderId;
    }
  }
} finally {
  slowPreWrite = false;
  if (placedExchangeId) {
    const c = getAdapter('okx').createPrivateClient(
      decryptCredentials<ExchangeCredentials>(account),
      optionAdapterConfig('okx'),
    );
    await c
      .cancelOrder(inst.ref, { orderId: placedExchangeId })
      .then(() => console.log(`\n  收尾撤单 ${placedExchangeId} ok`))
      .catch((e) => console.log(`\n  收尾撤单 ${placedExchangeId}: ${e}`));
    await c.close().catch(() => {});
  }
}
console.log(`\n${failed ? `❌ ${failed} 项不成立` : '✅ 全部成立'}`);
process.exit(failed ? 1 : 0);
