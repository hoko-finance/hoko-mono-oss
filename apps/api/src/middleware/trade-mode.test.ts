/**
 * The X-Hoko-Mode check (#2350) on both apis: the full matrix from the
 * issue — live × {live, paper, absent} × {mode route, shared route}, paper ×
 * {live, paper, absent} — plus the unreadable values and the WS `?mode=`
 * carrier. Driven through `createTradeModeGuard` on a bare app with one
 * route per class, so it tests the rule rather than any particular route
 */
import { describe, expect, test } from 'bun:test';
import {
  TRADE_MODE_HEADER,
  type TradeMode,
  tradeModeMismatchError,
  tradeModeRouteClass,
} from '@hoko/schemas';
import { Hono } from 'hono';
import { createTradeModeGuard } from './trade-mode';

function appFor(serverMode: TradeMode) {
  const app = new Hono();
  app.use('*', createTradeModeGuard(serverMode));
  // One route per class, plus the WS path and a mode route with its own
  // `mode` query parameter
  app.all('*', (c) => c.text('reached'));
  return app;
}

const MODE_ROUTE = '/perps/orders';
const SHARED_ROUTE = '/preferences';

async function call(
  app: Hono,
  path: string,
  header?: string,
): Promise<{ status: number; body: string }> {
  const res = await app.request(path, {
    headers: header === undefined ? {} : { [TRADE_MODE_HEADER]: header },
  });
  return { status: res.status, body: await res.text() };
}

test('the fixtures sit in the classes the matrix assumes', () => {
  expect(tradeModeRouteClass(MODE_ROUTE)).toBe('mode');
  expect(tradeModeRouteClass(SHARED_ROUTE)).toBe('shared');
  expect(tradeModeRouteClass('/ws')).toBe('mode');
});

describe('live api', () => {
  const app = appFor('live');

  test.each([
    // [header, path, expected status]
    [undefined, MODE_ROUTE, 200],
    [undefined, SHARED_ROUTE, 200],
    ['live', MODE_ROUTE, 200],
    ['live', SHARED_ROUTE, 200],
    // A paper-mode page reads its watchlist / alerts / … here on purpose
    ['paper', SHARED_ROUTE, 200],
    // …but a trading request stamped paper must never run against live
    ['paper', MODE_ROUTE, 409],
  ] as const)('header %p on %s → %i', async (header, path, status) => {
    const res = await call(app, path, header);
    expect(res.status).toBe(status);
    if (status === 200) expect(res.body).toBe('reached');
  });

  test('the 409 body is the shared error shape and names this backend', async () => {
    const res = await call(app, MODE_ROUTE, 'paper');
    expect(tradeModeMismatchError.parse(JSON.parse(res.body))).toEqual({
      error: 'trade_mode_mismatch',
      serverMode: 'live',
    });
  });

  // A client that sends the header knows about modes; a value we can't
  // read can't be confirmed as "meant for live" — even on shared routes
  test.each(['Paper', 'LIVE', '', 'demo', 'paper, live'])(
    'unreadable value %p → 409 on both classes',
    async (header) => {
      expect((await call(app, MODE_ROUTE, header)).status).toBe(409);
      expect((await call(app, SHARED_ROUTE, header)).status).toBe(409);
    },
  );

  test('WS: ?mode=paper is refused before the upgrade, live / absent pass', async () => {
    expect((await call(app, '/ws?mode=paper')).status).toBe(409);
    expect((await call(app, '/ws?mode=live')).status).toBe(200);
    expect((await call(app, '/ws')).status).toBe(200);
    expect((await call(app, '/ws?mode=')).status).toBe(409);
  });

  test('`mode` is read from the query only on /ws', async () => {
    // Some other route's own `mode` parameter is not the trading mode
    expect((await call(app, `${MODE_ROUTE}?mode=paper`)).status).toBe(200);
  });
});

