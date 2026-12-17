import { describe, expect, test } from 'bun:test';
import { entryPriceFollowsAsk } from './entry-executor';

/**
 * #793: the frontend's "卖一价" (Best ask) option sends "limit +
 * priceOption:'ask'" rather than taker_limit. If "re-fetch the best ask" after
 * self-trade clearing cancels our own sells recognized only taker_limit, then
 * when the cancelled order was the original best ask, this order would rest
 * unfilled at a price level that no longer exists.
 */
describe('entryPriceFollowsAsk', () => {
  test('recognizes both forms of "take the best ask at trigger time"', () => {
    expect(entryPriceFollowsAsk({ execution: 'taker_limit' })).toBe(true);
    expect(
      entryPriceFollowsAsk({ execution: 'limit', priceOption: 'ask' }),
    ).toBe(true);
    // Old snapshots have no execution field; go by priceOption
    expect(entryPriceFollowsAsk({ priceOption: 'ask' })).toBe(true);
  });

  test('best bid / mark price / custom do not re-fetch the best ask', () => {
    for (const priceOption of ['bid', 'mark', 'custom'] as const) {
      expect(entryPriceFollowsAsk({ execution: 'limit', priceOption })).toBe(
        false,
      );
    }
  });
});
