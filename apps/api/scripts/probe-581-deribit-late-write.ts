/**
 * Probe: Issue #581 — the pre-read before a Deribit write POST has no deadline,
 * so when the pre-read hangs **the write request goes out after the caller has
 * given up**.
 *
 * Doesn't connect to the exchange (real Deribit can't be made to hang): the
 * real Deribit adapter points at a minimal HTTP peer over raw local TCP (don't
 * use Bun.serve: its default 10s idleTimeout cuts connections on the client's
 * behalf; the first version of #546's probe was fooled by it). The caller wraps
 * a race the way api does — place 10s (PLACE_TIMEOUT), cancel / amend 8s
 * (READ_TIMEOUT_MS) — and race expiry means "the caller gave up, the lock is
 * released".
 *
 * Each of the three write paths gets one hung pre-read (slow reply 12s, well
 * past the race):
 *   A place: `public/get_instrument` (cold instrument-metadata cache);
 *   B cancel: `public/auth` (cold token; every write exchanges a token first);
 *   C amend (by clientOrderId, must look up the order id first):
 *     `private/get_order_state_by_label`.
 *
 * Criterion: the write request (private/buy|sell|edit|cancel*) **must not
 * reach the peer after the caller has given up**. Before the fix: all three hit
 * race expiry, and once the pre-read returned the write was sent anyway (a late
 * write); after the fix: the pre-read is cut at the deadline (6s), throws
 * PreWriteTimeoutError, and the write is never sent.
 *
 * `--live --account=<Deribit Test account row>`: go to real Deribit Test
 * instead, to regress that the normal path isn't harmed by the deadline — place
 * a limit buy far from the book → amend price by order id → amend price by
 * clientOrderId (must look up the order id first) → cancel by clientOrderId,
 * reading back to verify at each step. Only places buys far below best ask,
 * which can't fill; cleanup cancels by this run's clientOrderId.
 *
 * Usage: cd apps/api && bun --env-file=../../.env run scripts/probe-581-deribit-late-write.ts [--slow=12000]
 *        cd apps/api && bun --env-file=../../.env run scripts/probe-581-deribit-late-write.ts --live --account=<uuid>
 */
import { schema } from '@hoko/db';
import type { ExchangeCredentials } from '@hoko/exchange-adapters';
import { getAdapter } from '@hoko/exchange-adapters';
import { and, eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { optionAdapterConfig } from '../src/lib/option-order';

const SLOW_MS = Number(
  process.argv.find((a) => a.startsWith('--slow='))?.slice(7) ?? 12_000,
);
const SYMBOL = 'BTC-26DEC26-100000-C';
const INSTRUMENT = 'BTC-26DEC26-100000-C';

let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (!ok) failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}

type Arrival = { method: string; at: number };

/**
 * Minimal HTTP/1.1 peer: slow-reply duration chosen by path; records the
 * arrival time of every request
 */
function httpPeer(slowOn: string) {
  const log: Arrival[] = [];
  const socks: { end(): void }[] = [];
  const bufs = new WeakMap<object, string>();
  const server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(sock) {
        socks.push(sock);
        bufs.set(sock, '');
      },
      data(sock, chunk) {
        let buf = (bufs.get(sock) ?? '') + chunk.toString();
        for (;;) {
          const headEnd = buf.indexOf('\r\n\r\n');
          if (headEnd < 0) break;
          const head = buf.slice(0, headEnd);
          const len = Number(/content-length:\s*(\d+)/i.exec(head)?.[1] ?? 0);
          if (buf.length < headEnd + 4 + len) break;
          buf = buf.slice(headEnd + 4 + len);
          const target = head.split('\r\n')[0]?.split(' ')[1] ?? '';
          const method = (target.split('?')[0] ?? '').replace('/api/v2/', '');
          log.push({ method, at: Date.now() });
          const text = JSON.stringify({
            jsonrpc: '2.0',
            result: resultOf(method),
          });
          setTimeout(
            () => {
              try {
                sock.write(
                  `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: keep-alive\r\n\r\n${text}`,
                );
              } catch {
                // Client already cut the connection (deadline reached): nothing for the
                // peer to do
              }
            },
            method === slowOn ? SLOW_MS : 0,
          );
        }
        bufs.set(sock, buf);
      },
      close() {},
      error() {},
    },
  });
  return {
    base: `http://127.0.0.1:${server.port}`,
    log,
    stop() {
      for (const s of socks) s.end();
      server.stop(true);
    },
  };
}

