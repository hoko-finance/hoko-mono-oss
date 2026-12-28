import { afterAll, describe, expect, test } from 'bun:test';
import type { PrivateTradingClient } from './clients';
import {
  ExchangeUnavailableError,
  NetworkError,
  PreWriteTimeoutError,
  RequestTimeoutError,
} from './errors';
import { getAdapter } from './registry';
import type { PlaceConditionalOrderRequest } from './requests';
import '../index';

/**
 * Shared deadline for a private adapter's **read-only pre-reads before a
 * write** (Issue #555).
 *
 * Both must hold:
 * 1. When a pre-read hangs (cold instrument-table cache, OKX account/config,
 *    Bitget UTA probe / position mode), the write throws
 *    PreWriteTimeoutError near the deadline (a RequestTimeoutError subclass;
 *    #560: callers rely on it to conclude "definitely not placed"), and
 *    **the POST is never sent** — previously pre-reads had no timeout, and
 *    after api's 10s race decided ack_unknown and released the lock, the
 *    pre-read came back and only then sent the POST late.
 * 2. **Red line**: the deadline covers pre-reads only, never the POST. Once
 *    the POST is out and the peer doesn't answer, the request keeps hanging
 *    (the caller resolves the unknown result by lookback) and isn't cut off
 *    by the pre-read deadline.
 *
 * The peer is a minimal hand-written HTTP over **raw TCP** (same reason as
 * public-rest.test.ts: `Bun.serve`'s default 10s idleTimeout cuts the
 * connection from the server side, masking "the client has no timeout").
 *
 * Process-level caches (instrument table bucketed by environment, account
 * config by apiKey) get warmed by other tests in the same process, so the
 * "all GETs black-holed" group holds under both cache states: instrument
 * table cold → it times out and throws itself; instrument table warm → we
 * reach the fail-open account-config read, which the deadline cuts off and
 * swallows, and the gate before the POST throws. Both paths end the same —
 * exactly the invariant being guarded.
 */

const TIMEOUT_MS = 300;
/**
 * Upper bound for "hung": far above TIMEOUT_MS, yet below bun test's 5s
 * per-test limit
 */
const GUARD_MS = 2_000;

/**
 * `drop`: accept the request, then after a while just close the connection
 * (no bytes sent back) — a network error after the POST is out
 */
type Reply =
  | 'hang'
  | { dropAfterMs: number }
  | { status?: number; body: unknown };
type Handler = (method: string, path: string) => Reply;

type Peer = {
  port: number;
  log: { method: string; path: string; at: number }[];
  stop(): void;
};
const peers: Peer[] = [];

afterAll(() => {
  for (const p of peers) p.stop();
});

/**
 * Minimal HTTP/1.1: splits requests by Content-Length, keep-alive; the
 * handler decides what to reply or whether to hang
 */
function httpPeer(handler: Handler): Peer {
  const log: Peer['log'] = [];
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
          if ('dropAfterMs' in reply) {
            setTimeout(() => sock.end(), reply.dropAfterMs);
            continue;
          }
          const text = JSON.stringify(reply.body);
          sock.write(
            `HTTP/1.1 ${reply.status ?? 200} OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: keep-alive\r\n\r\n${text}`,
          );
        }
        bufs.set(sock, buf);
      },
      close() {},
      error() {},
    },
  });
  const peer: Peer = {
    port: server.port,
    log,
    stop() {
      for (const s of socks) s.end();
      server.stop(true);
    },
  };
  peers.push(peer);
  return peer;
}

async function outcome(p: Promise<unknown>) {
  const t0 = Date.now();
  const r = await Promise.race([
    p.then(
      () => ({ kind: 'returned' as const }),
      (error: unknown) => ({ kind: 'threw' as const, error }),
    ),
    new Promise<{ kind: 'hung' }>((res) =>
      setTimeout(() => res({ kind: 'hung' }), GUARD_MS),
    ),
  ]);
  return { ...r, ms: Date.now() - t0 };
}

