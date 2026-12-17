import { describe, expect, test } from 'bun:test';
import { OkxPublicWs } from './ws-public';

/**
 * #621: "unsubscribe → resubscribe" of the same topic within one flush window
 * must reach the exchange in the same order, unsubscribe → subscribe
 * (ending subscribed). Before the single queue, flush sent all subscribes
 * and then all unsubscribes, ending unsubscribed while local topics recorded
 * it as subscribed — the stream went silent until the next reconnect.
 */

/**
 * Fake exchange: records each received op and args; sends no business
 * frames
 */
function fakeExchange() {
  const received: {
    op: string;
    args: { channel: string; instId?: string }[];
  }[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (req, srv) =>
      srv.upgrade(req) ? undefined : new Response('nope', { status: 400 }),
    websocket: {
      message(_ws, msg) {
        const text = typeof msg === 'string' ? msg : msg.toString();
        if (text === 'ping') return;
        received.push(JSON.parse(text));
      },
    },
  });
  return {
    url: `ws://127.0.0.1:${server.port}`,
    received,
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

describe('OKX public WS send queue (#621)', () => {
  test('unsubscribe then resubscribe the same topic within one window: sent in the order unsubscribe → subscribe', async () => {
    const ex = fakeExchange();
    const ws = new OkxPublicWs(ex.url);
    try {
      const a = { channel: 'tickers', instId: 'A-USDT-SWAP' };
      const b = { channel: 'tickers', instId: 'B-USDT-SWAP' };
      // First let the connection open and subscribe A (first connect's onOpen
      // replays the whole table)
      const offA = ws.subscribe(a, () => {});
      await until(() => ex.received.some((m) => m.op === 'subscribe'));
      const before = ex.received.length;

      // Within one tick: subscribe B → unsubscribe B → subscribe B again (the
      // shape of the resilientPump rebuild path)
      const offB1 = ws.subscribe(b, () => {});
      offB1();
      const offB2 = ws.subscribe(b, () => {});

      await until(() => ex.received.length >= before + 3);
      const ops = ex.received
        .slice(before)
        .filter((m) => m.args.some((x) => x.instId === b.instId))
        .map((m) => m.op);
      expect(ops).toEqual(['subscribe', 'unsubscribe', 'subscribe']);

      offB2();
      offA();
    } finally {
      ws.close();
      ex.stop();
    }
  });
});
