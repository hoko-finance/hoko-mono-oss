import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  BitgetPrivateTradingClient,
  resetBitgetAccountCaches,
} from './bitget/rest-private';
import { OkxPrivateTradingClient } from './okx/rest-private';

/**
 * Issue #697: account taker fee rate, used on the close side of the
 * breakeven price. The two exchanges use opposite sign conventions (OKX
 * `feeGroup[].taker` negative = charged, Bitget `takerFeeRate` positive =
 * charged); the adapter unifies to "decimal, positive = charged". Unreadable
 * → undefined — callers fall back to the conservative constant, never 0.
 */
const original = globalThis.fetch;
beforeEach(resetBitgetAccountCaches);
afterEach(() => {
  globalThis.fetch = original;
});

function stub(body: unknown): string[] {
  const calls: string[] = [];
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
  }) as unknown as typeof fetch;
  return calls;
}

const perp = (exchange: 'okx' | 'bitget', symbol = 'ETH-USDT-PERP') => ({
  exchange,
  marketType: 'perp' as const,
  symbol,
});

describe('OKX getTakerFeeRate', () => {
  const client = () =>
    new OkxPrivateTradingClient({
      exchange: 'okx',
      apiKey: 'k',
      apiSecret: 's',
      passphrase: 'p',
    });

  test('queries with instType=SWAP + instFamily; negative feeGroup.taker flipped to a positive charge rate', async () => {
    const calls = stub({
      code: '0',
      msg: '',
      data: [
        {
          taker: '-0.0009', // Deprecated top-level field, not read
          feeGroup: [{ groupId: '4', maker: '-0.0002', taker: '-0.0005' }],
        },
      ],
    });
    expect(await client().getTakerFeeRate(perp('okx'))).toBeCloseTo(0.0005, 12);
    expect(calls[0]).toContain('/api/v5/account/trade-fee?');
    expect(calls[0]).toContain('instType=SWAP');
    expect(calls[0]).toContain('instFamily=ETH-USDT');
  });

  test('with several groups takes the highest-charging one (breakeven price can only be looser); fee kickback counts as 0', async () => {
    stub({
      code: '0',
      msg: '',
      data: [
        {
          feeGroup: [
            { groupId: '4', taker: '-0.0004' },
            { groupId: '5', taker: '-0.0006' },
          ],
        },
      ],
    });
    expect(await client().getTakerFeeRate(perp('okx'))).toBeCloseTo(0.0006, 12);
    stub({ code: '0', msg: '', data: [{ feeGroup: [{ taker: '0.0001' }] }] });
    expect(await client().getTakerFeeRate(perp('okx'))).toBe(0);
  });

  test('unreadable (empty feeGroup / empty string) → undefined, not 0; non-perps are not queried', async () => {
    stub({ code: '0', msg: '', data: [{ feeGroup: [] }] });
    expect(await client().getTakerFeeRate(perp('okx'))).toBeUndefined();
    stub({ code: '0', msg: '', data: [{ feeGroup: [{ taker: '' }] }] });
    expect(await client().getTakerFeeRate(perp('okx'))).toBeUndefined();
    const calls = stub({ code: '0', msg: '', data: [] });
    expect(
      await client().getTakerFeeRate({
        exchange: 'okx',
        marketType: 'option',
        symbol: 'BTC-USD-260925-60000-C',
      }),
    ).toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe('Bitget getTakerFeeRate', () => {
  const client = () =>
    new BitgetPrivateTradingClient({
      exchange: 'bitget',
      apiKey: 'k',
      apiSecret: 'cw==',
      passphrase: 'p',
    });
  const ok = (data: unknown) => ({ code: '00000', msg: 'success', data });

  test('all-fee-rate queried once per category, takes the row matching symbol; positive values as is', async () => {
    const calls = stub(
      ok([
        { symbol: 'BTCUSDT', makerFeeRate: '0.0001', takerFeeRate: '0.0009' },
        { symbol: 'ETHUSDT', makerFeeRate: '0.0002', takerFeeRate: '0.0006' },
      ]),
    );
    expect(await client().getTakerFeeRate(perp('bitget'))).toBeCloseTo(
      0.0006,
      12,
    );
    // The per-pair /fee-rate returns 40404 on demo trading, so it isn't used
    expect(calls[0]).toContain('/api/v3/account/all-fee-rate?');
    expect(calls[0]).toContain('category=USDT-FUTURES');
    // The endpoint allows 3 / s: the other contracts read the same table (#2598)
    await Promise.all([
      client().getTakerFeeRate(perp('bitget', 'BTC-USDT-PERP')),
      client().getTakerFeeRate(perp('bitget')),
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain('symbol=');
  });

  test('a symbol the table lacks is asked for on its own', async () => {
    const calls = stub(ok([{ symbol: 'BTCUSDT', takerFeeRate: '0.0006' }]));
    await client().getTakerFeeRate(perp('bitget'));
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('symbol=ETHUSDT');
  });

  test('a failed read isn’t kept', async () => {
    stub({ code: '40000', msg: 'busy' });
    await expect(client().getTakerFeeRate(perp('bitget'))).rejects.toThrow();
    stub(ok([{ symbol: 'ETHUSDT', takerFeeRate: '0.0006' }]));
    expect(await client().getTakerFeeRate(perp('bitget'))).toBe(0.0006);
  });

  test('unreadable → undefined (empty array / symbol missing / empty string); negative (fee kickback) counts as 0', async () => {
    stub(ok([]));
    expect(await client().getTakerFeeRate(perp('bitget'))).toBeUndefined();
    resetBitgetAccountCaches();
    stub(ok([{ symbol: 'BTCUSDT', takerFeeRate: '0.0006' }]));
    expect(await client().getTakerFeeRate(perp('bitget'))).toBeUndefined();
    resetBitgetAccountCaches();
    stub(ok([{ symbol: 'ETHUSDT', takerFeeRate: '' }]));
    expect(await client().getTakerFeeRate(perp('bitget'))).toBeUndefined();
    resetBitgetAccountCaches();
    stub(ok([{ symbol: 'ETHUSDT', takerFeeRate: '-0.0001' }]));
    expect(await client().getTakerFeeRate(perp('bitget'))).toBe(0);
  });
});