// #2362: `/notifications` is split, `/price-alerts` follows the mode. Each
// sub-path is checked by its own class on both apis — paths as the api
// sees them after nginx strips the prefix
describe('split and mode-following notification routes', () => {
  const MODE_PATHS = [
    '/notifications',
    '/notifications?limit=20',
    '/notifications/read',
    '/price-alerts',
    '/price-alerts/abc/pause',
  ];
  const SHARED_PATHS = [
    '/notifications/preferences',
    '/notifications/subscriptions',
    '/notifications/telegram',
    '/notifications/telegram/link-code',
    '/notifications/telegram/abc',
    '/notifications/test',
  ];

  test('fixtures sit in the classes this block assumes', () => {
    for (const p of MODE_PATHS) expect(tradeModeRouteClass(p)).toBe('mode');
    for (const p of SHARED_PATHS) expect(tradeModeRouteClass(p)).toBe('shared');
  });

  test('live api: paper refused on the list / read / alerts, passed on channel settings', async () => {
    const app = appFor('live');
    for (const p of MODE_PATHS) {
      expect(`${p} ${(await call(app, p, 'paper')).status}`).toBe(`${p} 409`);
      expect(`${p} ${(await call(app, p, 'live')).status}`).toBe(`${p} 200`);
      expect(`${p} ${(await call(app, p)).status}`).toBe(`${p} 200`);
    }
    for (const p of SHARED_PATHS) {
      expect(`${p} ${(await call(app, p, 'paper')).status}`).toBe(`${p} 200`);
      expect(`${p} ${(await call(app, p, 'live')).status}`).toBe(`${p} 200`);
    }
  });

  test('paper api: paper passes everywhere, live refused everywhere', async () => {
    const app = appFor('paper');
    for (const p of [...MODE_PATHS, ...SHARED_PATHS]) {
      expect(`${p} ${(await call(app, p, 'paper')).status}`).toBe(`${p} 200`);
      expect(`${p} ${(await call(app, p, 'live')).status}`).toBe(`${p} 409`);
      expect(`${p} ${(await call(app, p)).status}`).toBe(`${p} 200`);
    }
  });
});

// #2368: `/preferences` is split — chart state follows the mode, language
// and the watchlist stay shared. Chart state stamped paper must never be
// written into the live copy (the drawings live alerts are anchored on)
describe('split preferences routes', () => {
  const MODE_PATHS = [
    '/preferences/chart-states',
    '/preferences/chart-states?keys=prefs:v1',
  ];
  const SHARED_PATHS = [
    '/preferences',
    '/preferences/language',
    '/preferences/watchlist',
    '/preferences/watchlist/order',
    '/preferences/watchlist/groups/g1',
  ];

  test('fixtures sit in the classes this block assumes', () => {
    for (const p of MODE_PATHS) expect(tradeModeRouteClass(p)).toBe('mode');
    for (const p of SHARED_PATHS) expect(tradeModeRouteClass(p)).toBe('shared');
  });

  test('live api: paper refused on chart state, passed on the rest', async () => {
    const app = appFor('live');
    for (const p of MODE_PATHS) {
      expect(`${p} ${(await call(app, p, 'paper')).status}`).toBe(`${p} 409`);
      expect(`${p} ${(await call(app, p, 'live')).status}`).toBe(`${p} 200`);
      expect(`${p} ${(await call(app, p)).status}`).toBe(`${p} 200`);
    }
    for (const p of SHARED_PATHS) {
      expect(`${p} ${(await call(app, p, 'paper')).status}`).toBe(`${p} 200`);
      expect(`${p} ${(await call(app, p, 'live')).status}`).toBe(`${p} 200`);
    }
  });

  test('paper api: paper passes everywhere, live refused everywhere', async () => {
    const app = appFor('paper');
    for (const p of [...MODE_PATHS, ...SHARED_PATHS]) {
      expect(`${p} ${(await call(app, p, 'paper')).status}`).toBe(`${p} 200`);
      expect(`${p} ${(await call(app, p, 'live')).status}`).toBe(`${p} 409`);
      expect(`${p} ${(await call(app, p)).status}`).toBe(`${p} 200`);
    }
  });
});

describe('paper api', () => {
  const app = appFor('paper');

  test.each([
    [undefined, MODE_ROUTE, 200],
    [undefined, SHARED_ROUTE, 200],
    ['paper', MODE_ROUTE, 200],
    // Standalone paper host: the page reads its own shared data here
    ['paper', SHARED_ROUTE, 200],
    // The paper api only serves paper: `live` is refused everywhere
    ['live', MODE_ROUTE, 409],
    ['live', SHARED_ROUTE, 409],
    ['live', '/health', 409],
    ['PAPER', MODE_ROUTE, 409],
  ] as const)('header %p on %s → %i', async (header, path, status) => {
    expect((await call(app, path, header)).status).toBe(status);
  });

  test('the 409 names the paper backend', async () => {
    const res = await call(app, SHARED_ROUTE, 'live');
    expect(JSON.parse(res.body)).toEqual({
      error: 'trade_mode_mismatch',
      serverMode: 'paper',
    });
  });

  test('WS: ?mode=live is refused, paper / absent pass', async () => {
    expect((await call(app, '/ws?mode=live')).status).toBe(409);
    expect((await call(app, '/ws?mode=paper')).status).toBe(200);
    expect((await call(app, '/ws')).status).toBe(200);
    // A header on the handshake (non-browser client) is checked too
    expect((await call(app, '/ws?mode=paper', 'live')).status).toBe(409);
  });
});
