import { afterAll, describe, expect, test } from 'bun:test';
import { getAdapter } from './registry';
import type {
  PlaceConditionalOrderRequest,
  PlaceOrderRequest,
} from './requests';
import '../index';

/**
 * Write exits don't use the keep-alive connection pool (Issue #563).
 *
 * If a reused connection taken from Bun's fetch pool is closed by the peer
 * before a complete response, Bun **transparently resends it as is** — with
 * N idle connections in the pool it goes out N+1 times, and the caller sees
 * only the last. Since 1.3.14, HTTP/1.1 resends only GET/PUT/DELETE, no
 * longer POST; Deribit's private writes are all GETs and still get resent on
 * 1.4.2. All three write exits use `keepalive: false`, regardless of runtime
 * version.
 *
 * One test per exchange, guarding three things at once:
 * 1. the write request reaches the peer **exactly once** (the direct
 *    criterion for resends; Deribit can go red on any version);
 * 2. the write request lands on **a new connection that has served no
 *    request** (the direct criterion for keepalive:false — OKX/Bitget POSTs
 *    are sent only once on ≥1.3.14 anyway, so on item 1 alone those two are
 *    always green and removing keepalive:false would go unnoticed);
 * 3. control: the read-only pre-read GETs in the same flow land on
 *    **connections already in the pool** — so nobody moves keepalive:false
 *    to a global setting and makes the read path handshake on every request.
 *
 * The peer is minimal HTTP over raw TCP (as in pre-write.test.ts): on
 * reading a write request it calls `end()` without sending a byte — exactly
 * the "peer disconnects" that triggers Bun's resend.
 */

type Reply = 'close' | { body: unknown };
type Handler = (method: string, path: string) => Reply;
type Hit = { conn: number; method: string; path: string };

const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});

function httpPeer(handler: Handler) {
  const log: Hit[] = [];
  let seq = 0;
  /**
   * Warm-up barrier: `/warm` replies are held back until the n requests
   * `warm(n)` asked for have all arrived, then released together. Without
   * holding, the first to arrive is answered quickly and its connection
   * returns to the pool, and later fetches reuse it — n concurrent requests
   * set up fewer than n connections (on the CI of release PR #1078,
   * 2026-10-16, the OKX test measured 4 requests over only 2 connections).
   * HTTP/1.1 doesn't pipeline; a connection won't send a second request
   * before receiving a response, so holding responses ⟹ the n requests must
   * be on n different connections.
   */
  let warmTarget = 0;
  const warmHeld: (() => void)[] = [];
  const server = Bun.listen<{ id: number; buf: string }>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(sock) {
        seq += 1;
        sock.data = { id: seq, buf: '' };
      },
      data(sock, chunk) {
        let buf = sock.data.buf + chunk.toString();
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
          log.push({ conn: sock.data.id, method, path });
          const reply = handler(method, path);
          if (reply === 'close') {
            // Close after a short delay: make sure the whole request was read,
            // simulating "peer disconnects after it's out" rather than a
            // refused connection
            setTimeout(() => sock.end(), 20);
            break;
          }
          const text = JSON.stringify(reply.body);
          const send = () =>
            sock.write(
              `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: keep-alive\r\n\r\n${text}`,
            );
          if (path === '/warm' && warmTarget > 0) {
            warmHeld.push(send);
            if (warmHeld.length >= warmTarget) {
              warmTarget = 0;
              for (const flush of warmHeld.splice(0)) flush();
            }
          } else {
            send();
          }
        }
        sock.data.buf = buf;
      },
      close() {},
      error() {},
    },
  });
  servers.push({ stop: () => server.stop(true) });
  const base = `http://127.0.0.1:${server.port}`;
  return {
    base,
    log,
    /**
     * Put n idle connections to this peer into Bun's connection pool (the
     * pool is bucketed by host:port)
     */
    async warm(n: number) {
      warmTarget = n;
      await Promise.all(
        Array.from({ length: n }, () =>
          fetch(`${base}/warm`).then((r) => r.text()),
        ),
      );
      const conns = new Set(log.map((h) => h.conn));
      expect(conns.size).toBe(n);
      return conns;
    },
  };
}

const WARM = 4;
const WARM_BODY = { code: '0', msg: '', data: [] };

/**
 * The three assertions (see file header). `warmed` is the set of connection
 * ids set up during warm-up; the peer opened no new connections after
 * warm-up, so "write lands outside warmed" ⟺ new connection, and "read lands
 * inside warmed" ⟺ reuse.
 */
function assertWriteIsolated(
  log: Hit[],
  warmed: Set<number>,
  isWrite: (h: Hit) => boolean,
) {
  const writes = log.filter(isWrite);
  const reads = log.filter((h) => !isWrite(h) && h.path !== '/warm');
  expect(writes).toHaveLength(1);
  expect(warmed.has(writes[0]?.conn ?? -1)).toBe(false);
  expect(reads.length).toBeGreaterThan(0);
  for (const r of reads) expect(warmed.has(r.conn)).toBe(true);
}

