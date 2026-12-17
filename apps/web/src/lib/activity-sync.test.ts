import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';

/**
 * When `AUTH_ENABLED` is true, `api.ts`'s fetch wrapper fetches a Privy token
 * (lib/privy-token), and there's no Privy bridge here, so fetching the token
 * would wait forever. Same shape as the one in tests/web-trace-id.test.ts (a
 * module can have only one mock; the whole bun test run shares the module
 * registry) — don't change it to another shape.
 */
mock.module('./privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

/**
 * "The reconciliation round pushed after a write must **start after that
 * write**" (Issue #369).
 *
 * The broken version is silent and looks like an optimization: if a round is
 * already in flight, reuse its Promise. One fewer request, and logically
 * "it's a sync either way" — but that round's reads predate this amend, and
 * the server's snapshot is rebuilt wholesale (`perp_plan_orders` delete +
 * insert per account, `perp_positions.tpsl` overwritten whole). So the new
 * trigger price the amend just put into the mirror gets written back to the
 * old value; the user sees "changes to new, then jumps back to old", and no
 * code path reports an error.
 *
 * The server side has the same rule (syncPerpActivity in
 * `api/lib/perp-activity.ts`: force doesn't piggyback on the in-flight
 * round). **Both sides must hold**: if this side piggybacks, a second POST
 * is never sent, and the server's rule never gets a chance to apply.
 */

/**
 * Each sync POST shot: records when it was sent and hands "when it returns"
 * to the test
 */
interface Shot {
  at: number;
  resolve: () => void;
}
let shots: Shot[] = [];

const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;

globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : String(input);
  if (url.includes('/sync') && (init?.method ?? 'GET') === 'POST') {
    await new Promise<void>((resolve) => {
      shots.push({ at: Date.now(), resolve });
    });
    return new Response('{}', { status: 200 });
  }
  return new Response('{}', { status: 200 });
}) as typeof fetch;

/**
 * The follow-up 3s later (`FOLLOW_UP_DELAY_MS`) isn't part of these checks,
 * but it fires after the test ends — by then fetch is restored and it would
 * actually hit the network (on CI that's an unexplained failure; see the
 * "telemetry env leak" incident). So the **exactly-3000ms timer** is
 * intercepted and everything else passes through unchanged.
 */
globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) =>
  ms === 3_000
    ? (0 as unknown as ReturnType<typeof setTimeout>)
    : realSetTimeout(fn, ms, ...(rest as []))) as typeof setTimeout;

afterAll(() => {
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
});

const { syncActivityAfterMutation } = await import('./activity-sync');

const tick = () => new Promise((r) => realSetTimeout(r, 20));

describe('sync does not piggyback on the in-flight round', () => {
  beforeEach(() => {
    shots = [];
  });

  test('while an in-flight round has not settled, a second write queues after it instead of reusing it', async () => {
    const qc = new QueryClient();
    syncActivityAfterMutation(qc, ['perp']);
    await tick();
    // First round has been sent
    expect(shots.length).toBe(1);

    // The second write (an amend) succeeds before the first round returns
    const secondCallAt = Date.now();
    syncActivityAfterMutation(qc, ['perp']);
    await tick();
    // The quota is a hard constraint: no extra shot right away; queue behind
    // the in-flight round
    expect(shots.length).toBe(1);

    // Release the first round → the second must actually be sent, and **sent
    // after the second write**
    shots[0]?.resolve();
    await tick();
    await tick();
    expect(shots.length).toBe(2);
    expect(shots[1]?.at).toBeGreaterThanOrEqual(secondCallAt);
    shots[1]?.resolve();
    await tick();
  });

  test('consecutive writes share the same follow-up round (not queued one by one to exhaust the quota)', async () => {
    const qc = new QueryClient();
    syncActivityAfterMutation(qc, ['perp']);
    await tick();
    expect(shots.length).toBe(1);

    for (let i = 0; i < 5; i++) syncActivityAfterMutation(qc, ['perp']);
    await tick();
    expect(shots.length).toBe(1);

    shots[0]?.resolve();
    await tick();
    await tick();
    // Five calls yield one follow-up round, not five
    expect(shots.length).toBe(2);
    shots[1]?.resolve();
    await tick();
  });
});