const orderRaw = {
  order_id: 'DRB-581',
  instrument_name: INSTRUMENT,
  order_state: 'open',
  direction: 'sell',
  order_type: 'limit',
  price: 0.5,
  amount: 0.1,
  filled_amount: 0,
  label: 'hk581',
  reduce_only: true,
  creation_timestamp: Date.now(),
  last_update_timestamp: Date.now(),
};

function resultOf(method: string): unknown {
  switch (method) {
    case 'public/auth':
      return {
        access_token: 't581',
        scope: 'trade:read_write',
        expires_in: 900,
      };
    case 'public/get_instrument':
      return {
        tick_size: 0.0005,
        min_trade_amount: 0.1,
        is_active: true,
        state: 'open',
      };
    case 'private/get_order_state_by_label':
      return [orderRaw];
    case 'private/buy':
    case 'private/sell':
      return { order: orderRaw, trades: [] };
    case 'private/edit':
      return { order: orderRaw, trades: [] };
    case 'private/cancel':
    case 'private/cancel_by_label':
      return 1;
    default:
      return {};
  }
}

const isWrite = (m: string) =>
  m.startsWith('private/') && !m.startsWith('private/get_');

async function scenario(
  name: string,
  slowOn: string,
  raceMs: number,
  run: (c: ReturnType<typeof clientFor>) => Promise<unknown>,
): Promise<void> {
  console.log(
    `\n--- ${name}（${slowOn} 慢答 ${SLOW_MS}ms，调用方 race ${raceMs}ms）---`,
  );
  const peer = httpPeer(slowOn);
  const c = clientFor(peer.base);
  const t0 = Date.now();
  let gaveUpAt: number | undefined;
  const settled = await Promise.race([
    run(c).then(
      () => 'returned',
      (e: unknown) =>
        `threw ${e instanceof Error ? `${e.name}: ${e.message}` : e}`,
    ),
    new Promise<string>((r) =>
      setTimeout(() => {
        gaveUpAt = Date.now();
        r('race 到期（调用方放弃，api 此刻回 ack_unknown 并放锁）');
      }, raceMs),
    ),
  ]);
  console.log(`  调用方 ${Date.now() - t0}ms：${settled}`);
  // Wait until a while after the slow reply comes back, to see whether any
  // late write shows up
  await Bun.sleep(Math.max(0, SLOW_MS + 2_000 - (Date.now() - t0)));
  const writes = peer.log.filter((l) => isWrite(l.method));
  console.log(
    `  对端到达：${peer.log.map((l) => `${l.method}@${l.at - t0}ms`).join(' ')}`,
  );
  const late = writes.filter((w) => gaveUpAt !== undefined && w.at >= gaveUpAt);
  check(
    '没有晚于调用方放弃才出门的写请求',
    late.length === 0,
    late.length
      ? `${late.map((w) => `${w.method}@${w.at - t0}ms`).join(' ')}（调用方 ${gaveUpAt! - t0}ms 已放弃）`
      : writes.length
        ? `写请求 ${writes.map((w) => `${w.method}@${w.at - t0}ms`).join(' ')} 在放弃之前`
        : '写请求一次都没发',
  );
  await c.close().catch(() => {});
  peer.stop();
}

let seq = 0;
function clientFor(base: string) {
  seq += 1;
  return getAdapter('deribit').createPrivateClient(
    {
      exchange: 'deribit',
      // A fresh key per scenario: the token lives on the client instance, and
      // instrument metadata is cached by environment + instrument name
      apiKey: `k581-${seq}-${Date.now()}`,
      apiSecret: 's',
      simulated: true,
    },
    { endpoints: { rest: base } },
  );
}

