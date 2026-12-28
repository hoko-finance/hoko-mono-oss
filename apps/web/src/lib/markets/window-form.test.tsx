import { beforeEach, describe, expect, test } from 'bun:test';
import type { ExchangeAccount } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { perpMarketQuery } from '@/lib/perp-market';

import { useTradeAccountStore } from '@/lib/trade-account-store';
import { setupDom } from '../../test/dom';
import {
  LEVERAGE_KEEP_MS,
  leverageRetryMs,
  useWindowForm,
  windowMarginMode,
} from './window-form';

setupDom();

const BTC = 'BTC-USDT-PERP';
const position = (symbol: string, marginMode: 'cross' | 'isolated') => ({
  accountId: 'a',
  exchange: 'bitget',
  ref: { exchange: 'bitget', marketType: 'perp', symbol },
  marginMode,
});

describe('windowMarginMode', () => {
  test('the mode of this account’s position on this contract, else isolated', () => {
    const held = [position('ETH-USDT-PERP', 'cross')];
    expect(windowMarginMode(held, 'a', 'ETH-USDT-PERP')).toBe('cross');
    expect(windowMarginMode(held, 'a', BTC)).toBe('isolated');
    // Another account's position says nothing about this one
    expect(windowMarginMode(held, 'b', 'ETH-USDT-PERP')).toBe('isolated');
    expect(windowMarginMode(undefined, 'a', BTC)).toBe('isolated');
  });
});

