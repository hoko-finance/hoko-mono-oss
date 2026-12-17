/**
 * Request routing for the in-page live / paper switch (#2349), driven
 * through the real `apiFetch` path (`apiFetchWith`: edition headers, trace
 * id, auth, 401 resend) with `fetch` faked, so what is asserted is what
 * would leave the page.
 *
 * The four page kinds the issue names, each from the same inputs the page
 * itself resolves its mode from (`resolveTradeMode(paperHost, flag)`):
 * - live host, never switched;
 * - live host, switched to paper (the only one that rewrites);
 * - paper host (`paper.*`): `/api` already is the paper api;
 * - paper-only build: paper on any host (`IS_PAPER_HOST` is true there).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from 'bun:test';
import { PAPER_ONLY_BUILD, TRADE_MODE_HEADER } from '@hoko/schemas';
import { api, apiFetchWith } from './api';
import {
  type ApiRouting,
  apiRoutingFor,
  marketWsPath,
  PAGE_API_ROUTING,
  routeApiInput,
} from './api-routing';
import {
  IS_PAPER_MODE,
  IS_PAPER_ON_LIVE_HOST,
  resolveTradeMode,
} from './paper-mode';
import { providePrivyTokenSource } from './privy-token';

/** A page on `paperHost` with `flag` in storage, resolved as the page does */
function page(paperHost: boolean, flag: string | null): ApiRouting {
  return apiRoutingFor(paperHost, resolveTradeMode(paperHost, flag));
}

const LIVE = page(false, null);
const SWITCHED = page(false, 'paper');
const PAPER_HOST = page(true, null);
// The paper-only build resolves `IS_PAPER_HOST` true on any hostname; a
// stray switch flag left in storage must not change anything there
const PAPER_ONLY = page(true, 'paper');

interface Sent {
  url: string;
  mode: string | null;
}
let sent: Sent[] = [];
const realFetch = globalThis.fetch;

