import { describe, expect, test } from 'bun:test';
import { DeribitPublicMarketClient } from './rest';

/**
 * Delivery price of an expired option (epic #1997). `get_delivery_prices`
 * is per index and per day (recorded 2026-12-05: btc_usd 2026-12-05 →
 * 44857.87). Pins the index name for coin / USDC options, the lookup by the
 * expiry's UTC date, and undefined when that day is not listed yet.
 */
describe('Deribit getOptionDeliveryPrice', () => {
  function stub(data: { date: string; delivery_price: number }[]) {
    const original = globalThis.fetch;
    const calls: URL[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      calls.push(new URL(String(input)));
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          result: { data, records_total: data.length },
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    return {
      calls,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }
  const expiry = Date.UTC(2026, 11, 5, 8);
  const days = [
    { date: '2026-12-05', delivery_price: 44857.87 },
    { date: '2026-12-04', delivery_price: 50944.68 },
  ];
  const ref = (symbol: string) => ({
    exchange: 'deribit' as const,
    marketType: 'option' as const,
    symbol,
  });

  test("coin-margined: btc_usd, the expiry's UTC date", async () => {
    const h = stub(days);
    try {
      expect(
        await new DeribitPublicMarketClient({}).getOptionDeliveryPrice(
          ref('BTC-05DEC26-40000-C'),
          expiry,
        ),
      ).toBe('44857.87');
      expect(h.calls[0]?.pathname).toBe('/api/v2/public/get_delivery_prices');
      expect(h.calls[0]?.searchParams.get('index_name')).toBe('btc_usd');
    } finally {
      h.restore();
    }
  });

  test('USDC-settled options read the usdc index', async () => {
    const h = stub(days);
    try {
      await new DeribitPublicMarketClient({}).getOptionDeliveryPrice(
        ref('BTC_USDC-05DEC26-40000-C'),
        expiry,
      );
      expect(h.calls[0]?.searchParams.get('index_name')).toBe('btc_usdc');
    } finally {
      h.restore();
    }
  });

  test('that day not listed yet → undefined, never the previous day', async () => {
    const h = stub(days.slice(1));
    try {
      expect(
        await new DeribitPublicMarketClient({}).getOptionDeliveryPrice(
          ref('BTC-05DEC26-40000-C'),
          expiry,
        ),
      ).toBeUndefined();
    } finally {
      h.restore();
    }
  });
});