describe('useWindowForm', () => {
  let client: QueryClient;
  beforeEach(() => {
    useTradeAccountStore.setState({ byExchange: {} });
    client = new QueryClient({
      defaultOptions: {
        queries: { staleTime: Number.POSITIVE_INFINITY, retry: false },
      },
    });
    client.setQueryData(['exchange-accounts'], [
      { id: 'a', exchange: 'bitget', simulated: true, status: 'active' },
    ] as ExchangeAccount[]);
    client.setQueryData(perpMarketQuery('bitget', true, BTC).queryKey, {
      ticker: { last: '100', markPrice: '101' },
    });
  });
  const read = (symbol = BTC) =>
    renderHook(() => useWindowForm('bitget', true, symbol), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }).result.current;
  const form = () => read().form;
  const leverage = (mode: string, symbol: string, v: object) =>
    client.setQueryData(['perp-leverage', 'bitget', 'a', symbol, mode], v);

  test('nothing before the positions are read: the margin mode isn’t known', () => {
    leverage('isolated', BTC, { long: 10, short: 20 });
    expect(form()).toBeUndefined();
  });

  test('leverage as the exchange has it; not synced until both sides are read', () => {
    client.setQueryData(['perp-positions'], { positions: [] });
    leverage('isolated', BTC, { long: 10 });
    expect(form()?.leverageSynced).toBe(false);
    // The api answers 200 with `error` when the exchange didn't: said as a
    // failure, not as "still reading"
    leverage('isolated', BTC, { error: 'timeout' });
    expect(read()).toMatchObject({ leverageFailed: true });
    leverage('isolated', BTC, { long: 10, short: 20 });
    expect(read().leverageFailed).toBe(false);
    expect(form()).toMatchObject({
      symbol: BTC,
      lastPrice: 100,
      markPrice: 101,
      marginMode: 'isolated',
      leverage: { long: 10, short: 20 },
      leverageSynced: true,
      template: undefined,
    });
  });

  test('never set on the exchange isn’t a failed read', () => {
    client.setQueryData(['perp-positions'], { positions: [] });
    // What the api answers for a pair missing from Bitget's list
    leverage('isolated', BTC, { marginMode: 'isolated', perSide: true });
    expect(read()).toMatchObject({
      leverageUnset: true,
      leverageFailed: false,
      form: { leverageSynced: false },
    });
    leverage('isolated', BTC, { marginMode: 'isolated', error: 'timeout' });
    expect(read()).toMatchObject({
      leverageUnset: false,
      leverageFailed: true,
    });
    leverage('isolated', BTC, { long: 10, short: 20 });
    expect(read()).toMatchObject({
      leverageUnset: false,
      leverageFailed: false,
    });
  });

  test('what the user just set stands in until the exchange reads back', () => {
    client.setQueryData(['perp-positions'], { positions: [] });
    leverage('isolated', BTC, { marginMode: 'isolated' });
    leverage('cross', BTC, { marginMode: 'cross' });
    const { result } = renderHook(() => useWindowForm('bitget', true, BTC), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    act(() => result.current.confirmLeverage({ long: 5, short: 7 }));
    expect(result.current).toMatchObject({
      leverageUnset: false,
      form: { leverageSynced: true, leverage: { long: 5, short: 7 } },
    });
  });

  test('a failed read after a good one keeps it for a while, for the same contract only', () => {
    client.setQueryData(['perp-positions'], { positions: [] });
    const { result, rerender } = renderHook(
      ({ symbol }) => useWindowForm('bitget', true, symbol),
      {
        initialProps: { symbol: BTC },
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    const at = Date.now();
    const answer = (v: object, updatedAt: number, symbol = BTC) =>
      act(() => {
        client.setQueryData(
          ['perp-leverage', 'bitget', 'a', symbol, 'isolated'],
          v,
          { updatedAt },
        );
      });
    answer({ long: 10, short: 20 }, at);
    rerender({ symbol: BTC });
    answer({ error: 'exchange_unavailable' }, at + 60_000);
    rerender({ symbol: BTC });
    expect(result.current).toMatchObject({
      leverageFailed: false,
      form: { leverageSynced: true, leverage: { long: 10, short: 20 } },
    });
    // Too old to place by
    answer({ error: 'exchange_unavailable' }, at + LEVERAGE_KEEP_MS);
    rerender({ symbol: BTC });
    expect(result.current).toMatchObject({
      leverageFailed: true,
      form: { leverageSynced: false },
    });
    // Read, and none is set any more: not covered by the old value
    answer({ long: 10, short: 20 }, at);
    answer({ marginMode: 'isolated' }, at + 1_000);
    rerender({ symbol: BTC });
    expect(result.current.leverageUnset).toBe(true);
    // Another contract starts from nothing
    const ETH = 'ETH-USDT-PERP';
    answer({ long: 10, short: 20 }, at);
    answer({ error: 'exchange_unavailable' }, at + 1_000, ETH);
    rerender({ symbol: ETH });
    expect(result.current.leverageFailed).toBe(true);
  });

  test('an unread leverage is asked for again, slower each time, and not once read', () => {
    client.setQueryData(['perp-positions'], { positions: [] });
    leverage('isolated', BTC, { error: 'timeout' });
    const { unmount } = renderHook(() => useWindowForm('bitget', true, BTC), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    const q = client.getQueryCache().find({
      queryKey: ['perp-leverage', 'bitget', 'a', BTC, 'isolated'],
    });
    const options = q?.observers[0]?.options;
    const next = () => {
      const every = options?.refetchInterval;
      return typeof every === 'function' && q ? every(q as never) : every;
    };
    expect(next()).toBe(10_000);
    // Asked again by a render rather than by a miss: the same beat
    expect(next()).toBe(10_000);
    leverage('isolated', BTC, { error: 'timeout' });
    expect(next()).toBe(20_000);
    leverage('isolated', BTC, { long: 10 });
    expect(next()).toBe(40_000);
    leverage('isolated', BTC, { long: 10, short: 20 });
    expect(next()).toBe(false);
    // Lost again later: from the start, however often it had been read
    leverage('isolated', BTC, { error: 'timeout' });
    expect(next()).toBe(10_000);
    // Not in a hidden tab (react-query's default, not overridden)
    expect(options?.refetchIntervalInBackground).toBeFalsy();
    unmount();
    expect([1, 2, 3, 4, 5, 50].map(leverageRetryMs)).toEqual([
      10_000, 20_000, 40_000, 60_000, 60_000, 60_000,
    ]);
  });

  test('a cross position’s contract orders in cross, with cross’s leverage', () => {
    client.setQueryData(['perp-positions'], {
      positions: [position(BTC, 'cross')],
    });
    leverage('isolated', BTC, { long: 10, short: 20 });
    leverage('cross', BTC, { long: 3, short: 3 });
    expect(form()).toMatchObject({
      marginMode: 'cross',
      leverage: { long: 3, short: 3 },
    });
  });
});
