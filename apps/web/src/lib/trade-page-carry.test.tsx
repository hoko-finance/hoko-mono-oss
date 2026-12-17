import { describe, expect, test } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { setupDom } from '../test/dom';
import { useGoToTradePage } from './trade-page-carry';

/**
 * Landing parameters for "go to the trade page carrying the contract" (#234:
 * workbench position row → trade page "当前仓位" (Current positions)).
 *
 * The check can only be made at the jump layer: both trade pages read
 * location.state as a mount-time initial value, so a field missing here makes
 * the landing page silently fall back to defaults (contract back to BTC,
 * panel back to "当前委托" (Open orders)) without any error in the UI.
 */

setupDom();

function wrapper({ children }: { children: ReactNode }) {
  return <MemoryRouter initialEntries={['/']}>{children}</MemoryRouter>;
}

function setup() {
  return renderHook(
    () => ({ go: useGoToTradePage(), location: useLocation() }),
    { wrapper },
  );
}

describe('useGoToTradePage', () => {
  test('perp: goes to /perps, carrying the instrument and the landing tab', () => {
    const { result } = setup();
    act(() =>
      result.current.go(
        { exchange: 'bitget', marketType: 'perp', symbol: 'ETH-USDT-PERP' },
        { panel: 'positions' },
      ),
    );
    expect(result.current.location.pathname).toBe('/perps');
    expect(result.current.location.state).toEqual({
      symbol: 'ETH-USDT-PERP',
      panel: 'positions',
    });
  });

  test('option: goes to /options/pro, carrying the landing tab with the instrument fields', () => {
    const { result } = setup();
    act(() =>
      result.current.go(
        { exchange: 'okx', marketType: 'option', symbol: 'BTC-261225-90000-P' },
        { panel: 'positions' },
      ),
    );
    expect(result.current.location.pathname).toBe('/options/pro');
    expect(result.current.location.state).toMatchObject({
      exchange: 'okx',
      settle: 'coin',
      strike: 90000,
      side: 'put',
      panel: 'positions',
    });
  });

  test('no panel without a specified tab: "amend on the trade page" in the order table still lands on the default tab of the panel', () => {
    const { result } = setup();
    act(() =>
      result.current.go({
        exchange: 'okx',
        marketType: 'perp',
        symbol: 'BTC-USDT-PERP',
      }),
    );
    expect(
      (result.current.location.state as { panel?: string }).panel,
    ).toBeUndefined();
  });
});
