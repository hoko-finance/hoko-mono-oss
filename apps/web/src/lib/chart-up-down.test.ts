import { describe, expect, test } from 'bun:test';
import { normalizeHex } from '@hoko/ui';
import {
  applyChartUpDown,
  type CandleColors,
  type ChartUpDownPref,
  contrastRatio,
  DEFAULT_CHART_UP_DOWN,
  docFromCandleColors,
  foregroundOn,
  mergeChartEdit,
  normalizeChartColor,
  ON_COLOR_DARK,
  ON_COLOR_LIGHT,
  resolveChartUpDown,
  UP_DOWN_VARS,
  upDownStyleVars,
} from './chart-up-down';

const theme = { up: '#2ebd85', down: '#f6465d' };
const six = (up: string, down: string): CandleColors => ({
  up,
  down,
  borderUp: up,
  borderDown: down,
  wickUp: up,
  wickDown: down,
});
const custom = (p: Partial<ChartUpDownPref>): ChartUpDownPref => ({
  ...DEFAULT_CHART_UP_DOWN,
  mode: 'custom',
  ...p,
});

describe('resolveChartUpDown', () => {
  test('missing / garbage → green-up with default custom colors', () => {
    expect(resolveChartUpDown(undefined)).toEqual(DEFAULT_CHART_UP_DOWN);
    expect(resolveChartUpDown('red-up')).toEqual(DEFAULT_CHART_UP_DOWN);
    expect(resolveChartUpDown({ mode: 'purple' }).mode).toBe('green-up');
  });

  test('a malformed color falls back alone, the other one is kept', () => {
    expect(
      resolveChartUpDown({ mode: 'custom', up: 'red', down: '#3B82F6' }),
    ).toEqual({ mode: 'custom', up: '#2ebd85', down: '#3b82f6' });
    // 3-digit / alpha forms aren't stored: TradingView overrides and the
    // alpha helpers parse #rrggbb
    expect(resolveChartUpDown({ up: '#abc', down: '#11223344' })).toEqual(
      DEFAULT_CHART_UP_DOWN,
    );
  });

  test('border / wick colors are kept only when valid', () => {
    expect(
      resolveChartUpDown({ mode: 'custom', wickUp: '#FFFFFF', borderUp: 'x' }),
    ).toEqual({ ...custom({}), wickUp: '#ffffff' });
  });
});

describe('applyChartUpDown', () => {
  test('green-up keeps the theme pair on all six', () => {
    expect(applyChartUpDown(theme, DEFAULT_CHART_UP_DOWN)).toEqual(
      six(theme.up, theme.down),
    );
  });

  test('red-up swaps the theme pair', () => {
    expect(
      applyChartUpDown(theme, { ...DEFAULT_CHART_UP_DOWN, mode: 'red-up' }),
    ).toEqual(six(theme.down, theme.up));
  });

  test('custom uses the picked pair; border / wick follow it unless set', () => {
    expect(
      applyChartUpDown(theme, custom({ up: '#3b82f6', down: '#f0a840' })),
    ).toEqual(six('#3b82f6', '#f0a840'));
    expect(
      applyChartUpDown(
        theme,
        custom({ up: '#3b82f6', down: '#f0a840', wickDown: '#000000' }),
      ),
    ).toEqual({ ...six('#3b82f6', '#f0a840'), wickDown: '#000000' });
  });

  test('custom colors survive switching modes', () => {
    const c = resolveChartUpDown({ mode: 'custom', up: '#3b82f6' });
    const back = resolveChartUpDown({ ...c, mode: 'green-up' });
    expect(back.up).toBe('#3b82f6');
  });
});

describe('docFromCandleColors: a chart dialog edit → the stored setting', () => {
  test('the theme pair → green-up, keeping stored custom colors', () => {
    const prev = custom({ up: '#3b82f6' });
    expect(docFromCandleColors(six(theme.up, theme.down), theme, prev)).toEqual(
      { ...prev, mode: 'green-up' },
    );
  });

  test('the pair swapped → red-up (still follows the light / dark theme)', () => {
    expect(
      docFromCandleColors(
        six('#F6465D', '#2EBD85'),
        theme,
        DEFAULT_CHART_UP_DOWN,
      ).mode,
    ).toBe('red-up');
  });

  test('anything else → custom; border / wick stored only when they differ from the body', () => {
    expect(
      docFromCandleColors(
        { ...six('#3b82f6', '#f6465d'), wickUp: '#ffffff' },
        theme,
        DEFAULT_CHART_UP_DOWN,
      ),
    ).toEqual({
      mode: 'custom',
      up: '#3b82f6',
      down: '#f6465d',
      wickUp: '#ffffff',
    });
  });

  test('round trip: what applyChartUpDown draws maps back to the same colors', () => {
    const prev = custom({
      up: '#3b82f6',
      down: '#f0a840',
      borderUp: '#111111',
    });
    const drawn = applyChartUpDown(theme, prev);
    expect(
      applyChartUpDown(theme, docFromCandleColors(drawn, theme, prev)),
    ).toEqual(drawn);
  });
});