let keySeq = 0;
const nextKey = (tag: string) => {
  keySeq += 1;
  return `k563-${tag}-${keySeq}-${Date.now()}`;
};

// —— Normal responses to each exchange's pre-reads (so the flow definitely
// reaches the write) ——
const OKX_GET: Record<string, unknown> = {
  '/api/v5/public/instruments': {
    code: '0',
    msg: '',
    data: [
      {
        instId: 'BTC-USDT-SWAP',
        ctVal: '0.01',
        ctMult: '1',
        ctType: 'linear',
        lotSz: '0.01',
        minSz: '0.01',
        tickSz: '0.1',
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
        // Hedge mode: under OKX net mode a reduce-only plan order is rejected
        // before it leaves (#718, 51205); these tests exercise the write
        // exit's transport behavior, so the request must actually go out
        posMode: 'long_short_mode',
      },
    ],
  },
};
const BITGET_GET: Record<string, unknown> = {
  '/api/v3/market/instruments': {
    code: '00000',
    msg: 'success',
    data: [
      {
        symbol: 'BTCUSDT',
        pricePrecision: '1',
        quantityPrecision: '4',
        minOrderQty: '0.0001',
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
const DERIBIT_GET: Record<string, unknown> = {
  '/api/v2/public/auth': {
    jsonrpc: '2.0',
    result: { access_token: 't563', scope: 'trade:read_write' },
  },
  '/api/v2/public/get_instrument': {
    jsonrpc: '2.0',
    result: {
      tick_size: 0.0005,
      min_trade_amount: 0.1,
      is_active: true,
      state: 'open',
    },
  },
};

const planReq = (exchange: 'okx' | 'bitget'): PlaceConditionalOrderRequest => ({
  ref: { exchange, marketType: 'perp', symbol: 'BTC-USDT-PERP' },
  side: 'sell',
  quantity: '0.01',
  trigger: { source: 'mark', price: '90000', direction: 'fallsTo' },
  execution: { type: 'market' },
  marginMode: 'cross',
  reduceOnly: true,
  clientOrderId: `hk563t${keySeq}`,
});

describe('write exits do not use the keep-alive connection pool (#563)', () => {
  for (const [exchange, gets] of [
    ['okx', OKX_GET],
    ['bitget', BITGET_GET],
  ] as const) {
    test(`${exchange} plan order POST: when the reused connection drops, the peer sees exactly 1 request, on a new connection`, async () => {
      const peer = httpPeer((method, path) => {
        if (method === 'GET' && path === '/warm') return { body: WARM_BODY };
        if (method === 'GET' && gets[path]) return { body: gets[path] };
        return 'close';
      });
      const warmed = await peer.warm(WARM);
      const client = getAdapter(exchange).createPrivateClient(
        {
          exchange,
          apiKey: nextKey(exchange),
          apiSecret: 's',
          passphrase: 'p',
          simulated: true,
        },
        { endpoints: { rest: peer.base } },
      );
      await expect(
        client.placeConditionalOrder(planReq(exchange)),
      ).rejects.toThrow();
      assertWriteIsolated(peer.log, warmed, (h) => h.method === 'POST');
    });
  }

  test('deribit private/buy (GET): when the reused connection drops, the peer sees exactly 1 request, on a new connection', async () => {
    const peer = httpPeer((method, path) => {
      if (method === 'GET' && path === '/warm') return { body: WARM_BODY };
      if (method === 'GET' && DERIBIT_GET[path])
        return { body: DERIBIT_GET[path] };
      return 'close';
    });
    const warmed = await peer.warm(WARM);
    const client = getAdapter('deribit').createPrivateClient(
      {
        exchange: 'deribit',
        apiKey: nextKey('deribit'),
        apiSecret: 's',
        simulated: true,
      },
      { endpoints: { rest: peer.base } },
    );
    const req: PlaceOrderRequest = {
      ref: {
        exchange: 'deribit',
        marketType: 'option',
        // Test-private instrument name: instMeta is a module-level cache, so
        // don't share a key with other tests
        symbol: 'BTC-27MAR99-100000-C',
      },
      side: 'buy',
      type: 'limit',
      quantity: '0.1',
      price: '0.05',
      clientOrderId: `hk563d${keySeq}`,
    };
    await expect(client.placeOrder(req)).rejects.toThrow();
    // Deribit is all GETs: writes and reads can only be told apart by
    // method name
    assertWriteIsolated(peer.log, warmed, (h) =>
      h.path.startsWith('/api/v2/private/'),
    );
  });
});
