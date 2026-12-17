import { describe, expect, mock, test } from 'bun:test';
import { TooltipProvider } from '@hoko/ui';
import { act, fireEvent, render, within } from '@testing-library/react';
import { t } from '@/i18n';
import { buildVersionOf } from '@/lib/build-info';
import { setupDom } from '../test/dom';

setupDom();

/*
  The real PwaUpdatePrompt + the real useServiceWorkerUpdate, with only the
  library hook stubbed: `virtual:pwa-register/react` exists only under Vite,
  so nothing else in the bun test run imports it and mocking it can't leak
  into other files.
*/
let updateCalls: boolean[] = [];
mock.module('virtual:pwa-register/react', () => ({
  useRegisterSW: () => ({
    needRefresh: [true, () => {}],
    offlineReady: [false, () => {}],
    updateServiceWorker: async (reload?: boolean) => {
      updateCalls.push(reload ?? false);
    },
  }),
}));

const { PwaUpdatePrompt } = await import('./pwa-prompts');
const { StatusBarVersion } = await import('./status-bar-version');

function renderBoth() {
  return render(
    <TooltipProvider>
      <PwaUpdatePrompt />
      <StatusBarVersion
        version={buildVersionOf('0123456789abcdef0123456789abcdef01234567', '')}
      />
    </TooltipProvider>,
  );
}

describe('status bar update entry next to the update prompt (#1853)', () => {
  test('a waiting version shows both, and the bar runs the prompt’s update', () => {
    updateCalls = [];
    const { container } = renderBoth();
    const q = within(container);
    // The existing prompt is unchanged and still shows
    expect(q.getByText(t('shell-new-version-available'))).toBeTruthy();
    const bar = q.getByText(t('shell-version-update-click'));
    act(() => {
      fireEvent.click(bar);
    });
    // Same flow as the prompt's button: skip waiting, then reload
    expect(updateCalls).toEqual([true]);
    act(() => {
      fireEvent.click(q.getByText(t('shell-update-now')));
    });
    expect(updateCalls).toEqual([true, true]);
  });

  test('"Later" on the prompt quiets both: one judgment, not two', () => {
    const { container } = renderBoth();
    const q = within(container);
    act(() => {
      fireEvent.click(q.getByText(t('shell-later')));
    });
    expect(q.queryByText(t('shell-new-version-available'))).toBeNull();
    expect(q.queryByText(t('shell-version-update-click'))).toBeNull();
    expect(q.getByText('0123456')).toBeTruthy();
  });
});
