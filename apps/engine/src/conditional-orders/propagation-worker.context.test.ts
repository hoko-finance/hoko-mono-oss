import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { currentEngineTelemetryContext } from '../lib/telemetry-context';
import {
  contextAfter,
  expectedContext,
  stubIdentityLookup,
  stubMethod,
} from '../test-support/account-context';
import { PropagationWorker } from './propagation-worker';

/**
 * #418: template propagation — the run level carries the user identity, and
 * each order (the layer where the lock callback yields accountId) nests the
 * account on top. The lock and domain layer are stubbed; no Redis / DB.
 */
let restore: (() => void)[] = [];
beforeEach(() => {
  restore = [stubIdentityLookup()];
});
afterEach(() => {
  for (const fn of restore.reverse()) fn();
});

describe('PropagationWorker telemetry context', () => {
  test('inside run it is the user identity, inside each per-order lock it is the account of that order; two concurrent orders never leak', async () => {
    const w = new PropagationWorker();
    restore.push(
      stubMethod(w, 'withLocksIn', (args: any) =>
        contextAfter(args.accountId === 'acct-a' ? 15 : 0),
      ),
    );
    let runCtx: unknown;
    let items: unknown;
    restore.push(
      stubMethod(w, 'processRunInner', async () => {
        runCtx = currentEngineTelemetryContext();
        items = await Promise.all(
          ['acct-a', 'acct-b'].map((accountId) =>
            (w as any).withLocks(
              { accountId, symbol: 'BTC-USDT-SWAP', localOrderId: 'o' },
              async () => {},
            ),
          ),
        );
      }),
    );
    await (w as any).processRun({ id: 'run-1', userId: 'user-a' });
    expect(runCtx).toEqual({ userId: 'did:privy:user-a' });
    expect(items).toEqual([
      expectedContext('acct-a'),
      expectedContext('acct-b'),
    ]);
    expect(currentEngineTelemetryContext()).toBeUndefined();
  });
});
