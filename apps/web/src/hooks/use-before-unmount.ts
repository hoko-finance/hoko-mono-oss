import { useLayoutEffect, useRef } from 'react';

/**
 * Runs `fn` when the component unmounts, **while its DOM is still attached**.
 *
 * A `useEffect` cleanup runs after React has already taken the component's
 * nodes out of the document. For anything that has to reach into them on the
 * way out — the TradingView chart, whose API lives in an iframe — that's too
 * late: the iframe's `contentWindow` is null by then, and switching from
 * TradingView back to the basic chart crashed the page on `tradingViewApi`
 * (2026-10-21 demo run of #1184). Layout-effect cleanups of a removed subtree
 * run before its host nodes are detached.
 *
 * `fn` is read fresh at unmount (it may close over the latest render).
 */
export function useBeforeUnmount(fn: () => void): void {
  const ref = useRef(fn);
  ref.current = fn;
  useLayoutEffect(() => () => ref.current(), []);
}
