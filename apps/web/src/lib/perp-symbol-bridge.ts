import { useEffect } from 'react';
import { create } from 'zustand';

/**
 * The perps page's selected contract, published for UI outside the page
 * (the status bar's watchlist strip, #1855).
 *
 * The selection stays the page's own local state (pages/perps.tsx — it's
 * seeded from the navigation carry and reset on remount by design); this
 * only mirrors it out, together with the page's own setter, so the strip
 * switches contracts through **the same setter the contract picker calls**
 * instead of a second path. `select` is null whenever the page isn't
 * mounted — which is also the strip's criterion for "navigate there first"
 * (lib/statusbar-watchlist.ts chipAction).
 */
interface PerpSymbolBridge {
  symbol: string | null;
  select: ((symbol: string) => void) | null;
}

export const usePerpSymbolBridge = create<PerpSymbolBridge>(() => ({
  symbol: null,
  select: null,
}));

/** Called by the perps page: publish while mounted, withdraw on unmount */
export function usePublishPerpSymbol(
  symbol: string,
  select: (symbol: string) => void,
): void {
  useEffect(() => {
    usePerpSymbolBridge.setState({ symbol, select });
  }, [symbol, select]);
  useEffect(
    () => () => usePerpSymbolBridge.setState({ symbol: null, select: null }),
    [],
  );
}
