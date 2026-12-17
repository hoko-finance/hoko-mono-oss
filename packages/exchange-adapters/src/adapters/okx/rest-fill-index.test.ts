import { describe, expect, test } from 'bun:test';
import { OkxPublicMarketClient } from './rest';

/**
 * Index price at the moment of a historical fill (#775 backfill): OKX has no
 * public endpoint for index-by-fill, so take the close of the 1m index candle
 * for the fill's minute (minute-level approximation). Pins three things:
 * `after` must be the start of the next minute so the first candle lands on
 * the fill's minute; a returned candle for a different minute is rejected;
 * the underlying is the first segment of the symbol.
 */
describe('OKX getFillIndexPrice', () => {
  function stub(rows: string[][]) {
    const original = globalThis.fetch;
    const calls: URL[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      calls.push(new URL(String(input)));
      return new Response(JSON.stringify({ code: '0', msg: '', data: rows }), {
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
  const minute = Date.UTC(2026, 8, 17, 8, 0, 0);
  const args = {
    symbol: 'BTC-17SEP26-74500-P',
    fillId: 'x',
    ts: minute + 30_000,
  };

  test('takes the close of the 1m candle for the minute of the fill', async () => {
    const h = stub([
      [String(minute), '76390', '76410', '76380', '76402.7', '1'],
    ]);
    try {
      expect(await new OkxPublicMarketClient({}).getFillIndexPrice(args)).toBe(
        '76402.7',
      );
      const q = h.calls[0]?.searchParams;
      expect(h.calls[0]?.pathname).toBe('/api/v5/market/history-index-candles');
      expect(q?.get('instId')).toBe('BTC-USD');
      expect(q?.get('bar')).toBe('1m');
      // after = start of the next minute: returns candles "earlier than it",
      // so the first one is the fill's minute
      expect(q?.get('after')).toBe(String(minute + 60_000));
    } finally {
      h.restore();
    }
  });

  test('returned candle is not the fill minute (data gap) → undefined, no neighboring minute substituted', async () => {
    const h = stub([[String(minute - 60_000), '1', '1', '1', '76000', '1']]);
    try {
      expect(
        await new OkxPublicMarketClient({}).getFillIndexPrice(args),
      ).toBeUndefined();
    } finally {
      h.restore();
    }
  });

  test('no data → undefined', async () => {
    const h = stub([]);
    try {
      expect(
        await new OkxPublicMarketClient({}).getFillIndexPrice(args),
      ).toBeUndefined();
    } finally {
      h.restore();
    }
  });
});
