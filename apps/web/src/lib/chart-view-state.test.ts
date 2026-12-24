import { describe, expect, test } from 'bun:test';
import {
  cellViewKey,
  marketsScope,
  readActivityHeight,
  readChartExpanded,
  readLegendFolded,
  readMaximizedCell,
  readMaximizedPane,
  type ViewStorage,
  writeActivityHeight,
  writeChartExpanded,
  writeLegendFolded,
  writeMaximizedCell,
  writeMaximizedPane,
} from './chart-view-state';

function memory(): ViewStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

/** Storage that throws on every call (private window / blocked site data) */
const broken: ViewStorage = {
  getItem() {
    throw new Error('SecurityError');
  },
  setItem() {
    throw new Error('QuotaExceededError');
  },
  removeItem() {
    throw new Error('SecurityError');
  },
};

describe('chart view state (#1763)', () => {
  test('legend fold is per cell and per chart kind', () => {
    const s = memory();
    const perpMain = cellViewKey('perp', 'main');
    expect(readLegendFolded(perpMain, s)).toBeNull();
    writeLegendFolded(perpMain, false, s);
    writeLegendFolded(cellViewKey('perp', 'c2'), true, s);
    expect(readLegendFolded(perpMain, s)).toBe(false);
    expect(readLegendFolded(cellViewKey('perp', 'c2'), s)).toBe(true);
    expect(readLegendFolded(cellViewKey('option', 'main'), s)).toBeNull();
  });

  test('pane maximize: null removes the entry, empty map removes the key', () => {
    const s = memory();
    const k = cellViewKey('perp', 'main');
    writeMaximizedPane(k, 'price', s);
    expect(readMaximizedPane(k, s)).toBe('price');
    writeMaximizedPane(k, null, s);
    expect(readMaximizedPane(k, s)).toBeNull();
    expect(s.data.size).toBe(0);
  });

  test('the Markets grid keeps its own maximized window (#2273)', () => {
    const s = memory();
    writeMaximizedCell('c3', s);
    writeMaximizedCell('m2', s, 'markets');
    expect(readMaximizedCell(s)).toBe('c3');
    expect(readMaximizedCell(s, 'markets')).toBe('m2');
    writeMaximizedCell(null, s, 'markets');
    expect(readMaximizedCell(s)).toBe('c3');
  });

  // Every layout's windows are `m1`…`m6`
  test('each Markets layout keeps its own; the default one the old keys (#2488)', () => {
    const s = memory();
    const other = marketsScope('aaaaaaaa');
    writeMaximizedCell('m2', s, marketsScope(null));
    writeMaximizedPane(cellViewKey(marketsScope(null), 'm1'), 'price', s);
    expect(readMaximizedCell(s, other)).toBeNull();
    expect(readMaximizedPane(cellViewKey(other, 'm1'), s)).toBeNull();
    expect(readMaximizedCell(s, 'markets')).toBe('m2');
    expect(readMaximizedPane('markets:m1', s)).toBe('price');
  });

  test('cell maximize and chart expand round-trip', () => {
    const s = memory();
    writeMaximizedCell('c3', s);
    expect(readMaximizedCell(s)).toBe('c3');
    writeMaximizedCell(null, s);
    expect(readMaximizedCell(s)).toBeNull();
    expect(readChartExpanded(s)).toBe(false);
    writeChartExpanded(true, s);
    expect(readChartExpanded(s)).toBe(true);
    writeChartExpanded(false, s);
    expect(readChartExpanded(s)).toBe(false);
    expect(s.data.size).toBe(0);
  });

  test("the orders / positions window's height: kept in whole pixels, junk ignored", () => {
    const s = memory();
    expect(readActivityHeight(s)).toBeNull();
    writeActivityHeight(312.4, s);
    expect(readActivityHeight(s)).toBe(312);
    for (const junk of ['tall', '-5', '0', '']) {
      s.setItem('hoko-chart-activity-height:v1', junk);
      expect(readActivityHeight(s)).toBeNull();
    }
  });

  test('malformed stored values read as "never set"', () => {
    const s = memory();
    s.data.set('hoko-vela-legend-folded:v1', '{not json');
    s.data.set('hoko-vela-pane-maximized:v1', '["price"]');
    expect(readLegendFolded('perp:main', s)).toBeNull();
    expect(readMaximizedPane('perp:main', s)).toBeNull();
    s.data.set('hoko-vela-legend-folded:v1', '{"perp:main":"yes"}');
    expect(readLegendFolded('perp:main', s)).toBeNull();
    // A broken map is replaced, not crashed on, by the next write
    writeMaximizedPane('perp:main', 'price', s);
    expect(readMaximizedPane('perp:main', s)).toBe('price');
  });

  test('throwing or missing storage falls back to defaults', () => {
    for (const s of [broken, null]) {
      expect(() => writeLegendFolded('perp:main', true, s)).not.toThrow();
      expect(() => writeMaximizedCell('c2', s)).not.toThrow();
      expect(() => writeChartExpanded(true, s)).not.toThrow();
      expect(readLegendFolded('perp:main', s)).toBeNull();
      expect(readMaximizedCell(s)).toBeNull();
      expect(readChartExpanded(s)).toBe(false);
    }
  });

  test('the per-cell map is capped, oldest first', () => {
    const s = memory();
    for (let i = 0; i < 210; i++) writeLegendFolded(`perp:c${i}`, true, s);
    expect(readLegendFolded('perp:c0', s)).toBeNull();
    expect(readLegendFolded('perp:c9', s)).toBeNull();
    expect(readLegendFolded('perp:c10', s)).toBe(true);
    expect(readLegendFolded('perp:c209', s)).toBe(true);
  });
});