describe('normalizeChartColor', () => {
  test('hex forms and rgb() / rgba() → #rrggbb (alpha dropped)', () => {
    expect(normalizeChartColor('#ABC')).toBe('#aabbcc');
    expect(normalizeChartColor('#2EBD85')).toBe('#2ebd85');
    expect(normalizeChartColor('#2ebd85cc')).toBe('#2ebd85');
    expect(normalizeChartColor('rgb(46, 189, 133)')).toBe('#2ebd85');
    expect(normalizeChartColor('rgba(46,189,133,0.5)')).toBe('#2ebd85');
  });
  test('anything else → null', () => {
    for (const v of ['', 'red', '#12', 'rgb(300,0,0)', 'hsl(0,0%,0%)', 7])
      expect(normalizeChartColor(v)).toBeNull();
  });
});

describe('mergeChartEdit: only what the user changed moves', () => {
  const applied = six('#2ebd85', '#f6465d');

  test('unchanged report → same colors', () => {
    expect(
      mergeChartEdit(applied, {
        up: 'rgb(46,189,133)',
        down: '#F6465D',
        wickUp: undefined,
      }),
    ).toEqual(applied);
  });

  test('a wick edit moves only the wick', () => {
    expect(mergeChartEdit(applied, { wickDown: '#000000' })).toEqual({
      ...applied,
      wickDown: '#000000',
    });
  });

  test('an OHLC-bars edit is a body edit', () => {
    expect(
      mergeChartEdit(applied, {
        up: '#2ebd85',
        barsUp: '#3b82f6',
        barsDown: '#f6465d',
      }),
    ).toEqual({ ...applied, up: '#3b82f6' });
  });
});

describe('normalizeHex', () => {
  test('accepts 3 / 6 digits with or without #, lowercases', () => {
    expect(normalizeHex('#ABC')).toBe('#aabbcc');
    expect(normalizeHex(' 2EBD85 ')).toBe('#2ebd85');
  });
  test('rejects the rest', () => {
    for (const v of ['', '#12', '#12345', 'red', '#1234567', '#gggggg'])
      expect(normalizeHex(v)).toBeNull();
  });
});

describe('upDownStyleVars', () => {
  test('green-up sets nothing: the stylesheet values stand', () => {
    expect(upDownStyleVars(DEFAULT_CHART_UP_DOWN)).toBeNull();
  });

  test('red-up points every up var at the fixed red and every down var at the fixed green', () => {
    const vars = upDownStyleVars({ ...DEFAULT_CHART_UP_DOWN, mode: 'red-up' });
    expect(vars).toEqual({
      '--up': 'var(--destructive)',
      '--up-foreground': 'var(--destructive-foreground)',
      '--up-muted': 'var(--destructive-muted)',
      '--up-text': 'var(--destructive-text)',
      '--down': 'var(--success)',
      '--down-foreground': 'var(--success-foreground)',
      '--down-muted': 'var(--success-muted)',
      '--down-text': 'var(--success)',
    });
    // Never the up / down vars themselves: `--up: var(--down)` on the same
    // element is a cycle, and both would compute to nothing
    for (const v of Object.values(vars ?? {}))
      expect(v).not.toMatch(/--(up|down)\b/);
  });

  test('custom: the picked pair, a legible foreground, a card-mixed tint', () => {
    const vars = upDownStyleVars({
      mode: 'custom',
      up: '#3b82f6',
      down: '#f0a840',
    });
    expect(vars?.['--up']).toBe('#3b82f6');
    expect(vars?.['--down-text']).toBe('#f0a840');
    expect(vars?.['--up-muted']).toBe(
      'color-mix(in srgb, #3b82f6 14%, var(--card))',
    );
    for (const c of ['#3b82f6', '#f0a840'] as const) {
      const fg =
        c === '#3b82f6'
          ? vars?.['--up-foreground']
          : vars?.['--down-foreground'];
      expect(contrastRatio(c, fg ?? '')).toBeGreaterThanOrEqual(4.5);
    }
  });

  test('every mode that overrides sets the full list (a stale var would leak)', () => {
    for (const mode of ['red-up', 'custom'] as const)
      expect(
        Object.keys(
          upDownStyleVars({ ...DEFAULT_CHART_UP_DOWN, mode }) ?? {},
        ).sort(),
      ).toEqual([...UP_DOWN_VARS].sort());
  });
});

describe('foregroundOn', () => {
  test('white whenever it passes AA, as on the theme buttons', () => {
    expect(foregroundOn('#d93a41')).toBe(ON_COLOR_LIGHT);
    expect(foregroundOn('#000000')).toBe(ON_COLOR_LIGHT);
  });
  test('near-black on light colors where white fails', () => {
    expect(foregroundOn('#2ebd85')).toBe(ON_COLOR_DARK);
    expect(foregroundOn('#f0a840')).toBe(ON_COLOR_DARK);
    expect(foregroundOn('#ffffff')).toBe(ON_COLOR_DARK);
  });
  test('WCAG ratio: black on white is 21', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
  });
});
