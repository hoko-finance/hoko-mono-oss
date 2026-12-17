import { afterEach, describe, expect, test } from 'bun:test';
import {
  MutationObserver,
  onlineManager,
  QueryClient,
  QueryObserver,
} from '@tanstack/react-query';
import { queryClientDefaults } from './query-defaults';

/**
 * Rule lock for Issue #330.
 *
 * Asserts **behavior**, not config literals: the Issue's criterion verbatim is
 * "把 `navigator.onLine` 打成 false 并派发 offline，列一遍
 * `getQueryCache().getAll()`，该继续跑的不出现 `paused`" (set
 * `navigator.onLine` to false and dispatch offline, list
 * `getQueryCache().getAll()`, and nothing that should keep running shows
 * `paused`). Asserting only `networkMode === 'always'` just restates the
 * implementation — if a react-query version changes the semantics, such a
 * test stays green.
 *
 * Each group carries a **control** (react-query's factory default), both
 * proving the test really put the browser offline and keeping "what the
 * default setting actually does" in the code itself.
 */

/** Run one query while offline; returns [fetchStatus, queryFn call count] */
async function probeQuery(client: QueryClient): Promise<[string, number]> {
  let calls = 0;
  const observer = new QueryObserver(client, {
    queryKey: ['probe', Math.random()],
    queryFn: async () => {
      calls += 1;
      return 'ok';
    },
    retry: false,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  // Let react-query finish this round of state transitions (paused settles
  // synchronously)
  await Promise.resolve();
  const result = observer.getCurrentResult();
  unsubscribe();
  return [result.fetchStatus, calls];
}

/**
 * Fire one mutation while offline; returns [isPaused, mutationFn call count]
 */
async function probeMutation(
  client: QueryClient,
): Promise<[boolean, number, string]> {
  let calls = 0;
  const observer = new MutationObserver(client, {
    mutationFn: async () => {
      calls += 1;
      return 'ok';
    },
  });
  // Under 'always' this promise settles; under 'online' it only settles once
  // back online, so it can't be awaited — that's exactly the behavior this
  // test catches
  void observer.mutate().catch(() => undefined);
  await Promise.resolve();
  await Promise.resolve();
  const result = observer.getCurrentResult();
  return [result.isPaused, calls, result.status];
}

afterEach(() => {
  // onlineManager is a module-level singleton and leaks across tests
  onlineManager.setOnline(true);
});

describe('when the browser reports offline, read-only queries must not be silently paused (#330)', () => {
  test('control: the react-query factory default pauses — the request is never sent yet it stays success with stale data', async () => {
    onlineManager.setOnline(false);
    const [fetchStatus, calls] = await probeQuery(new QueryClient());
    expect(fetchStatus).toBe('paused');
    expect(calls).toBe(0);
  });

  test('policy in this repo: send anyway; only a real network loss makes the request itself fail', async () => {
    onlineManager.setOnline(false);
    const [fetchStatus, calls] = await probeQuery(
      new QueryClient({ defaultOptions: queryClientDefaults }),
    );
    expect(fetchStatus).not.toBe('paused');
    expect(calls).toBe(1);
  });
});

describe('when the browser reports offline, mutations must not be queued for automatic resend after reconnecting (#330)', () => {
  test('control: the react-query factory default pauses and queues it — the button stays pending, onError never fires', async () => {
    onlineManager.setOnline(false);
    const [isPaused, calls, status] = await probeMutation(new QueryClient());
    expect(isPaused).toBe(true);
    expect(calls).toBe(0);
    expect(status).toBe('pending');
  });

  test('policy in this repo: send and settle on the spot; whether to try again is up to the user', async () => {
    onlineManager.setOnline(false);
    const [isPaused, calls] = await probeMutation(
      new QueryClient({ defaultOptions: queryClientDefaults }),
    );
    expect(isPaused).toBe(false);
    expect(calls).toBe(1);
  });

  test('mutations are not retried automatically — one resend could mean an extra order', () => {
    const client = new QueryClient({ defaultOptions: queryClientDefaults });
    expect(client.getDefaultOptions().mutations?.retry).toBe(0);
  });
});
