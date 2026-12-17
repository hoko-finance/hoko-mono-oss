import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { OpenAPIHono } from '@hono/zod-openapi';
import { optionsRoutes } from './options';
import { positionsRoutes } from './positions';

/**
 * The trigger-order amend moved to
 * `PATCH /positions/trigger-orders/{conditionalOrderId}` (#1489). The legacy
 * `PATCH /options/conditional-orders/{conditionalOrderId}` was kept one
 * release for PWA-cached bundles and removed with #1492 stage 7. What has to
 * hold:
 * - the path is a real route (a missing one is Hono's **text** 404, which
 *   the frontend reports as a JSON parse error, `... position 4`);
 * - the alias is really gone, and the route goes through the one handler.
 *
 * Driven without auth or a database: the requests stop at `requireAuth`
 * (401) or, under the dev auth fallback, at body validation (400) — both
 * before the handler touches a row.
 */
const app = new OpenAPIHono()
  .route('/positions', positionsRoutes)
  .route('/options', optionsRoutes);

const ID = '6f1c1c62-2a0e-4a4b-9a43-1f1f1f1f1f1f';

async function patch(path: string, body: unknown) {
  const res = await app.request(path, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json: json as { error?: unknown } | undefined };
}

describe('PATCH /positions/trigger-orders/{conditionalOrderId} (#1489)', () => {
  test('is a route: answers JSON, never the framework text 404', async () => {
    const r = await patch(`/positions/trigger-orders/${ID}`, {});
    expect(r.status).not.toBe(404);
    expect(typeof r.json?.error).toBe('string');
    // 401 without the dev auth fallback; with it, `{}` fails validation
    // (expectedRevision missing) as the string code the frontend reads
    expect([400, 401]).toContain(r.status);
    if (r.status === 400) expect(r.json?.error).toBe('validation_failed');
  });

  test('the legacy alias is gone (#1492 stage 7)', async () => {
    const legacy = await patch(`/options/conditional-orders/${ID}`, {});
    expect(legacy.status).toBe(404);
  });

  test('a malformed id is a validation failure, not a missing route', async () => {
    const r = await patch('/positions/trigger-orders/not-a-uuid', {
      expectedRevision: 1,
    });
    expect([400, 401]).toContain(r.status);
    expect(typeof r.json?.error).toBe('string');
  });

  test('the route delegates to the one handler; options.ts has no amend left', () => {
    const src = (f: string) =>
      readFileSync(new URL(f, import.meta.url), 'utf8');
    const positions = src('./positions.ts');
    const options = src('./options.ts');
    expect(positions).toContain("path: '/trigger-orders/{conditionalOrderId}'");
    expect(positions).toContain('amendTriggerOrder(');
    // Not the lib amend directly: a second call site is where two routes
    // would start answering differently
    expect(positions).not.toContain('amendConditionalOrder(');
    expect(options).not.toContain('amendTriggerOrder(');
    expect(options).not.toContain('amendConditionalOrder(');
  });
});
