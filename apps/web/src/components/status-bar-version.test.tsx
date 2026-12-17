import { afterEach, describe, expect, test } from 'bun:test';
import { TooltipProvider } from '@hoko/ui';
import { act, fireEvent, render } from '@testing-library/react';
import { t } from '@/i18n';
import { buildVersionOf } from '@/lib/build-info';
import { correctedNow, provideCorrectedClock } from '@/lib/corrected-clock';
import { publishUpdateState } from '@/lib/pwa-update-state';
import { setupDom } from '../test/dom';
import { StatusBarVersion } from './status-bar-version';

setupDom();

const SHA = '0123456789abcdef0123456789abcdef01234567';

function renderVersion(commit = SHA) {
  return render(
    <TooltipProvider>
      <StatusBarVersion
        version={buildVersionOf(commit, '2026-12-01T06:32:05.000Z')}
      />
    </TooltipProvider>,
  );
}

afterEach(() => {
  publishUpdateState({ needRefresh: false, update: () => {} });
});

describe('status bar version', () => {
  test('shows the short commit', () => {
    const { container } = renderVersion();
    expect(container.textContent).toBe('0123456');
  });

  test('a build without a commit reads dev', () => {
    const { container } = renderVersion('');
    expect(container.textContent).toBe('dev');
  });

  /*
    The 12-01 decision: the bar's hint coexists with PwaUpdatePrompt and both
    run one update. The prompt's hook publishes; this spot only mirrors it.
  */
  test('a waiting update turns the spot into the update entry that runs the same update', () => {
    let updates = 0;
    const { container } = renderVersion();
    act(() =>
      publishUpdateState({ needRefresh: true, update: () => updates++ }),
    );
    const button = container.querySelector('button');
    expect(button?.textContent).toBe(t('shell-version-update-click'));
    act(() => {
      if (button) fireEvent.click(button);
    });
    expect(updates).toBe(1);
  });

  test('when the prompt goes quiet (Later / updated) the version comes back', () => {
    const { container } = renderVersion();
    act(() => publishUpdateState({ needRefresh: true, update: () => {} }));
    act(() => publishUpdateState({ needRefresh: false, update: () => {} }));
    expect(container.textContent).toBe('0123456');
  });
});

describe('corrected clock', () => {
  test('device clock until a chart installs the correction, then the correction', () => {
    const before = Date.now();
    const now = correctedNow();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
    provideCorrectedClock(() => 42_000);
    expect(correctedNow()).toBe(42_000);
    // A broken reading never shows as NaN:NaN
    provideCorrectedClock(() => Number.NaN);
    expect(Number.isFinite(correctedNow())).toBe(true);
    // Module state is shared by the whole bun test run: leave a device clock
    provideCorrectedClock(() => Date.now());
  });
});
