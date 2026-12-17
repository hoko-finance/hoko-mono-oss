import { describe, expect, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { apiKeysRoutes } from './api-keys';
import { positionsRoutes } from './positions';

/**
 * `/api-keys` (#2182) without a database: requests stop at `requireAuth`
 * (401) or, under the dev auth fallback, at validation (400), both before a
 * row is touched. Behavior with a database is in tests/api-keys.test.ts.
 */
const app = new OpenAPIHono()
  .route('/api-keys', apiKeysRoutes)
  .route('/positions', positionsRoutes);

/** Shaped like a real key; never issued, so it resolves to nobody */
const HK = `hk_${'A'.repeat(43)}`;

async function send(
  method: string,
  path: string,
  init: { body?: unknown; auth?: string } = {},
) {
  const res = await app.request(path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(init.auth ? { Authorization: init.auth } : {}),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await res.text();
  let json: { error?: unknown } | undefined;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json };
}

describe('/api-keys routes', () => {
  test('invalid creates and ids answer JSON with a string error code', async () => {
    const cases = [
      ['POST', '/api-keys', { name: '   ' }],
      ['POST', '/api-keys', { name: 'x', scopes: ['write'] }],
      ['POST', '/api-keys', { name: 'x', expiresInDays: 7 }],
      ['POST', '/api-keys', { name: 'x', extra: 1 }],
      ['DELETE', '/api-keys/nope', undefined],
    ] as const;
    for (const [method, path, body] of cases) {
      const r = await send(method, path, { body });
      expect([400, 401]).toContain(r.status);
      expect(typeof r.json?.error).toBe('string');
      if (r.status === 400) expect(r.json?.error).toBe('validation_failed');
    }
  });

  test('a Hoko API Key is refused by Privy routes, in every auth mode (#2182)', async () => {
    // requireAuth refuses the key by its shape before any login path runs —
    // including the dev fallback and local mode, which never look at tokens
    for (const auth of [`Bearer ${HK}`, `bearer ${HK}`]) {
      for (const [method, path] of [
        ['GET', '/positions/history'],
        ['GET', '/api-keys'],
        ['POST', '/api-keys'],
      ] as const) {
        const r = await send(method, path, {
          auth,
          ...(method === 'POST' ? { body: { name: 'x' } } : {}),
        });
        expect(r.status).toBe(401);
        expect(r.json?.error).toBe('unauthorized');
      }
    }
  });
});
