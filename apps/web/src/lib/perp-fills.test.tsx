import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { setupDom } from '../test/dom';

// With AUTH_ENABLED apiFetch first gets a Privy token, and without a Privy
// bridge it waits forever (same as perp-price-band-reject.test.tsx)
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const { usePerpFills } = await import('./perp-orders');

setupDom();

const DAY = 24 * 60 * 60_000;
const START = Date.UTC(2026, 11, 28, 6, 4);

let limited = false;
let asked: number[] = [];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        'http://localhost',
      );
      if (!url.pathname.endsWith('/perps/fills')) return json([]);
      asked.push(Number(url.searchParams.get('sinceTs')));
      return limited
        ? json({ error: 'rate_limited' }, 429)
        : json({ fills: [{ fillId: 'f1' }], everFilled: true });
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  limited = false;
  asked = [];
  setSystemTime(new Date(START));
});
afterEach(() => {
  setSystemTime();
});

function setup() {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(() => usePerpFills('bitget', 'BTC-USDT-PERP'), {
    wrapper,
  });
  return { client, ...hook };
}

const ids = (q: { data?: unknown }) =>
  (q.data as { fills: { fillId: string }[] } | undefined)?.fills.map(
    (f) => f.fillId,
  );

describe('usePerpFills (#2595)', () => {
  test('a refused request keeps the markers, also once the window has rolled', async () => {
    const { result, rerender, unmount } = setup();
    await waitFor(() => expect(ids(result.current)).toEqual(['f1']));

    limited = true;
    // Past the 5 minute mark the window start used to be floored to
    setSystemTime(new Date(START + 6 * 60_000));
    rerender();
    expect(ids(result.current)).toEqual(['f1']);
    await act(async () => {
      // Its own answer: the hook only re-renders for fields it has read
      expect((await result.current.refetch()).isError).toBe(true);
    });
    expect(ids(result.current)).toEqual(['f1']);
    unmount();
  });

  test('each request asks for the 24h before it', async () => {
    const { result, unmount } = setup();
    await waitFor(() => expect(ids(result.current)).toEqual(['f1']));
    setSystemTime(new Date(START + 6 * 60_000));
    await act(async () => {
      await result.current.refetch();
    });
    expect(asked).toEqual([START - DAY, START + 6 * 60_000 - DAY]);
    unmount();
  });

  test('polls every 30s: 18 charts stay far under the server limit', async () => {
    const { client, result, unmount } = setup();
    await waitFor(() => expect(ids(result.current)).toEqual(['f1']));
    const query = client.getQueryCache().find({
      queryKey: ['perp-fills'],
      exact: false,
    });
    expect(query?.observers[0]?.options.refetchInterval).toBe(30_000);
    unmount();
  });
});