beforeAll(() => {
  // When the run has auth on (VITE_PRIVY_APP_ID in the env), the token
  // source must answer, or every request waits out the 8s token cap.
  // Resolving it is harmless to other files: it is a one-shot promise
  // nobody else in the run waits on
  providePrivyTokenSource(async () => 'test-token');
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    sent.push({ url, mode: new Headers(init?.headers).get(TRADE_MODE_HEADER) });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
});
afterEach(() => {
  sent = [];
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

async function send(routing: ApiRouting, path: string): Promise<Sent> {
  await apiFetchWith(routing, path);
  const last = sent.at(-1);
  if (!last) throw new Error('nothing sent');
  return last;
}

describe('the four page kinds', () => {
  test('resolved modes', () => {
    expect(LIVE).toEqual({ mode: 'live', paperOnLiveHost: false });
    expect(SWITCHED).toEqual({ mode: 'paper', paperOnLiveHost: true });
    expect(PAPER_HOST).toEqual({ mode: 'paper', paperOnLiveHost: false });
    expect(PAPER_ONLY).toEqual({ mode: 'paper', paperOnLiveHost: false });
  });

  test('live, not switched: everything on /api, mode live', async () => {
    expect(await send(LIVE, '/api/perps/orders?accountId=1')).toEqual({
      url: '/api/perps/orders?accountId=1',
      mode: 'live',
    });
    expect(await send(LIVE, '/api/preferences/chart-states')).toEqual({
      url: '/api/preferences/chart-states',
      mode: 'live',
    });
  });

  test('live, switched: trading to /api-paper, the rest stays', async () => {
    for (const path of [
      '/api/perps/orders?accountId=1',
      '/api/positions',
      '/api/options/settlements',
      '/api/exchange-accounts',
      '/api/templates/adhoc',
      '/api/trade-notes',
      '/api/markets/perps',
      '/api/onboarding',
      '/api/copy-trading',
      '/api/paper/ensure',
      '/api/platform/status',
      // #2362: the in-site list / unread count, mark-read, price alerts
      '/api/notifications?limit=20',
      '/api/notifications?group=price&limit=1',
      '/api/notifications/read',
      '/api/price-alerts',
      '/api/price-alerts/abc/pause',
      '/api/price-alerts/import',
      // #2368: chart state (drawings, layouts, chart preferences)
      '/api/preferences/chart-states?keys=prefs:v1',
    ]) {
      expect(await send(SWITCHED, path)).toEqual({
        url: path.replace(/^\/api/, '/api-paper'),
        mode: 'paper',
      });
    }
    for (const path of [
      // The rest of the split `/preferences` (#2368)
      '/api/preferences',
      '/api/preferences/language',
      '/api/preferences/watchlist',
      '/api/preferences/watchlist/groups/g1',
      '/api/market-data/keys',
      // Channel settings under the split `/notifications` (#2362)
      '/api/notifications/preferences',
      '/api/notifications/subscriptions',
      '/api/notifications/telegram',
      '/api/notifications/telegram/link-code',
      '/api/notifications/telegram/abc',
      '/api/notifications/test',
      '/api/trade-playbooks',
      '/api/api-keys',
      '/api/time',
      // A hosted route: not in the open table, resolves to shared — the
      // switch's own gate must keep answering from the live api
      '/api/paper-switch/access',
    ]) {
      expect(await send(SWITCHED, path)).toEqual({ url: path, mode: 'paper' });
    }
  });

  test('paper host: never rewritten, mode paper', async () => {
    expect(await send(PAPER_HOST, '/api/perps/orders')).toEqual({
      url: '/api/perps/orders',
      mode: 'paper',
    });
    expect(await send(PAPER_HOST, '/api/paper/ensure')).toEqual({
      url: '/api/paper/ensure',
      mode: 'paper',
    });
  });

  test('paper-only build: never rewritten, mode paper', async () => {
    expect(await send(PAPER_ONLY, '/api/positions')).toEqual({
      url: '/api/positions',
      mode: 'paper',
    });
  });

  test('the hc client paths come through as /api strings', async () => {
    // What the clients actually hand apiFetch: if hono ever started
    // passing something else, the routing would silently stop applying
    await api.positions.fills.$get({ query: { symbol: 'BTC' } });
    const url = sent.at(-1)?.url ?? '';
    expect(url).toBe('/api/positions/fills?symbol=BTC');
    expect(routeApiInput(url, SWITCHED)).toBe(
      '/api-paper/positions/fills?symbol=BTC',
    );
    // An empty query still leaves a bare `?` on the path
    await api.positions.fills.$get({ query: {} });
    expect(routeApiInput(sent.at(-1)?.url ?? '', SWITCHED)).toBe(
      '/api-paper/positions/fills?',
    );
  });
});

describe('notifications and price alerts through the hc client (#2362)', () => {
  // The real client calls lib/notification-feed.ts and
  // lib/price-alerts/transport.ts make, so a renamed route or a client that
  // bypasses apiFetch shows up here rather than as a live list in paper
  async function last(): Promise<string> {
    return routeApiInput(sent.at(-1)?.url ?? '', SWITCHED) as string;
  }

  test('list, unread, mark-read and alerts go to /api-paper', async () => {
    await api.notifications.$get({ query: { limit: '20' } });
    expect(await last()).toBe('/api-paper/notifications?limit=20');
    await api.notifications.read.$post({ json: {} });
    expect(await last()).toBe('/api-paper/notifications/read');
    await api['price-alerts'].$get();
    expect(await last()).toBe('/api-paper/price-alerts');
    await api['price-alerts'][':id'].pause.$post({ param: { id: 'a1' } });
    expect(await last()).toBe('/api-paper/price-alerts/a1/pause');
  });

  test('channel settings stay on /api', async () => {
    await api.notifications.telegram.$get();
    expect(await last()).toBe('/api/notifications/telegram');
    await api.notifications.telegram['link-code'].$post();
    expect(await last()).toBe('/api/notifications/telegram/link-code');
    await api.notifications.test.$post();
    expect(await last()).toBe('/api/notifications/test');
    // lib/notifications.ts and sw.ts call these with a bare fetch, outside
    // apiFetch; were they ever moved onto it, they must still stay on live
    for (const path of [
      '/api/notifications/subscriptions',
      '/api/notifications/preferences',
    ]) {
      expect(routeApiInput(path, SWITCHED)).toBe(path);
    }
  });

  test('paper host and paper-only build: never rewritten', () => {
    for (const routing of [PAPER_HOST, PAPER_ONLY, LIVE]) {
      expect(routeApiInput('/api/notifications?limit=20', routing)).toBe(
        '/api/notifications?limit=20',
      );
      expect(routeApiInput('/api/price-alerts', routing)).toBe(
        '/api/price-alerts',
      );
    }
  });
});

describe('preferences through the hc client (#2368)', () => {
  // The calls lib/vela/chart-remote.ts and lib/markets/state.ts make for
  // chart state, and the watchlist / language ones that must stay on live
  async function last(routing: ApiRouting = SWITCHED): Promise<string> {
    return routeApiInput(sent.at(-1)?.url ?? '', routing) as string;
  }

  test('chart state goes to /api-paper, reads and writes', async () => {
    await api.preferences['chart-states'].$get({
      query: { keys: 'drawings:v2:live:BTC-USDT-PERP,indicators:v1' },
    });
    expect(await last()).toBe(
      `/api-paper/preferences/chart-states?keys=${encodeURIComponent(
        'drawings:v2:live:BTC-USDT-PERP,indicators:v1',
      )}`,
    );
    await api.preferences['chart-states'].$put({
      json: { key: 'layout:v1', value: null },
    });
    expect(await last()).toBe('/api-paper/preferences/chart-states');
  });

  test('language and the watchlist stay on /api', async () => {
    await api.preferences.$get();
    expect(await last()).toBe('/api/preferences');
    await api.preferences.language.$put({ json: { lang: 'en' } });
    expect(await last()).toBe('/api/preferences/language');
    await api.preferences.watchlist.$get();
    expect(await last()).toBe('/api/preferences/watchlist');
    await api.preferences.watchlist.order.$put({ json: { symbols: [] } });
    expect(await last()).toBe('/api/preferences/watchlist/order');
  });

  test('live, paper host and paper-only build: chart state never rewritten', async () => {
    await api.preferences['chart-states'].$put({
      json: { key: 'layout:v1', value: null },
    });
    for (const routing of [LIVE, PAPER_HOST, PAPER_ONLY]) {
      expect(await last(routing)).toBe('/api/preferences/chart-states');
    }
    // …and the mode stamp is each page's own
    for (const [routing, mode] of [
      [LIVE, 'live'],
      [PAPER_HOST, 'paper'],
      [PAPER_ONLY, 'paper'],
      [SWITCHED, 'paper'],
    ] as const) {
      const got = await send(routing, '/api/preferences/chart-states');
      expect(got.mode).toBe(mode);
    }
  });
});

describe('routeApiInput', () => {
  test('front-end routes that merely start with /api are not api', () => {
    expect(routeApiInput('/api-binding', SWITCHED)).toBe('/api-binding');
    expect(routeApiInput('/api-paper/perps', SWITCHED)).toBe(
      '/api-paper/perps',
    );
    expect(routeApiInput('/apiperps', SWITCHED)).toBe('/apiperps');
  });

  test('other origins are left alone', () => {
    expect(routeApiInput('https://example.com/api/perps', SWITCHED)).toBe(
      'https://example.com/api/perps',
    );
    const url = new URL('https://example.com/api/perps');
    expect(routeApiInput(url, SWITCHED)).toBe(url);
  });

  test('same-origin URL / Request objects are routed, method and body kept', async () => {
    // bun has no `location`; give it one for this case only (the routing
    // compares origins, and anything else must stay untouched)
    const had = Object.getOwnPropertyDescriptor(globalThis, 'location');
    Object.defineProperty(globalThis, 'location', {
      value: { origin: 'http://localhost:5173' },
      configurable: true,
    });
    try {
      const url = routeApiInput(
        new URL('http://localhost:5173/api/positions?x=1'),
        SWITCHED,
      );
      expect(url.toString()).toBe(
        'http://localhost:5173/api-paper/positions?x=1',
      );
      const req = new Request('http://localhost:5173/api/perps/orders', {
        method: 'POST',
        body: '{"a":1}',
      });
      const routed = routeApiInput(req, SWITCHED);
      expect(routed).toBeInstanceOf(Request);
      const r = routed as Request;
      expect(r.url).toBe('http://localhost:5173/api-paper/perps/orders');
      expect(r.method).toBe('POST');
      expect(await r.text()).toBe('{"a":1}');
      // Shared route: the very same object back
      const shared = new Request('http://localhost:5173/api/preferences');
      expect(routeApiInput(shared, SWITCHED)).toBe(shared);
    } finally {
      if (had) Object.defineProperty(globalThis, 'location', had);
      else Reflect.deleteProperty(globalThis, 'location');
    }
  });
});

describe('market WebSocket', () => {
  test('path and mode per page kind', () => {
    expect(marketWsPath(LIVE)).toBe('/api/ws?mode=live');
    expect(marketWsPath(SWITCHED)).toBe('/api-paper/ws?mode=paper');
    expect(marketWsPath(PAPER_HOST)).toBe('/api/ws?mode=paper');
    expect(marketWsPath(PAPER_ONLY)).toBe('/api/ws?mode=paper');
  });
});

test('this page binds the same answers paper-mode.ts gives', () => {
  expect(PAGE_API_ROUTING.paperOnLiveHost).toBe(IS_PAPER_ON_LIVE_HOST);
  expect(PAGE_API_ROUTING.mode).toBe(IS_PAPER_MODE ? 'paper' : 'live');
  // Under bun there is no paper hostname: live, unless this is the
  // paper-only export
  expect(PAGE_API_ROUTING.mode).toBe(PAPER_ONLY_BUILD ? 'paper' : 'live');
});
