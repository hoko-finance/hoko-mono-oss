import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { multiCellOf, pageWidthClass, spansWindow } from './perp-chart-width';

const src = (p: string) => readFileSync(join(import.meta.dir, p), 'utf8');

describe('perp page width (#1707)', () => {
  /**
   * (expanded, multi-cell, chart mode): TradingView mode reaches the page as
   * multiCell = false (the basic chart that reports it isn't mounted)
   */
  test.each([
    // expanded, grid, mode, spans the window
    [false, '1', 'basic', false],
    [false, '2v', 'basic', false],
    [true, '1', 'basic', false],
    [true, '2v', 'basic', true],
    [true, '4', 'basic', true],
    [true, '4', 'tv', false],
    [false, '4', 'tv', false],
  ] as const)(
    'expanded=%p grid=%p mode=%p → %p',
    (expanded, grid, mode, want) => {
      const multiCell = mode === 'basic' && multiCellOf(grid, false);
      const wide = spansWindow({ expanded, multiCell });
      expect(wide).toBe(want);
      expect(pageWidthClass(wide)).toBe(want ? false : 'max-w-360');
    },
  );

  test('the small-screen sheet never counts as split', () => {
    expect(multiCellOf('4', true)).toBe(false);
    expect(multiCellOf('1', false)).toBe(false);
    expect(multiCellOf('6', false)).toBe(true);
  });

  /**
   * Both rows switch together, or the ticker bar and the chart edges come
   * apart; a literal cap left on one of them is exactly that bug
   */
  test('the ticker bar and the content share the switch', () => {
    const page = src('../pages/perps.tsx');
    expect(page.match(/pageWidthClass\(wide\)/g)?.length).toBe(2);
    expect(page).not.toMatch(/className='[^']*max-w-360/);
    expect(page).toContain('onMultiCellChange={setChartMultiCell}');
    // The page doesn't read the saved layout a second time
    expect(page).not.toContain('useChartLayout');
  });

  /**
   * Only the basic chart reports, and it withdraws on unmount — otherwise
   * switching to TradingView while split would leave the page wide
   */
  test('the panel reports from the basic chart only', () => {
    const panel = src('../components/perp-chart-panel.tsx');
    expect(panel).toContain('multiCellOf(grid, sheet)');
    expect(panel).toContain(
      'useEffect(() => () => onMultiCellChange?.(false), [onMultiCellChange]);',
    );
    const tv = panel.slice(panel.indexOf('<PerpTvChart'));
    expect(tv.slice(0, tv.indexOf('/>'))).not.toContain('onMultiCellChange');
  });
});