if (process.argv.includes('--live')) {
  const accountId = process.argv
    .find((a) => a.startsWith('--account='))
    ?.slice('--account='.length);
  const account = accountId
    ? await db.query.exchangeAccounts.findFirst({
        where: and(
          eq(schema.exchangeAccounts.id, accountId),
          eq(schema.exchangeAccounts.exchange, 'deribit'),
          eq(schema.exchangeAccounts.status, 'active'),
          eq(schema.exchangeAccounts.simulated, true),
        ),
      })
    : undefined;
  if (!account) {
    console.error(
      '--live 必须 --account= 指认一条 active 的 Deribit Test 账户行',
    );
    process.exit(1);
  }
  const c = getAdapter('deribit').createPrivateClient(
    decryptCredentials<ExchangeCredentials>(account),
    optionAdapterConfig('deribit'),
  );
  // Pick a BTC call expiring in 7+ days with strike closest to spot: premium is
  // far above 0.0005, so a buy at 0.0005 won't fill
  const pub = getPublicClient('deribit', { simulated: true });
  const insts = (await pub.getInstruments('option')).filter(
    (i) =>
      i.ref.symbol.startsWith('BTC-') &&
      i.option?.type === 'call' &&
      (i.option?.expiryTs ?? 0) > Date.now() + 7 * 86_400_000,
  );
  const spot = Number(
    (
      await getPublicClient('okx', { simulated: true }).getTicker({
        exchange: 'okx',
        marketType: 'perp',
        symbol: 'BTC-USDT-PERP',
      })
    ).last,
  );
  const pick = insts
    .map((i) => ({ i, d: Math.abs(Number(i.option?.strike) - spot) }))
    .sort((a, b) => a.d - b.d)[0]?.i;
  if (!pick) {
    console.error('Test 上找不到合适的 BTC call');
    process.exit(1);
  }
  const liveRef = pick.ref;
  const clOrd = `hk581l${Date.now().toString(36)}`;
  console.log(
    `=== #581 --live account=${account.id} ${liveRef.symbol} clOrdId=${clOrd} ===`,
  );
  let placedId: string | undefined;
  try {
    const t0 = Date.now();
    const placed = await c.placeOrder({
      ref: liveRef,
      side: 'buy',
      type: 'limit',
      price: '0.0005',
      quantity: '0.1',
      clientOrderId: clOrd,
    });
    placedId = placed.orderId;
    check(
      '下单受理（挂着）',
      placed.status === 'open',
      `${placed.orderId} ${placed.status} ${Date.now() - t0}ms`,
    );
    await c.amendOrder({
      ref: liveRef,
      orderId: placed.orderId,
      newPrice: '0.001',
    });
    const a1 = await c.getOrder(liveRef, { orderId: placed.orderId });
    check('按单号改价', Number(a1.price) === 0.001, `price=${a1.price}`);
    await c.amendOrder({
      ref: liveRef,
      clientOrderId: clOrd,
      newPrice: '0.0015',
    });
    const a2 = await c.getOrder(liveRef, { orderId: placed.orderId });
    check(
      '按 clientOrderId 改价（先反查单号）',
      Number(a2.price) === 0.0015,
      `price=${a2.price}`,
    );
    await c.cancelOrder(liveRef, { clientOrderId: clOrd });
    const a3 = await c.getOrder(liveRef, { orderId: placed.orderId });
    check(
      '按 clientOrderId 撤单',
      a3.status === 'canceled',
      `status=${a3.status}`,
    );
    placedId = undefined;
  } catch (e) {
    check(
      '正常路径不抛',
      false,
      e instanceof Error ? `${e.name}: ${e.message}` : String(e),
    );
  } finally {
    if (placedId) {
      await c.cancelOrder(liveRef, { orderId: placedId }).catch(() => {});
      console.log(`  收尾撤单 ${placedId}`);
    }
    await c.close().catch(() => {});
  }
  console.log(`\n${failed ? `❌ ${failed} 项不成立` : '✅ 全部成立'}`);
  process.exit(failed ? 1 : 0);
}

const ref = {
  exchange: 'deribit' as const,
  marketType: 'option' as const,
  symbol: SYMBOL,
};

await scenario('A 下单', 'public/get_instrument', 10_000, (c) =>
  c.placeOrder({
    ref,
    side: 'sell',
    type: 'limit',
    price: '0.5',
    quantity: '0.1',
    reduceOnly: true,
    clientOrderId: 'hk581a',
  }),
);
await scenario('B 撤单（冷 token）', 'public/auth', 8_000, (c) =>
  c.cancelOrder(ref, { orderId: 'DRB-581' }),
);
await scenario(
  'C 改单（按 clientOrderId 反查单号）',
  'private/get_order_state_by_label',
  8_000,
  (c) => c.amendOrder({ ref, clientOrderId: 'hk581', newPrice: '0.55' }),
);

console.log(`\n${failed ? `❌ ${failed} 项不成立` : '✅ 全部成立'}`);
process.exit(failed ? 1 : 0);
