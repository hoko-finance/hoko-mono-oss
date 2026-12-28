import { beforeEach, describe, expect, test } from 'bun:test';
import type { Candle } from '@hoko/schemas';
import {
  DIRECT_MAX_FAILURES,
  directHistoryConcurrency,
  REST_MS,
  resetDirectCandles,
  THROTTLE_RETRIES,
  withDirectHistory,
} from './direct-candles';
import type { Pacer } from './direct-pace';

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
  const pauses: number[] = [];
  const reports: { event: string; props: Record<string, unknown> }[] = [];
  const clock = { now: 0 };
  // Turns come at once here; the pacing itself is direct-pace.test.ts
  const pacer: Pacer = {
    turn: async () => {},
    pause: async (_q, ms) => {
      pauses.push(ms);
    },
  };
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
    {
      fetch: fetchFn,
      timeoutMs: 50,
      pacer,
      now: () => clock.now,
      report: (event, props) => reports.push({ event, props }),
    },
  );
  return { get, apiCalls, directCalls, pauses, reports, clock };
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

const PAGE = {
  symbol: 'BTC-USDT-PERP',
  interval: '1H',
  limit: 300,
  before: BEFORE,
};
const LIVE = { exchange: 'okx', simulated: false };
const offline = () => Promise.reject(new TypeError('Failed to fetch'));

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
      () => new Response('', { status: 503 }),
      () => new Response('<html>'),
      () => new Response(JSON.stringify({ code: '51001', msg: 'no such' })),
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

  test(`after ${DIRECT_MAX_FAILURES} failures in a row the pair rests`, async () => {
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

  test('a 429 is waited out and asked again directly, not sent to the api', async () => {
    for (const busy of [
      () => new Response('', { status: 429 }),
      // OKX may answer 200 with its throttle code
      () => new Response(JSON.stringify({ code: '50011', msg: 'busy' })),
    ]) {
      resetDirectCandles();
      let left = 2;
      const h = harness(LIVE, () => (left-- > 0 ? busy() : okxPage()));
      const out = await h.get(PAGE);
      expect(out.map((k) => k.volume)).toEqual(['0.05']);
      expect(h.directCalls).toHaveLength(3);
      expect(h.apiCalls).toHaveLength(0);
      // Longer each time, and nothing to report: the page never fell back
      expect(h.pauses).toEqual([300, 600]);
      expect(h.reports).toEqual([]);
    }
  });

  test('many pages throttled at once do not stop direct requests (#2602)', async () => {
    // Every page's first try is refused, as when three windows open together
    let refused = 0;
    const h = harness(LIVE, () =>
      refused++ < 24 ? new Response('', { status: 429 }) : okxPage(),
    );
    const wide = directHistoryConcurrency({ ...LIVE, priceType: 'last' }, 2);
    await Promise.all(Array.from({ length: 24 }, () => h.get(PAGE)));
    expect(h.apiCalls).toHaveLength(0);
    expect(wide()).toBe(4);
  });

  test('still throttled after every retry: that page goes to the api', async () => {
    const h = harness(LIVE, () => new Response('', { status: 429 }));
    expect(await h.get(PAGE)).toEqual([API_BAR]);
    expect(h.directCalls).toHaveLength(THROTTLE_RETRIES + 1);
    expect(h.apiCalls).toHaveLength(1);
  });

  test('a rest ends: one page tries again, the others stay on the api', async () => {
    let up = false;
    const h = harness(LIVE, () => (up ? okxPage() : offline()));
    const width = directHistoryConcurrency({ ...LIVE, priceType: 'last' }, 2);
    for (let i = 0; i < DIRECT_MAX_FAILURES; i++) await h.get(PAGE);
    expect(width()).toBe(2);
    h.directCalls.length = 0;

    // Over, but still unreachable: a single try, and a rest twice as long
    h.clock.now = REST_MS;
    await Promise.all([h.get(PAGE), h.get(PAGE), h.get(PAGE)]);
    expect(h.directCalls).toHaveLength(1);
    h.clock.now = REST_MS + 2 * REST_MS - 1;
    await h.get(PAGE);
    expect(h.directCalls).toHaveLength(1);

    // Reachable again: everything goes direct from here
    up = true;
    h.clock.now += 1;
    h.apiCalls.length = 0;
    await h.get(PAGE);
    expect(width()).toBe(4);
    await Promise.all([h.get(PAGE), h.get(PAGE)]);
    expect(h.directCalls).toHaveLength(4);
    expect(h.apiCalls).toHaveLength(0);
  });

  test('pages queued when the pair starts resting go to the api without a try', async () => {
    const gates: (() => void)[] = [];
    let tries = 0;
    const get = withDirectHistory(
      { ...LIVE, priceType: 'last' },
      async () => [API_BAR],
      {
        fetch: (async () => {
          tries++;
          return offline();
        }) as unknown as typeof fetch,
        pacer: {
          turn: () => new Promise<void>((r) => gates.push(r)),
          pause: async () => {},
        },
        report: () => {},
      },
    );
    const pages = Array.from({ length: 8 }, () => get(PAGE));
    for (const open of gates.slice(0, DIRECT_MAX_FAILURES)) {
      open();
      await Bun.sleep(0);
    }
    for (const open of gates.slice(DIRECT_MAX_FAILURES)) open();
    expect(await Promise.all(pages)).toEqual(pages.map(() => [API_BAR]));
    expect(tries).toBe(DIRECT_MAX_FAILURES);
  });

  test('the reason is reported once, without the contract', async () => {
    const h = harness(LIVE, offline);
    await h.get(PAGE);
    await h.get({ ...PAGE, symbol: 'ETH-USDT-PERP' });
    expect(h.reports).toEqual([
      {
        event: 'direct_history_fallback',
        props: { exchange: 'okx', simulated: false, reason: 'network' },
      },
    ]);
    resetDirectCandles();
    const busy = harness(LIVE, () => new Response('', { status: 503 }));
    await busy.get(PAGE);
    expect(busy.reports.map((r) => r.props)).toEqual([
      {
        exchange: 'okx',
        simulated: false,
        reason: 'http_error',
        http_status: 503,
      },
    ]);
  });
});
