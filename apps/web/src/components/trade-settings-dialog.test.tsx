import { afterEach, describe, expect, mock, test } from 'bun:test';
import { KeymapManager } from '@luxalgo/vela/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { type MessageKey, t } from '@/i18n';
import {
  EMPTY_CONFIRM_PREFS,
  needsConfirmNow,
  updateConfirmPrefs,
} from '@/lib/confirm-prefs';
import { BRAND } from '@/lib/product-brand';
import {
  EMPTY_TRADE_PREFS,
  soundInSilentModeNow,
  updateTradePrefs,
} from '@/lib/trade-prefs';
import { bindShortcutPrefs, VELA_KEY } from '@/lib/vela/chart-keys';
import { ChartShortcuts } from '@/lib/vela/chart-shortcuts';
import { useUiStore } from '@/stores/ui';
import { setupDom } from '../test/dom';

// The chart gear's file pulls in the chart sync modules and lib/api, which
// reach lib/telemetry: it reads constants Vite's define injects at module
// evaluation. Same values as the other component tests (one module registry
// per run, whoever evaluates first pins them), reporting off
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});
const { PerpChartSettings } = await import('./perp-chart-settings');
const { PerpTradeSettingsButton } = await import('./perp-trade-settings');
const { TradeSettingsDialog, TRADE_SETTINGS_TABS } = await import(
  './trade-settings-dialog'
);

setupDom();

/** Trade settings dialog (#1817): one dialog, four tabs, two entry points */

