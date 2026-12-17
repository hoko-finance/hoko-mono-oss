import { beforeEach, describe, expect, test } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import { useApplyUpDownColors } from '@/hooks/use-up-down-colors';
import {
  type CandleColors,
  DEFAULT_CHART_UP_DOWN,
  UP_DOWN_VARS,
} from '@/lib/chart-up-down';
import {
  chartUpDownNow,
  replaceChartColors,
  updateChartColors,
} from '@/stores/chart-colors';
import { setupDom } from '../test/dom';
import {
  commitChartColorEdit,
  readThemeColors,
  useChartColors,
} from './chart-theme';

setupDom();

/**
 * The page's `--up` / `--down` carry the user's up / down setting (inline on
 * <html>, hooks/use-up-down-colors.ts), but the charts must keep seeing the
 * theme's **own** pair: they apply the setting themselves (applyChartUpDown),
 * and commitChartColorEdit maps a chart's own edit back against that pair.
 * Reading the overridden `--up` / `--down` would swap twice under red-up and
 * file a red-up chart edit as green-up.
 *
 * happy-dom has no stylesheet here, so the theme tokens are set inline as
 * the stylesheet would: the fixed pair, and `--up` / `--down` as the
 * setting leaves them under red-up (already swapped)
 */
const GREEN = '#2ebd85';
const RED = '#f6465d';

const six = (up: string, down: string): CandleColors => ({
  up,
  down,
  borderUp: up,
  borderDown: down,
  wickUp: up,
  wickDown: down,
});

function paintTheme(page: { up: string; down: string }) {
  const s = document.documentElement.style;
  s.setProperty('--success', GREEN);
  s.setProperty('--destructive', RED);
  s.setProperty('--up', page.up);
  s.setProperty('--down', page.down);
}

beforeEach(() => {
  document.documentElement.removeAttribute('style');
  replaceChartColors(DEFAULT_CHART_UP_DOWN);
});

describe('readThemeColors under the page override', () => {
  test('returns the theme pair, not the swapped --up / --down', () => {
    paintTheme({ up: RED, down: GREEN }); // red-up applied to the page
    const c = readThemeColors();
    expect([c.up, c.down]).toEqual([GREEN, RED]);
  });

  test('custom page colors don’t leak in either', () => {
    paintTheme({ up: '#3b82f6', down: '#f0a840' });
    const c = readThemeColors();
    expect([c.up, c.down]).toEqual([GREEN, RED]);
  });
});

describe('commitChartColorEdit under the page override', () => {
  test('a chart showing the swapped pair maps to red-up', () => {
    paintTheme({ up: RED, down: GREEN });
    replaceChartColors({ ...DEFAULT_CHART_UP_DOWN, mode: 'red-up' });
    commitChartColorEdit(six(RED, GREEN));
    expect(chartUpDownNow().mode).toBe('red-up');
  });

  test('a chart edited back to the theme pair maps to green-up', () => {
    paintTheme({ up: RED, down: GREEN });
    replaceChartColors({ ...DEFAULT_CHART_UP_DOWN, mode: 'red-up' });
    commitChartColorEdit(six(GREEN, RED));
    expect(chartUpDownNow().mode).toBe('green-up');
  });
});

describe('useChartColors applies the setting exactly once', () => {
  test('red-up: the charts get the pair swapped once', () => {
    paintTheme({ up: RED, down: GREEN });
    replaceChartColors({ ...DEFAULT_CHART_UP_DOWN, mode: 'red-up' });
    const { result } = renderHook(() => useChartColors());
    expect([result.current.up, result.current.down]).toEqual([RED, GREEN]);
  });

  test('with the real App-root hook writing <html>, chart colors stay single-swapped', () => {
    const s = document.documentElement.style;
    s.setProperty('--success', GREEN);
    s.setProperty('--destructive', RED);
    const { result } = renderHook(() => {
      useApplyUpDownColors();
      return useChartColors();
    });
    expect([result.current.up, result.current.down]).toEqual([GREEN, RED]);
    act(() => updateChartColors({ mode: 'red-up' }));
    // The page override is in place …
    expect(s.getPropertyValue('--up')).toBe('var(--destructive)');
    // … and the charts still swap only once
    expect([result.current.up, result.current.down]).toEqual([RED, GREEN]);
    act(() => updateChartColors({ mode: 'green-up' }));
    for (const v of UP_DOWN_VARS) expect(s.getPropertyValue(v)).toBe('');
    expect([result.current.up, result.current.down]).toEqual([GREEN, RED]);
  });
});
