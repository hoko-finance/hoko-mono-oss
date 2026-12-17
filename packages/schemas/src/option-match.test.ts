import { describe, expect, test } from 'bun:test';
import { CONDITIONAL_LIMIT_TTL_MINUTES } from './common';
import {
  effectiveMarketLimit,
  effectiveTtlMinutes,
  entryTriggerSource,
  MARKET_LIMIT_DEFAULT_TTL_MINUTES,
  proOrderRequest,
} from './option-match';

const base = {
  exchange: 'okx' as const,
  underlying: 'BTC' as const,
  settle: 'coin' as const,
  expiryTs: 1_800_000_000_000,
  symbol: 'BTC-USD-250101-100000-C',
  quantity: '1',
};

const parse = (patch: Record<string, unknown>) =>
  proOrderRequest.safeParse({ ...base, ...patch });

describe('proOrderRequest: refine matrix of the four order types', () => {
  test('limit: must carry a price mode', () => {
    expect(parse({ priceOption: 'ask' }).success).toBe(true);
    expect(parse({}).success).toBe(false);
  });

  test('market: price mode / custom price / time in force forbidden, but ttl **allowed** (remainder rests)', () => {
    expect(parse({ orderType: 'market' }).success).toBe(true);
    expect(parse({ orderType: 'market', ttlMinutes: 5 }).success).toBe(true);
    expect(parse({ orderType: 'market', priceOption: 'ask' }).success).toBe(
      false,
    );
    expect(parse({ orderType: 'market', customPrice: '1' }).success).toBe(
      false,
    );
    expect(parse({ orderType: 'market', timeInForce: 'ioc' }).success).toBe(
      false,
    );
  });

  test('advanced limit: ioc/fok forbid ttl (terminate immediately, so expiry is meaningless), postOnly allowed', () => {
    expect(
      parse({ priceOption: 'ask', timeInForce: 'ioc', ttlMinutes: 5 }).success,
    ).toBe(false);
    expect(
      parse({ priceOption: 'ask', timeInForce: 'fok', ttlMinutes: 5 }).success,
    ).toBe(false);
    expect(
      parse({ priceOption: 'ask', timeInForce: 'postOnly', ttlMinutes: 5 })
        .success,
    ).toBe(true);
  });

  test('custom must carry an order price > 0 (audit E3)', () => {
    expect(parse({ priceOption: 'custom' }).success).toBe(false);
    expect(parse({ priceOption: 'custom', customPrice: '0' }).success).toBe(
      false,
    );
    expect(parse({ priceOption: 'custom', customPrice: '1.5' }).success).toBe(
      true,
    );
  });

  test('plan orders are always limit: orderType must not express market again', () => {
    const trigger = { source: 'index' as const, price: '100000' };
    expect(parse({ priceOption: 'ask', entryTrigger: trigger }).success).toBe(
      true,
    );
    expect(parse({ orderType: 'market', entryTrigger: trigger }).success).toBe(
      false,
    );
  });

  test('plan orders forbid timeInForce (the snapshot has no such field; orders sent at trigger are always GTC)', () => {
    expect(
      parse({
        priceOption: 'ask',
        timeInForce: 'ioc',
        entryTrigger: { source: 'index', price: '1' },
      }).success,
    ).toBe(false);
  });

  test('plan order market execution: price mode / custom price forbidden', () => {
    expect(
      parse({
        entryTrigger: { source: 'premium', price: '1', execution: 'market' },
      }).success,
    ).toBe(true);
    expect(
      parse({
        priceOption: 'ask',
        entryTrigger: { source: 'premium', price: '1', execution: 'market' },
      }).success,
    ).toBe(false);
  });

  test('trigger source required: missing source → 422', () => {
    expect(
      parse({ priceOption: 'ask', entryTrigger: { price: '1' } }).success,
    ).toBe(false);
  });

  /**
   * Both deprecated compatibility paths are removed (#308). The three
   * assertions each pin one **silent** failure mode:
   *
   * - `basis` alone: deleting the field without strict, zod strips it and then
   *   "source required" blocks with 422 — looks right, but the reason is "no
   *   trigger source chosen" rather than "this field is gone".
   * - `basis` + `source` together: the truly dangerous one. Without strict it
   *   silently places by `source`, and an old client thinks it chose the
   *   basis option while the order rests on another price track.
   * - `source:'mark'`: whether the enum is fully cleaned (don't just change
   *   the dropdown).
   */
  test('the two removed items always 422: basis (alone / together) and source:mark', () => {
    expect(
      parse({ priceOption: 'ask', entryTrigger: { basis: 'mark', price: '1' } })
        .success,
    ).toBe(false);
    expect(
      parse({
        priceOption: 'ask',
        entryTrigger: { basis: 'index', source: 'index', price: '1' },
      }).success,
    ).toBe(false);
    expect(
      parse({
        priceOption: 'ask',
        entryTrigger: { source: 'mark', price: '1' },
      }).success,
    ).toBe(false);
  });

  test('the four remaining sources are accepted as usual', () => {
    for (const source of entryTriggerSource.options) {
      expect(
        parse({ priceOption: 'ask', entryTrigger: { source, price: '1' } })
          .success,
        source,
      ).toBe(true);
    }
    expect(entryTriggerSource.options).not.toContain('mark');
  });
});

describe('server default TTL for market-limit orders', () => {
  test('both creation paths count as market-limit orders (missing plan orders would leave resting orders that never expire)', () => {
    expect(effectiveMarketLimit({ orderType: 'market' })).toBe(true);
    expect(
      effectiveMarketLimit({ entryTrigger: { execution: 'market' } }),
    ).toBe(true);
    expect(effectiveMarketLimit({ orderType: 'limit' })).toBe(false);
  });

  test('omitted fills in 3 minutes; explicit null = explicitly none; explicit number unchanged', () => {
    expect(effectiveTtlMinutes({ orderType: 'market' })).toBe(
      MARKET_LIMIT_DEFAULT_TTL_MINUTES,
    );
    expect(effectiveTtlMinutes({ orderType: 'market', ttlMinutes: null })).toBe(
      null,
    );
    expect(effectiveTtlMinutes({ orderType: 'market', ttlMinutes: 7 })).toBe(7);
    // The limit path has no server default: empty = no TTL
    expect(effectiveTtlMinutes({ orderType: 'limit' })).toBeUndefined();
  });

  test('plan order market execution gets the default too (persisted by engine, not via the api order path)', () => {
    expect(effectiveTtlMinutes({ entryTrigger: { execution: 'market' } })).toBe(
      MARKET_LIMIT_DEFAULT_TTL_MINUTES,
    );
  });

  // #792: placed orders from limit execution used to rest GTC until contract
  // expiry
  test('plan order limit execution defaults to 30 minutes (same source as platform-leg limit orders)', () => {
    for (const execution of ['limit', undefined] as const) {
      expect(
        effectiveTtlMinutes({
          orderType: 'limit',
          entryTrigger: { execution },
        }),
      ).toBe(CONDITIONAL_LIMIT_TTL_MINUTES);
    }
    expect(CONDITIONAL_LIMIT_TTL_MINUTES).toBe(30);
    expect(
      effectiveTtlMinutes({
        entryTrigger: { execution: 'limit' },
        ttlMinutes: null,
      }),
    ).toBe(null);
    expect(
      effectiveTtlMinutes({
        entryTrigger: { execution: 'limit' },
        ttlMinutes: 90,
      }),
    ).toBe(90);
  });
});
