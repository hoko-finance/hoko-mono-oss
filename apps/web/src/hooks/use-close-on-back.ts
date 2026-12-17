import { useEffect, useRef } from 'react';

/** Key on `history.state` marking the entry a full-page layer pushed */
const MARK = 'hokoLayer';

/**
 * A full-page layer (the small-screen perp chart page) that the system "back"
 * closes instead of leaving the route.
 *
 * The layer is component state, not a route, so it had no history entry: the
 * iOS home-screen PWA's edge swipe (and Android back) is a history back, and
 * it went straight to the previous route — from the perp chart that's often
 * `/options`, so "close the chart" landed on the options page (2026-10-30).
 * While mounted, an entry with the same URL is pushed on top; popping it
 * calls `onClose`.
 *
 * The router's own state (`key` / `idx`) is copied into the entry, so popping
 * back to the route's entry is a no-op POP for react-router (same location,
 * delta 0). Closing any other way (back button, "交易" (Trade)) unmounts the
 * layer, and the cleanup pops the entry so the next back isn't swallowed —
 * only when it's still on top: if a navigation pushed past it, going back
 * would undo that navigation.
 *
 * The push is deferred a tick: under StrictMode's mount → unmount → mount,
 * a synchronous push + `history.back()` + push leaves the async back to land
 * on the first entry and close the layer straight away.
 */
export function useCloseOnBack(onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const id = `${Date.now()}-${Math.random()}`;
    const ours = () =>
      (history.state as Record<string, unknown> | null)?.[MARK] === id;
    let pushed = false;
    let popped = false;
    const onPop = () => {
      if (!pushed || ours()) return;
      popped = true;
      onCloseRef.current();
    };
    const timer = setTimeout(() => {
      history.pushState({ ...(history.state ?? {}), [MARK]: id }, '');
      pushed = true;
      window.addEventListener('popstate', onPop);
    }, 0);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('popstate', onPop);
      if (pushed && !popped && ours()) history.back();
    };
  }, []);
}
