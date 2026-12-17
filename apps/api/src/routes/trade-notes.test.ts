import { describe, expect, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { tradeNotesRoutes } from './trade-notes';

/**
 * `/trade-notes/*` (#1981) are real routes answering JSON — a missing one is
 * Hono's text 404, which the frontend reports as a JSON parse error
 * (`... position 4`). Driven without auth or a database: requests stop at
 * `requireAuth` (401) or, under the dev auth fallback, at validation (400),
 * both before a row is touched. Behavior with a database is in
 * tests/trade-notes.test.ts.
 */
const app = new OpenAPIHono().route('/trade-notes', tradeNotesRoutes);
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

describe('/trade-notes routes', () => {
  test.each(['orders', 'plan-orders', 'positions'])(
    'PUT / DELETE %s/{id} are routes',
    async (kind) => {
      // A script node: rejected by the allowlist when auth lets it that far
      const put = await send('PUT', `/trade-notes/${kind}/${ID}`, {
        doc: { type: 'doc', content: [{ type: 'script', text: 'x' }] },
      });
      expect([400, 401]).toContain(put.status);
      expect(typeof put.json?.error).toBe('string');
      if (put.status === 400) expect(put.json?.error).toBe('validation_failed');
      const del = await send('DELETE', `/trade-notes/${kind}/not-a-uuid`);
      expect([400, 401]).toContain(del.status);
      expect(typeof del.json?.error).toBe('string');
    },
  );
});
