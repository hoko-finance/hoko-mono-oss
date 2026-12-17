import { describe, expect, test } from 'bun:test';
import {
  exchangePublicDataCatalog,
  publicDataCatalogList,
  resolvedPublicInstrument,
} from '@hoko/schemas';
import { OpenAPIHono } from '@hono/zod-openapi';
import { createAgentDataSourcesRoutes } from './agent-data-sources';

const NOW = Date.UTC(2026, 11, 10, 12, 34, 56);

function app() {
  // Mounted the way app.ts does
  return new OpenAPIHono().route(
    '/agent/v1',
    createAgentDataSourcesRoutes(() => NOW),
  );
}

async function get(path: string) {
  const res = await app().request(path);
  return { status: res.status, headers: res.headers, body: await res.json() };
}

describe('GET /agent/v1/data-sources', () => {
  test('lists every catalogued exchange, schema-valid, no auth', async () => {
    const { status, body, headers } = await get('/agent/v1/data-sources');
    expect(status).toBe(200);
    expect(headers.get('cache-control')).toBe('public, max-age=300');
    const parsed = publicDataCatalogList.parse(body);
    expect(parsed.exchanges.map((e) => e.exchange)).toEqual([
      'okx',
      'bitget',
      'deribit',
    ]);
  });

  test('one exchange', async () => {
    const { status, body } = await get('/agent/v1/data-sources/deribit');
    expect(status).toBe(200);
    expect(exchangePublicDataCatalog.parse(body).exchange).toBe('deribit');
  });

  test('unknown exchange → 404 naming the supported ones', async () => {
    for (const ex of ['binance', 'nope', '__proto__']) {
      const { status, body } = await get(`/agent/v1/data-sources/${ex}`);
      expect(status).toBe(404);
      expect(body).toMatchObject({
        error: 'unknown_exchange',
        supported: ['okx', 'bitget', 'deribit'],
      });
    }
  });
});

describe('GET /agent/v1/instruments/resolve', () => {
  const resolve = (exchange: string, symbol: string) =>
    get(
      `/agent/v1/instruments/resolve?${new URLSearchParams({ exchange, symbol })}`,
    );
  const urlOf = (body: unknown, endpointId: string) =>
    resolvedPublicInstrument
      .parse(body)
      .links.find((l) => l.endpointId === endpointId)?.url;

  test('OKX perp', async () => {
    const { status, body } = await resolve('okx', 'BTC-USDT-PERP');
    expect(status).toBe(200);
    expect(body).toMatchObject({
      nativeId: 'BTC-USDT-SWAP',
      marketType: 'perp',
    });
    expect(urlOf(body, 'fundingRate')).toBe(
      'https://openapi.okx.com/api/v5/public/funding-rate?instId=BTC-USDT-SWAP',
    );
  });

  test('Bitget perp', async () => {
    const { status, body } = await resolve('bitget', 'BTC-USDT-PERP');
    expect(status).toBe(200);
    expect(body).toMatchObject({
      nativeId: 'BTCUSDT',
      nativeParams: { category: 'USDT-FUTURES', symbol: 'BTCUSDT' },
    });
    expect(urlOf(body, 'tickers')).toBe(
      'https://api.bitget.com/api/v3/market/tickers?category=USDT-FUTURES&symbol=BTCUSDT',
    );
  });

  test('Deribit option', async () => {
    const { status, body, headers } = await resolve(
      'deribit',
      'BTC-08AUG26-100000-C',
    );
    expect(status).toBe(200);
    expect(headers.get('cache-control')).toBe('public, max-age=60');
    expect(body).toMatchObject({
      nativeId: 'BTC-8AUG26-100000-C',
      marketType: 'option',
    });
    expect(urlOf(body, 'ticker')).toBe(
      'https://www.deribit.com/api/v2/public/ticker?instrument_name=BTC-8AUG26-100000-C',
    );
  });

  test('unknown exchange → 404', async () => {
    const { status, body } = await resolve('binance', 'BTC-USDT-PERP');
    expect(status).toBe(404);
    expect(body).toMatchObject({ error: 'unknown_exchange' });
  });

  test('not a unified symbol → 422 invalid_symbol', async () => {
    const { status, body } = await resolve('okx', 'BTCUSDT');
    expect(status).toBe(422);
    expect(body).toMatchObject({ error: 'invalid_symbol' });
    expect((body as { message: string }).message).toContain('BTCUSDT');
  });

  test('market type the exchange does not map → 422', async () => {
    const { status, body } = await resolve('bitget', 'BTC-27MAR26-70000-C');
    expect(status).toBe(422);
    expect(body).toMatchObject({ error: 'unsupported_market_type' });
  });

  test('missing or oversized params → 400', async () => {
    expect(
      (await get('/agent/v1/instruments/resolve?exchange=okx')).status,
    ).toBe(400);
    expect((await resolve('okx', `${'A'.repeat(65)}-USDT`)).status).toBe(400);
  });
});
