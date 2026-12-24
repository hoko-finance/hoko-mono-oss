import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { fireEvent, render, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { t } from '@/i18n';
import { setFiringLog, useFiringLogStore } from '@/lib/price-alerts/log';
import { splitAlerts } from '@/lib/price-alerts/panel';
import {
  applyFiredAlert,
  createPriceAlert,
  loadPriceAlerts,
  pausePriceAlert,
  removePriceAlert,
  setPriceAlertsTransport,
  usePriceAlertsStore,
} from '@/lib/price-alerts/store';
import {
  fakeServer,
  newAlert,
  settle,
  T0,
} from '@/lib/price-alerts/test-fixtures';
import { setupDom } from '../test/dom';
import { EndedList, FiringLog, PriceAlertPanelBody } from './price-alert-panel';

// Registered before setupDom's hooks (bun runs them in registration
// order): the fake server's answers to this test's writes land, and the
// renders they schedule flush, while the tree is mounted and the DOM is
// still installed — otherwise React runs them after the file's DOM is gone
// ("window is not defined" between tests in a full run)
afterEach(settle);
setupDom();

/** The management panel (#2024): rows, their buttons by status, the log */

const USER = 'did:privy:alice';

beforeEach(async () => {
  localStorage.clear();
  setPriceAlertsTransport(fakeServer().transport);
  await loadPriceAlerts(USER);
});
afterEach(async () => {
  await loadPriceAlerts(null);
});

function open() {
  const onEdit = mock((_id: string) => {});
  const onOpened = mock(() => {});
  const r = render(
    <MemoryRouter>
      <PriceAlertPanelBody
        current={undefined}
        tick={undefined}
        onEdit={onEdit}
        onOpened={onOpened}
      />
    </MemoryRouter>,
  );
  return { ui: within(r.baseElement as HTMLElement), onEdit, onOpened };
}

/**
 * The "ended" tab's list on its own: Radix's tab switch doesn't swap the
 * content under happy-dom (see the firing log's test)
 */
function openEnded() {
  const r = render(
    <MemoryRouter>
      <EndedList
        alerts={splitAlerts(alerts()).ended}
        current={undefined}
        tick={undefined}
        onEdit={() => {}}
        onOpened={() => {}}
      />
    </MemoryRouter>,
  );
  return { ui: within(r.container) };
}

const alerts = () => usePriceAlertsStore.getState().alerts;
const buttonNames = (ui: ReturnType<typeof within>) =>
  ui
    .getAllByRole('button')
    .map((b: HTMLElement) => b.getAttribute('aria-label'))
    .filter((n: string | null): n is string => n !== null);

test('empty: says how to create one, and the server-side note is there', () => {
  const { ui } = open();
  expect(ui.getByText(t('price-alert-empty-title'))).toBeTruthy();
  expect(ui.getByText(t('price-alert-empty-how'))).toBeTruthy();
  expect(ui.getByText(t('price-alert-panel-note'))).toBeTruthy();
});

describe('row actions follow the status', () => {
  test('active → pause / edit / delete; pause works', () => {
    const a = createPriceAlert(newAlert(), T0);
    const { ui } = open();
    expect(buttonNames(ui)).toEqual([
      t('price-alert-pause'),
      t('price-alert-row-edit'),
      t('price-alert-delete'),
    ]);
    fireEvent.click(ui.getByRole('button', { name: t('price-alert-pause') }));
    expect(alerts()[0]?.status).toBe('paused');
    expect(a).toBeDefined();
    // Re-rendered with the paused row's buttons
    expect(
      ui.getByRole('button', { name: t('price-alert-resume') }),
    ).toBeTruthy();
  });

  test('paused → resume', () => {
    const a = createPriceAlert(newAlert(), T0);
    if (a) pausePriceAlert(a.id);
    const { ui } = open();
    fireEvent.click(ui.getByRole('button', { name: t('price-alert-resume') }));
    expect(alerts()[0]?.status).toBe('active');
  });

  test('triggered → re-enable, no pause', async () => {
    const a = createPriceAlert(newAlert(), T0);
    await settle();
    if (a)
      applyFiredAlert({
        ...a,
        status: 'triggered',
        triggeredAt: T0 + 1,
        lastTriggeredAt: T0 + 1,
      });
    const { ui } = openEnded();
    expect(ui.getByText('BTC-USDT-PERP')).toBeTruthy();
    expect(buttonNames(ui)).toEqual([
      t('price-alert-rearm'),
      t('price-alert-row-edit'),
      t('price-alert-delete'),
    ]);
    fireEvent.click(ui.getByRole('button', { name: t('price-alert-rearm') }));
    expect(alerts()[0]?.status).toBe('active');
  });

  test('edit hands the id to the caller; delete removes; the row button does not open the chart', () => {
    const a = createPriceAlert(newAlert(), T0);
    const { ui, onEdit, onOpened } = open();
    fireEvent.click(
      ui.getByRole('button', { name: t('price-alert-row-edit') }),
    );
    expect(onEdit).toHaveBeenCalledWith(a?.id);
    fireEvent.click(ui.getByRole('button', { name: t('price-alert-delete') }));
    expect(alerts()).toEqual([]);
    expect(onOpened).not.toHaveBeenCalled();
  });
});

describe('ended alerts have their own tab', () => {
  async function oneOfEach() {
    const fired = createPriceAlert(newAlert(), T0);
    const active = createPriceAlert(newAlert({ symbol: 'ETH-USDT-PERP' }), T0);
    await settle();
    if (fired)
      applyFiredAlert({ ...fired, status: 'triggered', triggeredAt: T0 + 1 });
    return { fired, active };
  }

  test('the alerts tab counts and lists only what is still running', async () => {
    await oneOfEach();
    const { ui } = open();
    expect(
      ui.getByRole('tab', { name: t('price-alert-tab-alerts', { n: '1' }) }),
    ).toBeTruthy();
    expect(
      ui.getByRole('tab', { name: t('price-alert-tab-ended', { n: '1' }) }),
    ).toBeTruthy();
    expect(ui.getByText('ETH-USDT-PERP')).toBeTruthy();
    expect(ui.queryByText('BTC-USDT-PERP')).toBeNull();
  });

  test('only ended ones left: does not say there are no alerts', async () => {
    const { active } = await oneOfEach();
    if (active) removePriceAlert(active.id);
    const { ui } = open();
    expect(ui.getByText(t('price-alert-empty-running'))).toBeTruthy();
    expect(ui.queryByText(t('price-alert-empty-title'))).toBeNull();
  });

  test('clear removes the ended ones and leaves the running one', async () => {
    const { active } = await oneOfEach();
    const { ui } = openEnded();
    fireEvent.click(
      ui.getByRole('button', { name: t('price-alert-ended-clear') }),
    );
    expect(alerts().map((a) => a.id)).toEqual([active?.id ?? '']);
  });
});

test('the firing log lists firings and clears them', () => {
  setFiringLog([
    {
      id: '00000000-0000-4000-8000-0000000000f1',
      alertId: '00000000-0000-4000-8000-0000000000a1',
      firedAt: T0,
      exchange: 'okx',
      env: 'live',
      symbol: 'ETH-USDT-PERP',
      price: 2000,
      level: 2001,
      direction: 'down',
      late: false,
    },
  ]);
  // Rendered on its own: Radix's tab switch doesn't swap the content under
  // happy-dom (the trigger turns active, the old panel stays)
  const r = render(<FiringLog log={useFiringLogStore.getState().log} />);
  const ui = within(r.container);
  const row = ui.getByRole('listitem');
  expect(within(row).getByText('ETH-USDT-PERP', { exact: false })).toBeTruthy();
  fireEvent.click(ui.getByRole('button', { name: t('price-alert-log-clear') }));
  expect(useFiringLogStore.getState().log).toEqual([]);
  r.rerender(<FiringLog log={useFiringLogStore.getState().log} />);
  expect(ui.getByText(t('price-alert-log-empty'))).toBeTruthy();
});
