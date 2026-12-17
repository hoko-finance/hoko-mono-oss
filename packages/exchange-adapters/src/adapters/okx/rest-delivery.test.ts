import { describe, expect, test } from 'bun:test';
import { OkxPublicMarketClient } from './rest';

/**
 * Delivery price of an expired option (epic #1997; the paper venue settles
 * on it). Response shape recorded from the live endpoint 2026-12-05. Pins:
 * the family and `after` of the request, the lookup by the instrument's own
 * insId, and undefined (never a neighbour's price) when it is not listed.
 */
describe('OKX getOptionDeliveryPrice', () => {
  function stub(data: unknown[]) {
    const original = globalThis.fetch;
    const calls: URL[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      calls.push(new URL(String(input)));
      return new Response(JSON.stringify({ code: '0', msg: '', data }), {
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    return {
      calls,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }
  const expiry = Date.UTC(2026, 11, 5, 8);
  const ref = {
    exchange: 'okx' as const,
    marketType: 'option' as const,
    symbol: 'BTC-05DEC26-39000-C',
  };
  const rows = [
    {
      ts: String(expiry),
      details: [
        {
          insId: 'BTC-USD-261205-39000-C',
          px: '44859.2038',
          type: 'exercised',
        },
        {
          insId: 'BTC-USD-261205-39000-P',
          px: '44859.2038',
          type: 'expired_otm',
        },
      ],
    },
    {
      ts: String(expiry - 86_400_000),
      details: [
        { insId: 'BTC-USD-261204-39000-C', px: '50946.89', type: 'exercised' },
      ],
    },
  ];

  test("returns the instrument's px; asks for the family, one hour past expiry", async () => {
    const h = stub(rows);
    try {
      expect(
        await new OkxPublicMarketClient({}).getOptionDeliveryPrice(ref, expiry),
      ).toBe('44859.2038');
      const q = h.calls[0]?.searchParams;
      expect(h.calls[0]?.pathname).toBe(
        '/api/v5/public/delivery-exercise-history',
      );
      expect(q?.get('instType')).toBe('OPTION');
      expect(q?.get('instFamily')).toBe('BTC-USD');
      expect(q?.get('after')).toBe(String(expiry + 3_600_000));
    } finally {
      h.restore();
    }
  });

  test('not published yet (only older expiries listed) → undefined', async () => {
    const h = stub(rows.slice(1));
    try {
      expect(
        await new OkxPublicMarketClient({}).getOptionDeliveryPrice(ref, expiry),
      ).toBeUndefined();
    } finally {
      h.restore();
    }
  });
});
