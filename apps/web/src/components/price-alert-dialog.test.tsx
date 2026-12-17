import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test';
import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { toast } from 'react-toastify';
import { t } from '@/i18n';
import {
  createPriceAlert,
  loadPriceAlerts,
  setPriceAlertsTransport,
  usePriceAlertsStore,
} from '@/lib/price-alerts/store';
import {
  fakeServer,
  newAlert,
  settle,
  T0,
} from '@/lib/price-alerts/test-fixtures';
import { setupDom, typeInto } from '../test/dom';
import {
  type AlertDialogRequest,
  PriceAlertDialog,
} from './price-alert-dialog';

// Registered before setupDom's hooks (bun runs them in registration
// order): the fake server's answers to this test's writes land, and the
// renders they schedule flush, while the tree is mounted and the DOM is
// still installed — otherwise React runs them after the file's DOM is gone
// ("window is not defined" between tests in a full run)
afterEach(settle);
setupDom();

/** The create / edit dialog of chart price alerts (#2023) */

const SCOPE = {
  exchange: 'okx',
  env: 'live',
  symbol: 'BTC-USDT-PERP',
} as const;

function open(request: AlertDialogRequest) {
  const onClose = mock(() => {});
  // The channels field reads the Telegram link (react-query) and links to
  // the settings page (router); queries stay off — no network in tests
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  });
  const r = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <PriceAlertDialog
          request={request}
          tick='0.1'
          onClose={onClose}
          pushChannels
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  // ModalSheet portals to body
  return { ui: within(r.baseElement as HTMLElement), onClose };
}

const alerts = () => usePriceAlertsStore.getState().alerts;
const submit = (
  ui: ReturnType<typeof within>,
  key: 'price-alert-create' | 'price-alert-save',
) => fireEvent.click(ui.getByRole('button', { name: t(key) }));

let success: ReturnType<typeof spyOn>;
let error: ReturnType<typeof spyOn>;
beforeEach(async () => {
  localStorage.clear();
  setPriceAlertsTransport(fakeServer().transport);
  await loadPriceAlerts('u1');
  success = spyOn(toast, 'success');
  error = spyOn(toast, 'error');
});
afterEach(async () => {
  await loadPriceAlerts(null);
  success.mockRestore();
  error.mockRestore();
});

