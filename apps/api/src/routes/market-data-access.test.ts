import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { type AuthEnv, requireAuth } from '../middleware/auth';
import {
  marketDataAccess,
  marketDataAccessGate,
  marketDataRoutes,
} from './market-data';

/**
 * `/market-data/*` answers only those the 「行情」 page opens to (PR #2301
 * review): the gate itself, and that no route skips it. Which accounts the
 * hosted edition opens to is the seam's business
 * (market-data-access.seam.test.ts); this file holds in both editions.
 */

function gated(verdict: boolean) {
  const asked: string[] = [];
  const app = new Hono<AuthEnv>()
    .use('*', async (c, next) => {
      c.set('privyDid', 'did:privy:someone');
      await next();
    })
    .use(
      '*',
      marketDataAccessGate(async (did) => {
        asked.push(did);
        return verdict;
      }),
    )
    .get('/bars', (c) => c.json([], 200));
  return { app, asked };
}

describe('market-data access gate', () => {
  test('refused: 403 with a JSON error code, the route never runs', async () => {
    const { app, asked } = gated(false);
    const res = await app.request('/bars');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'markets_not_allowed' });
    expect(asked).toEqual(['did:privy:someone']);
  });

  test('allowed: the route answers', async () => {
    const { app } = gated(true);
    const res = await app.request('/bars');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  test('every route runs requireAuth, then the gate, before anything else', () => {
    const byRoute = new Map<string, unknown[]>();
    for (const r of marketDataRoutes.routes) {
      const key = `${r.method} ${r.path}`;
      byRoute.set(key, [...(byRoute.get(key) ?? []), r.handler]);
    }
    expect([...byRoute.keys()].sort()).toEqual([
      'DELETE /credentials/:provider',
      'GET /bars',
      'GET /quote',
      'GET /settings',
      'GET /symbols',
      'PUT /credentials',
      'PUT /routing',
      'PUT /yahoo',
    ]);
    for (const [key, handlers] of byRoute) {
      expect({ key, first: handlers[0] === requireAuth }).toEqual({
        key,
        first: true,
      });
      expect({ key, second: handlers[1] === marketDataAccess }).toEqual({
        key,
        second: true,
      });
    }
  });
});