function wrap(node: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

/** The dialog portals to body, outside the render container */
const body = () => within(document.body);

const TAB_LABEL: Record<(typeof TRADE_SETTINGS_TABS)[number], MessageKey> = {
  chart: 'perp-trade-settings-tab-chart',
  orders: 'perp-trade-settings-tab-orders',
  shortcuts: 'perp-trade-settings-tab-shortcuts',
  presets: 'perp-trade-settings-tab-presets',
};

const selectedTab = () =>
  body()
    .getAllByRole('tab')
    .find((el) => el.getAttribute('aria-selected') === 'true')?.textContent;

function openTab(tab: (typeof TRADE_SETTINGS_TABS)[number]) {
  const trigger = body().getByRole('tab', { name: t(TAB_LABEL[tab]) });
  // Radix tabs activate on mousedown, not click
  act(() => {
    fireEvent.mouseDown(trigger, { button: 0 });
  });
  expect(selectedTab()).toBe(t(TAB_LABEL[tab]));
}

/** Every settings row's label in the open tab */
const rowLabels = () =>
  [...document.body.querySelectorAll('label')].map((l) => l.textContent ?? '');

/** Walks all four tabs and collects every row label */
function allRowLabels(): string[] {
  const out: string[] = [];
  for (const tab of TRADE_SETTINGS_TABS) {
    openTab(tab);
    out.push(...rowLabels());
  }
  return out;
}

const CHART_ROWS: readonly MessageKey[] = [
  'perp-quick-trade',
  'confirm-chart-pick-line',
  'perp-chart-open-orders',
  'perp-chart-positions',
  'perp-chart-break-even-price',
  'perp-chart-tpsl',
  'perp-chart-fills',
  'perp-chart-high-low',
  'perp-chart-bid-ask-labels',
  'perp-chart-bid-ask-lines',
  'perp-chart-symbol-watermark',
  'perp-chart-favorites-bar',
  'perp-chart-indicators-above',
];

const ORDER_ROWS: readonly MessageKey[] = [
  'confirm-perp-order-panel',
  'confirm-quick-order',
  'confirm-drag-amend',
  'confirm-drag-tpsl',
  'confirm-protection-preview',
  'confirm-cancel-order',
  'confirm-cancel-all',
  'confirm-cancel-take-profit',
  'confirm-cancel-stop-loss',
  'confirm-close-all',
  'confirm-reverse',
  'perp-trade-settings-fill-sound',
  'perp-trade-settings-alert-sound',
  'perp-trade-settings-tpsl-sound',
];

/**
 * Presets (#1828): chart draft order stop-loss & sizing (#1818, amount
 * mode), then the split share and the slippage, moved in from Chart and
 * Orders
 */
const PRESET_ROWS: readonly MessageKey[] = [
  'perp-trade-settings-draft-risk-enabled',
  'perp-trade-settings-draft-risk-mode',
  // How the loss amount is filled (#2075); the actual fill (the default)
  // shows the risk % read-out under the loss amount, the manual rows don't
  'perp-trade-settings-draft-risk-loss-fill',
  'perp-trade-settings-draft-risk-mode-amount',
  'perp-trade-settings-draft-risk-actual-risk',
  // #2226
  'perp-trade-settings-draft-risk-include-fees',
  // What the distance is measured by (#2514), then the stop percent (the
  // default basis): always shown since #1972, the Loss unit stops at it
  'perp-trade-settings-draft-risk-mode-stop-distance',
  'perp-trade-settings-draft-risk-mode-stop-pct',
  'perp-trade-settings-draft-risk-reward-risk',
  'perp-chart-split-ratio',
  'perp-trade-settings-slippage',
  'perp-trade-settings-order-ttl',
];

describe('entry points', () => {
  test('the order panel gear opens the dialog on Orders', () => {
    const view = wrap(<PerpTradeSettingsButton />);
    fireEvent.click(
      within(view.container).getByRole('button', {
        name: t('perp-trade-settings'),
      }),
    );
    expect(body().getByText(t('perp-trade-settings'))).toBeTruthy();
    expect(selectedTab()).toBe(t('perp-trade-settings-tab-orders'));
    expect(
      body().getByRole('switch', { name: t('confirm-cancel-order') }),
    ).toBeTruthy();
  });

  test('the chart toolbar gear opens the same dialog on Chart', () => {
    const view = wrap(<PerpChartSettings />);
    fireEvent.click(
      within(view.container).getByRole('button', {
        name: t('perp-chart-settings'),
      }),
    );
    expect(body().getByText(t('perp-trade-settings'))).toBeTruthy();
    expect(selectedTab()).toBe(t('perp-trade-settings-tab-chart'));
    expect(
      body().getByRole('switch', { name: t('perp-quick-trade') }),
    ).toBeTruthy();
  });

  test('the small-screen chart gear opens it on Chart too', () => {
    const view = wrap(<PerpChartSettings sheet />);
    fireEvent.click(
      within(view.container).getByRole('button', {
        name: t('perp-chart-settings'),
      }),
    );
    expect(selectedTab()).toBe(t('perp-trade-settings-tab-chart'));
  });
});

describe('every setting appears exactly once', () => {
  test('desktop: chart rows + order rows, no duplicates across tabs', () => {
    wrap(
      <TradeSettingsDialog
        initialTab='chart'
        chart={{ sheet: false }}
        onClose={() => {}}
      />,
    );
    const labels = allRowLabels();
    const expected = [
      ...CHART_ROWS,
      'perp-chart-entry-buttons' as const,
      ...ORDER_ROWS,
      ...PRESET_ROWS,
      // The paper build is a paper host everywhere: its watermark row shows
      // (#2055); the hosted build's tests run on a live host
      ...(BRAND.paper ? (['paper-chart-watermark-toggle'] as const) : []),
    ].map((k) => t(k));
    // Whole strings, sorted: a duplicate or a stray row fails either way
    expect([...labels].sort()).toEqual([...expected].sort());
  });

  test('small screen: the sheet-only lines row instead of the entry buttons', () => {
    wrap(
      <TradeSettingsDialog
        initialTab='chart'
        chart={{ sheet: true }}
        onClose={() => {}}
      />,
    );
    const labels = rowLabels();
    expect(labels).toContain(t('perp-chart-sheet-lines'));
    expect(labels).not.toContain(t('perp-chart-entry-buttons'));
    // A touch pick always gets the dialog: no draft line on the small chart
    expect(labels).not.toContain(t('confirm-chart-pick-line'));
  });

  test('the draft-line switch (#1839) sits in Chart › trade from chart and flips confirm:v1 directly', () => {
    updateConfirmPrefs(() => EMPTY_CONFIRM_PREFS);
    wrap(
      <TradeSettingsDialog
        initialTab='chart'
        chart={{ sheet: false }}
        onClose={() => {}}
      />,
    );
    const sw = body().getByRole('switch', {
      name: t('confirm-chart-pick-line'),
    });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    act(() => {
      fireEvent.click(sw);
    });
    expect(needsConfirmNow('chart-pick-line')).toBe(true);
    // Off again: no first-time risk notice (it removes no confirmation)
    act(() => {
      fireEvent.click(sw);
    });
    expect(needsConfirmNow('chart-pick-line')).toBe(false);
    expect(body().queryByRole('alertdialog')).toBeNull();
  });

  test('the old chart-settings confirm mirror is gone', () => {
    wrap(
      <TradeSettingsDialog
        initialTab='chart'
        chart={{ sheet: false }}
        onClose={() => {}}
      />,
    );
    expect(rowLabels()).not.toContain(t('confirm-quick-order'));
  });
});

describe('confirmations grouped by action', () => {
  test('three groups: place / amend & cancel / close', () => {
    wrap(
      <TradeSettingsDialog
        initialTab='orders'
        chart={{ sheet: false }}
        onClose={() => {}}
      />,
    );
    for (const g of [
      'confirm-group-orders',
      'confirm-group-amend-cancel',
      'confirm-group-close',
    ] as const)
      expect(body().getByText(t(g))).toBeTruthy();
  });
});

/**
 * A real Vela keymap kept on the store the way the chart keeps it
 * (bindShortcutPrefs), with the chart's `help.shortcuts` binding: it opens
 * the settings tab through the bridge, else the standalone dialog
 * (perp-vela-chart.tsx). happy-dom isn't a Mac: chords read as Alt / Ctrl
 */
function chartKeymap(shortcuts: ChartShortcuts) {
  const km = new KeymapManager({ platform: 'other' });
  const reg = (id: string, keys: string, label: string) =>
    km.register({ id, keys, label, category: 'Drawings', run() {} });
  reg(VELA_KEY.trendline, 'alt+t', 'Trend line');
  reg(VELA_KEY.hline, 'alt+h', 'Horizontal line');
  let standalone = 0;
  km.register({
    id: VELA_KEY.help,
    keys: '?',
    label: 'Show shortcuts',
    category: 'Help',
    run: () => {
      if (!shortcuts.openInSettings()) standalone += 1;
    },
  });
  const off = bindShortcutPrefs({ keymap: km });
  return { km, off, standalone: () => standalone };
}

/** The list is lazy (it pulls in Vela): wait for its search box */
async function findSearch(): Promise<void> {
  await body().findByRole('textbox', { name: t('perp-keys-search') });
  // let the lazy chunk's mount settle inside act
  await act(async () => {});
}

function rowOf(label: string): HTMLElement {
  // the recording card names its binding too: the row is the match in a list row
  const el = body()
    .getAllByText(label)
    .map((x) => x.closest('div.py-1'))
    .find((x) => x !== null);
  if (!el) throw new Error(`no row ${label}`);
  return el as HTMLElement;
}

const record = (label: string) =>
  fireEvent.click(
    within(rowOf(label)).getByLabelText(t('perp-keys-edit', { name: label })),
  );

const press = (init: KeyboardEventInit) =>
  act(() => {
    fireEvent.keyDown(window, init);
  });

describe('shortcuts tab (#1820)', () => {
  // In act: this can run before RTL's cleanup, with the list still mounted
  // and subscribed to the store
  afterEach(() => {
    act(() => {
      useUiStore.setState({ perpShortcutOverrides: {} });
    });
  });

  test('no chart attached: the reason, no list', () => {
    wrap(
      <TradeSettingsDialog
        initialTab='shortcuts'
        chart={{ sheet: false, shortcuts: new ChartShortcuts() }}
        onClose={() => {}}
      />,
    );
    expect(
      body().getByText(t('perp-trade-settings-shortcuts-no-chart')),
    ).toBeTruthy();
    expect(body().queryByRole('textbox')).toBeNull();
  });

  test('chart attached (after mount too): the list itself, labels from the keymap', async () => {
    const shortcuts = new ChartShortcuts();
    const m = chartKeymap(shortcuts);
    wrap(
      <TradeSettingsDialog
        initialTab='shortcuts'
        chart={{ sheet: false, shortcuts }}
        onClose={() => {}}
      />,
    );
    act(() => {
      shortcuts.attach(m.km, { i18n: undefined });
    });
    await findSearch();
    expect(within(rowOf('Trend line')).getByText('Alt+T')).toBeTruthy();
    expect(
      body().queryByText(t('perp-trade-settings-shortcuts-no-chart')),
    ).toBeNull();
    m.off();
  });

  test('rebinding here goes through the same overrides as the chart dialog', async () => {
    const shortcuts = new ChartShortcuts();
    const m = chartKeymap(shortcuts);
    shortcuts.attach(m.km, { i18n: undefined });
    wrap(
      <TradeSettingsDialog
        initialTab='shortcuts'
        chart={{ sheet: false, shortcuts }}
        onClose={() => {}}
      />,
    );
    await findSearch();
    record('Trend line');
    press({ key: 'y', code: 'KeyY', altKey: true });
    expect(useUiStore.getState().perpShortcutOverrides).toEqual({
      [VELA_KEY.trendline]: ['alt+y'],
    });
    expect(
      m.km.bindings().find((b) => b.id === VELA_KEY.trendline)?.keys,
    ).toEqual(['alt+y']);
    // a taken chord asks first, as in the dialog (the card stays open
    // after a save, so the next chord goes to the same binding)
    press({ key: 'h', code: 'KeyH', altKey: true });
    // on the card over the key box (portaled to body)
    expect(
      body().getByText(
        t('perp-keys-taken', { keys: 'Alt+H', name: 'Horizontal line' }),
      ),
    ).toBeTruthy();
    m.off();
  });

  test('Esc while recording ends the recording, not the settings dialog', async () => {
    const shortcuts = new ChartShortcuts();
    const m = chartKeymap(shortcuts);
    shortcuts.attach(m.km, { i18n: undefined });
    let closed = 0;
    wrap(
      <TradeSettingsDialog
        initialTab='shortcuts'
        chart={{ sheet: false, shortcuts }}
        onClose={() => closed++}
      />,
    );
    await findSearch();
    record('Trend line');
    press({ key: 'Escape', code: 'Escape' });
    expect(closed).toBe(0);
    expect(within(rowOf('Trend line')).getByText('Alt+T')).toBeTruthy();
    expect(useUiStore.getState().perpShortcutOverrides).toEqual({});
    press({ key: 'Escape', code: 'Escape' });
    expect(closed).toBe(1);
    m.off();
  });

  test('Esc in key search leaves the mode, not the settings dialog', async () => {
    const shortcuts = new ChartShortcuts();
    const m = chartKeymap(shortcuts);
    shortcuts.attach(m.km, { i18n: undefined });
    let closed = 0;
    wrap(
      <TradeSettingsDialog
        initialTab='shortcuts'
        chart={{ sheet: false, shortcuts }}
        onClose={() => closed++}
      />,
    );
    await findSearch();
    fireEvent.click(body().getByLabelText(t('perp-keys-by-key')));
    press({ key: 'Escape', code: 'Escape' });
    expect(closed).toBe(0);
    press({ key: 'Escape', code: 'Escape' });
    expect(closed).toBe(1);
    m.off();
  });

  test('switching tabs mid-record lets Esc close the dialog again', async () => {
    const shortcuts = new ChartShortcuts();
    const m = chartKeymap(shortcuts);
    shortcuts.attach(m.km, { i18n: undefined });
    let closed = 0;
    wrap(
      <TradeSettingsDialog
        initialTab='shortcuts'
        chart={{ sheet: false, shortcuts }}
        onClose={() => closed++}
      />,
    );
    await findSearch();
    record('Trend line');
    openTab('orders');
    press({ key: 'Escape', code: 'Escape' });
    expect(closed).toBe(1);
    m.off();
  });
});

describe('`?` and the panel ⌨ open 交易设置 › 快捷键 (#1820)', () => {
  test('with the chart gear mounted: the dialog on Shortcuts; closing refocuses the chart', async () => {
    const shortcuts = new ChartShortcuts();
    const m = chartKeymap(shortcuts);
    const refocus = mock(() => {});
    shortcuts.attach(m.km, { i18n: undefined, refocus });
    wrap(<PerpChartSettings shortcuts={shortcuts} />);
    // the panel ⌨ goes through the `?` binding (chart-shortcuts.ts)
    act(() => {
      expect(shortcuts.open()).toBe(true);
    });
    expect(selectedTab()).toBe(t('perp-trade-settings-tab-shortcuts'));
    await findSearch();
    expect(m.standalone()).toBe(0);
    fireEvent.click(body().getByRole('button', { name: t('order-close') }));
    expect(body().queryByText(t('perp-trade-settings'))).toBeNull();
    expect(refocus).toHaveBeenCalledTimes(1);
    m.off();
  });

  test('the gear itself lands on Chart and leaves focus alone', () => {
    const shortcuts = new ChartShortcuts();
    const m = chartKeymap(shortcuts);
    const refocus = mock(() => {});
    shortcuts.attach(m.km, { i18n: undefined, refocus });
    const view = wrap(<PerpChartSettings shortcuts={shortcuts} />);
    fireEvent.click(
      within(view.container).getByRole('button', {
        name: t('perp-chart-settings'),
      }),
    );
    expect(selectedTab()).toBe(t('perp-trade-settings-tab-chart'));
    fireEvent.click(body().getByRole('button', { name: t('order-close') }));
    expect(refocus).toHaveBeenCalledTimes(0);
    m.off();
  });

  test('no gear mounted (fake landscape): the chart keeps its own dialog', () => {
    const shortcuts = new ChartShortcuts();
    const m = chartKeymap(shortcuts);
    shortcuts.attach(m.km, { i18n: undefined });
    const view = wrap(<PerpChartSettings shortcuts={shortcuts} />);
    view.unmount();
    expect(shortcuts.open()).toBe(true);
    expect(m.standalone()).toBe(1);
    m.off();
  });
});

/** The open tab's group titles, top to bottom */
const groupTitles = () =>
  [...document.body.querySelectorAll('section > h3')].map(
    (h) => h.textContent ?? '',
  );

describe('presets tab (#1828)', () => {
  test('three groups in order: draft stop-loss & size, split share, slippage', () => {
    wrap(
      <TradeSettingsDialog
        initialTab='presets'
        chart={{ sheet: false }}
        onClose={() => {}}
      />,
    );
    expect(groupTitles()).toEqual([
      t('perp-trade-settings-draft-risk'),
      t('perp-trade-settings-drag-tp'),
      t('perp-trade-settings-execution'),
    ]);
    // the TP/SL strategies summary and its link to the strategy page are gone
    expect(body().queryByRole('link')).toBeNull();
  });

  test('split share left Chart, slippage left Orders', () => {
    wrap(
      <TradeSettingsDialog
        initialTab='chart'
        chart={{ sheet: false }}
        onClose={() => {}}
      />,
    );
    expect(rowLabels()).not.toContain(t('perp-chart-split-ratio'));
    expect(groupTitles()).not.toContain(t('perp-trade-settings-drag-tp'));
    openTab('orders');
    expect(rowLabels()).not.toContain(t('perp-trade-settings-slippage'));
    expect(groupTitles()).not.toContain(t('perp-trade-settings-execution'));
    openTab('presets');
    expect(rowLabels()).toContain(t('perp-chart-split-ratio'));
    expect(rowLabels()).toContain(t('perp-trade-settings-slippage'));
  });

  test('every group is a card under its title, chart and orders too', () => {
    wrap(
      <TradeSettingsDialog
        initialTab='chart'
        chart={{ sheet: false }}
        onClose={() => {}}
      />,
    );
    for (const tab of ['chart', 'orders', 'presets'] as const) {
      openTab(tab);
      const sections = [...document.body.querySelectorAll('section')].filter(
        (s) => s.querySelector(':scope > h3'),
      );
      expect(sections.length).toBeGreaterThan(0);
      for (const s of sections) {
        const card = s.lastElementChild as HTMLElement;
        expect(card.className).toContain('rounded-lg');
        expect(card.className).toContain('divide-y');
        expect(card.querySelector('label')).toBeTruthy();
      }
    }
  });
});

/**
 * No focus ring after a pointer press on a tab, the keyboard indicator
 * otherwise (#1828). happy-dom has no :focus-visible to assert on: this
 * checks the modality flag the triggers' classes key off
 */
describe('tab focus indicator', () => {
  const tabList = () => body().getByRole('tablist');

  test('pointer press marks the row; a key or focus leaving clears it', () => {
    wrap(
      <TradeSettingsDialog
        initialTab='chart'
        chart={{ sheet: false }}
        onClose={() => {}}
      />,
    );
    expect(tabList().hasAttribute('data-pointer')).toBe(false);
    const orders = body().getByRole('tab', {
      name: t('perp-trade-settings-tab-orders'),
    });
    act(() => {
      fireEvent.pointerDown(orders, { button: 0 });
      fireEvent.mouseDown(orders, { button: 0 });
    });
    expect(selectedTab()).toBe(t('perp-trade-settings-tab-orders'));
    expect(tabList().hasAttribute('data-pointer')).toBe(true);
    // an arrow key after the click: keyboard again
    act(() => {
      fireEvent.keyDown(orders, { key: 'ArrowRight' });
    });
    expect(tabList().hasAttribute('data-pointer')).toBe(false);
    act(() => {
      fireEvent.pointerDown(orders, { button: 0 });
    });
    expect(tabList().hasAttribute('data-pointer')).toBe(true);
    // focus moving to another tab stays a pointer press
    const chartTab = body().getByRole('tab', {
      name: t('perp-trade-settings-tab-chart'),
    });
    act(() => {
      fireEvent.blur(orders, { relatedTarget: chartTab });
    });
    expect(tabList().hasAttribute('data-pointer')).toBe(true);
    // focus leaving the row: Tab back in shows the indicator
    act(() => {
      fireEvent.blur(orders, { relatedTarget: document.body });
    });
    expect(tabList().hasAttribute('data-pointer')).toBe(false);
  });

  test('triggers drop the ring only under a pointer-marked row', () => {
    wrap(
      <TradeSettingsDialog
        initialTab='chart'
        chart={{ sheet: false }}
        onClose={() => {}}
      />,
    );
    for (const tab of body().getAllByRole('tab')) {
      const cls = tab.className.split(/\s+/);
      expect(cls).toContain(
        'group-data-[pointer]/tabs-list:focus-visible:ring-0',
      );
      // the primitive's heavy indicator is replaced, not stacked
      expect(cls).not.toContain('focus-visible:border-ring');
      expect(cls).not.toContain('focus-visible:ring-[3px]');
      expect(cls).toContain('focus-visible:ring-2');
      expect(cls).toContain('focus-visible:outline-none');
    }
  });
});

describe('play in silent mode (iPhone / iPad)', () => {
  // Read at test time: happy-dom's navigator only exists once setupDom's
  // hooks have run, not while this block is being collected
  const nav = () => globalThis.navigator as unknown as Record<string, unknown>;
  afterEach(() => {
    Reflect.deleteProperty(nav(), 'audioSession');
    Reflect.deleteProperty(nav(), 'maxTouchPoints');
    // Inside act: the dialog may still be mounted, and a re-render left
    // for later runs after the DOM is gone
    act(() => updateTradePrefs(() => EMPTY_TRADE_PREFS));
  });

  /** Own properties over happy-dom's; deleting them uncovers its own */
  function onTouchDevice() {
    Object.defineProperty(nav(), 'audioSession', {
      configurable: true,
      value: { type: 'auto' },
    });
    Object.defineProperty(nav(), 'maxTouchPoints', {
      configurable: true,
      value: 5,
    });
  }

  const row = () =>
    body().getByRole('switch', {
      name: t('perp-trade-settings-silent-mode-sound'),
    });

  test('under the sounds in Orders › feedback, off by default; flips the setting', () => {
    onTouchDevice();
    wrap(
      <TradeSettingsDialog
        initialTab='orders'
        chart={{ sheet: false }}
        onClose={() => {}}
      />,
    );
    const labels = rowLabels();
    expect(labels.slice(-4)).toEqual([
      t('perp-trade-settings-fill-sound'),
      t('perp-trade-settings-alert-sound'),
      t('perp-trade-settings-tpsl-sound'),
      t('perp-trade-settings-silent-mode-sound'),
    ]);
    expect(row().getAttribute('aria-checked')).toBe('false');
    act(() => {
      fireEvent.click(row());
    });
    expect(soundInSilentModeNow()).toBe(true);
    expect(row().getAttribute('aria-checked')).toBe('true');
  });

  test('greyed out with every sound off', () => {
    onTouchDevice();
    updateTradePrefs((d) => ({
      ...d,
      fillSound: false,
      alertSound: false,
      tpslSound: false,
    }));
    wrap(
      <TradeSettingsDialog
        initialTab='orders'
        chart={{ sheet: false }}
        onClose={() => {}}
      />,
    );
    expect(row().hasAttribute('disabled')).toBe(true);
  });
});

describe('watch-only chart (the Markets page, #2273)', () => {
  test('only 图表 and 快捷键; the chart tab keeps display rows, no trading ones', () => {
    wrap(
      <TradeSettingsDialog
        initialTab='orders'
        chart={{ sheet: false, trading: false }}
        onClose={() => {}}
      />,
    );
    expect(
      body()
        .getAllByRole('tab')
        .map((el) => el.textContent),
    ).toEqual([t(TAB_LABEL.chart), t(TAB_LABEL.shortcuts)]);
    // A tab it doesn't have lands on 图表
    expect(selectedTab()).toBe(t(TAB_LABEL.chart));
    expect(rowLabels()).toEqual([
      t('perp-chart-symbol-watermark'),
      t('perp-chart-favorites-bar'),
      t('perp-chart-indicators-above'),
    ]);
  });
});
