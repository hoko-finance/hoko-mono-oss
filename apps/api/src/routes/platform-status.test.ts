import { describe, expect, test } from 'bun:test';
import { ENGINE_MONITOR_ALIVE_KEY, type MonitorStatus } from '@hoko/schemas';
import { OpenAPIHono } from '@hono/zod-openapi';
import { createPlatformStatusRoutes } from './platform-status';

/**
 * Pinned assertion on the key (#1856). engine pins the same literal
 * (apps/engine/src/lib/liveness-key.test.ts): engine writes it, api reads
 * it, and a rename on one side alone would show every user "monitor down"
 * with no error anywhere. Change both sides together.
 */
describe('ENGINE_MONITOR_ALIVE_KEY (cross-process contract)', () => {
  test('is engine:alive:conditional', () => {
    expect(ENGINE_MONITOR_ALIVE_KEY).toBe('engine:alive:conditional');
  });
});

function appWith(
  read: () => Promise<MonitorStatus>,
  now: () => number = Date.now,
) {
  // Mounted the way app.ts does
  return new OpenAPIHono().route(
    '/platform',
    createPlatformStatusRoutes(read, now),
  );
}

async function monitorOf(app: ReturnType<typeof appWith>) {
  const res = await app.request('/platform/status');
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  return ((await res.json()) as { monitor: string }).monitor;
}

describe('GET /platform/status', () => {
  test('key present → ok', async () => {
    expect(await monitorOf(appWith(async () => 'ok'))).toBe('ok');
  });

  test('key absent → down', async () => {
    expect(await monitorOf(appWith(async () => 'down'))).toBe('down');
  });

  test('Redis unreadable → unknown, not down', async () => {
    expect(await monitorOf(appWith(async () => 'unknown'))).toBe('unknown');
    // A reader that throws is the same thing, never a 500
    expect(
      await monitorOf(
        appWith(async () => {
          throw new Error('ECONNREFUSED');
        }),
      ),
    ).toBe('unknown');
  });

  test('answers from a short cache, then reads again', async () => {
    let t = 1_000_000;
    let reads = 0;
    let state: MonitorStatus = 'ok';
    const app = appWith(
      async () => {
        reads += 1;
        return state;
      },
      () => t,
    );
    expect(await monitorOf(app)).toBe('ok');
    state = 'down';
    t += 1_000;
    expect(await monitorOf(app)).toBe('ok');
    expect(reads).toBe(1);
    t += 5_000;
    expect(await monitorOf(app)).toBe('down');
    expect(reads).toBe(2);
  });

  test('concurrent requests share one read', async () => {
    let reads = 0;
    const app = appWith(async () => {
      reads += 1;
      await Bun.sleep(10);
      return 'ok';
    });
    await Promise.all([monitorOf(app), monitorOf(app), monitorOf(app)]);
    expect(reads).toBe(1);
  });
});
