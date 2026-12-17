/**
 * Every top-level prefix the api mounts has a deliberate trading-mode class
 * (#2349; the table is `@hoko/schemas` trade-mode-routes.ts).
 *
 * `tradeModeRouteClass` answers `shared` for anything unlisted, so a new
 * trading route that nobody classified would quietly stay on the live api
 * while the page is in paper mode — reading live accounts into a paper
 * page, or worse. This is what keeps that default from ever applying to a
 * mounted route: the prefixes are read from the running route table (the
 * app as built, plus the paper deployment's `/paper` app), not from a list
 * someone has to remember to update.
 *
 * A prefix the table splits (#2362: `/notifications`; #2368:
 * `/preferences`) is held stricter:
 * every route mounted under it must resolve to an entry of its own, so a
 * new sub-route can't silently inherit the parent's class — that inherited
 * answer is exactly the "nobody decided" this file exists to prevent.
 *
 * The edition seam's routes are left out (they differ between the hosted
 * and the open-source edition): the hosted ones are classified in
 * `@hoko/schemas/cloud` and checked by `cloud/trade-mode-routes.test.ts`.
 */
import { expect, test } from 'bun:test';
import {
  apiRoutePrefix,
  TRADE_MODE_ROUTE_CLASSES,
  tradeModeRouteClass,
  tradeModeRouteKey,
} from '@hoko/schemas';
import { OpenAPIHono } from '@hono/zod-openapi';

/** Mounted only under conditions a test process doesn't meet */
const CONDITIONALLY_MOUNTED = new Set(['/doc']);

function prefixes(routes: readonly { path: string }[]): Set<string> {
  const out = new Set<string>();
  for (const r of routes) {
    const prefix = apiRoutePrefix(r.path);
    // `app.use('*', …)` middleware: not a mount point
    if (prefix === '/*') continue;
    out.add(prefix);
  }
  return out;
}

/**
 * Every route path both apis mount, the edition seam's excluded. With
 * `concrete`, middleware patterns (`use('*')`, `use('/x/*')`) are left out:
 * they run on routes, they aren't one
 */
async function mountedPaths(concrete = false): Promise<Set<string>> {
  const { app } = await import('./app');
  const { registerCloudRoutes } = await import('./cloud-routes');
  const { paperApp } = await import('./paper/routes');
  const seam = new OpenAPIHono();
  registerCloudRoutes(seam);
  const fromSeam = new Set(seam.routes.map((r) => `${r.method} ${r.path}`));
  const own = app.routes.filter((r) => !fromSeam.has(`${r.method} ${r.path}`));
  return new Set(
    [...own, ...paperApp.routes]
      .map((r) => r.path)
      .filter((p) => !concrete || !p.includes('*')),
  );
}

async function mountedPrefixes(): Promise<Set<string>> {
  return prefixes([...(await mountedPaths())].map((path) => ({ path })));
}

/** Top-level keys that have entries below them in the table */
function splitPrefixes(): Set<string> {
  const out = new Set<string>();
  for (const key of TRADE_MODE_ROUTE_CLASSES.keys()) {
    const top = apiRoutePrefix(key);
    if (top !== key) out.add(top);
  }
  return out;
}

test('every mounted top-level prefix is classified', async () => {
  const mounted = await mountedPrefixes();
  // Sanity: the read found the route tree, not just middleware
  expect(mounted.has('/perps')).toBe(true);
  const unclassified = [...mounted].filter(
    (p) => !TRADE_MODE_ROUTE_CLASSES.has(p),
  );
  expect(unclassified).toEqual([]);
});

test('the table names no prefix the api does not mount', async () => {
  // A stale entry is harmless today but becomes a wrong answer the day a
  // route with that name is mounted for something else
  const mounted = await mountedPrefixes();
  // (Top-level keys here; the nested ones are checked below)
  const stale = [...TRADE_MODE_ROUTE_CLASSES.keys()].filter(
    (p) =>
      apiRoutePrefix(p) === p &&
      !mounted.has(p) &&
      !CONDITIONALLY_MOUNTED.has(p),
  );
  expect(stale).toEqual([]);
});

test('every route under a split prefix resolves to its own entry', async () => {
  const split = splitPrefixes();
  // Sanity: the table does split something, and the read finds its routes
  expect(split.has('/notifications')).toBe(true);
  expect(split.has('/preferences')).toBe(true);
  const paths = [...(await mountedPaths(true))];
  const under = paths.filter((p) => split.has(apiRoutePrefix(p)));
  expect(under).toContain('/notifications/read');
  expect(under).toContain('/preferences/chart-states');
  expect(under).toContain('/preferences/watchlist/groups/:id');
  // Only the mount point's own path may be decided by the mount point's
  // entry; any deeper route falling back to it was never classified
  const inherited = under.filter((p) => {
    const key = tradeModeRouteKey(p);
    return key === apiRoutePrefix(p) && p.replace(/\/+$/, '') !== key;
  });
  expect(inherited).toEqual([]);
});

// #2368: what the split decides for each route `/preferences` mounts —
// only chart state follows the mode. Read from the running route table, so
// a new sub-route lands here with whatever class it resolves to and has to
// be agreed with
test('/preferences: chart state follows the mode, the rest stays shared', async () => {
  const paths = [...(await mountedPaths(true))]
    .filter((p) => apiRoutePrefix(p) === '/preferences')
    .sort();
  const classes = Object.fromEntries(
    [...new Set(paths)].map((p) => [p, tradeModeRouteClass(p)]),
  );
  expect(classes).toEqual({
    '/preferences': 'shared',
    '/preferences/chart-states': 'mode',
    '/preferences/language': 'shared',
    '/preferences/watchlist': 'shared',
    '/preferences/watchlist/groups': 'shared',
    '/preferences/watchlist/groups/:id': 'shared',
    '/preferences/watchlist/groups/order': 'shared',
    '/preferences/watchlist/move': 'shared',
    '/preferences/watchlist/order': 'shared',
  });
});

test('every nested entry matches a mounted route', async () => {
  // Same reason as the stale-prefix check, one level down
  const paths = [...(await mountedPaths(true))];
  const stale = [...TRADE_MODE_ROUTE_CLASSES.keys()].filter(
    (key) =>
      apiRoutePrefix(key) !== key &&
      !paths.some((p) => p === key || p.startsWith(`${key}/`)),
  );
  expect(stale).toEqual([]);
});
