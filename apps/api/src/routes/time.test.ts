import { expect, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { timeRoutes } from './time';

// Mounted the way app.ts does
const app = new OpenAPIHono().route('/time', timeRoutes);

test('GET /time: the server time in epoch ms, never cached, no token needed', async () => {
  const before = Date.now();
  const res = await app.request('/time');
  const after = Date.now();
  expect(res.status).toBe(200);
  // A cached answer is a stale time (Vela's ServerTimeSource contract)
  expect(res.headers.get('cache-control')).toBe('no-store');
  const body = (await res.json()) as { now: unknown };
  expect(Number.isInteger(body.now)).toBe(true);
  expect(body.now as number).toBeGreaterThanOrEqual(before);
  expect(body.now as number).toBeLessThanOrEqual(after);
});

test('/time only answers GET', async () => {
  const res = await app.request('/time', { method: 'POST' });
  expect(res.status).toBe(404);
});
