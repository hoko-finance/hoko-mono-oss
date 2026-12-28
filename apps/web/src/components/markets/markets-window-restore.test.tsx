import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { act, fireEvent, render } from '@testing-library/react';
import { t } from '@/i18n';
import type { RestoreRun, RestoreState } from '@/lib/markets/window-restore';
import { setupDom } from '../../test/dom';
import { RestoreCard } from './markets-window-restore';

setupDom();

function fakeRun() {
  let state: RestoreState = { missing: 0, phase: 'idle' };
  const listeners = new Set<() => void>();
  const calls: string[] = [];
  const run: RestoreRun = {
    get: () => state,
    subscribe: (cb) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    retry: () => void calls.push('retry'),
    dismiss: () => void calls.push('dismiss'),
    dispose: () => {},
  };
  const set = (next: RestoreState) =>
    act(() => {
      state = next;
      for (const cb of [...listeners]) cb();
    });
  return { run, set, calls };
}

let ua: { mockRestore(): void } | null = null;
const browser = (userAgent: string) => {
  ua?.mockRestore();
  ua = spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
};
beforeEach(() => browser('Mozilla/5.0 Chrome/159.0.0.0 Safari/537.36'));
afterEach(() => {
  ua?.mockRestore();
  ua = null;
});

test('silent while windows open by themselves; once refused, offers them', () => {
  const { run, set, calls } = fakeRun();
  const { container, getByText, queryByText } = render(
    <RestoreCard run={run} />,
  );
  set({ missing: 3, phase: 'opening' });
  expect(container.textContent).toBe('');

  set({ missing: 3, phase: 'blocked' });
  getByText(t('markets-restore-title', { n: 3 }));
  getByText(t('markets-restore-hint-chromium'));
  fireEvent.click(getByText(t('markets-restore-open')));
  expect(calls).toEqual(['retry']);

  // Still there while the click's window loads, but not to be clicked twice
  set({ missing: 3, phase: 'opening' });
  expect(
    (getByText(t('markets-restore-opening')) as HTMLButtonElement).disabled,
  ).toBe(true);
  set({ missing: 2, phase: 'blocked' });
  getByText(t('markets-restore-title', { n: 2 }));

  fireEvent.click(getByText(t('markets-restore-dismiss')));
  expect(calls).toEqual(['retry', 'dismiss']);
  set({ missing: 0, phase: 'idle' });
  expect(queryByText(t('markets-restore-open'))).toBeNull();
});

test('Safari opens them all in one click: isn’t told otherwise', () => {
  browser('Mozilla/5.0 (Macintosh) Version/27.0 Safari/605.1.15');
  const { run, set } = fakeRun();
  const { getByText } = render(<RestoreCard run={run} />);
  set({ missing: 2, phase: 'blocked' });
  getByText(t('markets-restore-hint'));
});
