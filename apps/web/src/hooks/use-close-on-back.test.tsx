import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { act, render } from '@testing-library/react';
import { setupDom } from '../test/dom';
import { useCloseOnBack } from './use-close-on-back';

setupDom();

/**
 * 2026-10-30: the iOS PWA edge swipe on the small-screen perp chart left the
 * perp route for /options instead of closing the chart. The layer now owns a
 * history entry; these pin who pops it and when
 */
function Probe({ onClose }: { onClose: () => void }) {
  useCloseOnBack(onClose);
  return null;
}

/** Lets the deferred push run */
const tick = () => act(() => new Promise((r) => setTimeout(r, 0)));

/** A history back as the browser does it: state goes back, popstate fires */
function popTo(state: unknown) {
  history.replaceState(state, '');
  window.dispatchEvent(new PopStateEvent('popstate', { state }));
}

describe('useCloseOnBack', () => {
  let back: ReturnType<typeof spyOn>;
  const routeState = { usr: null, key: 'k1', idx: 3 };
  beforeEach(() => {
    history.replaceState(routeState, '');
    back = spyOn(history, 'back').mockImplementation(() => {});
  });
  afterEach(() => back.mockRestore());

  test('pushes an entry carrying the router state; popping it closes the layer', async () => {
    const closes: number[] = [];
    const view = render(<Probe onClose={() => closes.push(1)} />);
    await tick();
    expect(history.state).toMatchObject(routeState);
    expect(history.state.hokoLayer).toBeString();
    popTo(routeState);
    expect(closes).toEqual([1]);
    // Already popped by the system: unmounting must not go back again
    view.unmount();
    expect(back).not.toHaveBeenCalled();
  });

  test('closing another way pops its own entry', async () => {
    const view = render(<Probe onClose={() => {}} />);
    await tick();
    view.unmount();
    expect(back).toHaveBeenCalledTimes(1);
  });

  test('a navigation past the entry is not undone on unmount', async () => {
    const view = render(<Probe onClose={() => {}} />);
    await tick();
    history.pushState({ usr: null, key: 'k2', idx: 4 }, '');
    view.unmount();
    expect(back).not.toHaveBeenCalled();
  });

  test('unmounted before the deferred push: nothing pushed, nothing popped', () => {
    const view = render(<Probe onClose={() => {}} />);
    view.unmount();
    expect(history.state).toEqual(routeState);
    expect(back).not.toHaveBeenCalled();
  });
});
