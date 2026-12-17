import { describe, expect, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { perpsRoutes } from './perps';

/**
 * The per-lot attach `POST /perps/positions/tpsl` ("按批补挂") is gone
 * (#1489); its siblings on the same prefix — amend, cancel and cancel-all of
 * the position's exchange legs — are not. Hono matches `/positions/tpsl`
 * exactly, so removing it must not take a sibling with it.
 *
 * Its web entry had been unreachable since 2026-10-15 (#994 hid the tab behind
 * a constant), so no deployed bundle calls it: a framework 404 is the right
 * answer, no JSON tombstone needed.
 *
 * Driven without auth or a database: an existing route stops at
 * `requireAuth` (401) or, under the dev auth fallback, at body validation
 * (400) on the empty body.
 */
const app = new OpenAPIHono().route('/perps', perpsRoutes);

async function post(path: string) {
  const res = await app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  return res.status;
}

describe('POST /perps/positions/tpsl retired (#1489)', () => {
  test('the per-lot attach is not a route any more', async () => {
    expect(await post('/perps/positions/tpsl')).toBe(404);
  });

  test.each([
    '/perps/positions/tpsl/amend',
    '/perps/positions/tpsl/cancel',
    '/perps/positions/tpsl/cancel-all',
    '/perps/positions/protection',
  ])('%s is still served', async (path) => {
    const status =
      path === '/perps/positions/protection'
        ? (
            await app.request(path, {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            })
          ).status
        : await post(path);
    expect([400, 401]).toContain(status);
  });
});
