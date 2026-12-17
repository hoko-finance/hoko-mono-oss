import { describe, expect, test } from 'bun:test';
import {
  claimedChildPositionSlot,
  perpPositionKey,
  positionSlotKey,
  positionThreadKey,
} from '@hoko/notifications';
import { planIntentLeg } from './claim-orders';
import { protectionThreadKey } from './notify-events';

/** The slot a parentless claimed child names, as its perpPositionKey */
function claimedChildPositionKey(
  ...[acct, o, planRow]: [
    string,
    Parameters<typeof claimedChildPositionSlot>[1],
    { request: unknown } | undefined,
  ]
): string | undefined {
  const slot = claimedChildPositionSlot(acct, o, planRow?.request);
  return slot && positionSlotKey(slot);
}

const ACCT = 'efd8fb6d-77eb-4349-88d0-445754407e63';

/**
 * Protection events used to leave perps without a parent order ungrouped:
 * the user who staged three take-profits and a stop-loss on one long saw
 * "保护单已触发" (protection order triggered) and "保护单已自动撤销"
 * (protection order auto-cancelled) as two unrelated messages (2026-10-31).
 * The position itself is known for certain, so those now thread by position;
 * the order thread still wins whenever a parent order is known.
 */
describe('protectionThreadKey', () => {
  test('options thread by contract regardless of what else is known', () => {
    expect(
      protectionThreadKey({
        marketType: 'option',
        exchangeAccountId: ACCT,
        symbol: 'BTC-06NOV26-77000-C',
        parentOrderId: 'o1',
        positionThread: 'x',
      }),
    ).toBe(`option:${ACCT}:BTC-06NOV26-77000-C`);
  });

  test('a known parent order wins over the position', () => {
    expect(
      protectionThreadKey({
        marketType: 'perp',
        exchangeAccountId: ACCT,
        symbol: 'BTC-USDT-PERP',
        parentOrderId: 'o1',
        positionThread: positionThreadKey(
          perpPositionKey(ACCT, 'BTC-USDT-PERP', 'long', 'isolated'),
          new Date(0),
        ),
      }),
    ).toBe('order:o1');
  });

  test("without a parent, the position round's thread", () => {
    const positionThread = positionThreadKey(
      perpPositionKey(ACCT, 'BTC-USDT-PERP', 'long', 'isolated'),
      new Date(0),
    );
    expect(
      protectionThreadKey({
        marketType: 'perp',
        exchangeAccountId: ACCT,
        symbol: 'BTC-USDT-PERP',
        positionThread,
      }),
    ).toBe(positionThread);
  });

  test('nothing known → ungrouped, never a guess', () => {
    expect(
      protectionThreadKey({
        marketType: 'perp',
        exchangeAccountId: ACCT,
        symbol: 'BTC-USDT-PERP',
      }),
    ).toBeUndefined();
  });
});

describe('claimedChildPositionKey: which position a parentless child closed', () => {
  const ref = { symbol: 'BTC-USDT-PERP', marketType: 'perp' as const };

  test('a reduce-only sell closes the long; margin mode from the child row', () => {
    expect(
      claimedChildPositionKey(
        ACCT,
        { ref, side: 'sell', reduceOnly: true, marginMode: 'isolated' },
        undefined,
      ),
    ).toBe(perpPositionKey(ACCT, 'BTC-USDT-PERP', 'long', 'isolated'));
  });

  test('a reduce-only buy closes the short; margin mode falls back to the plan intent', () => {
    expect(
      claimedChildPositionKey(
        ACCT,
        { ref, side: 'buy', reduceOnly: true },
        { request: { marginMode: 'cross' } },
      ),
    ).toBe(perpPositionKey(ACCT, 'BTC-USDT-PERP', 'short', 'cross'));
  });

  test('margin mode unknown on both sides → no key (a wrong thread is worse than none)', () => {
    expect(
      claimedChildPositionKey(
        ACCT,
        { ref, side: 'sell', reduceOnly: true },
        { request: { marginMode: 'whatever' } },
      ),
    ).toBeUndefined();
    expect(
      claimedChildPositionKey(
        ACCT,
        { ref, side: 'sell', reduceOnly: true },
        undefined,
      ),
    ).toBeUndefined();
  });

  /**
   * 2026-11-02: an entry plan order's "计划委托已触发 · 建仓" notice went out
   * ungrouped, and the position's later alerts quoted a long-closed one's
   * instead. The entry is the first message of the position it opens.
   */
  test('an entry plan order threads on the position it opens (buy → long)', () => {
    expect(
      claimedChildPositionKey(
        ACCT,
        { ref, side: 'buy', reduceOnly: false, marginMode: 'cross' },
        undefined,
      ),
    ).toBe(perpPositionKey(ACCT, 'BTC-USDT-PERP', 'long', 'cross'));
    expect(
      claimedChildPositionKey(
        ACCT,
        { ref, side: 'sell', reduceOnly: false },
        { request: { marginMode: 'cross' } },
      ),
    ).toBe(perpPositionKey(ACCT, 'BTC-USDT-PERP', 'short', 'cross'));
  });

  test('options never get a perp position key', () => {
    expect(
      claimedChildPositionKey(
        ACCT,
        {
          ref: { symbol: 'BTC-06NOV26-77000-C', marketType: 'option' },
          side: 'sell',
          reduceOnly: true,
          marginMode: 'cross',
        },
        undefined,
      ),
    ).toBeUndefined();
  });
});

/**
 * A child order claimed through the plan ledger has no exchange label, no
 * parent legs and no position mirror to name its leg, so staged take-profits
 * set in Hoko were pushed as the generic "保护单已触发" (#1337). The ledger's
 * intent snapshot — side × direction inferred at placement — names it.
 */
describe('planIntentLeg: the leg of a plan-ledger child from its intent', () => {
  const sell = { side: 'sell' as const, reduceOnly: true };
  const buy = { side: 'buy' as const, reduceOnly: true };

  test('closing a long: rising to the trigger is TP, falling to it is SL', () => {
    expect(planIntentLeg(sell, { triggerDirection: 'risesTo' })).toBe('tp');
    expect(planIntentLeg(sell, { triggerDirection: 'fallsTo' })).toBe('sl');
  });

  test('closing a short: the other way round', () => {
    expect(planIntentLeg(buy, { triggerDirection: 'fallsTo' })).toBe('tp');
    expect(planIntentLeg(buy, { triggerDirection: 'risesTo' })).toBe('sl');
  });

  test('no direction on the row (pre-direction ledger rows) → say nothing', () => {
    expect(planIntentLeg(sell, { side: 'sell' })).toBeUndefined();
    expect(
      planIntentLeg(sell, { triggerDirection: 'sideways' }),
    ).toBeUndefined();
    expect(planIntentLeg(sell, null)).toBeUndefined();
    expect(planIntentLeg(sell, undefined)).toBeUndefined();
  });

  test('an entry plan order (not reduce-only) has no leg', () => {
    expect(
      planIntentLeg(
        { side: 'buy', reduceOnly: false },
        { triggerDirection: 'risesTo' },
      ),
    ).toBeUndefined();
  });
});
