import { describe, expect, test } from 'bun:test';
import { putMarketDataCredentials } from '@hoko/schemas';
import { verifyMarketDataCredentials } from './verify';

const alpaca = putMarketDataCredentials.parse({
  provider: 'alpaca',
  credentials: { keyId: 'PKTESTKEYID0000', secretKey: 'test-secret-value' },
});
const massive = putMarketDataCredentials.parse({
  provider: 'massive',
  credentials: { apiKey: 'massive-test-key' },
});

/** A fetch that records the call and answers `status` (with `body`) */
function stub(status: number | Error, body = '{"echo":"massive-test-key"}') {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string> });
    if (status instanceof Error) throw status;
    return new Response(body, { status });
  };
  return { calls, fetchImpl };
}

/** Massive's plan refusal, as measured (2026-12-15) */
const NOT_AUTHORIZED = JSON.stringify({
  status: 'NOT_AUTHORIZED',
  request_id: 'r1',
  message: 'You are not entitled to this data.',
});

describe('verifyMarketDataCredentials (#2282)', () => {
  test('Alpaca: key pair in the APCA headers, an IEX bar (free on every plan)', async () => {
    const { calls, fetchImpl } = stub(200);
    expect(await verifyMarketDataCredentials(alpaca, fetchImpl)).toEqual({
      ok: true,
      observed: { stock: true, etf: true },
    });
    expect(calls[0]?.url).toContain('data.alpaca.markets/v2/stocks/SPY/bars');
    expect(calls[0]?.url).toContain('feed=iex');
    expect(calls[0]?.headers['APCA-API-KEY-ID']).toBe('PKTESTKEYID0000');
    expect(calls[0]?.headers['APCA-API-SECRET-KEY']).toBe('test-secret-value');
  });

  test('Massive: a stocks request, the key in a header, never in the URL', async () => {
    const { calls, fetchImpl } = stub(200);
    expect(await verifyMarketDataCredentials(massive, fetchImpl)).toEqual({
      ok: true,
      observed: { stock: true, etf: true },
    });
    expect(calls[0]?.url).toContain('/v2/aggs/ticker/AAPL/prev');
    expect(calls[0]?.url).not.toContain('massive-test-key');
    expect(calls[0]?.headers.Authorization).toBe('Bearer massive-test-key');
  });

  test('Massive 403 NOT_AUTHORIZED (#2311): a good key whose plan lacks stocks', async () => {
    const { fetchImpl } = stub(403, NOT_AUTHORIZED);
    expect(await verifyMarketDataCredentials(massive, fetchImpl)).toEqual({
      ok: true,
      observed: { stock: false, etf: false },
    });
  });

  test.each([
    ['another JSON body', '{"status":"ERROR","error":"forbidden"}'],
    ['an HTML block page', '<html><body>403 Forbidden</body></html>'],
    ['an empty body', ''],
    ['a JSON null', 'null'],
  ])(
    'Massive 403 that is not the plan refusal (%s): nothing stored, retry',
    async (_, body) => {
      // Neither "a good key without stocks" (it would be saved unchecked,
      // stocks and ETFs hidden) nor "a wrong key" (that's a 401)
      const { fetchImpl } = stub(403, body);
      expect(await verifyMarketDataCredentials(massive, fetchImpl)).toEqual({
        ok: false,
        error: 'vendor_unreachable',
      });
    },
  );

  test('401 → credentials_invalid (both); Alpaca 403 too', async () => {
    for (const [input, status] of [
      [massive, 401],
      [alpaca, 401],
      [alpaca, 403],
    ] as const) {
      const { fetchImpl } = stub(status);
      expect(await verifyMarketDataCredentials(input, fetchImpl)).toEqual({
        ok: false,
        error: 'credentials_invalid',
      });
    }
  });

  test.each([
    [429],
    [500],
    [503],
    [new TypeError('fetch failed')],
    [new DOMException('timed out', 'TimeoutError')],
  ])(
    '%p → vendor_unreachable (a good key is never called wrong)',
    async (s) => {
      const { fetchImpl } = stub(s);
      expect(await verifyMarketDataCredentials(alpaca, fetchImpl)).toEqual({
        ok: false,
        error: 'vendor_unreachable',
      });
    },
  );
});
