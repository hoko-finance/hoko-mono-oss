import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DEFAULT_PERP_CHART_LAYERS,
  DEFAULT_PERP_CHART_PREFS,
  DEFAULT_PERP_TIMEFRAME,
  PRICE_STYLES,
  perpChartPrefsOf,
  resolvePerpChartLayers,
  resolvePerpChartPrefs,
  resolvePerpChartStyle,
  resolvePerpDefaultTimeframe,
  resolvePinnedTimeframes,
  resolveTpSplitPct,
  TP_SPLIT_PCTS,
  useUiStore,
} from './ui';

describe('pinned intervals (#964)', () => {
  test('old versions without the field: defaults to the six native intervals', () => {
    expect(resolvePinnedTimeframes(undefined)).toEqual([
      '1m',
      '5m',
      '15m',
      '1H',
      '4H',
      '1D',
    ]);
  });

  test('keeps only recognized canonical strings, deduped and sorted by duration; an empty array from unpinning everything is kept', () => {
    expect(
      resolvePinnedTimeframes(['1W', '3H', 'oops', '22m', '3H', 7, '59m']),
    ).toEqual(['22m', '3H', '1W']);
    expect(resolvePinnedTimeframes([])).toEqual([]);
  });
});

describe('candle style', () => {
  test('accepts only the styles shipped with the Vela open-source core, others fall back to candlesticks', () => {
    expect(resolvePerpChartStyle('bars')).toBe('bars');
    expect(resolvePerpChartStyle('heikinashi')).toBe('heikinashi');
    expect(resolvePerpChartStyle('columns')).toBe('columns');
    expect(resolvePerpChartStyle('footprint')).toBe('candles');
    expect(resolvePerpChartStyle(undefined)).toBe('candles');
  });

  // The list is kept by hand (see PRICE_STYLES); read Vela's own from the
  // installed dist so an upgrade that adds / drops a style fails here
  test('matches the built-in styles of the installed Vela', () => {
    const dist = dirname(
      Bun.resolveSync('@luxalgo/vela/plugin', import.meta.dir),
    );
    const src = readdirSync(dist)
      .filter((f) => f.startsWith('chunk-') && f.endsWith('.js'))
      .map((f) => readFileSync(join(dist, f), 'utf8'))
      .join('\n');
    const m = src.match(/BUILTIN_PRICE_STYLES = (\[[^\]]*\])/);
    expect(m?.[1]).toBeDefined();
    const vela: unknown = JSON.parse(m?.[1] ?? '[]');
    expect(new Set(vela as string[])).toEqual(new Set(PRICE_STYLES));
  });
});

describe('chart overlay switches', () => {
  test('never saved / not an object → all on', () => {
    expect(resolvePerpChartLayers(undefined)).toEqual(
      DEFAULT_PERP_CHART_LAYERS,
    );
    expect(resolvePerpChartLayers('x')).toEqual(DEFAULT_PERP_CHART_LAYERS);
  });

  test('accepts only booleans; missing ones (switches added later) default to on', () => {
    expect(
      resolvePerpChartLayers({ orders: false, fills: 'no', bogus: false }),
    ).toEqual({ ...DEFAULT_PERP_CHART_LAYERS, orders: false });
  });
});

