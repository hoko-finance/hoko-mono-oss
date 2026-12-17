/**
 * Locks down which book level the perp "最优价（BBO）" (best bid/offer) picks
 * (apps/web/src/lib/perp-bbo.ts).
 *
 * The reason to mechanize this chain is the same as for the quantity basis:
 * the resolved price becomes **the limit order's price verbatim**, and
 * flipping the buy and sell sides is an error that never raises anything and
 * just quietly places a wrong order —
 *  - A buy's "对手价" (counterparty price) taken from the bids: meant to take
 *    liquidity immediately, it sits motionless at the back of the queue;
 *  - A sell's "同向价" (same-side price) taken from the bids: meant to queue
 *    for a fill, it slams straight into the best bid and fills;
 *  - Falling back to a neighboring level when level 5 is missing: orders at a
 *    price the user never saw on screen.
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-perp-qty-unit).
 */
import { describe, expect, test } from 'bun:test';
import { resolveBboPrice } from '../apps/web/src/lib/perp-bbo';

/**
 * Asks from low to high, bids from high to low (the order both exchanges'
 * fanned-out books use)
 */
const book = {
  asks: [
    ['101', '1'],
    ['102', '1'],
    ['103', '1'],
    ['104', '1'],
    ['105', '1'],
  ],
  bids: [
    ['99', '1'],
    ['98', '1'],
    ['97', '1'],
    ['96', '1'],
    ['95', '1'],
  ],
} as const;

describe('resolveBboPrice', () => {
  test('counterparty price = opposite side of the book: buys look at asks, sells at bids', () => {
    expect(resolveBboPrice(book, 'buy', 'opponent1')).toBe(101);
    expect(resolveBboPrice(book, 'sell', 'opponent1')).toBe(99);
  });

  test('queue price = same side of the book: buys look at bids, sells at asks', () => {
    expect(resolveBboPrice(book, 'buy', 'queue1')).toBe(99);
    expect(resolveBboPrice(book, 'sell', 'queue1')).toBe(101);
  });

  test('"5" means the 5th level, not the 5th better price', () => {
    expect(resolveBboPrice(book, 'buy', 'opponent5')).toBe(105);
    expect(resolveBboPrice(book, 'sell', 'opponent5')).toBe(95);
    expect(resolveBboPrice(book, 'buy', 'queue5')).toBe(95);
    expect(resolveBboPrice(book, 'sell', 'queue5')).toBe(105);
  });

  test('a missing level returns undefined, **no fallback to adjacent levels**', () => {
    const thin = { asks: [['101', '1']], bids: [['99', '1']] } as const;
    expect(resolveBboPrice(thin, 'buy', 'opponent1')).toBe(101);
    expect(resolveBboPrice(thin, 'buy', 'opponent5')).toBeUndefined();
    expect(resolveBboPrice(thin, 'sell', 'queue5')).toBeUndefined();
  });

  test('missing book / invalid price is always undefined (the caller blocks submission on it)', () => {
    expect(resolveBboPrice(undefined, 'buy', 'opponent1')).toBeUndefined();
    expect(
      resolveBboPrice({ asks: [], bids: [] }, 'buy', 'opponent1'),
    ).toBeUndefined();
    expect(
      resolveBboPrice(
        { asks: [['0', '1']], bids: [['x', '1']] },
        'buy',
        'opponent1',
      ),
      // Neither 0 nor an unparseable price may be sent as a "book price"
    ).toBeUndefined();
    expect(
      resolveBboPrice(
        { asks: [['0', '1']], bids: [['x', '1']] },
        'sell',
        'opponent1',
      ),
    ).toBeUndefined();
  });
});
