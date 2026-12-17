import { afterEach, describe, expect, test } from 'bun:test';
import { onlineManager } from '@tanstack/react-query';
import { act, render, within } from '@testing-library/react';
import { t } from '@/i18n';
import {
  LoadErrorProvider,
  PageLoadAlert,
  useReportLoadError,
} from '@/lib/load-errors';
import { setupDom } from '../test/dom';

setupDom();

/**
 * Registers one failed query; only uses the two fields `useReportLoadError`
 * reads
 */
function FailingSection({ id, label }: { id: string; label: string }) {
  useReportLoadError(id, label, { isError: true, refetch: () => undefined });
  return null;
}

function renderPage(sections: string[]) {
  return render(
    <LoadErrorProvider>
      {sections.map((s) => (
        <FailingSection key={s} id={s} label={s} />
      ))}
      <PageLoadAlert />
    </LoadErrorProvider>,
  );
}

const OFFLINE_LINE = t('shell-device-appears-offline');

afterEach(() => {
  // onlineManager is a module-level singleton and leaks across tests
  onlineManager.setOnline(true);
});

/**
 * Issue #330: queries site-wide no longer look at `navigator.onLine`, so in
 * the UI the offline signal **may only explain failures that already
 * happened**, never speak on its own — it misreports on phones / PWA, and a
 * standalone "你已离线" (You're offline) would just retell the lie we removed,
 * somewhere else.
 */
describe('the PageLoadAlert offline hint is a conjunctive check (#330)', () => {
  test('browser reports offline but no section failed → says nothing', () => {
    onlineManager.setOnline(false);
    const { container } = renderPage([]);
    expect(container.textContent).toBe('');
  });

  test('browser reports offline and only one section failed → still no top banner (that inline row speaks for itself)', () => {
    onlineManager.setOnline(false);
    const { container } = renderPage(['行情']);
    expect(container.textContent).toBe('');
  });

  test('≥2 sections failed while online → top banner, no blame on offline', () => {
    const { container } = renderPage(['行情', '持仓']);
    const text = within(container).getByText(
      t('shell-count-sections-failed-load', { count: 2 }),
    );
    expect(text).toBeTruthy();
    expect(container.textContent?.includes(OFFLINE_LINE)).toBe(false);
  });

  test('≥2 sections failed and browser reports offline → the top banner adds a sentence naming the cause', () => {
    onlineManager.setOnline(false);
    const { container } = renderPage(['行情', '持仓']);
    expect(within(container).getByText(OFFLINE_LINE)).toBeTruthy();
  });

  /**
   * The real order is: the **page is already open** and the network drops
   * midway (switching networks, entering a tunnel), not offline at open. The
   * four tests above all set state before render and only verify the first
   * frame — whether the subscription is wired correctly (`useOnline`'s
   * `useSyncExternalStore`) only shows by flipping state after mount. Without
   * this test, writing subscribe as a no-op keeps all four above green.
   */
  test('network drops while the page is open → that sentence appears on its own and disappears after recovery', () => {
    const { container } = renderPage(['行情', '持仓']);
    expect(container.textContent?.includes(OFFLINE_LINE)).toBe(false);

    act(() => onlineManager.setOnline(false));
    expect(within(container).getByText(OFFLINE_LINE)).toBeTruthy();

    act(() => onlineManager.setOnline(true));
    expect(container.textContent?.includes(OFFLINE_LINE)).toBe(false);
  });
});
