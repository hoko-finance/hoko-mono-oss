import { describe, expect, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { tradePlaybooksRoutes } from './trade-playbooks';

/**
 * `/trade-playbooks` (#2081) are real routes answering JSON — a missing one
 * is Hono's text 404, which the frontend reports as a JSON parse error
 * (`... position 4`). Driven without auth or a database: requests stop at
 * `requireAuth` (401) or, under the dev auth fallback, at validation (400),
 * both before a row is touched. Behavior with a database is in
 * tests/trade-playbooks.test.ts.
 */
const app = new OpenAPIHono().route('/trade-playbooks', tradePlaybooksRoutes);
const ID = '6f1c1c62-2a0e-4a4b-9a43-1f1f1f1f1f1f';

async function send(method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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

describe('/trade-playbooks routes', () => {
  test('invalid writes and ids answer JSON with a string error code', async () => {
    const cases = [
      // A node outside the allowlist
      [
        'POST',
        '/trade-playbooks',
        {
          title: 'x',
          body: { type: 'doc', content: [{ type: 'script', text: 'x' }] },
        },
      ],
      // Blank title
      ['POST', '/trade-playbooks', { title: '   ' }],
      // No baseUpdatedAt
      ['PUT', `/trade-playbooks/${ID}`, { title: 'x' }],
      // Not a uuid
      ['PUT', '/trade-playbooks/nope', { title: 'x', baseUpdatedAt: 1 }],
      ['GET', '/trade-playbooks/nope', undefined],
      ['DELETE', '/trade-playbooks/nope', undefined],
    ] as const;
    for (const [method, path, body] of cases) {
      const r = await send(method, path, body);
      expect([400, 401]).toContain(r.status);
      expect(typeof r.json?.error).toBe('string');
      if (r.status === 400) expect(r.json?.error).toBe('validation_failed');
    }
  });
});
