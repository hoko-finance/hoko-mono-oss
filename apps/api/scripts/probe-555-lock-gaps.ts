/**
 * Probe: Issue #555 — after the #546 fix, the two paths by which the lock can
 * still expire before the order lands while an attach holds `lock:close`.
 *
 * Does not connect to an exchange. Starts a minimal HTTP peer on raw local TCP
 * (**do not use Bun.serve**: its default 10s idleTimeout cuts requests off on
 * the client's behalf, so what you measure is the server's timeout — this
 * fooled the first version of the #546 probe), with real Redis driving the
 * lock timeline. Two parts:
 *
 * Part A (the private adapter's read-only pre-read before sending an order):
 *   the peer answers GET **slowly** (normal response only after 12s by
 *   default) and POST with immediate success, recording each request's arrival
 *   time. Take a 30s lock → renew() at 9.9s (under TTL/3, no Redis hit, ~20s
 *   left on the lock) → `withTimeout(client.placeConditionalOrder(...), 10s)`
 *   as perp-plan does. A race timeout = the api judges ack_unknown and releases
 *   the lock (simulated here by DEL on the lock key). Then keep watching the
 *   peer: after the underlying pre-read returns, does a **late POST** still go
 *   out?
 *   Before the fix: the race times out at 10s and releases the lock; after GET
 *   returns at 12s/24s… the POST goes out anyway — a reduceOnly order born
 *   after the caller gave up and the lock was released.
 *   After the fix: pre-reads share an 8s deadline and RequestTimeoutError is
 *   thrown around 8s (before the race; from #560 the deadline is 6s and what is
 *   thrown is its subclass PreWriteTimeoutError, criterion unchanged), and the
 *   peer receives not a single POST in the watch window.
 *
 * Part B (fetching the price before a platform-carrier leg lands): the public
 *   client's getTicker points at a black hole that "returns not a single byte"
 *   (8s timeout per request since #552). Take a 30s lock → renew() at 9.9s
 *   (~20s left) → run the "triggers as soon as placed" check
 *   (firstCrossedLeg) on the 4 non-trailing legs of a staged template → see
 *   how long it takes, whether the lock still exists at the end, and whether
 *   the renew() just before the DB write succeeds.
 *   Before the fix: one price fetch per leg, 4 × 8s = 32s, the lock is gone at
 *   the end, and main does not renew here and writes active legs anyway. After
 *   the fix: one fetch for the whole batch, 8s, ~12s left on the lock, legs
 *   land only after a successful renewal.
 *   (firstCrossedLeg is not exported on main: the probe follows main's
 *   implementation by calling the exported `currentRefPrice` per leg, and the
 *   output states which path it took.)
 *
 * The same script serves as control before and after the fix (the #555 fix PR
 * was run in a separate worktree on main).
 *
 * Usage: cd apps/api && bun --env-file=../../.env run scripts/probe-555-lock-gaps.ts [--get-delay=12000]
 */

import {
  getAdapter,
  type PlaceConditionalOrderRequest,
  RequestTimeoutError,
} from '@hoko/exchange-adapters';
import type { ConditionalSpec } from '@hoko/schemas';
import { extendLock, lockRenewer } from '../src/lib/lock';
import { getPublicClient } from '../src/lib/market';
import { withTimeout } from '../src/lib/option-order';
import * as positionTpsl from '../src/lib/perp-position-tpsl';
import { closeRedis, redis } from '../src/lib/redis';

const GET_DELAY_MS = Number(
  process.argv.find((a) => a.startsWith('--get-delay='))?.slice(12) ?? 12_000,
);
/** perp-plan's PLACE_TIMEOUT_MS: the api's race on order placement */
const PLACE_RACE_MS = 10_000;
const TTL = 30_000;

