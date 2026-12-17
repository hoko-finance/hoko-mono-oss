/**
 * Paper-mode routing (#1899), on a fresh app built the way app.ts builds it
 * with `HOKO_PAPER=1`: the real exchange-accounts router behind the guard,
 * then the edition routes. (The live table is pinned separately by
 * route-table.test.ts; env is parsed once per test run, so the paper branch
 * is exercised through the same two functions app.ts calls instead of a
 * second import of app.ts.)
 */
import { describe, expect, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { registerCloudRoutes } from '../cloud-routes';
import { exchangeAccountsRoutes } from '../routes/exchange-accounts';
import { marketDataRoutes } from '../routes/market-data';
import { installPaperRouteGuards, mountEditionRoutes } from './mount';

const ACCOUNT = '00000000-0000-4000-8000-000000189901';

function paperApp(): OpenAPIHono {
  const app = new OpenAPIHono();
  installPaperRouteGuards(app);
  app.route('/exchange-accounts', exchangeAccountsRoutes);
  app.route('/market-data', marketDataRoutes);
  mountEditionRoutes(app, true);
  return app;
}

describe('paper mode: exchange-accounts', () => {
  const app = paperApp();
  const req = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  test.each([
    ['POST', '/exchange-accounts'],
    ['POST', '/exchange-accounts/check'],
    ['DELETE', `/exchange-accounts/${ACCOUNT}`],
  ])('%s %s (takes or removes a key) is 404', async (method, path) => {
    const res = await req(method, path, {
      exchange: 'okx',
      apiKey: 'k',
      apiSecret: 's',
      passphrase: 'p',
    });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('404 Not Found');
  });

  test.each([
    ['GET', '/exchange-accounts'],
    ['GET', '/exchange-accounts/capabilities'],
    ['GET', `/exchange-accounts/${ACCOUNT}/pending-activity`],
    ['PATCH', `/exchange-accounts/${ACCOUNT}`],
  ])('%s %s (read / rename) reaches the router', async (method, path) => {
    // Whatever the router answers (401 without a token; with the dev auth
    // bypass a JSON not_found for the made-up account), it is the router
    // answering — not the guard's bare 404
    const res = await req(method, path, { label: 'x' });
    const body = await res.text();
    expect(res.status === 404 && body === '404 Not Found').toBe(false);
  });
});

describe('paper mode: market-data keys (#2317)', () => {
  const app = paperApp();
  // Offered on paper as on the live host (closed there until #2317): the
  // guard no longer answers for the prefix
  test.each([
    ['GET', '/market-data/settings'],
    ['PUT', '/market-data/credentials'],
    ['PUT', '/market-data/routing'],
    ['DELETE', '/market-data/credentials/alpaca'],
    ['GET', '/market-data/symbols?class=stock'],
    ['GET', '/market-data/bars?class=stock&ticker=AAPL&interval=1D'],
  ])('%s %s reaches the router', async (method, path) => {
    // 401 without a token, a validation 400 for the empty body, …: whatever
    // it is, the router said it — not the guard's bare 404
    const res = await app.request(path, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(method === 'PUT' ? { body: '{}' } : {}),
    });
    const body = await res.text();
    expect(res.status === 404 && body === '404 Not Found').toBe(false);
  });
});

describe('paper mode: edition routes', () => {
  test('/paper/* is mounted and the cloud seam routes are not', () => {
    const app = paperApp();
    const lines = new Set(app.routes.map((r) => `${r.method} ${r.path}`));
    expect(lines.has('POST /paper/ensure')).toBe(true);
    expect(lines.has('POST /paper/reset')).toBe(true);
    expect(lines.has('GET /paper/status')).toBe(true);
    expect(lines.has('GET /paper/analytics')).toBe(true);

    const seam = new OpenAPIHono();
    registerCloudRoutes(seam);
    for (const r of seam.routes) {
      if (r.path === '/*') continue;
      expect(lines.has(`${r.method} ${r.path}`)).toBe(false);
    }
  });

  test('live mode mounts exactly the cloud seam and no /paper', () => {
    const app = new OpenAPIHono();
    mountEditionRoutes(app, false);
    const seam = new OpenAPIHono();
    registerCloudRoutes(seam);
    expect(app.routes.map((r) => `${r.method} ${r.path}`)).toEqual(
      seam.routes.map((r) => `${r.method} ${r.path}`),
    );
    // Whole segment: the hosted `/paper-switch` (#2348) is not `/paper`
    expect(
      app.routes.some(
        (r) => r.path === '/paper' || r.path.startsWith('/paper/'),
      ),
    ).toBe(false);
  });
});
