import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { OpenAPIHono } from '@hono/zod-openapi';
import { optionsRoutes } from './options';

/**
 * `PUT /options/positions/protection` (#1492 phase 4) is a real route: a
 * missing one is Hono's **text** 404, which the frontend reports as a JSON
 * parse error (`... position 4`); and a body the schema refuses comes back
 * as the `validation_failed` code the frontend reads, not a raw ZodError.
 *
 * Driven without auth or a database: the requests stop at `requireAuth`
 * (401) or, under the dev auth fallback, at body validation (400) — both
 * before the handler touches a row. Only invalid bodies are sent: a valid
 * one would reach the handler under the dev fallback.
 */
const app = new OpenAPIHono().route('/options', optionsRoutes);

async function put(path: string, body: unknown, method = 'PUT') {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: { error?: unknown; message?: unknown } | undefined;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json };
}

describe('PUT /options/positions/protection (#1492)', () => {
  test('is a route: answers JSON, never the framework text 404', async () => {
    const r = await put('/options/positions/protection', {});
    expect(r.status).not.toBe(404);
    expect(typeof r.json?.error).toBe('string');
    expect([400, 401]).toContain(r.status);
    if (r.status === 400) expect(r.json?.error).toBe('validation_failed');
  });

  test('a native origin is a validation failure, not "leg not found"', async () => {
    const r = await put('/options/positions/protection', {
      exchange: 'okx',
      symbol: 'BTC-26MAR27-90000-C',
      breakeven: false,
      idempotencyKey: 'k1',
      legs: [
        {
          ref: 'a',
          side: 'tp',
          kind: 'fixed',
          trigger: '0.08',
          qty: '1',
          exec: { type: 'market' },
          src: 'premium',
          origin: {
            type: 'existing',
            carrier: 'plan',
            planOrderId: 'x',
            seen: { triggerPrice: '1' },
          },
        },
      ],
    });
    expect([400, 401]).toContain(r.status);
    if (r.status === 400) {
      expect(r.json?.error).toBe('validation_failed');
      expect(typeof r.json?.message).toBe('string');
    }
  });

  test('only PUT is served on the path (POST is not a second entry)', async () => {
    const r = await put('/options/positions/protection', {}, 'POST');
    expect(r.status).toBe(404);
  });

  /**
   * #1492 phase 6: the per-leg cancel gate is opt-in (the set's own
   * removals call the same function and must not be blocked), so the one
   * user-facing route has to ask for it. Dropping the flag would let a
   * single stop be cancelled out of a breakeven set, leaving its backstop
   * armed — the real-DB behaviour is in tests/option-protection-set.test.ts.
   */
  test('the user-facing per-leg cancel route asks for the position-set gate', () => {
    const positions = readFileSync(
      new URL('./positions.ts', import.meta.url),
      'utf8',
    );
    const calls = positions.match(/cancelConditionalOrder\([^)]*\)/gs) ?? [];
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('refusePositionSet: true');
  });
});
