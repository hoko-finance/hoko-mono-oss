import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  contextAfter,
  expectedContext,
  stubIdentityLookup,
  stubMethod,
} from '../test-support/account-context';
import { LiquidationAlertMonitor } from './monitor';

/**
 * #418: liquidation alerts per position — enter the position account's
 * reporting context only when actually sending a notification.
 * Both accounts' longs approach liquidation; with no market data available
 * it falls back to the snapshot price.
 */
let restore: (() => void)[] = [];
beforeEach(() => {
  restore = [stubIdentityLookup()];
});
afterEach(() => {
  for (const fn of restore.reverse()) fn();
});

const position = (accountId: string) => ({
  positionKey: `${accountId}:BTC-USDT-SWAP:long:cross`,
  userId: accountId.replace('acct-', 'user-'),
  exchangeAccountId: accountId,
  symbol: 'BTC-USDT-SWAP',
  ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-SWAP' },
  marketEnv: 'live',
  side: 'long',
  liquidationPrice: 90,
  entryPrice: 100,
  // 99% of the buffer used: the most severe bucket
  snapshotMark: 90.1,
  quantity: 1,
  tpsl: null,
  account: { exchange: 'okx', apiKeyMasked: '***', simulated: false },
});

describe('LiquidationAlertMonitor per-position account context', () => {
  test('notifications carry the account of the position; two accounts never leak into each other', async () => {
    const m = new LiquidationAlertMonitor({
      lastTicker: () => undefined,
    } as any);
    (m as any).watched = [position('acct-a'), position('acct-b')];
    const seen: Record<string, unknown> = {};
    restore.push(
      stubMethod(m, 'notifyPosition', async (w: any, _ws: any, decision) => {
        expect(decision).toBeDefined();
        seen[w.exchangeAccountId] = await contextAfter(1);
      }),
    );
    await (m as any).evaluateInner();
    expect(seen).toEqual({
      'acct-a': expectedContext('acct-a'),
      'acct-b': expectedContext('acct-b'),
    });
  });

  test('nothing to send means no context entered (no identity lookup)', async () => {
    const m = new LiquidationAlertMonitor({
      lastTicker: () => undefined,
    } as any);
    // Far from liquidation: neither check holds
    (m as any).watched = [{ ...position('acct-a'), snapshotMark: 130 }];
    let called = false;
    restore.push(
      stubMethod(m, 'notifyPosition', async () => {
        called = true;
      }),
    );
    await (m as any).evaluateInner();
    expect(called).toBe(false);
  });
});
