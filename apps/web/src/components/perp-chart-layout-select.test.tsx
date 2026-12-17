import { describe, expect, mock, test } from 'bun:test';
import { TooltipProvider } from '@hoko/ui';
import { act, fireEvent, render, within } from '@testing-library/react';
import { t } from '@/i18n';
import { CHART_GRIDS, type ChartGrid } from '@/lib/vela/chart-grids';
import type { LayoutSync } from '@/lib/vela/chart-layout-sync';
import { setupDom } from '../test/dom';
import {
  ChartLayoutGrid,
  ChartLayoutSyncSection,
} from './perp-chart-layout-select';

setupDom();

/**
 * The split layout menu's body (#1698): TradingView's popover — a row per
 * chart count, each row's icons in table order, the current one marked
 */
describe('ChartLayoutGrid', () => {
  function show(value: ChartGrid) {
    const onPick = mock((_: ChartGrid) => {});
    const view = render(
      <TooltipProvider delayDuration={0}>
        <ChartLayoutGrid value={value} onPick={onPick} />
      </TooltipProvider>,
    );
    const items = [
      ...view.container.querySelectorAll('button[aria-pressed]'),
    ] as HTMLElement[];
    return { onPick, items, q: within(view.container) };
  }

  test('every layout once, in table order, labelled; the current one pressed', () => {
    const { items } = show('5tb');
    expect(items.map((b) => b.getAttribute('aria-label'))).toEqual(
      CHART_GRIDS.map((g) => t(g.label)),
    );
    expect(
      items
        .filter((b) => b.getAttribute('aria-pressed') === 'true')
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual([t('perp-chart-layout-two-top-three-bottom')]);
    // one row per chart count, labelled 1–6, holding that count's layouts
    const rows = items.map((b) => b.parentElement);
    const distinct = [...new Set(rows)];
    expect(distinct.map((r) => r?.firstElementChild?.textContent)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
    ]);
    expect(distinct.map((r) => rows.filter((x) => x === r).length)).toEqual(
      [1, 2, 3, 4, 5, 6].map(
        (n) => CHART_GRIDS.filter((g) => g.names.length === n).length,
      ),
    );
    // each icon is the layout's own geometry: one rect per chart
    expect(items.map((b) => b.querySelectorAll('svg rect').length)).toEqual(
      CHART_GRIDS.map((g) => g.names.length),
    );
  });

  test('picking a layout reports it', () => {
    const { q, onPick } = show('1');
    act(() => {
      fireEvent.click(
        q.getByRole('button', {
          name: t('perp-chart-layout-large-left-two-right'),
        }),
      );
    });
    expect(onPick.mock.calls).toEqual([['3l']]);
  });
});

/**
 * "Sync in layout" under the icons (#1717): a title row and two switches,
 * each with an ⓘ
 */
describe('ChartLayoutSyncSection', () => {
  function show(value: LayoutSync) {
    const onChange = mock((_: LayoutSync) => {});
    const view = render(
      <TooltipProvider delayDuration={0}>
        <ChartLayoutSyncSection value={value} onChange={onChange} />
      </TooltipProvider>,
    );
    return { onChange, q: within(view.container), view };
  }

  test('title, then crosshair and date range switches reflecting the value', () => {
    const { q, view } = show({ crosshair: true, dateRange: false });
    expect(
      view.container.firstElementChild?.firstElementChild?.textContent,
    ).toBe(t('perp-chart-layout-sync'));
    const switches = q.getAllByRole('switch');
    expect(switches).toHaveLength(2);
    const crosshair = q.getByRole('switch', {
      name: t('perp-chart-layout-sync-crosshair'),
    });
    const range = q.getByRole('switch', {
      name: t('perp-chart-layout-sync-date-range'),
    });
    expect(switches).toEqual([crosshair, range]);
    expect(crosshair.getAttribute('aria-checked')).toBe('true');
    expect(range.getAttribute('aria-checked')).toBe('false');
    // one ⓘ per row
    expect(view.container.querySelectorAll('svg.lucide-info')).toHaveLength(2);
  });

  test('flipping a switch reports both switches, the other unchanged', () => {
    const { q, onChange } = show({ crosshair: true, dateRange: false });
    act(() => {
      fireEvent.click(
        q.getByRole('switch', { name: t('perp-chart-layout-sync-date-range') }),
      );
    });
    act(() => {
      fireEvent.click(
        q.getByRole('switch', { name: t('perp-chart-layout-sync-crosshair') }),
      );
    });
    expect(onChange.mock.calls).toEqual([
      [{ crosshair: true, dateRange: true }],
      [{ crosshair: false, dateRange: false }],
    ]);
  });
});