let keySeq = 0;
function client(
  exchange: 'okx' | 'bitget',
  port: number,
): PrivateTradingClient {
  // One apiKey per test: account-config / position-mode caches are bucketed
  // by apiKey, so don't hit someone else's warm cache
  keySeq += 1;
  return getAdapter(exchange).createPrivateClient(
    {
      exchange,
      apiKey: `k555-${exchange}-${keySeq}-${Date.now()}`,
      apiSecret: 's',
      passphrase: 'p',
      simulated: true,
    },
    {
      endpoints: { rest: `http://127.0.0.1:${port}` },
      preWriteReadTimeoutMs: TIMEOUT_MS,
    },
  );
}

const planReq = (exchange: 'okx' | 'bitget'): PlaceConditionalOrderRequest => ({
  ref: { exchange, marketType: 'perp', symbol: 'BTC-USDT-PERP' },
  side: 'sell',
  quantity: '0.01',
  trigger: { source: 'mark', price: '90000', direction: 'fallsTo' },
  execution: { type: 'market' },
  marginMode: 'cross',
  reduceOnly: true,
  clientOrderId: `hk555t${keySeq}`,
});

// —— Responses when every GET "answers normally" (used by the red-line group,
// so the flow definitely reaches the POST) ——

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

const isWrite = (m: string) => m === 'POST';

