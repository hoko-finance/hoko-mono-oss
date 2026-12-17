/**
 * Probe: Issue #546 — the public market data read before placing the last
 * leg of an attach has no timeout.
 *
 * Doesn't touch any exchange. Starts a local bare TCP listener that "accepts
 * connections and never replies a single byte", points the OKX / Bitget
 * public REST endpoints at it, and measures how long `getTicker` /
 * `getInstruments` hang (cap 45s; exceeding the 30s lock TTL is enough to
 * characterize it). Section two reproduces the lock timeline with real
 * Redis: take a 30s lock → create `lockRenewer` → after 9.9s call renew()
 * (under TTL/3, so it skips Redis and returns true) → the lock now has only
 * ~20s left → **actually call** `getTicker` once against the black hole
 * (default config, no tightened timeout; wait at most 21s, and waiting the
 * full time counts as the pre-fix "hangs forever") → see whether the lock is
 * still there when the read finishes, and whether this read ends in an error
 * (ending in an error = the caller won't place the order).
 *
 * The same script before and after the fix is the control group (#546 fix
 * PR): before the fix, all four reads in section 1 hang to the cap, and in
 * section 2 the lock is gone after the read hangs the full 21s; after the
 * fix, section 1 throws RequestTimeoutError at around 8s, and section 2 fails
 * with a timeout before the lock expires.
 *
 * Usage: cd apps/api && bun --env-file=../../.env run scripts/probe-546-public-rest-hang.ts [--max=45000]
 */
import { getAdapter, RequestTimeoutError } from '@hoko/exchange-adapters';
import { extendLock, lockRenewer } from '../src/lib/lock';
import { closeRedis, redis } from '../src/lib/redis';

const MAX_MS = Number(
  process.argv.find((a) => a.startsWith('--max='))?.slice(6) ?? 45_000,
);

let failures = 0;
function check(name: string, ok: boolean, detail: string) {
  if (!ok) failures += 1;
  console.log(`${ok ? '✅' : '❌'} ${name} — ${detail}`);
}

// —— Section 1: black-hole server ——
// Bare TCP rather than Bun.serve: the latter's default idleTimeout of 10s cuts
// the request off on the client's behalf, so what gets measured is the
// server's timeout, not the client's (the first version stepped right into
// this).
const sockets: { end(): void }[] = [];
const server = Bun.listen({
  hostname: '127.0.0.1',
  port: 0,
  socket: {
    open(sock) {
      sockets.push(sock);
    },
    data() {},
    close() {},
    error() {},
  },
});
const base = `http://127.0.0.1:${server.port}`;
console.log(`黑洞服务器 ${base}（收连接、一个字节不回）`);

async function timeIt(name: string, p: Promise<unknown>, maxMs = MAX_MS) {
  const t0 = Date.now();
  let err: unknown;
  const r = await Promise.race([
    p.then(
      () => 'returned' as const,
      (e: unknown) => {
        err = e;
        return `threw: ${(e as Error).constructor.name}: ${(e as Error).message}` as const;
      },
    ),
    new Promise<'hung'>((res) => setTimeout(() => res('hung'), maxMs)),
  ]);
  const ms = Date.now() - t0;
  console.log(`  ${name}: ${r} after ${ms}ms`);
  return { r, ms, err: err as Error | undefined };
}

for (const ex of ['okx', 'bitget'] as const) {
  const client = getAdapter(ex).createPublicClient({
    endpoints: { rest: base },
  } as never);
  const ref = {
    exchange: ex,
    marketType: 'perp' as const,
    symbol: 'ETH-USDT-PERP',
  };
  const t = await timeIt(`${ex}.getTicker`, client.getTicker(ref));
  check(
    `${ex}: getTicker 在锁 TTL（30s）内返回或抛错`,
    t.r !== 'hung' && t.ms < 30_000,
    `${t.r} ${t.ms}ms`,
  );
  const i = await timeIt(`${ex}.getInstruments`, client.getInstruments('perp'));
  check(
    `${ex}: getInstruments 在锁 TTL（30s）内返回或抛错`,
    i.r !== 'hung' && i.ms < 30_000,
    `${i.r} ${i.ms}ms`,
  );
}
// —— Section 2: lock timeline with real Redis ——
const TTL = 30_000;
const key = 'probe:546:lock';
const token = 'probe-546';
// The SET NX result must be checked (#547 item 9): if the key is left over (a
// previous probe killed midway), skipping the check means running on with
// someone else's token, and the whole lock timeline is wrong
if ((await redis.set(key, token, 'PX', TTL, 'NX')) !== 'OK') {
  console.error(
    `探针锁 ${key} 已存在（pttl=${await redis.pttl(key)}ms）：上次探针残留？确认无人在用后 DEL 再跑`,
  );
  await closeRedis();
  process.exit(2);
}
const renew = lockRenewer([[key, token]], TTL);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
console.log('\n锁时间线：t=0 拿锁（TTL 30s）');
await sleep(9_900);
const r1 = await renew();
const pttl1 = await redis.pttl(key);
console.log(
  `  t≈9.9s renew() → ${r1}（不足 TTL/3 不打 Redis），锁余 ${pttl1}ms`,
);
console.log(
  '  最后一条腿下单前的行情读：对着黑洞真打 okx.getTicker（缺省时限）…',
);
const liveClient = getAdapter('okx').createPublicClient({
  endpoints: { rest: base },
});
const read = await timeIt(
  'okx.getTicker（锁内）',
  liveClient.getTicker({
    exchange: 'okx',
    marketType: 'perp',
    symbol: 'ETH-USDT-PERP',
  }),
  21_000,
);
const pttl2 = await redis.pttl(key);
const stillHeld = pttl2 > 0;
console.log(
  `  读结束：锁余 ${pttl2}ms（-2 = 已不存在），读的结果 ${read.r}（${read.ms}ms）`,
);
check(
  '行情读在锁过期前结束（否则 engine 的平仓可以插进来）',
  stillHeld,
  `pttl=${pttl2}`,
);
check(
  '行情读以超时错误收场（调用方据此失败、不发单）',
  read.r.startsWith('threw') && read.err instanceof RequestTimeoutError,
  `${read.r} ${read.err?.constructor.name ?? '-'}`,
);
const ext = await extendLock(key, token, TTL);
check(
  '事后 extendLock 能续上（对照：锁没丢时应为 true）',
  ext === stillHeld,
  `extend=${ext}`,
);
await redis.del(key);
await closeRedis();
for (const sock of sockets) sock.end();
server.stop(true);
console.log(
  `\n=== ${failures === 0 ? '未复现' : `Issue #546 属实：${failures} 条不符`} ===`,
);
process.exit(failures ? 1 : 0);
