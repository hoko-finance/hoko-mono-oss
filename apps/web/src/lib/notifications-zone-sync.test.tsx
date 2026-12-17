import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, render } from '@testing-library/react';
import { setDisplayTimeZone } from '@/lib/display-time';
import { updateDisplayTimeZone } from '@/stores/display-prefs';
import { setupDom } from '../test/dom';
import {
  resetNotificationSyncForTest,
  useSyncNotificationPreferences,
} from './notifications';
import { providePrivyTokenSource } from './privy-token';

/**
 * The display time zone re-sync must wait for the mount refill (review of
 * release #1884). A preferences post carries this device's **local**
 * toggles and the server fans it out to every delivery endpoint; one that
 * lands before `GET /preferences` has refilled them is #428 again — another
 * device's toggle change overwritten by this one's stale copy. The account's
 * zone is applied right after the first render (cache / server), so before
 * the fix every load of a non-browser-zone user posted before the refill.
 *
 * Module state (`syncedThisSession`, `reportedZone`) lives for the whole
 * process, so this file is one sequence, not independent tests.
 *
 * It also outlives other files (#2383): `bun test` shares one module
 * registry, so the latches are reset before the sequence — an earlier file
 * that renders the settings panel has otherwise spent the mount refill and
 * this file sees no GET. The fetch stub only claims the preferences path:
 * requests an earlier file left waiting on the token source resume once
 * this file provides one, and would otherwise land here (recorded as extra
 * calls, and a GET among them would steal `releaseGet`).
 */

setupDom();

interface Call {
  method: string;
  path: string;
  body: unknown;
}

const calls: Call[] = [];
let releaseGet: () => void = () => {};
const realFetch = globalThis.fetch;

beforeAll(() => {
  resetNotificationSyncForTest();
  // AUTH_ENABLED follows the root .env; give the token wait something to
  // return so requests don't sit out its timeout
  providePrivyTokenSource(async () => 'test-token');
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    if (!path.endsWith('/notifications/preferences'))
      return new Response(null, { status: 404 });
    calls.push({
      method,
      path,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (method === 'GET') {
      await new Promise<void>((resolve) => {
        releaseGet = resolve;
      });
      return Response.json({
        preferences: { categories: { fill: false }, quietHours: true },
      });
    }
    return Response.json({ ok: true });
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  updateDisplayTimeZone('browser');
  setDisplayTimeZone(undefined);
});

function Host() {
  useSyncNotificationPreferences();
  return null;
}

const posts = () =>
  calls.filter(
    (c) => c.method === 'POST' && c.path.endsWith('/notifications/preferences'),
  );
const flush = () => new Promise((r) => setTimeout(r, 0));
/** Posts go out after an async push-subscription lookup: poll, don't count ticks */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await flush();
}

describe('display time zone re-sync waits for the refill', () => {
  test('a zone applied before the refill posts nothing; the post after it carries the zone and the server toggles', async () => {
    render(<Host />);
    await flush();
    expect(calls.map((c) => c.method)).toEqual(['GET']);

    // The account's zone arrives (cache / server) while the GET is pending
    await act(async () => {
      updateDisplayTimeZone('America/New_York');
      await flush();
    });
    expect(posts()).toHaveLength(0);

    await act(async () => {
      releaseGet();
      await until(() => posts().length > 0);
    });
    expect(posts()).toHaveLength(1);
    const body = posts()[0]?.body as {
      timeZone: string;
      categories: Record<string, boolean>;
    };
    expect(body.timeZone).toBe('America/New_York');
    // Refilled from the server, not the local default (all on)
    expect(body.categories.fill).toBe(false);
  });

  test('after the refill a zone change is reported once', async () => {
    // RTL's cleanup unmounted the first host; module state carries over
    render(<Host />);
    await flush();
    const before = posts().length;
    const tokyo = () =>
      posts()
        .slice(before)
        .filter(
          (c) => (c.body as { timeZone: string }).timeZone === 'Asia/Tokyo',
        );
    await act(async () => {
      updateDisplayTimeZone('Asia/Tokyo');
      await until(() => tokyo().length > 0);
    });
    // The refill's store write schedules its own debounced re-sync (800ms)
    // — not counted here; what matters is the zone change itself sent one
    expect(tokyo()).toHaveLength(1);
  });
});