let failures = 0;
function check(name: string, ok: boolean, detail: string) {
  if (!ok) failures += 1;
  console.log(`${ok ? '✅' : '❌'} ${name} — ${detail}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Takes the probe's own lock. The `SET NX` result must be checked (#547 item
 * 9): if the key is left over (a previous probe was killed midway), not
 * checking means running on with someone else's token, and the whole timeline
 * is wrong.
 */
async function acquire(key: string, token: string): Promise<void> {
  const ok = await redis.set(key, token, 'PX', TTL, 'NX');
  if (ok !== 'OK') {
    throw new Error(
      `探针锁 ${key} 已存在（pttl=${await redis.pttl(key)}ms）：上次探针残留？确认无人在用后 DEL 再跑`,
    );
  }
}

// —— Peer ——

type Reply = 'hang' | { delayMs?: number; body: unknown };
type Arrival = { method: string; path: string; at: number };

function httpPeer(handler: (method: string, path: string) => Reply) {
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
          const [method = '', target = ''] =
            head.split('\r\n')[0]?.split(' ') ?? [];
          const path = target.split('?')[0] ?? '';
          log.push({ method, path, at: Date.now() });
          const reply = handler(method, path);
          if (reply === 'hang') continue;
          const text = JSON.stringify(reply.body);
          setTimeout(() => {
            try {
              sock.write(
                `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: keep-alive\r\n\r\n${text}`,
              );
            } catch {
              // The client has already cut off (that is what a pre-read
              // timeout looks like after the fix): nothing for the peer to do
            }
          }, reply.delayMs ?? 0);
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

const GET_BODIES: Record<string, unknown> = {
  // OKX
  '/api/v5/public/instruments': {
    code: '0',
    msg: '',
    data: [
      {
        instId: 'ETH-USDT-SWAP',
        ctVal: '0.1',
        ctMult: '1',
        ctType: 'linear',
        lotSz: '0.01',
        minSz: '0.01',
        tickSz: '0.01',
      },
    ],
  },
  '/api/v5/account/config': {
    code: '0',
    msg: '',
    data: [
      {
        uid: '1',
        mainUid: '1',
        perm: 'read_only,trade',
        ip: '',
        acctLv: '2',
        posMode: 'net_mode',
      },
    ],
  },
  // Bitget
  '/api/v3/market/instruments': {
    code: '00000',
    msg: 'success',
    data: [
      {
        symbol: 'ETHUSDT',
        pricePrecision: '2',
        quantityPrecision: '2',
        minOrderQty: '0.01',
        maxOrderQty: '1000',
        maxMarketOrderQty: '1000',
        minOrderAmount: '5',
      },
    ],
  },
  '/api/v3/account/settings': {
    code: '00000',
    msg: 'success',
    data: { accountMode: 'unified', holdMode: 'one_way_mode' },
  },
};
const POST_BODIES: Record<string, unknown> = {
  '/api/v5/trade/order-algo': {
    code: '0',
    msg: '',
    data: [{ algoId: 'PROBE555', algoClOrdId: '', sCode: '0', sMsg: '' }],
  },
  '/api/v3/trade/place-strategy-order': {
    code: '00000',
    msg: 'success',
    data: { orderId: 'PROBE555' },
  },
};

// —— Part A ——

async function segmentA(exchange: 'okx' | 'bitget') {
  console.log(
    `\n—— 段 A（${exchange}）：发单前只读预读慢答 ${GET_DELAY_MS}ms，api race ${PLACE_RACE_MS}ms ——`,
  );
  const peer = httpPeer((method, path) => {
    if (method === 'GET' && GET_BODIES[path]) {
      return { delayMs: GET_DELAY_MS, body: GET_BODIES[path] };
    }
    if (method === 'POST' && POST_BODIES[path])
      return { body: POST_BODIES[path] };
    return 'hang';
  });
  const key = `probe:555:lock:${exchange}`;
  const token = `probe-555-${exchange}`;
  await acquire(key, token);
  const renew = lockRenewer([[key, token]], TTL);
  await sleep(9_900);
  await renew();
  console.log(`  t≈9.9s renew()，锁余 ${await redis.pttl(key)}ms`);

  const client = getAdapter(exchange).createPrivateClient(
    {
      exchange,
      apiKey: `probe555-${exchange}-${Date.now()}`,
      apiSecret: 's',
      passphrase: 'p',
    },
    { endpoints: { rest: peer.base } },
  );
  const req: PlaceConditionalOrderRequest = {
    ref: { exchange, marketType: 'perp', symbol: 'ETH-USDT-PERP' },
    side: 'sell',
    quantity: '0.1',
    trigger: { source: 'mark', price: '2000', direction: 'fallsTo' },
    execution: { type: 'market' },
    marginMode: 'cross',
    reduceOnly: true,
    clientOrderId: `hk555probe${exchange}`,
  };
  const t0 = Date.now();
  let outcome: string;
  let err: unknown;
  try {
    await withTimeout(client.placeConditionalOrder(req), PLACE_RACE_MS);
    outcome = 'placed';
  } catch (e) {
    err = e;
    outcome = `${(e as Error).constructor.name}: ${(e as Error).message}`;
  }
  const settledMs = Date.now() - t0;
  const pttlAtSettle = await redis.pttl(key);
  // The api releases the lock whatever the result (success / reject /
  // ack_unknown)
  await redis.del(key);
  const releasedAt = Date.now();
  console.log(
    `  下单调用 ${settledMs}ms 后收场：${outcome}；此刻锁余 ${pttlAtSettle}ms → api 放锁`,
  );
  const raceLost = !(err instanceof RequestTimeoutError) && err !== undefined;
  const watchMs = GET_DELAY_MS * 3 + 4_000 - settledMs;
  console.log(
    `  继续观察对端 ${Math.max(0, watchMs)}ms，看底层会不会迟发 POST…`,
  );
  await sleep(Math.max(0, watchMs));
  const posts = peer.log.filter((l) => l.method === 'POST');
  for (const l of peer.log) {
    console.log(`    ${l.method} ${l.path} @ t+${l.at - t0}ms`);
  }
  const latePosts = posts.filter((p) => p.at >= releasedAt);
  check(
    `${exchange}: 预读在调用方的 race（${PLACE_RACE_MS}ms）之前以超时收场`,
    err instanceof RequestTimeoutError && settledMs < PLACE_RACE_MS,
    raceLost ? `race 先到（${outcome}）` : `${outcome} ${settledMs}ms`,
  );
  check(
    `${exchange}: 调用方放弃 / 放锁之后，对端没有收到迟到的 POST`,
    latePosts.length === 0,
    latePosts.length
      ? `迟发 ${latePosts.length} 发，最早在放锁后 ${(latePosts[0]?.at ?? 0) - releasedAt}ms`
      : `POST 共 ${posts.length} 发`,
  );
  await client.close?.().catch(() => {});
  peer.stop();
}

// —— Part B ——

async function segmentB() {
  console.log(
    '\n—— 段 B（platform 载体）：分批模板 4 条腿，行情端点黑洞（公共 REST 8s 超时）——',
  );
  const hole = httpPeer(() => 'hang');
  const pc = getPublicClient('okx', { simulated: false });
  const origTicker = pc.getTicker;
  const holeClient = getAdapter('okx').createPublicClient({
    endpoints: { rest: hole.base },
  });
  let tickerCalls = 0;
  pc.getTicker = (ref) => {
    tickerCalls += 1;
    return holeClient.getTicker(ref);
  };
  const spec = (
    kind: 'tp' | 'sl',
    price: string,
    direction: 'risesTo' | 'fallsTo',
    stageIndex?: number,
  ) =>
    ({
      kind,
      trigger: { source: 'mark', price, direction },
      ...(stageIndex !== undefined ? { stageIndex } : {}),
      ratioPct: '25',
    }) as unknown as ConditionalSpec;
  const specs = [
    spec('tp', '2100', 'risesTo', 0),
    spec('tp', '2200', 'risesTo', 1),
    spec('tp', '2300', 'risesTo', 2),
    spec('sl', '1900', 'fallsTo'),
  ];
  const fcl = (
    positionTpsl as unknown as {
      firstCrossedLeg?: (
        exchange: 'okx',
        symbol: string,
        simulated: boolean,
        specs: readonly ConditionalSpec[],
      ) => Promise<string | undefined>;
    }
  ).firstCrossedLeg;
  const path = fcl
    ? 'firstCrossedLeg（已导出）'
    : 'main：firstCrossedLeg 未导出，按其实现逐腿调 currentRefPrice';
  const run = fcl
    ? () => fcl('okx', 'ETH-USDT-PERP', false, specs)
    : async () => {
        for (let i = 0; i < specs.length; i++) {
          await positionTpsl.currentRefPrice(
            'okx',
            'ETH-USDT-PERP',
            false,
            'mark',
          );
        }
        return undefined;
      };

  const key = 'probe:555:lock:platform';
  const token = 'probe-555-platform';
  await acquire(key, token);
  const renew = lockRenewer([[key, token]], TTL);
  await sleep(9_900);
  await renew();
  console.log(`  t≈9.9s renew()，锁余 ${await redis.pttl(key)}ms；走 ${path}`);
  const t0 = Date.now();
  const crossed = await run();
  const ms = Date.now() - t0;
  const pttl = await redis.pttl(key);
  const renewed = await renew();
  console.log(
    `  取价校验 ${ms}ms，getTicker 调了 ${tickerCalls} 次，结果 ${crossed ?? '未越线/取不到价（放行）'}；结束时锁余 ${pttl}ms（-2 = 已不存在）；落库前 renew() → ${renewed}`,
  );
  check(
    'platform: 落 active 腿之前锁仍在（否则 engine 的平仓已能插进来）',
    pttl > 0,
    `pttl=${pttl}`,
  );
  check(
    'platform: 整批腿只取一次价（失败也只等一个时限）',
    tickerCalls === 1,
    `getTicker × ${tickerCalls}`,
  );
  check('platform: 落库前的续期续得上', renewed, `renew=${renewed}`);
  const ext = await extendLock(key, token, TTL);
  console.log(`  事后 extendLock → ${ext}`);
  await redis.del(key);
  pc.getTicker = origTicker;
  hole.stop();
}

try {
  await segmentA('okx');
  await segmentA('bitget');
  await segmentB();
} finally {
  await closeRedis();
}
console.log(
  `\n=== ${failures === 0 ? '未复现' : `Issue #555 属实：${failures} 条不符`} ===`,
);
process.exit(failures ? 1 : 0);
