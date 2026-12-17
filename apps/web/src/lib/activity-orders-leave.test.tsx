import { describe, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { setupDom } from '../test/dom';
import { useRefetchPositionsWhenOrdersLeave } from './activity';

setupDom();

type Pages = Parameters<typeof useRefetchPositionsWhenOrdersLeave>[0];

function order(id: string, marketType: 'perp' | 'option') {
  return {
    clientOrderId: id,
    ref: { exchange: 'okx' as const, marketType, symbol: 'BTC-USDT-SWAP' },
  };
}

function Probe({ pages }: { pages: Pages }) {
  useRefetchPositionsWhenOrdersLeave(pages);
  return null;
}

function mount(pages: Pages) {
  const queryClient = new QueryClient();
  const invalidate = mock(() => Promise.resolve());
  queryClient.invalidateQueries =
    invalidate as unknown as QueryClient['invalidateQueries'];
  const view = render(
    <QueryClientProvider client={queryClient}>
      <Probe pages={pages} />
    </QueryClientProvider>,
  );
  const rerender = (next: Pages) =>
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <Probe pages={next} />
      </QueryClientProvider>,
    );
  const keys = () => invalidate.mock.calls.map((c) => (c as unknown[])[0]);
  return { rerender, keys, invalidate };
}

describe('one fewer open-order row → immediately refetch current positions for that product', () => {
  test('the first tick only records, no invalidation; no invalidation when no row disappeared', () => {
    const { rerender, invalidate } = mount([
      { orders: [order('a', 'perp'), order('b', 'perp')] },
    ]);
    expect(invalidate).not.toHaveBeenCalled();
    // Same two rows, or one row added: neither counts as "one fewer"
    rerender([{ orders: [order('a', 'perp'), order('b', 'perp')] }]);
    rerender([
      { orders: [order('a', 'perp'), order('b', 'perp'), order('c', 'perp')] },
    ]);
    expect(invalidate).not.toHaveBeenCalled();
  });

  test('a missing perp order invalidates only perp positions; a missing option order only option positions; across pages too', () => {
    const { rerender, keys } = mount([
      { orders: [order('p1', 'perp'), order('o1', 'option')] },
      { orders: [order('p2', 'perp')] },
    ]);
    rerender([
      { orders: [order('o1', 'option')] },
      { orders: [order('p2', 'perp')] },
    ]);
    expect(keys()).toEqual([{ queryKey: ['perp-positions'] }]);
    // The row on page two left too
    rerender([{ orders: [order('o1', 'option')] }]);
    expect(keys()).toEqual([
      { queryKey: ['perp-positions'] },
      { queryKey: ['perp-positions'] },
    ]);
    rerender([{ orders: [] }]);
    expect(keys().at(-1)).toEqual({ queryKey: ['option-positions'] });
  });

  test('one row missing in each of two products in one tick: each invalidated once, no duplicates', () => {
    const { rerender, keys } = mount([
      {
        orders: [
          order('p1', 'perp'),
          order('p2', 'perp'),
          order('o1', 'option'),
        ],
      },
    ]);
    rerender([{ orders: [] }]);
    expect(new Set(keys().map((k) => JSON.stringify(k))).size).toBe(2);
    expect(keys()).toHaveLength(2);
  });

  test('after the data is cleared (queryKey change / error) it re-records, and old rows are not treated as "gone"', () => {
    const { rerender, invalidate } = mount([{ orders: [order('a', 'perp')] }]);
    rerender(undefined);
    rerender([{ orders: [] }]);
    expect(invalidate).not.toHaveBeenCalled();
  });
});
