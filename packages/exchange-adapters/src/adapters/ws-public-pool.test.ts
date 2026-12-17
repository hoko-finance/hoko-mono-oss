import { describe, expect, test } from 'bun:test';
import {
  MAX_TOPICS_PER_CONN as BITGET_MAX,
  BitgetPublicWs,
} from './bitget/ws-public';
import { MAX_TOPICS_PER_CONN as OKX_MAX, OkxPublicWs } from './okx/ws-public';

/**
 * Wiring of both exchanges' public WS pools (Issue #385): subscriptions
 * exceed the per-connection cap → unsubscribe down to empty → the exchange
 * side really sees that connection close, while the other is unaffected.
 * The pool's own decisions (labels, hysteresis, keeping the last one) are
 * tested with fake connections in core/ws-pool.test.ts; this only proves
 * both adapters really report unsubscribes to the pool and the pool closes
 * the real socket.
 */

const IDLE_MS = 100;

/** Fake exchange: only records connection opens/closes, no business frames */
function fakeExchange() {
  let opened = 0;
  let closed = 0;
  const server = Bun.serve({
    port: 0,
    fetch: (req, srv) =>
      srv.upgrade(req) ? undefined : new Response('nope', { status: 400 }),
    websocket: {
      open() {
        opened += 1;
      },
      close() {
        closed += 1;
      },
      message() {},
    },
  });
  return {
    url: `ws://127.0.0.1:${server.port}`,
    get opened() {
      return opened;
    },
    get closed() {
      return closed;
    },
    stop: () => server.stop(true),
  };
}

async function until(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('until: timed out');
    await Bun.sleep(10);
  }
}

interface PublicWs {
  subscribe(arg: never, handler: never): () => void;
  close(): void;
}

const cases: {
  name: string;
  max: number;
  make: (url: string) => PublicWs;
  arg: (i: number) => unknown;
}[] = [
  {
    name: 'okx',
    max: OKX_MAX,
    make: (url) => new OkxPublicWs(url, { idleReapMs: IDLE_MS }) as PublicWs,
    arg: (i) => ({ channel: 'tickers', instId: `X${i}-USDT-SWAP` }),
  },
  {
    name: 'bitget',
    max: BITGET_MAX,
    make: (url) => new BitgetPublicWs(url, { idleReapMs: IDLE_MS }) as PublicWs,
    arg: (i) => ({
      instType: 'usdt-futures',
      topic: 'ticker',
      symbol: `X${i}`,
    }),
  },
];

describe.each(cases)('$name public WS pool', ({ max, make, arg }) => {
  const subscribe = (ws: PublicWs, i: number) =>
    ws.subscribe(arg(i) as never, (() => {}) as never);

  test('overflow connection unsubscribed to empty → closed, the other one kept', async () => {
    const ex = fakeExchange();
    const ws = make(ex.url);
    for (let i = 0; i < max; i++) subscribe(ws, i);
    const unsubOverflow = subscribe(ws, max);
    await until(() => ex.opened === 2);

    unsubOverflow();
    await until(() => ex.closed === 1, IDLE_MS * 20);
    // Wait another window: confirm the remaining one isn't closed along with it
    await Bun.sleep(IDLE_MS * 2);
    expect(ex.closed).toBe(1);
    expect(ex.opened).toBe(2);
    ws.close();
    ex.stop();
  });

  test('"unsubscribe one, subscribe one" within the window neither closes a connection nor opens a new one', async () => {
    const ex = fakeExchange();
    const ws = make(ex.url);
    for (let i = 0; i < max; i++) subscribe(ws, i);
    const unsubOverflow = subscribe(ws, max);
    await until(() => ex.opened === 2);

    unsubOverflow();
    subscribe(ws, max + 1);
    await Bun.sleep(IDLE_MS * 3);
    expect(ex.closed).toBe(0);
    expect(ex.opened).toBe(2);
    ws.close();
    ex.stop();
  });
});
