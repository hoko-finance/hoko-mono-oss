import { afterEach, describe, expect, test } from 'bun:test';
import { directHistoryRequest } from '@hoko/public-candles';
import type {
  Candle,
  CandleInterval,
  CandlePriceType,
  InstrumentRef,
} from '@hoko/schemas';
import { BitgetPublicMarketClient } from './bitget/rest';
import { OkxPublicMarketClient } from './okx/rest';

/**
 * The web fetches perp history pages straight from the exchange (#2407,
 * `@hoko/public-candles` `directHistoryRequest`); the api pages through these
 * adapters. Where the browser's page meets the api's latest one, the two
 * must be the same request answered the same way — otherwise the chart gets a
 * seam (a duplicated or missing bar, volume in contracts on one side). This
 * replays both against one stubbed upstream and holds them byte-equal: the
 * URL (path and every query parameter) and the parsed candles.
 */

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const M15 = 15 * 60_000;
const T0 = 1_780_000_000_000 - (1_780_000_000_000 % M15);
const SERIES = Array.from({ length: 400 }, (_, i) => T0 + i * M15);
const BEFORE = SERIES[300] as number;

/** OKX: newest first, `after` exclusive; trade rows carry vol / volCcy */
function okxBody(url: URL) {
  const after = Number(
    url.searchParams.get('after') ?? Number.POSITIVE_INFINITY,
  );
  const limit = Number(url.searchParams.get('limit'));
  const trade = url.pathname.endsWith('history-candles');
  const data = SERIES.filter((t) => t < after)
    .slice(-limit)
    .reverse()
    .map((t) =>
      trade
        ? [String(t), '1', '2', '0.5', '1.5', '120', '1.2', '180', '1']
        : [String(t), '1', '2', '0.5', '1.5', '1'],
    );
  return { code: '0', msg: '', data };
}

/**
 * Bitget: `endTime` is "close ≤ endTime" (one extra bar at the boundary),
 * direction not guaranteed — hand them back unsorted with the extra one
 */
function bitgetBody(url: URL) {
  const end = Number(url.searchParams.get('endTime'));
  const limit = Number(url.searchParams.get('limit'));
  const data = SERIES.filter((t) => t + M15 - 1 <= end)
    .slice(-limit)
    .reverse()
    .map((t) => [String(t), '1', '2', '0.5', '1.5', '3', '4.5']);
  return { code: '00000', msg: 'success', data };
}

function stub(body: (url: URL) => unknown): string[] {
  const seen: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    seen.push(url.toString());
    return new Response(JSON.stringify(body(url)));
  }) as typeof fetch;
  return seen;
}

async function direct(
  exchange: 'okx' | 'bitget',
  priceType: CandlePriceType,
  interval: CandleInterval,
  limit: number,
): Promise<{ url: string; candles: Candle[] }> {
  const req = directHistoryRequest({
    exchange,
    simulated: false,
    symbol: 'BTC-USDT-PERP',
    interval,
    priceType,
    before: BEFORE,
    limit,
  });
  if (!req) throw new Error('expected a direct request');
  const res = await fetch(req.url);
  return { url: req.url, candles: req.parse(await res.json()) };
}

const ref: InstrumentRef = {
  exchange: 'okx',
  marketType: 'perp',
  symbol: 'BTC-USDT-PERP',
};

describe('direct history page = the adapter page (OKX)', () => {
  for (const priceType of ['last', 'mark', 'index'] as const) {
    test(`${priceType}`, async () => {
      const seen = stub(okxBody);
      const c = new OkxPublicMarketClient();
      const viaApi =
        priceType === 'last'
          ? await c.getCandles(ref, '15m', 300, { before: BEFORE })
          : await c.getReferenceCandles(priceType, ref, '15m', 300, {
              before: BEFORE,
            });
      const viaBrowser = await direct('okx', priceType, '15m', 300);
      expect(seen).toHaveLength(2);
      expect(viaBrowser.url).toBe(seen[0] as string);
      expect(viaBrowser.candles).toEqual(viaApi);
      expect(viaBrowser.candles.at(-1)?.ts).toBe(SERIES[299] as number);
    });
  }

  test('trade volume is the base column (volCcy), not contracts', async () => {
    stub(okxBody);
    const { candles } = await direct('okx', 'last', '15m', 10);
    expect(candles.every((k) => k.volume === '1.2')).toBe(true);
  });
});

describe('direct history page = the adapter page (Bitget live)', () => {
  const bref: InstrumentRef = { ...ref, exchange: 'bitget' };
  for (const priceType of ['last', 'mark', 'index'] as const) {
    test(`${priceType}`, async () => {
      const seen = stub(bitgetBody);
      const c = new BitgetPublicMarketClient();
      const viaApi =
        priceType === 'last'
          ? await c.getCandles(bref, '15m', 300, { before: BEFORE })
          : await c.getReferenceCandles(priceType, bref, '15m', 300, {
              before: BEFORE,
            });
      const viaBrowser = await direct('bitget', priceType, '15m', 300);
      expect(viaBrowser.url).toBe(seen[0] as string);
      expect(viaBrowser.candles).toEqual(viaApi);
      // The boundary bar the endTime rule lets through is filtered out (so
      // a page holds 99: the 100th slot went to it — a short page, not the
      // end)
      expect(viaBrowser.candles.at(-1)?.ts).toBe(SERIES[299] as number);
      expect(viaBrowser.candles).toHaveLength(99);
    });
  }
});
