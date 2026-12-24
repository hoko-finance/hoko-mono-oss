import { describe, expect, test } from 'bun:test';
import {
  chipAction,
  dropIndex,
  fitChipCount,
  mergeSubsetOrder,
  moreSections,
  moveItem,
  moveToFront,
  sameOrder,
} from './statusbar-watchlist';
import { arrange } from './watchlist-groups';

describe('fitChipCount', () => {
  // gap 4, "+N" button 30
  const count = (widths: number[], avail: number) =>
    fitChipCount(widths, avail, 30, 4);

  test('all fit: no room reserved for +N', () => {
    // 50 + 4 + 50 + 4 + 50 = 158
    expect(count([50, 50, 50], 158)).toBe(3);
  });

  test('one px short: +N needs its room, so the third chip goes', () => {
    // budget = 157 - 30 - 4 = 123 → 50 + 4 + 50 = 104 fits, a third does not
    expect(count([50, 50, 50], 157)).toBe(2);
  });

  test('uneven widths are counted in order, not best-packed', () => {
    // budget = 150 - 34 = 116: 80 fits, 80 + 4 + 60 = 144 does not;
    // the 20-wide third is NOT pulled forward (order is the user's)
    expect(count([80, 60, 20], 150)).toBe(1);
  });

  test('nothing fits but +N, and no width yet', () => {
    expect(count([80, 60], 60)).toBe(0);
    expect(count([80, 60], 0)).toBe(0);
    expect(count([], 100)).toBe(0);
  });
});

describe('chipAction', () => {
  test('perps page not mounted → navigate', () => {
    expect(chipAction(null, 'BTC-USDT-PERP')).toBe('navigate');
  });
  test('on the perps page → switch in place', () => {
    expect(chipAction('BTC-USDT-PERP', 'ETH-USDT-PERP')).toBe('switch');
  });
  test('already the current contract → nothing', () => {
    expect(chipAction('BTC-USDT-PERP', 'BTC-USDT-PERP')).toBe('none');
  });
});

describe('moveItem / dropIndex', () => {
  test('moves and clamps', () => {
    expect(moveItem(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(moveItem(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(moveItem(['a', 'b', 'c'], 1, 99)).toEqual(['a', 'c', 'b']);
    expect(moveItem(['a', 'b'], 5, 0)).toEqual(['a', 'b']);
  });

  test('insertion index = others whose midpoint is before the pointer', () => {
    const mids = [10, 30, 50];
    expect(dropIndex(mids, 0)).toBe(0);
    expect(dropIndex(mids, 31)).toBe(2);
    expect(dropIndex(mids, 99)).toBe(3);
  });
});

describe('mergeSubsetOrder', () => {
  // X and Y are favorites not listed on the current exchange
  const full = ['A', 'X', 'B', 'C', 'Y', 'D'];

  test('unlisted favorites keep their slots; listed slots take the new order', () => {
    expect(mergeSubsetOrder(full, ['C', 'A', 'B', 'D'])).toEqual([
      'C',
      'X',
      'A',
      'B',
      'Y',
      'D',
    ]);
  });

  test('a reordered visible prefix leaves the hidden rest where it was', () => {
    // strip showed A B C, dragged to B A C; D sat behind "+N"
    expect(mergeSubsetOrder(full, ['B', 'A', 'C'])).toEqual([
      'B',
      'X',
      'A',
      'C',
      'Y',
      'D',
    ]);
  });

  test('result is always a permutation of the full list', () => {
    const out = mergeSubsetOrder(full, ['D', 'GONE', 'A']);
    expect([...out].sort()).toEqual([...full].sort());
    expect(out).toEqual(['D', 'X', 'B', 'C', 'Y', 'A']);
  });
});

describe('moveToFront', () => {
  test('front of the whole list, unknown symbol is a no-op', () => {
    expect(moveToFront(['X', 'A', 'B'], 'B')).toEqual(['B', 'X', 'A']);
    expect(moveToFront(['A', 'B'], 'Z')).toEqual(['A', 'B']);
    expect(sameOrder(moveToFront(['A', 'B'], 'A'), ['A', 'B'])).toBe(true);
  });
});

describe('moreSections', () => {
  const row = (base: string) => ({ symbol: `${base}-USDT-PERP`, base });
  const item = (base: string, groupId: string | null) => ({
    symbol: `${base}-USDT-PERP`,
    groupId,
  });
  const groups = [
    { id: 'a', name: 'Majors' },
    { id: 'b', name: 'Elsewhere' },
    { id: 'c', name: 'Memes' },
  ];
  const w = arrange(
    [
      item('PEPE', 'c'),
      item('SOL', null),
      item('BTC', 'a'),
      item('XYZ', 'b'),
      item('ETH', 'a'),
    ],
    groups,
  );
  // XYZ isn't listed on this exchange
  const rows = ['SOL', 'ETH', 'PEPE', 'BTC'].map(row);
  const shown = (query: string) =>
    moreSections(w, rows, query).map((s) => [
      s.name,
      s.symbols.map((x) => x.split('-')[0]),
    ]);

  test('by group in display order, ungrouped last, none empty', () => {
    expect(shown('')).toEqual([
      ['Majors', ['BTC', 'ETH']],
      ['Memes', ['PEPE']],
      [null, ['SOL']],
    ]);
  });

  test('search keeps the groups with a hit, by coin or contract name', () => {
    expect(shown('PE')).toEqual([['Memes', ['PEPE']]]);
    expect(shown('ETHUSDT')).toEqual([['Majors', ['ETH']]]);
    expect(shown('DOGE')).toEqual([]);
    // Not by the quote every name ends in
    expect(shown('T')).toEqual([['Majors', ['BTC', 'ETH']]]);
  });
});
