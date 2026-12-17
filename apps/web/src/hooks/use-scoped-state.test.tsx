import { describe, expect, test } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import { setupDom } from '../test/dom';
import { useScopedState } from './use-scoped-state';

setupDom();

/**
 * State bound to a scope (2026-10-21 review: a chart draft made on the demo
 * account survived switching to a live one and was placed there on Confirm)
 */
describe('useScopedState', () => {
  test('reads undefined in the very render the scope changes, and stays gone when switching back', () => {
    const h = renderHook(({ scope }) => useScopedState<string>(scope), {
      initialProps: { scope: 'bitget|demo|acc-1|BTC' },
    });
    act(() => h.result.current[1]('draft'));
    expect(h.result.current[0]).toBe('draft');
    h.rerender({ scope: 'bitget|live|acc-2|BTC' });
    expect(h.result.current[0]).toBeUndefined();
    h.rerender({ scope: 'bitget|demo|acc-1|BTC' });
    expect(h.result.current[0]).toBeUndefined();
  });

  test('a setter from the old scope writes into the current one; updaters see the current value', () => {
    const h = renderHook(({ scope }) => useScopedState<number>(scope), {
      initialProps: { scope: 'a' },
    });
    act(() => h.result.current[1](1));
    h.rerender({ scope: 'b' });
    act(() => h.result.current[1]((cur) => (cur ?? 0) + 10));
    expect(h.result.current[0]).toBe(10);
    act(() => h.result.current[1](undefined));
    expect(h.result.current[0]).toBeUndefined();
  });
});
