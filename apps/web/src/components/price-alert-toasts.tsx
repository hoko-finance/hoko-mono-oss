import { type RefObject, useEffect, useState } from 'react';
import { ToastContainer, type ToastContainerProps } from 'react-toastify';
import { PRICE_ALERT_TOAST_CONTAINER } from '@/lib/price-alerts/alert-toasts';

/**
 * Height of the app's own toast stack, watched live. `host` wraps the app's
 * ToastContainer; react-toastify renders the positioned
 * `.Toastify__toast-container` inside it only while it has toasts, so the
 * stack element is looked up again on every change under the wrapper.
 */
function useStackHeight(host: RefObject<HTMLElement | null>): number {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const root = host.current;
    if (!root || typeof ResizeObserver === 'undefined') return;
    let stack: Element | null = null;
    const measure = () =>
      setHeight(stack ? stack.getBoundingClientRect().height : 0);
    const resize = new ResizeObserver(measure);
    const track = () => {
      const next = root.querySelector('.Toastify__toast-container');
      if (next === stack) return;
      if (stack) resize.unobserve(stack);
      stack = next;
      if (stack) resize.observe(stack);
      measure();
    };
    const mutations = new MutationObserver(track);
    mutations.observe(root, { childList: true, subtree: true });
    track();
    return () => {
      mutations.disconnect();
      resize.disconnect();
    };
  }, [host]);
  return height;
}

/**
 * Price alert toasts' own container (#2022 follow-up, see
 * lib/price-alerts/alert-toasts.ts): alerts don't take the action toasts'
 * slots, so order / cancel / close feedback always shows.
 *
 * Same corner as the app's container, pushed down by that stack's height:
 * the action toasts (short-lived, about what the user just did) stay right
 * under the top bar where they always were, and the alerts (they stay until
 * dismissed) line up below them instead of overlapping. Both containers get
 * their `top` from the same rules (index.css moves it below the small-screen
 * top bar), so the margin is the only difference.
 *
 * No `limit`: a limit queues, and a queued alert would wait unseen behind
 * toasts nobody dismisses. The runtime caps how many show instead.
 */
export function PriceAlertToastContainer({
  appToasts,
  position,
  theme,
}: {
  /** Wrapper around the app's own ToastContainer */
  appToasts: RefObject<HTMLElement | null>;
  position: ToastContainerProps['position'];
  theme: ToastContainerProps['theme'];
}) {
  const offset = useStackHeight(appToasts);
  return (
    <ToastContainer
      containerId={PRICE_ALERT_TOAST_CONTAINER}
      position={position}
      autoClose={false}
      newestOnTop
      closeOnClick
      pauseOnFocusLoss={false}
      theme={theme}
      style={{ marginTop: offset }}
    />
  );
}
