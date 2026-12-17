import { afterEach, describe, expect, test } from 'bun:test';
import type { Candle, InstrumentRef } from '@hoko/schemas';
import { BitgetPublicMarketClient } from './bitget/rest';
import { OkxPublicMarketClient } from './okx/rest';

/**
 * Candle WS (#601). The live smoke test is conformance/candles-ws-smoke.ts;
 * here a fake exchange locks in three things learned the hard way on live
 * connections that wouldn't error if they regressed:
 * - OKX candles must be subscribed on the **business** connection
 *   (subscribed on public, the exchange just returns an error and pushes
 *   nothing);
 * - Bitget's routing key must include the interval, or 1m / 5m streams of
 *   the same instrument cross over;
 * - Bitget's first snapshot frame carries hundreds of historical candles;
 *   only the latest may be pushed.
 */

const ref: InstrumentRef = {
  exchange: 'okx',
  marketType: 'perp',
  symbol: 'BTC-USDT-PERP',
};

type Sock = { send(data: string): void };

function fakeExchange() {
  const paths: string[] = [];
  const subs: unknown[] = [];
  const socks: Sock[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (req, srv) => {
      paths.push(new URL(req.url).pathname);
      return srv.upgrade(req) ? undefined : new Response('no', { status: 400 });
    },
    websocket: {
      open(ws) {
        socks.push(ws);
      },
      message(_ws, raw) {
        const text = String(raw);
        if (text === 'ping') return;
        const msg = JSON.parse(text) as { op?: string; args?: unknown[] };
        if (msg.op === 'subscribe') subs.push(...(msg.args ?? []));
      },
    },
  });
  return {
    base: `ws://127.0.0.1:${server.port}`,
    paths,
    subs,
    push: (frame: unknown) => {
      for (const s of socks) s.send(JSON.stringify(frame));
    },
    stop: () => server.stop(true),
  };
}

async function until(cond: () => boolean, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('until: timed out');
    await Bun.sleep(10);
  }
}

function collect(sub: AsyncIterable<Candle>) {
  const out: Candle[] = [];
  void (async () => {
    for await (const c of sub) out.push(c);
  })();
  return out;
}

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup) fn();
  cleanup = [];
});

describe('OKX watchCandles', () => {
  test('subscribes on the business connection (derived from the public URL); pushed rows map to unified Candle', async () => {
    const ex = fakeExchange();
    const client = new OkxPublicMarketClient({
      endpoints: { ws: `${ex.base}/ws/v5/public` },
    });
    cleanup.push(ex.stop, () => void client.close());
    const sub = client.watchCandles(ref, '15m');
    const got = collect(sub);
    await until(() => ex.subs.length === 1);
    expect(ex.paths).toEqual(['/ws/v5/business']);
    expect(ex.subs).toEqual([
      { channel: 'candle15m', instId: 'BTC-USDT-SWAP' },
    ]);
    ex.push({
      arg: { channel: 'candle15m', instId: 'BTC-USDT-SWAP' },
      data: [
        ['1790500000000', '1', '2', '0.5', '1.5', '100', '0.25', '21000', '0'],
      ],
    });
    await until(() => got.length === 1);
    expect(got[0]).toMatchObject({
      ts: 1790500000000,
      open: '1',
      close: '1.5',
    });
    sub.unsubscribe();
  });
});

describe('Bitget watchCandles', () => {
  const bref: InstrumentRef = { ...ref, exchange: 'bitget' };
  const arg = (interval: string) => ({
    instType: 'usdt-futures',
    topic: 'kline',
    symbol: 'BTCUSDT',
    interval,
  });
  const row = (start: number) => ({
    start: String(start),
    open: '1',
    high: '2',
    low: '0.5',
    close: String(start),
    volume: '3',
    turnover: '4',
  });

  test('subscription carries the interval; snapshot pushes only the latest bar, update pushes all; 1m and 5m do not mix', async () => {
    const ex = fakeExchange();
    const client = new BitgetPublicMarketClient({
      endpoints: { ws: ex.base },
    });
    cleanup.push(ex.stop, () => void client.close());
    const m1 = collect(client.watchCandles(bref, '1m'));
    const m5 = collect(client.watchCandles(bref, '5m'));
    await until(() => ex.subs.length === 2);
    expect(ex.subs).toEqual([arg('1m'), arg('5m')]);

    // First frame: a whole stretch of history (hundreds in testing); only the
    // last one should be pushed
    ex.push({
      action: 'snapshot',
      arg: arg('1m'),
      data: [row(60_000), row(120_000), row(180_000)],
    });
    ex.push({ action: 'update', arg: arg('5m'), data: [row(300_000)] });
    await until(() => m1.length === 1 && m5.length === 1);
    expect(m1.map((c) => c.ts)).toEqual([180_000]);
    expect(m5.map((c) => c.ts)).toEqual([300_000]);

    ex.push({ action: 'update', arg: arg('1m'), data: [row(240_000)] });
    await until(() => m1.length === 2);
    expect(m1.map((c) => c.ts)).toEqual([180_000, 240_000]);
    expect(m5).toHaveLength(1);
  });
});
