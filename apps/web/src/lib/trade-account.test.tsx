import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { ExchangeAccount } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { setupDom } from '../test/dom';
import {
  decodeTradeTarget,
  encodeTradeTarget,
  pickTradeAccountId,
  tradeTargetLabel,
  tradeTargetOptions,
} from './trade-account';
import { useTradeAccountStore } from './trade-account-store';

/**
 * "Exchange + account" selection (#830).
 *
 * Three checks: with a single unnamed account the dropdown is **identical
 * word for word** to before the redesign (no selector); with multiple accounts each
 * account is listed, and after switching the request carries the matching
 * accountId with a different query key; when nothing is remembered (old user
 * / new device) or the remembered account was unbound, fall back to the
 * exchange's **earliest bound** one.
 */

// Same shape as perp-max-open.test.tsx: api.ts fetches the Privy token, and
// there's no Provider here
mock.module('./privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));
const { usePerpAccount } = await import('./perp-orders');

setupDom();

const A = '00000000-0000-4000-8000-0000000830a1';
const B = '00000000-0000-4000-8000-0000000830b1';
const C = '00000000-0000-4000-8000-0000000830c1';

const acct = (
  id: string,
  exchange: ExchangeAccount['exchange'],
  extra: Partial<ExchangeAccount> = {},
): ExchangeAccount => ({
  id,
  exchange,
  status: 'active',
  simulated: true,
  ...extra,
});

/**
 * The account list endpoint returns **newest first** by creation time: B was
 * bound later, A earlier
 */
const TWO_OKX = [
  acct(B, 'okx', { apiKeyMasked: 'bbbbb*****', label: '策略号' }),
  acct(A, 'okx', { apiKeyMasked: 'aaaaa*****' }),
  acct(C, 'bitget', { apiKeyMasked: 'ccccc*****' }),
];

const EXCHANGES = [
  { id: 'okx' as const, name: 'OKX' },
  { id: 'bitget' as const, name: 'Bitget' },
  { id: 'deribit' as const, name: 'Deribit' },
];

describe('pickTradeAccountId', () => {
  test('the remembered account is still in use: that one', () => {
    expect(pickTradeAccountId(TWO_OKX, 'okx', B)).toBe(B);
  });

  test('nothing remembered (existing user / new device): the earliest bound account, not the first in the list', () => {
    expect(pickTradeAccountId(TWO_OKX, 'okx', undefined)).toBe(A);
  });

  test('remembered account unbound / invalid / on another exchange: falls back to the earliest bound', () => {
    expect(pickTradeAccountId(TWO_OKX, 'okx', C)).toBe(A);
    expect(
      pickTradeAccountId(
        [acct(B, 'okx', { status: 'invalid' }), acct(A, 'okx')],
        'okx',
        B,
      ),
    ).toBe(A);
  });

  test('no usable account on that exchange: undefined (requests carry no accountId)', () => {
    expect(pickTradeAccountId(TWO_OKX, 'deribit', undefined)).toBeUndefined();
  });
});

describe('tradeTargetOptions', () => {
  test('single unnamed account: identical to the pre-redesign "Name (mask)", one item per exchange', () => {
    const opts = tradeTargetOptions(
      [acct(A, 'okx', { apiKeyMasked: 'aaaaa*****' })],
      EXCHANGES,
    );
    expect(opts.map((o) => o.label)).toEqual([
      'OKX (aaaaa*****)',
      'Bitget',
      'Deribit',
    ]);
  });

  test('single named account: its name, like the multi-account items', () => {
    const one = [
      acct(A, 'okx', { apiKeyMasked: 'aaaaa*****', label: ' 主号 ' }),
    ];
    expect(tradeTargetOptions(one, EXCHANGES)[0]?.label).toBe('OKX · 主号');
    expect(tradeTargetLabel(one, 'okx', 'OKX', undefined)).toBe('OKX · 主号');
  });

  test('two accounts on one exchange: one item per account (earliest first), name preferred, mask as fallback', () => {
    const opts = tradeTargetOptions(TWO_OKX, EXCHANGES);
    expect(opts.map((o) => [o.label, o.accountId])).toEqual([
      ['OKX · aaaaa*****', A],
      ['OKX · 策略号', B],
      ['Bitget (ccccc*****)', C],
      ['Deribit', undefined],
    ]);
    expect(new Set(opts.map((o) => o.value)).size).toBe(opts.length);
  });

  test('dropdown value encoding round trip', () => {
    expect(decodeTradeTarget(encodeTradeTarget('okx', A))).toEqual({
      exchange: 'okx',
      accountId: A,
    });
    expect(decodeTradeTarget(encodeTradeTarget('deribit', undefined))).toEqual({
      exchange: 'deribit',
    });
  });
});

describe('tradeTargetLabel (the trigger once an item is picked)', () => {
  test('a renamed account shows its name, not its masked key, matching its dropdown item', () => {
    expect(tradeTargetLabel(TWO_OKX, 'okx', 'OKX', B)).toBe('OKX · 策略号');
    expect(tradeTargetLabel(TWO_OKX, 'okx', 'OKX', A)).toBe('OKX · aaaaa*****');
  });

  test('nothing remembered: the earliest bound account, like the order path', () => {
    expect(tradeTargetLabel(TWO_OKX, 'okx', 'OKX', undefined)).toBe(
      'OKX · aaaaa*****',
    );
  });

  test('single account: "Name (mask)"; unbound or still loading: the bare name', () => {
    expect(tradeTargetLabel(TWO_OKX, 'bitget', 'Bitget', undefined)).toBe(
      'Bitget (ccccc*****)',
    );
    expect(tradeTargetLabel(TWO_OKX, 'deribit', 'Deribit', undefined)).toBe(
      'Deribit',
    );
    expect(tradeTargetLabel(undefined, 'okx', 'OKX', B)).toBe('OKX');
  });

  test('every item reads the same on the trigger once picked', () => {
    for (const o of tradeTargetOptions(TWO_OKX, EXCHANGES)) {
      const name = EXCHANGES.find((e) => e.id === o.exchange)?.name ?? '';
      expect(tradeTargetLabel(TWO_OKX, o.exchange, name, o.accountId)).toBe(
        o.label,
      );
    }
  });
});

describe('switching accounts: requests carry the matching accountId, query keys never mix', () => {
  const realFetch = globalThis.fetch;
  const asked: (string | null)[] = [];

  beforeEach(() => {
    asked.length = 0;
    useTradeAccountStore.setState({ byExchange: {} });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      asked.push(url.searchParams.get('accountId'));
      return new Response(
        JSON.stringify({
          accountId: url.searchParams.get('accountId'),
          exchange: 'okx',
          simulated: true,
          marginCurrency: 'USDT',
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function setup(accounts: ExchangeAccount[]) {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
    });
    client.setQueryData(['exchange-accounts'], accounts);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    return {
      client,
      hook: renderHook(() => usePerpAccount('okx'), { wrapper }),
    };
  }

  test('defaults to the earliest bound A; switching to B starts a new key and requests carry B', async () => {
    const { client, hook } = setup(TWO_OKX);
    await waitFor(() => expect(hook.result.current.data?.accountId).toBe(A));
    act(() => useTradeAccountStore.getState().setAccount('okx', B));
    await waitFor(() => expect(hook.result.current.data?.accountId).toBe(B));
    expect(asked).toEqual([A, B]);
    const keys = client
      .getQueryCache()
      .findAll({ queryKey: ['perp-account'] })
      .map((q) => q.queryKey);
    expect(keys).toEqual([
      ['perp-account', 'okx', A],
      ['perp-account', 'okx', B],
    ]);
  });

  test('single account: still carries its accountId (the frontend must always send it before multi-account opens, #829)', async () => {
    const { hook } = setup([acct(A, 'okx')]);
    await waitFor(() => expect(hook.result.current.data?.accountId).toBe(A));
    expect(asked).toEqual([A]);
  });
});
