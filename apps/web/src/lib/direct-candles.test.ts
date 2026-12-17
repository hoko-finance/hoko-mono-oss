import { beforeEach, describe, expect, test } from 'bun:test';
import type { Candle } from '@hoko/schemas';
import {
  DIRECT_MAX_FAILURES,
  resetDirectCandles,
  withDirectHistory,
} from './direct-candles';

const API_BAR: Candle = {
  ts: 1,
  open: '1',
  high: '1',
  low: '1',
  close: '1',
  volume: '1',
};
const BEFORE = 1_780_000_000_000;

beforeEach(() => resetDirectCandles());

function harness(
  ctx: { exchange: string; simulated: boolean },
  reply: () => Response | Promise<Response>,
) {
  const apiCalls: unknown[] = [];
  const directCalls: { url: string; init?: RequestInit }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    directCalls.push({ url, init });
    return reply();
  }) as unknown as typeof fetch;
  const get = withDirectHistory(
    { ...ctx, priceType: 'last' },
    async (a) => {
      apiCalls.push(a);
      return [API_BAR];
    },
    { fetch: fetchFn, timeoutMs: 50 },
  );
  return { get, apiCalls, directCalls };
}

const okxPage = () =>
  new Response(
    JSON.stringify({
      code: '0',
      data: [
        [String(BEFORE - 3_600_000), '2', '3', '1', '2', '5', '0.05', '9', '1'],
      ],
    }),
  );

describe('withDirectHistory', () => {
  test('the latest page (no before) stays on the api', async () => {
    const h = harness({ exchange: 'okx', simulated: false }, okxPage);
    await h.get({ symbol: 'BTC-USDT-PERP', interval: '1H', limit: 300 });
    expect(h.apiCalls).toHaveLength(1);
    expect(h.directCalls).toHaveLength(0);
  });

  test('a history page goes to the exchange, no cookies, no referrer', async () => {
    const h = harness({ exchange: 'okx', simulated: true }, okxPage);
    const out = await h.get({
      symbol: 'BTC-USDT-PERP',
      interval: '1H',
      limit: 300,
      before: BEFORE,
    });
    expect(h.apiCalls).toHaveLength(0);
    expect(out.map((k) => k.volume)).toEqual(['0.05']);
    const init = h.directCalls[0]?.init;
    expect(init?.credentials).toBe('omit');
    expect(init?.referrerPolicy).toBe('no-referrer');
    expect(init?.headers).toEqual({ 'x-simulated-trading': '1' });
  });

  test('Bitget demo: the api (no direct request)', async () => {
    const h = harness({ exchange: 'bitget', simulated: true }, okxPage);
    await h.get({
      symbol: 'BTC-USDT-PERP',
      interval: '1H',
      limit: 100,
      before: BEFORE,
    });
    expect(h.directCalls).toHaveLength(0);
    expect(h.apiCalls).toHaveLength(1);
  });

  test('a failure falls back to the api for that page', async () => {
    for (const reply of [
      () => new Response('', { status: 429 }),
      () => new Response(JSON.stringify({ code: '50011', msg: 'busy' })),
      () => Promise.reject(new TypeError('Failed to fetch')),
    ]) {
      resetDirectCandles();
      const h = harness({ exchange: 'okx', simulated: false }, reply);
      const out = await h.get({
        symbol: 'BTC-USDT-PERP',
        interval: '1H',
        limit: 300,
        before: BEFORE,
      });
      expect(out).toEqual([API_BAR]);
      expect(h.apiCalls).toHaveLength(1);
    }
  });

  test('a timeout falls back to the api', async () => {
    // A fetch that only ends when the abort signal fires
    const slow = withDirectHistory(
      { exchange: 'okx', simulated: false, priceType: 'last' },
      async () => [API_BAR],
      {
        timeoutMs: 20,
        fetch: ((_u: string, init?: RequestInit) =>
          new Promise((_, reject) =>
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('timeout', 'TimeoutError')),
            ),
          )) as unknown as typeof fetch,
      },
    );
    expect(
      await slow({
        symbol: 'BTC-USDT-PERP',
        interval: '1H',
        limit: 300,
        before: BEFORE,
      }),
    ).toEqual([API_BAR]);
  });

  test(`after ${DIRECT_MAX_FAILURES} failures in a row the pair stops trying`, async () => {
    const h = harness({ exchange: 'okx', simulated: false }, () =>
      Promise.reject(new TypeError('Failed to fetch')),
    );
    const page = {
      symbol: 'BTC-USDT-PERP',
      interval: '1H',
      limit: 300,
      before: BEFORE,
    };
    for (let i = 0; i < DIRECT_MAX_FAILURES + 2; i++) await h.get(page);
    expect(h.directCalls).toHaveLength(DIRECT_MAX_FAILURES);
    expect(h.apiCalls).toHaveLength(DIRECT_MAX_FAILURES + 2);
    // Another environment is counted apart
    const demo = harness({ exchange: 'okx', simulated: true }, okxPage);
    await demo.get(page);
    expect(demo.directCalls).toHaveLength(1);
  });

  test('a success resets the count', async () => {
    let fail = true;
    const h = harness({ exchange: 'okx', simulated: false }, () =>
      fail ? Promise.reject(new TypeError('x')) : okxPage(),
    );
    const page = {
      symbol: 'BTC-USDT-PERP',
      interval: '1H',
      limit: 300,
      before: BEFORE,
    };
    for (let i = 0; i < DIRECT_MAX_FAILURES - 1; i++) await h.get(page);
    fail = false;
    await h.get(page);
    fail = true;
    for (let i = 0; i < DIRECT_MAX_FAILURES - 1; i++) await h.get(page);
    fail = false;
    await h.get(page);
    expect(h.directCalls).toHaveLength(2 * DIRECT_MAX_FAILURES);
  });
});