describe('shared deadline for pre-write reads (#555)', () => {
  describe('pre-read hangs → PreWriteTimeoutError near the deadline, POST never sent', () => {
    test('OKX placeConditionalOrder: all GETs black-holed', async () => {
      const peer = httpPeer(() => 'hang');
      const r = await outcome(
        client('okx', peer.port).placeConditionalOrder(planReq('okx')),
      );
      expect(r.kind).toBe('threw');
      if (r.kind !== 'threw') return;
      expect(r.error).toBeInstanceOf(PreWriteTimeoutError);
      // The subclass doesn't change the parent's basis: existing
      // RequestTimeoutError / NetworkError branches still hold
      expect(r.error).toBeInstanceOf(RequestTimeoutError);
      expect(r.error).toBeInstanceOf(NetworkError);
      expect(r.error).not.toBeInstanceOf(ExchangeUnavailableError);
      expect((r.error as RequestTimeoutError).timeoutMs).toBe(TIMEOUT_MS);
      // Shared deadline: after account/config is swallowed, positionMode
      // reads it again on a cold cache; with per-request timing this would be
      // 2-3 × TIMEOUT_MS
      expect(r.ms).toBeGreaterThanOrEqual(TIMEOUT_MS - 20);
      expect(r.ms).toBeLessThan(TIMEOUT_MS * 2);
      // Wait another deadline: no late POST underneath
      await Bun.sleep(TIMEOUT_MS * 2);
      expect(peer.log.filter((l) => isWrite(l.method))).toEqual([]);
      expect(peer.log.length).toBeGreaterThan(0);
    });

    test('OKX placeOrder: all GETs black-holed', async () => {
      const peer = httpPeer(() => 'hang');
      const r = await outcome(
        client('okx', peer.port).placeOrder({
          ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
          side: 'sell',
          type: 'market',
          quantity: '0.01',
          reduceOnly: true,
          clientOrderId: 'hk555po1',
        }),
      );
      expect(r.kind).toBe('threw');
      if (r.kind !== 'threw') return;
      expect(r.error).toBeInstanceOf(PreWriteTimeoutError);
      expect(r.ms).toBeLessThan(TIMEOUT_MS * 2);
      await Bun.sleep(TIMEOUT_MS * 2);
      expect(peer.log.filter((l) => isWrite(l.method))).toEqual([]);
    });

    test('OKX placeConditionalOrder: instruments fine, account/config black-holed (the fail-open path is also stopped)', async () => {
      const peer = httpPeer((_m, path) =>
        path === '/api/v5/public/instruments'
          ? { body: OKX_GET[path] }
          : 'hang',
      );
      const r = await outcome(
        client('okx', peer.port).placeConditionalOrder(planReq('okx')),
      );
      expect(r.kind).toBe('threw');
      if (r.kind !== 'threw') return;
      expect(r.error).toBeInstanceOf(PreWriteTimeoutError);
      expect(r.ms).toBeLessThan(TIMEOUT_MS * 2);
      await Bun.sleep(TIMEOUT_MS * 2);
      expect(peer.log.filter((l) => isWrite(l.method))).toEqual([]);
    });

    test('Bitget placeConditionalOrder: UTA probe passes, other GETs black-holed', async () => {
      // The first settings call is the UTA probe (no answer → throws
      // straight away, never reaching the instrument table); the next one is
      // position mode (fail-open) — it's what hangs when the instrument table
      // cache is warm. So the probe's answer leaves `holdMode` out: with it,
      // no second read is needed (#2598), nothing is left to hang on a warm
      // cache, and the POST rightly goes out
      let settings = 0;
      const peer = httpPeer((_m, path) => {
        if (path === '/api/v3/account/settings' && settings++ === 0) {
          return {
            body: {
              code: '00000',
              msg: 'success',
              data: { accountMode: 'unified' },
            },
          };
        }
        return 'hang';
      });
      const r = await outcome(
        client('bitget', peer.port).placeConditionalOrder(planReq('bitget')),
      );
      expect(r.kind).toBe('threw');
      if (r.kind !== 'threw') return;
      expect(r.error).toBeInstanceOf(PreWriteTimeoutError);
      expect(r.error).not.toBeInstanceOf(ExchangeUnavailableError);
      expect(r.ms).toBeGreaterThanOrEqual(TIMEOUT_MS - 20);
      expect(r.ms).toBeLessThan(TIMEOUT_MS * 2);
      await Bun.sleep(TIMEOUT_MS * 2);
      expect(peer.log.filter((l) => isWrite(l.method))).toEqual([]);
    });

    test('Bitget placeConditionalOrder: the UTA probe itself black-holed', async () => {
      const peer = httpPeer(() => 'hang');
      const r = await outcome(
        client('bitget', peer.port).placeConditionalOrder(planReq('bitget')),
      );
      expect(r.kind).toBe('threw');
      if (r.kind !== 'threw') return;
      expect(r.error).toBeInstanceOf(PreWriteTimeoutError);
      expect(r.ms).toBeLessThan(TIMEOUT_MS * 2);
      await Bun.sleep(TIMEOUT_MS * 2);
      expect(peer.log.filter((l) => isWrite(l.method))).toEqual([]);
    });
  });

  /**
   * Red line: pre-reads all answer normally, and after the POST goes out the
   * peer doesn't respond. The deadline has long passed several times over,
   * and the POST still hangs — its timeout belongs to the caller
   * (AdapterConfig.signal / upper-layer race); the adapter must not cut off
   * an order that's already out on the caller's behalf (accepted ≠ filled;
   * order timeout ≠ not placed).
   */
  describe('red line: the deadline does not cover the POST', () => {
    for (const [exchange, gets] of [
      ['okx', OKX_GET],
      ['bitget', BITGET_GET],
    ] as const) {
      test(`${exchange} placeConditionalOrder: a black-holed POST keeps hanging, not cut off by the pre-read deadline`, async () => {
        const peer = httpPeer((method, path) => {
          if (method === 'GET' && gets[path]) return { body: gets[path] };
          return 'hang';
        });
        const r = await outcome(
          client(exchange, peer.port).placeConditionalOrder(planReq(exchange)),
        );
        expect(r.kind).toBe('hung');
        expect(r.ms).toBeGreaterThan(TIMEOUT_MS * 4);
        // The POST really went out (otherwise "hanging" could be stuck
        // elsewhere)
        expect(peer.log.filter((l) => isWrite(l.method))).toHaveLength(1);
      });

      /**
       * #560 red line: the POST fails only after going out (here the peer
       * drops the connection after the deadline); even though the pre-read
       * deadline **has long expired** by then, what's thrown must never be
       * PreWriteTimeoutError — callers would record "definitely not placed"
       * in the ledger and resend with a new key, while this order may already
       * have reached the exchange. It must be a plain NetworkError (unknown).
       */
      test(`${exchange} placeConditionalOrder: disconnect after the POST is sent (deadline passed) → NetworkError, not PreWriteTimeoutError`, async () => {
        const peer = httpPeer((method, path) => {
          if (method === 'GET' && gets[path]) return { body: gets[path] };
          return { dropAfterMs: TIMEOUT_MS * 2 };
        });
        const r = await outcome(
          client(exchange, peer.port).placeConditionalOrder(planReq(exchange)),
        );
        expect(r.kind).toBe('threw');
        if (r.kind !== 'threw') return;
        expect(r.ms).toBeGreaterThan(TIMEOUT_MS);
        // At least one POST went out. Tested: 2 — when a reused keep-alive
        // connection is dropped by the peer without any bytes returned, Bun's
        // fetch resends the POST once on a new connection (same on both
        // exchanges; throws after ~2 × dropAfterMs). That's transport-layer
        // behavior unrelated to the deadline; this only guards "a failure
        // after the POST is out must not be reported as not placed"
        expect(
          peer.log.filter((l) => isWrite(l.method)).length,
        ).toBeGreaterThanOrEqual(1);
        expect(r.error).toBeInstanceOf(NetworkError);
        expect(r.error).not.toBeInstanceOf(PreWriteTimeoutError);
      });
    }
  });
});