describe('chart preferences follow the account (#1027)', () => {
  test('default interval: recognized canonical strings as is, anything else (missing in old versions, hand-edited, cannot be aggregated) falls back to 15m', () => {
    expect(resolvePerpDefaultTimeframe('1H')).toBe('1H');
    expect(resolvePerpDefaultTimeframe('22m')).toBe('22m');
    for (const v of [undefined, null, 7, '', '1h', '59m', '1S', 'oops']) {
      expect(resolvePerpDefaultTimeframe(v)).toBe(DEFAULT_PERP_TIMEFRAME);
    }
    expect(DEFAULT_PERP_TIMEFRAME).toBe('15m');
  });

  test('the three fields are validated individually: one bad field falls back alone', () => {
    expect(
      resolvePerpChartPrefs({
        defaultTimeframe: 'bogus',
        chartStyle: 'line',
        pinnedTimeframes: ['4H', '1m'],
      }),
    ).toEqual({
      defaultTimeframe: '15m',
      chartStyle: 'line',
      pinnedTimeframes: ['1m', '4H'],
      candlePriceType: 'last',
      chartSession: 'none',
      drawingFavorites: [],
      indicatorFavorites: [],
      shortcutOverrides: {},
      drawingTemplates: {},
      indicatorPresets: {},
      tpSplitPct: 50,
    });
    expect(resolvePerpChartPrefs('nope')).toEqual(DEFAULT_PERP_CHART_PREFS);
    expect(DEFAULT_PERP_CHART_PREFS).toEqual({
      defaultTimeframe: '15m',
      chartStyle: 'candles',
      pinnedTimeframes: ['1m', '5m', '15m', '1H', '4H', '1D'],
      candlePriceType: 'last',
      chartSession: 'none',
      drawingFavorites: [],
      indicatorFavorites: [],
      shortcutOverrides: {},
      drawingTemplates: {},
      indicatorPresets: {},
      tpSplitPct: 50,
    });
  });

  test('TP split ratio (#1432): defaults to 50; old rows without the key and invalid values read as 50', () => {
    expect(DEFAULT_PERP_CHART_PREFS.tpSplitPct).toBe(50);
    // A prefs:v1 row written before #1432 has no tpSplitPct
    expect(
      resolvePerpChartPrefs({ defaultTimeframe: '1H', chartStyle: 'line' })
        .tpSplitPct,
    ).toBe(50);
    for (const p of TP_SPLIT_PCTS) {
      expect(resolvePerpChartPrefs({ tpSplitPct: p }).tpSplitPct).toBe(p);
    }
    for (const v of [
      undefined,
      null,
      0,
      10,
      100,
      0.5,
      33.3,
      '33',
      '50%',
      Number.NaN,
      { pct: 25 },
    ]) {
      expect(resolveTpSplitPct(v)).toBe(50);
      expect(resolvePerpChartPrefs({ tpSplitPct: v }).tpSplitPct).toBe(50);
    }
  });

  test('chart session (#1919, #1950): missing, invalid or the old `extended` reads as NONE; RTH / ETH round-trip and ride in perpChartPrefsOf', () => {
    expect(DEFAULT_PERP_CHART_PREFS.chartSession).toBe('none');
    // A prefs:v1 row written before #1919 has no chartSession
    expect(resolvePerpChartPrefs({ defaultTimeframe: '1H' }).chartSession).toBe(
      'none',
    );
    // `extended` was #1919's 24 / 7 default: NONE now
    for (const v of [null, 'extended', 'RTH', 'ETH', 'Regular', 1, {}]) {
      expect(resolvePerpChartPrefs({ chartSession: v }).chartSession).toBe(
        'none',
      );
    }
    expect(
      resolvePerpChartPrefs({ chartSession: 'regular' }).chartSession,
    ).toBe('regular');
    expect(resolvePerpChartPrefs({ chartSession: 'eth' }).chartSession).toBe(
      'eth',
    );
    const before = useUiStore.getState().perpChartSession;
    try {
      useUiStore.getState().setPerpChartSession('rth');
      expect(perpChartPrefsOf(useUiStore.getState()).chartSession).toBe(
        'regular',
      );
      useUiStore.getState().setPerpChartSession('eth');
      expect(perpChartPrefsOf(useUiStore.getState()).chartSession).toBe('eth');
      useUiStore.getState().setPerpChartSession('bogus' as never);
      expect(useUiStore.getState().perpChartSession).toBe('none');
    } finally {
      useUiStore.setState({ perpChartSession: before });
    }
  });

  test('TP split ratio: the setter writes it, and it rides in perpChartPrefsOf', () => {
    const before = useUiStore.getState().perpTpSplitPct;
    try {
      useUiStore.getState().setPerpTpSplitPct(25);
      expect(useUiStore.getState().perpTpSplitPct).toBe(25);
      expect(perpChartPrefsOf(useUiStore.getState()).tpSplitPct).toBe(25);
      // A value from outside the list (stale bundle / hand-edited) falls back
      useUiStore.getState().setPerpTpSplitPct(40 as never);
      expect(useUiStore.getState().perpTpSplitPct).toBe(50);
    } finally {
      useUiStore.setState({ perpTpSplitPct: before });
    }
  });

  test('favorite drawing tools: strings only, deduped, starring order kept; old rows without the field have none', () => {
    expect(
      resolvePerpChartPrefs({
        drawingFavorites: ['fibretracement', 'trendline', 7, '', 'trendline'],
      }).drawingFavorites,
    ).toEqual(['fibretracement', 'trendline']);
    for (const v of [undefined, null, 'trendline', { trendline: true }]) {
      expect(
        resolvePerpChartPrefs({ drawingFavorites: v }).drawingFavorites,
      ).toEqual([]);
    }
  });

  test('favorite indicators ride in prefs:v1: strings only, deduped, starring order kept; old rows without the field have none', () => {
    expect(
      resolvePerpChartPrefs({
        indicatorFavorites: ['rsi', 'macd', 3, '', 'rsi'],
      }).indicatorFavorites,
    ).toEqual(['rsi', 'macd']);
    for (const v of [undefined, null, 'rsi', { rsi: true }]) {
      expect(
        resolvePerpChartPrefs({ indicatorFavorites: v }).indicatorFavorites,
      ).toEqual([]);
    }
  });

  test('togglePerpIndicatorFavorite: stars in order, unstars, and a no-op keeps the same array', () => {
    const before = useUiStore.getState().perpIndicatorFavorites;
    try {
      useUiStore.setState({ perpIndicatorFavorites: [] });
      const { togglePerpIndicatorFavorite: toggle } = useUiStore.getState();
      toggle('rsi');
      toggle('hoko.bar-counting');
      expect(useUiStore.getState().perpIndicatorFavorites).toEqual([
        'rsi',
        'hoko.bar-counting',
      ]);
      const same = useUiStore.getState().perpIndicatorFavorites;
      toggle('rsi', true);
      expect(useUiStore.getState().perpIndicatorFavorites).toBe(same);
      toggle('rsi');
      expect(useUiStore.getState().perpIndicatorFavorites).toEqual([
        'hoko.bar-counting',
      ]);
      toggle('', true);
      expect(useUiStore.getState().perpIndicatorFavorites).toEqual([
        'hoko.bar-counting',
      ]);
    } finally {
      useUiStore.setState({ perpIndicatorFavorites: before });
    }
  });

  test('saved drawing templates ride in prefs:v1; old rows without the field have none', () => {
    const fib = [{ name: 'MM', settings: { style: { lineWidth: 2 } } }];
    expect(
      resolvePerpChartPrefs({ drawingTemplates: { fibretracement: fib } })
        .drawingTemplates,
    ).toEqual({ fibretracement: fib });
    for (const v of [undefined, null, 'x', [fib]]) {
      expect(
        resolvePerpChartPrefs({ drawingTemplates: v }).drawingTemplates,
      ).toEqual({});
    }
  });

  test('setting an unchanged template set notifies no one (no echo write after a pull)', () => {
    const before = useUiStore.getState().perpDrawingTemplates;
    const fib = [{ name: 'MM', settings: { style: { lineWidth: 2 } } }];
    let calls = 0;
    const off = useUiStore.subscribe(() => {
      calls++;
    });
    try {
      useUiStore.getState().setPerpDrawingTemplates({ fibretracement: fib });
      const set = useUiStore.getState().perpDrawingTemplates;
      expect(calls).toBe(1);
      // What Vela hands back: equal content, new objects
      useUiStore
        .getState()
        .setPerpDrawingTemplates(structuredClone({ fibretracement: fib }));
      expect(calls).toBe(1);
      expect(useUiStore.getState().perpDrawingTemplates).toBe(set);
      useUiStore.getState().setPerpDrawingTemplates({});
      expect(calls).toBe(2);
    } finally {
      off();
      useUiStore.setState({ perpDrawingTemplates: before });
    }
  });

  test('candle price basis (#1054): accepts only mark / index, old rows without the field use the last price', () => {
    for (const v of ['mark', 'index'] as const) {
      expect(
        resolvePerpChartPrefs({ chartStyle: 'line', candlePriceType: v })
          .candlePriceType,
      ).toBe(v);
    }
    for (const v of [undefined, null, 'premium', 'MARK', 1]) {
      expect(
        resolvePerpChartPrefs({ candlePriceType: v }).candlePriceType,
      ).toBe('last');
    }
  });

  test('setting the default interval goes through validation: unrecognized values never reach the store', () => {
    const st = useUiStore.getState();
    const before = st.perpDefaultTimeframe;
    try {
      st.setPerpDefaultTimeframe('4H');
      expect(useUiStore.getState().perpDefaultTimeframe).toBe('4H');
      st.setPerpDefaultTimeframe('59m');
      expect(useUiStore.getState().perpDefaultTimeframe).toBe('15m');
    } finally {
      useUiStore.setState({ perpDefaultTimeframe: before });
    }
  });
});
