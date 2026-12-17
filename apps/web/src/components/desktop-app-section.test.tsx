import { afterEach, describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, waitFor, within } from '@testing-library/react';
import { t } from '@/i18n';
import { setupDom } from '../test/dom';
import { DesktopAppSection } from './desktop-app-section';

setupDom();

afterEach(() => {
  window.hokoDesktop = undefined;
});

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
  });
  // The watchlist, seeded: no network in tests
  client.setQueryData(['perp-watchlist'], { symbols: [] });
  return render(
    <QueryClientProvider client={client}>
      <DesktopAppSection />
    </QueryClientProvider>,
  );
}

describe('the desktop app settings card (#2338)', () => {
  test('absent in a browser and in an older shell', () => {
    expect(mount().container.innerHTML).toBe('');
    window.hokoDesktop = { platform: 'electron', version: '0.1.0' };
    expect(mount().container.innerHTML).toBe('');
  });

  test('shows the tray row and the shortcut the shell reports', async () => {
    let gets = 0;
    window.hokoDesktop = {
      platform: 'electron',
      windowRole: 'main',
      setTrayPrice: async () => {},
      getShortcut: async () => {
        gets += 1;
        return {
          current: 'CommandOrControl+Alt+Shift+H',
          registered: true,
          choices: [
            { accelerator: 'CommandOrControl+Alt+Shift+H', label: '⌥⇧⌘H' },
          ],
        };
      },
      setShortcut: async () => {
        throw new Error('unused');
      },
    };
    const { container } = mount();
    const q = within(container);
    expect(q.getByText(t('misc-desktop-tray-price'))).toBeTruthy();
    // The select appears once the shell has answered
    await waitFor(() =>
      expect(q.getByLabelText(t('misc-desktop-shortcut'))).toBeTruthy(),
    );
    // Loaded once, not on every render
    expect(gets).toBe(1);
  });
});
