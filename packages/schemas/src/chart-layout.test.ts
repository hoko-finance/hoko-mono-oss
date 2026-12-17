import { describe, expect, test } from 'bun:test';
import {
  CHART_CELL_SESSIONS_KEY,
  CHART_LAYOUT_KEY,
  CHART_LAYOUT_SYNC_DEFAULTS,
  CHART_LAYOUTS,
  chartLayoutDef,
  chartLayoutDoc,
  chartLayoutId,
  chartStateKey,
  setChartStateRequest,
} from './user';

/**
 * The perp basic chart's split layout follows the account (#1691): the
 * server checks its shape, because the value is restored straight into the
 * chart's construction (cell identities, intervals, indicator ledgers)
 */

describe('the layout table (#1698): TradingView’s set up to six cells', () => {
  test('35 layouts, grouped by cell count in menu order, the five old ids kept', () => {
    expect(CHART_LAYOUTS).toHaveLength(35);
    const counts = CHART_LAYOUTS.map((d) => d.names.length);
    expect(counts).toEqual([...counts].sort((a, b) => a - b));
    expect(
      [1, 2, 3, 4, 5, 6].map((n) => counts.filter((c) => c === n).length),
    ).toEqual([1, 2, 6, 10, 10, 6]);
    expect(new Set(CHART_LAYOUTS.map((d) => d.id)).size).toBe(35);
    // As sets: zod keeps the enum in an object, which lists integer-like
    // keys ('1', '4', '6') first — the menu order is CHART_LAYOUTS'
    expect(new Set(chartLayoutId.options)).toEqual(
      new Set(CHART_LAYOUTS.map((d) => d.id)),
    );
    // The five of #1688 keep their geometry (saved documents mean the same)
    const shape = (id: '1' | '2' | '3' | '4' | '6') => {
      const d = chartLayoutDef(id);
      return [d.rows.length, d.cols.length, d.names.length];
    };
    expect(shape('1')).toEqual([1, 1, 1]);
    expect(shape('2')).toEqual([1, 2, 2]);
    expect(shape('3')).toEqual([1, 3, 3]);
    expect(shape('4')).toEqual([2, 2, 4]);
    expect(shape('6')).toEqual([2, 3, 6]);
  });

  test('every definition is a valid grid: equal row widths, rectangular areas, weights per track', () => {
    for (const def of CHART_LAYOUTS) {
      const width = def.areas[0]?.length ?? 0;
      expect(def.areas.every((row) => row.length === width)).toBe(true);
      expect(def.cols).toHaveLength(width);
      expect(def.rows).toHaveLength(def.areas.length);
      expect([...def.cols, ...def.rows].every((w) => w > 0)).toBe(true);
      expect(def.names.length).toBeGreaterThanOrEqual(1);
      expect(def.names.length).toBeLessThanOrEqual(6);
      for (const name of def.names) {
        // Every cell of the bounding box is this area, and nothing else is
        const at: [number, number][] = [];
        def.areas.forEach((row, r) => {
          row.forEach((a, c) => {
            if (a === name) at.push([r, c]);
          });
        });
        const rs = at.map(([r]) => r);
        const cs = at.map(([, c]) => c);
        const h = Math.max(...rs) - Math.min(...rs) + 1;
        const w = Math.max(...cs) - Math.min(...cs) + 1;
        expect(at.length).toBe(h * w);
      }
    }
    expect(chartLayoutDef('5tb').cols).toEqual([2, 1, 1, 2]);
    expect(chartLayoutDef('5bt').cols).toEqual([2, 1, 1, 2]);
    expect(chartLayoutDef('3l').areas).toEqual([
      ['a', 'b'],
      ['a', 'c'],
    ]);
  });
});