describe('PriceAlertDialog', () => {
  test('a price alert: the price is checked, then the alert is created', () => {
    const { ui, onClose } = open({
      mode: 'create',
      scope: SCOPE,
      target: { kind: 'price', price: '82966.5' },
    });
    // #2025: the server evaluates — no "only while a page is open" notice
    expect(ui.queryByText(t('price-alert-panel-note'))).toBeNull();
    const input = ui.getByLabelText(t('price-alert-price')) as HTMLInputElement;
    expect(input.value).toBe('82966.5');
    typeInto(input, '0');
    submit(ui, 'price-alert-create');
    expect(ui.getByText(t('price-alert-invalid-price'))).toBeTruthy();
    expect(alerts()).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
    // Not saved: says so in a toast too, not only on the field
    expect(error.mock.calls).toEqual([[t('price-alert-invalid')]]);

    typeInto(input, '83000,5');
    submit(ui, 'price-alert-create');
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toMatchObject({
      ...SCOPE,
      target: { kind: 'price', price: '83000.5' },
      condition: 'cross',
      frequency: { kind: 'once' },
      status: 'active',
    });
    expect(onClose).toHaveBeenCalled();
  });

  test('a drawing alert shows the line’s level read-only', () => {
    const { ui } = open({
      mode: 'create',
      scope: SCOPE,
      target: {
        kind: 'line',
        drawingId: 'dw-1',
        tool: 'hline',
        anchors: [{ time: T0, price: '90000' }],
        extend: { left: true, right: true },
        scale: 'linear',
      },
    });
    expect(ui.queryByLabelText(t('price-alert-price'))).toBeNull();
    expect(ui.getByText(t('price-alert-line-price'))).toBeTruthy();
    expect(ui.getByText(t('price-alert-line-follows'))).toBeTruthy();
    submit(ui, 'price-alert-create');
    expect(alerts()[0]?.target).toMatchObject({
      kind: 'line',
      drawingId: 'dw-1',
    });
  });

  test('an exchange with no live feed: says so and creates nothing', () => {
    const { ui } = open({
      mode: 'create',
      scope: { ...SCOPE, exchange: 'deribit' },
      target: { kind: 'price', price: '100' },
    });
    expect(ui.getByText(t('price-alert-unsupported'))).toBeTruthy();
    const btn = ui.getByRole('button', { name: t('price-alert-create') });
    expect((btn as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(btn);
    expect(alerts()).toEqual([]);
  });

  test('edit: the alert’s values, saved in place', () => {
    const a = createPriceAlert(
      newAlert({
        target: { kind: 'price', price: '100' },
        condition: 'crossUp',
        note: 'old',
      }),
    )!;
    const { ui } = open({ mode: 'edit', id: a.id });
    const note = ui.getByLabelText(t('price-alert-note')) as HTMLInputElement;
    expect(note.value).toBe('old');
    typeInto(note, 'breakout');
    typeInto(
      ui.getByLabelText(t('price-alert-price')) as HTMLInputElement,
      '101',
    );
    submit(ui, 'price-alert-save');
    expect(alerts()[0]).toMatchObject({
      id: a.id,
      condition: 'crossUp',
      note: 'breakout',
      target: { kind: 'price', price: '101' },
    });
    expect(success.mock.calls).toEqual([[t('price-alert-updated')]]);
  });

  test('#2052: custom hours, end time and name open as saved, and save back', () => {
    const a = createPriceAlert(
      newAlert({
        condition: 'above',
        frequency: { kind: 'every', cooldownSec: 300 },
        name: 'Breakout',
        activeWindow: {
          kind: 'custom',
          days: [1, 3],
          startMin: 9 * 60,
          endMin: 17 * 60 + 30,
          timeZone: 'America/New_York',
        },
        end: { kind: 'count', count: 3 },
      }),
    )!;
    const { ui } = open({ mode: 'edit', id: a.id });
    const name = ui.getByLabelText(t('price-alert-name')) as HTMLInputElement;
    expect(name.value).toBe('Breakout');
    // Weekday chips: Monday and Wednesday on
    const on = ui
      .queryAllByRole('button')
      .filter((el) => el.getAttribute('aria-pressed') === 'true')
      .map((el) => el.textContent);
    expect(on).toEqual([
      t('price-alert-weekday-1'),
      t('price-alert-weekday-3'),
    ]);
    expect(ui.getByText(/New York/)).toBeTruthy();
    expect(
      (ui.getByLabelText(t('price-alert-end-count')) as HTMLInputElement).value,
    ).toBe('3');
    typeInto(name, 'Breakout 2');
    submit(ui, 'price-alert-save');
    expect(alerts()[0]).toMatchObject({
      name: 'Breakout 2',
      activeWindow: {
        kind: 'custom',
        days: [1, 3],
        timeZone: 'America/New_York',
      },
      end: { kind: 'count', count: 3 },
    });
    expect(success.mock.calls).toEqual([[t('price-alert-updated')]]);
  });

  test('#2052: the name follows the condition until typed; in-app is always on', () => {
    const { ui } = open({
      mode: 'create',
      scope: SCOPE,
      target: { kind: 'price', price: '100' },
    });
    const name = ui.getByLabelText(t('price-alert-name')) as HTMLInputElement;
    expect(name.value).toContain('BTCUSDT');
    const inApp = ui.getByRole('checkbox', { name: t('price-alert-in-app') });
    expect(inApp.getAttribute('data-state')).toBe('checked');
    expect(inApp.hasAttribute('disabled')).toBe(true);
    submit(ui, 'price-alert-create');
    // Not typed: no name saved, so it keeps following the condition
    expect('name' in (alerts()[0] ?? {})).toBe(false);
  });

  // The paper build has no push / Telegram channels (no VAPID keys, no bot):
  // only the in-app row, so there's nothing to untick
  test.skipIf(PAPER_ONLY_BUILD)(
    'channels (#2025): a new alert is in-app only; ticking Telegram saves it',
    () => {
      const { ui } = open({
        mode: 'create',
        scope: SCOPE,
        target: { kind: 'price', price: '82966.5' },
      });
      // The in-app row is always on and can't be unticked
      const inApp = ui.getByRole('checkbox', { name: t('price-alert-in-app') });
      expect(inApp.getAttribute('data-state')).toBe('checked');
      expect(inApp.hasAttribute('disabled')).toBe(true);
      // Browser push and Telegram start unticked
      const push = ui.getByRole('checkbox', { name: t('price-alert-push') });
      expect(push.getAttribute('data-state')).toBe('unchecked');
      const tg = ui.getByRole('checkbox', { name: 'Telegram' });
      expect(tg.getAttribute('data-state')).toBe('unchecked');
      fireEvent.click(tg);
      submit(ui, 'price-alert-create');
      expect(alerts()[0]?.channels).toEqual({ push: false, telegram: true });
    },
  );

  // #2336 (user decision 2026-12-16): in the desktop app the push row reads
  // 「桌面通知」and ticks straight away — no Web Push subscription there
  test.skipIf(PAPER_ONLY_BUILD)(
    'desktop app: the push row is a tickable desktop-notifications row',
    () => {
      window.hokoDesktop = { platform: 'electron' };
      try {
        const { ui } = open({
          mode: 'create',
          scope: SCOPE,
          target: { kind: 'price', price: '82966.5' },
        });
        expect(
          ui.queryByRole('checkbox', { name: t('price-alert-push') }),
        ).toBeNull();
        expect(ui.queryByText(t('price-alert-push-unsupported'))).toBeNull();
        expect(ui.getByText(t('price-alert-desktop-hint'))).toBeTruthy();
        const desktop = ui.getByRole('checkbox', {
          name: t('price-alert-desktop'),
        });
        expect(desktop.hasAttribute('disabled')).toBe(false);
        expect(desktop.getAttribute('data-state')).toBe('unchecked');
        fireEvent.click(desktop);
        expect(desktop.getAttribute('data-state')).toBe('checked');
        submit(ui, 'price-alert-create');
        expect(alerts()[0]?.channels).toEqual({ push: true, telegram: false });
      } finally {
        window.hokoDesktop = undefined;
      }
    },
  );

  test('edit: delete, and a save or delete that fails, each get a toast', () => {
    const a = createPriceAlert(newAlert())!;
    const deleting = open({ mode: 'edit', id: a.id });
    fireEvent.click(
      deleting.ui.getByRole('button', { name: t('price-alert-delete') }),
    );
    expect(alerts()).toEqual([]);
    expect(success.mock.calls).toEqual([[t('price-alert-deleted')]]);

    // Signed out behind the dialog's back (the list still shown): the write
    // is refused on the spot
    const b = createPriceAlert(newAlert())!;
    const failing = open({ mode: 'edit', id: b.id });
    usePriceAlertsStore.setState({ userId: null });
    submit(failing.ui, 'price-alert-save');
    expect(error.mock.calls).toEqual([[t('price-alert-save-failed')]]);
    expect(failing.onClose).not.toHaveBeenCalled();
    fireEvent.click(
      failing.ui.getByRole('button', { name: t('price-alert-delete') }),
    );
    expect(error.mock.calls.at(-1)).toEqual([t('price-alert-delete-failed')]);
  });
});