/**
 * Deribit (#581): private writes are all GETs (JSON-RPC over HTTP), with
 * read vs write decided by method name — everything under `private/` except
 * `get_*` is a write (isDeribitWriteMethod). Reads before a write: cold
 * instrument metadata cache (public/get_instrument), cold token exchange
 * (public/auth), and looking up the order id by label for amends
 * (private/get_order_state_by_label). These used to carry no timeout at
 * all, so the write went out after the caller's race expired and released
 * the lock (all three reproduced by apps/api/scripts/probe-581-*.ts).
 */
describe('shared deadline for Deribit pre-write reads (#581)', () => {
  const DERIBIT_RESULTS: Record<string, unknown> = {
    'public/auth': { access_token: 't', scope: 'trade:read_write' },
    'public/get_instrument': {
      tick_size: 0.0005,
      min_trade_amount: 0.1,
      is_active: true,
      state: 'open',
    },
  };
  const deribitWrite = (path: string) => {
    const m = path.replace('/api/v2/', '');
    return m.startsWith('private/') && !m.startsWith('private/get_');
  };
  /**
   * Only the `slow` request hangs, other reads answer normally; write
   * requests get `writeReply`
   */
  function deribitPeer(slow: string, writeReply: Reply = 'hang') {
    return httpPeer((_m, path) => {
      const m = path.replace('/api/v2/', '');
      if (m === slow) return 'hang';
      if (deribitWrite(path)) return writeReply;
      if (m === 'private/get_order_state_by_label') {
        return {
          body: {
            jsonrpc: '2.0',
            result: [
              {
                order_id: 'd1',
                instrument_name: 'BTC-26DEC26-100000-C',
                order_state: 'open',
                direction: 'sell',
                order_type: 'limit',
                price: 0.5,
                amount: 0.1,
                filled_amount: 0,
                label: 'hk581',
                creation_timestamp: 0,
                last_update_timestamp: 0,
              },
            ],
          },
        };
      }
      return { body: { jsonrpc: '2.0', result: DERIBIT_RESULTS[m] ?? {} } };
    });
  }
  function deribitClient(port: number): PrivateTradingClient {
    keySeq += 1;
    return getAdapter('deribit').createPrivateClient(
      {
        exchange: 'deribit',
        apiKey: `k581-${keySeq}-${Date.now()}`,
        apiSecret: 's',
        simulated: true,
      },
      {
        endpoints: { rest: `http://127.0.0.1:${port}` },
        preWriteReadTimeoutMs: TIMEOUT_MS,
      },
    );
  }
  // One instrument name per test: instrument metadata is a module-level
  // cache (by environment + instrument name), so don't hit a warm cache
  let strike = 100_000;
  const ref = () => {
    strike += 1_000;
    return {
      exchange: 'deribit' as const,
      marketType: 'option' as const,
      symbol: `BTC-26DEC26-${strike}-C`,
    };
  };
  async function expectNoLateWrite(
    peer: Peer,
    p: Promise<unknown>,
    slowPath: string,
  ) {
    const r = await outcome(p);
    expect(r.kind).toBe('threw');
    if (r.kind !== 'threw') return;
    expect(r.error).toBeInstanceOf(PreWriteTimeoutError);
    expect(String((r.error as Error).message)).toContain(slowPath);
    expect(r.ms).toBeLessThan(TIMEOUT_MS * 2);
    await Bun.sleep(TIMEOUT_MS * 2);
    expect(peer.log.filter((l) => deribitWrite(l.path))).toEqual([]);
  }

  test('placeOrder: cold-cache instrument metadata hangs → PreWriteTimeoutError, private/buy not sent', async () => {
    const peer = deribitPeer('public/get_instrument');
    await expectNoLateWrite(
      peer,
      deribitClient(peer.port).placeOrder({
        ref: ref(),
        side: 'buy',
        type: 'limit',
        price: '0.5',
        quantity: '0.1',
        clientOrderId: 'hk581p',
      }),
      'public/get_instrument',
    );
  });

  test('cancelOrder: cold token exchange hangs → PreWriteTimeoutError, private/cancel not sent', async () => {
    const peer = deribitPeer('public/auth');
    await expectNoLateWrite(
      peer,
      deribitClient(peer.port).cancelOrder(ref(), { orderId: 'd1' }),
      'public/auth',
    );
  });

  test('amendOrder: order id lookup by label hangs → PreWriteTimeoutError, private/edit not sent', async () => {
    const peer = deribitPeer('private/get_order_state_by_label');
    await expectNoLateWrite(
      peer,
      deribitClient(peer.port).amendOrder({
        ref: ref(),
        clientOrderId: 'hk581',
        newPrice: '0.55',
      }),
      'private/get_order_state_by_label',
    );
  });

  // #667: cancel without an order id became "look up the order id by label
  // first, then private/cancel"; that extra read must also fall within the
  // deadline, or it's a cancel that goes out after the caller gave up
  test('cancelOrder (no order id): lookup by label hangs → PreWriteTimeoutError, private/cancel not sent', async () => {
    const peer = deribitPeer('private/get_order_state_by_label');
    await expectNoLateWrite(
      peer,
      deribitClient(peer.port).cancelOrder(ref(), { clientOrderId: 'hk581' }),
      'private/get_order_state_by_label',
    );
  });

  test('red line: a write request that hangs after being sent is not cut off by the pre-read deadline', async () => {
    const peer = deribitPeer('none');
    const r = await outcome(
      deribitClient(peer.port).placeOrder({
        ref: ref(),
        side: 'buy',
        type: 'limit',
        price: '0.5',
        quantity: '0.1',
        clientOrderId: 'hk581r',
      }),
    );
    expect(r.kind).toBe('hung');
    expect(r.ms).toBeGreaterThan(TIMEOUT_MS * 4);
    expect(peer.log.filter((l) => deribitWrite(l.path))).toHaveLength(1);
  });

  test('red line: disconnect after the write request is sent (deadline passed) → NetworkError, not PreWriteTimeoutError', async () => {
    const peer = deribitPeer('none', { dropAfterMs: TIMEOUT_MS * 2 });
    const r = await outcome(
      deribitClient(peer.port).cancelOrder(ref(), { orderId: 'd1' }),
    );
    expect(r.kind).toBe('threw');
    if (r.kind !== 'threw') return;
    expect(r.ms).toBeGreaterThan(TIMEOUT_MS);
    expect(r.error).toBeInstanceOf(NetworkError);
    expect(r.error).not.toBeInstanceOf(PreWriteTimeoutError);
  });
});