describe('layout:v1: server checks the shape of the split layout', () => {
  const put = (value: unknown) =>
    setChartStateRequest.safeParse({ key: CHART_LAYOUT_KEY, value }).success;
  const cell = { timeframe: '4H', priceStyle: 'line' };
  const three = {
    layout: '3',
    order: ['c2', 'main', 'c1'],
    cells: {
      c1: cell,
      c2: { timeframe: '22m', priceStyle: 'candles', indicators: [] },
      // pooled (6 → 3): kept so its interval comes back
      c5: { timeframe: '1W', priceStyle: 'heikinashi' },
    },
    trackSizes: { cols: [1.4, 0.8, 0.8] },
    active: 'c1',
  };
  const withCell = (patch: Record<string, unknown>) => ({
    ...three,
    cells: { ...three.cells, c1: { ...cell, ...patch } },
  });

  test('the key is accepted; another version is not', () => {
    expect(chartStateKey.safeParse('layout:v1').success).toBe(true);
    expect(chartStateKey.safeParse('layout:v2').success).toBe(false);
    expect(chartStateKey.safeParse('layout').success).toBe(false);
  });

  test('valid: single, three columns with swapped slots / weights / pooled cells, 2×3, delete (null)', () => {
    expect(put({ layout: '1', order: ['main'], cells: {} })).toBe(true);
    expect(put(three)).toBe(true);
    expect(
      put({
        layout: '6',
        order: ['main', 'c1', 'c2', 'c3', 'c4', 'c5'],
        cells: { c1: cell, c2: cell, c3: cell, c4: cell, c5: cell },
        trackSizes: { cols: [1, 1, 1], rows: [2, 1] },
        active: 'main',
      }),
    ).toBe(true);
    // Vela's ledger entries: a bare type, or the type with input deltas
    expect(
      put(
        withCell({
          indicators: [
            'volume',
            { type: 'ema', inputs: { length: 21, src: 'close' } },
            { type: 'rsi', hidden: true },
          ],
        }),
      ),
    ).toBe(true);
    expect(put(null)).toBe(true);
    expect(chartLayoutDoc.safeParse(three).success).toBe(true);
  });

  test('every layout: one slot per cell and one weight per track is valid; a slot or track off is not', () => {
    for (const def of CHART_LAYOUTS) {
      const n = def.names.length;
      const ids = ['main', 'c1', 'c2', 'c3', 'c4', 'c5'].slice(0, n);
      const cells = Object.fromEntries(ids.slice(1).map((id) => [id, cell]));
      const ok = {
        layout: def.id,
        order: ids,
        cells,
        trackSizes: {
          cols: def.cols.map(() => 1),
          rows: def.rows.map(() => 1),
        },
      };
      expect(put(ok)).toBe(true);
      // one slot short / over
      expect(put({ ...ok, order: ids.slice(0, n - 1) })).toBe(false);
      if (n < 6) {
        expect(
          put({
            ...ok,
            order: [...ids, 'c9'],
            cells: { ...cells, c9: cell },
          }),
        ).toBe(false);
      }
      // one track short / over, per axis
      for (const axis of ['cols', 'rows'] as const) {
        const len = def[axis].length;
        expect(
          put({ ...ok, trackSizes: { [axis]: new Array(len + 1).fill(1) } }),
        ).toBe(false);
        if (len > 1) {
          expect(
            put({ ...ok, trackSizes: { [axis]: new Array(len - 1).fill(1) } }),
          ).toBe(false);
        }
      }
    }
  });

  test('documents saved before #1698 (the five layouts) still parse', () => {
    const saved = [
      { layout: '1', order: ['main'], cells: {} },
      {
        layout: '2',
        order: ['c1', 'main'],
        cells: { c1: cell },
        trackSizes: { cols: [1.2, 0.8] },
      },
      three,
      {
        layout: '4',
        order: ['main', 'c1', 'c2', 'c3'],
        cells: { c1: cell, c2: cell, c3: cell },
        trackSizes: { cols: [1, 1], rows: [1.5, 0.5] },
        active: 'c2',
      },
      {
        layout: '6',
        order: ['main', 'c1', 'c2', 'c3', 'c4', 'c5'],
        cells: { c1: cell, c2: cell, c3: cell, c4: cell, c5: cell },
        trackSizes: { cols: [1, 1, 1], rows: [2, 1] },
      },
    ];
    for (const doc of saved) expect(put(doc)).toBe(true);
  });

  test('sync switches (#1717): with or without, partial, both; an unknown switch or a non-boolean is refused', () => {
    expect(put(three)).toBe(true);
    expect(put({ ...three, sync: {} })).toBe(true);
    expect(put({ ...three, sync: { crosshair: false } })).toBe(true);
    expect(put({ ...three, sync: { dateRange: true } })).toBe(true);
    expect(put({ ...three, sync: { crosshair: true, dateRange: true } })).toBe(
      true,
    );
    expect(put({ ...three, sync: { interval: true } })).toBe(false);
    expect(put({ ...three, sync: { crosshair: 'on' } })).toBe(false);
    expect(put({ ...three, sync: true })).toBe(false);
    expect(CHART_LAYOUT_SYNC_DEFAULTS).toEqual({
      crosshair: true,
      dateRange: false,
    });
  });

  test('rejects an unknown layout id', () => {
    for (const layout of ['5', '8', '2h', 'g2x3', 1]) {
      expect(put({ ...three, layout })).toBe(false);
    }
  });

  test('rejects more than six cells / more than five non-main cells', () => {
    const seven = ['main', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6'];
    expect(
      put({
        layout: '6',
        order: seven,
        cells: Object.fromEntries(seven.slice(1).map((id) => [id, cell])),
      }),
    ).toBe(false);
    expect(
      put({
        layout: '1',
        order: ['main'],
        cells: Object.fromEntries(
          ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'].map((id) => [id, cell]),
        ),
      }),
    ).toBe(false);
  });

  test('rejects a bad timeframe or price style', () => {
    for (const timeframe of ['15', '1s', '0m', '1Y', '15min', '', 15]) {
      expect(put(withCell({ timeframe }))).toBe(false);
    }
    for (const priceStyle of ['', 'Candles', 'x'.repeat(40), 'a b']) {
      expect(put(withCell({ priceStyle }))).toBe(false);
    }
  });

  test('rejects inconsistent slots, missing main, settings for main, stray fields', () => {
    // order length must match the layout
    expect(put({ ...three, order: ['main', 'c1'] })).toBe(false);
    expect(put({ ...three, order: ['c1', 'c2', 'c5'] })).toBe(false);
    expect(put({ ...three, order: ['main', 'c1', 'c1'] })).toBe(false);
    // a live cell without settings
    expect(put({ ...three, order: ['main', 'c1', 'c3'] })).toBe(false);
    expect(put({ ...three, cells: { ...three.cells, main: cell } })).toBe(
      false,
    );
    expect(put({ ...three, order: ['main', 'c1', 'x9'] })).toBe(false);
    expect(put({ ...three, active: 'c5' })).toBe(false);
    expect(put({ ...three, trackSizes: { cols: [1, 1] } })).toBe(false);
    expect(put({ ...three, trackSizes: { cols: [1, 0, 1] } })).toBe(false);
    expect(
      put({ ...three, trackSizes: { cols: [1, 1, 1], rows: [1, 1] } }),
    ).toBe(false);
    expect(put({ ...three, extra: 1 })).toBe(false);
    expect(put(withCell({ bars: 300 }))).toBe(false);
    expect(put([])).toBe(false);
    expect(put('3')).toBe(false);
  });
});

describe('#1938 review: cell sessions are their own key (sessions:v1)', () => {
  const two = {
    layout: '2',
    order: ['main', 'c1'],
    cells: { c1: { timeframe: '1H', priceStyle: 'candles' } },
  };
  test('a layout cell carrying `session` is refused: the key a pre-#1919 bundle reads stays in its shape', () => {
    const withSession = {
      ...two,
      cells: { c1: { ...two.cells.c1, session: 'regular' } },
    };
    expect(chartLayoutDoc.safeParse(withSession).success).toBe(false);
    expect(
      setChartStateRequest.safeParse({
        key: CHART_LAYOUT_KEY,
        value: withSession,
      }).success,
    ).toBe(false);
  });

  test('sessions:v1 is an accepted key, its value checked: cell ids past main, regular / eth / extended only', () => {
    expect(chartStateKey.safeParse(CHART_CELL_SESSIONS_KEY).success).toBe(true);
    const put = (value: unknown) =>
      setChartStateRequest.safeParse({ key: CHART_CELL_SESSIONS_KEY, value })
        .success;
    expect(put({ c1: 'regular', c4: 'extended' })).toBe(true);
    // ETH of #1950 (the extended hours only)
    expect(put({ c1: 'eth', c2: 'regular' })).toBe(true);
    expect(put({ c1: 'none' })).toBe(false);
    expect(put({})).toBe(true);
    expect(put(null)).toBe(true);
    expect(put({ main: 'regular' })).toBe(false);
    expect(put({ c1: 'RTH' })).toBe(false);
    expect(put({ x: 'regular' })).toBe(false);
    expect(
      put({
        c1: 'regular',
        c2: 'regular',
        c3: 'regular',
        c4: 'regular',
        c5: 'regular',
        c6: 'regular',
      }),
    ).toBe(false);
  });
});
