import { describe, expect, test } from 'bun:test';
import {
  arrange,
  mergeGroupOrder,
  normalizeWatchlist,
  type Watchlist,
  withGroupOrder,
  withMove,
  withOrder,
  withoutGroup,
  withStar,
} from './watchlist-groups';

const G1 = { id: 'g1', name: '主力' };
const G2 = { id: 'g2', name: '美股' };

/** "g1:BTC,ETH | -:SOL" */
function shape(w: Watchlist): string {
  const parts: string[] = [];
  for (const it of w.items) {
    const g = it.groupId ?? '-';
    const last = parts.at(-1);
    if (last?.startsWith(`${g}:`))
      parts[parts.length - 1] = `${last},${it.symbol}`;
    else parts.push(`${g}:${it.symbol}`);
  }
  return parts.join(' | ');
}

const base = arrange(
  [
    { symbol: 'SOL', groupId: null },
    { symbol: 'BTC', groupId: 'g1' },
    { symbol: 'AAPL', groupId: 'g2' },
    { symbol: 'ETH', groupId: 'g1' },
  ],
  [G1, G2],
);

describe('watchlist groups (#2276)', () => {
  test('arrange: groups in order, ungrouped last, relative order kept; symbols mirror items', () => {
    expect(shape(base)).toBe('g1:BTC,ETH | g2:AAPL | -:SOL');
    expect(base.symbols).toEqual(['BTC', 'ETH', 'AAPL', 'SOL']);
  });

  test('arrange: an unknown group reads as ungrouped', () => {
    const w = arrange([{ symbol: 'X', groupId: 'gone' }], [G1]);
    expect(w.items).toEqual([{ symbol: 'X', groupId: null }]);
  });

  test('normalize: an api without groups is one ungrouped list', () => {
    expect(normalizeWatchlist({ symbols: ['A', 'B'] })).toEqual({
      symbols: ['A', 'B'],
      items: [
        { symbol: 'A', groupId: null },
        { symbol: 'B', groupId: null },
      ],
      groups: [],
    });
  });

  test('star: appended to the end of its group; already starred unchanged; unstar removes', () => {
    expect(shape(withStar(base, 'DOGE', true, 'g1'))).toBe(
      'g1:BTC,ETH,DOGE | g2:AAPL | -:SOL',
    );
    expect(shape(withStar(base, 'DOGE', true))).toBe(
      'g1:BTC,ETH | g2:AAPL | -:SOL,DOGE',
    );
    expect(withStar(base, 'BTC', true, 'g2')).toBe(base);
    expect(shape(withStar(base, 'ETH', false))).toBe(
      'g1:BTC | g2:AAPL | -:SOL',
    );
  });

  test('move: before a symbol, to a group end, missing `before` = end, unknown symbol = no-op', () => {
    expect(
      shape(withMove(base, { symbol: 'SOL', groupId: 'g1', before: 'ETH' })),
    ).toBe('g1:BTC,SOL,ETH | g2:AAPL');
    expect(
      shape(withMove(base, { symbol: 'BTC', groupId: 'g2', before: null })),
    ).toBe('g1:ETH | g2:AAPL,BTC | -:SOL');
    expect(
      shape(withMove(base, { symbol: 'BTC', groupId: null, before: 'AAPL' })),
    ).toBe('g1:ETH | g2:AAPL | -:SOL,BTC');
    expect(
      withMove(base, { symbol: 'NOPE', groupId: null, before: null }),
    ).toBe(base);
  });

  test('whole-list order (strip): reorders inside groups, never across', () => {
    // ETH dragged in front of everything: first of its group, still in g1;
    // SOL dragged among g1 returns to ungrouped
    expect(shape(withOrder(base, ['ETH', 'SOL', 'BTC', 'AAPL']))).toBe(
      'g1:ETH,BTC | g2:AAPL | -:SOL',
    );
  });

  test('group order: hidden groups keep their slots; the result reorders the list', () => {
    const groups = [G1, G2, { id: 'g3', name: 'x' }];
    // g2 hidden on this exchange; the shown g3, g1 swap around it
    expect(mergeGroupOrder(groups, ['g3', 'g1'])).toEqual(['g3', 'g2', 'g1']);
    expect(shape(withGroupOrder(base, ['g2', 'g1']))).toBe(
      'g2:AAPL | g1:BTC,ETH | -:SOL',
    );
  });

  test('delete group: its items back to ungrouped, in list order', () => {
    expect(shape(withoutGroup(base, 'g1'))).toBe('g2:AAPL | -:BTC,ETH,SOL');
  });
});
