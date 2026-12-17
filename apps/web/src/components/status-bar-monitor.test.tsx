import { describe, expect, test } from 'bun:test';
import { TooltipProvider } from '@hoko/ui';
import { render } from '@testing-library/react';
import { t } from '@/i18n';
import { monitorIndicator } from '@/lib/monitor-status';
import { setupDom } from '../test/dom';
import { StatusBarMonitorView } from './status-bar-monitor';

setupDom();

function renderState(q: Parameters<typeof monitorIndicator>[0]) {
  return render(
    <TooltipProvider>
      <StatusBarMonitorView {...monitorIndicator(q)} />
    </TooltipProvider>,
  );
}

describe('status bar monitor (#1856)', () => {
  test('ok: green dot, muted words', () => {
    const { container } = renderState({
      data: { monitor: 'ok' },
      isError: false,
    });
    expect(container.textContent).toBe(
      `${t('shell-monitor-name')} ${t('shell-monitor-ok')}`,
    );
    const dot = container.querySelector('[data-monitor-tone]');
    expect(dot?.getAttribute('data-monitor-tone')).toBe('ok');
    expect(dot?.className).toContain('bg-success');
  });

  test('down: red dot and red words', () => {
    const { container } = renderState({
      data: { monitor: 'down' },
      isError: false,
    });
    expect(container.textContent).toBe(
      `${t('shell-monitor-name')} ${t('shell-monitor-down')}`,
    );
    expect(container.querySelector('[data-monitor-tone]')?.className).toContain(
      'bg-destructive',
    );
    expect(container.querySelector('.text-destructive')).not.toBeNull();
  });

  test('unknown (request failed): muted, nothing red', () => {
    const { container } = renderState({ isError: true });
    expect(container.textContent).toBe(
      `${t('shell-monitor-name')} ${t('shell-monitor-unknown')}`,
    );
    expect(container.querySelector('.bg-destructive')).toBeNull();
    expect(container.querySelector('.text-destructive')).toBeNull();
  });
});
