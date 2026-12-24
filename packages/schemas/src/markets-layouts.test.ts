import { describe, expect, test } from 'bun:test';
import {
  chartStateKey,
  MARKETS_LAYOUTS_KEY,
  MARKETS_LAYOUTS_MAX,
  type MarketsLayoutsDoc,
  marketsLayoutNameProblem,
  marketsLayoutsDoc,
  marketsStateKey,
  setChartStateRequest,
} from './user';

/** The Markets page's named layouts (#2488): keys and the list's shape */

const A = 'aaaaaaa1';
const B = 'bbbbbbb2';
const doc = (
  items: MarketsLayoutsDoc['items'],
  defaultName?: string,
): MarketsLayoutsDoc => ({
  version: 1,
  items,
  ...(defaultName === undefined ? {} : { defaultName }),
});
const ok = (v: unknown) => marketsLayoutsDoc.safeParse(v).success;
const puts = (key: string, value: unknown) =>
  setChartStateRequest.safeParse({ key, value }).success;

describe('markets layout keys', () => {
  test('the default layout keeps its key; the others and the list are accepted', () => {
    expect(marketsStateKey(null)).toBe('markets:v1');
    for (const key of ['markets:v1', marketsStateKey(A), MARKETS_LAYOUTS_KEY])
      expect(chartStateKey.safeParse(key).success).toBe(true);
  });

  test('any other shape after the prefix is refused', () => {
    for (const key of [
      'markets:v1:',
      'markets:v1:short',
      'markets:v1:toolong99',
      'markets:v1:AAAAAAA1',
      `markets:v1:${A}:x`,
      `markets:v2:${A}`,
      `markets-layouts:v1:${A}`,
      `xmarkets:v1:${A}`,
    ])
      expect(chartStateKey.safeParse(key).success).toBe(false);
  });

  test('a layout is stored as is, like the default one; null deletes', () => {
    for (const key of ['markets:v1', marketsStateKey(A)]) {
      expect(puts(key, { charts: [], anything: 1 })).toBe(true);
      expect(puts(key, null)).toBe(true);
    }
  });
});

describe('markets-layouts:v1: the server checks the list', () => {
  test('valid: none, several, a renamed default, delete (null)', () => {
    for (const v of [
      doc([]),
      doc([
        { id: A, name: '看盘二' },
        { id: B, name: 'Alts' },
      ]),
      doc([{ id: A, name: 'Alts' }], '主力'),
      // The default may carry its own stock name
      doc([], '默认布局'),
      null,
    ])
      expect(puts(MARKETS_LAYOUTS_KEY, v)).toBe(true);
  });

  test('at most 20 with the default', () => {
    const items = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `layout${String(i).padStart(2, '0')}`,
        name: `L${i}`,
      }));
    expect(ok(doc(items(MARKETS_LAYOUTS_MAX - 1)))).toBe(true);
    expect(ok(doc(items(MARKETS_LAYOUTS_MAX)))).toBe(false);
  });

  test('duplicate or malformed ids, stray fields, another version', () => {
    expect(
      ok(
        doc([
          { id: A, name: 'x' },
          { id: A, name: 'y' },
        ]),
      ),
    ).toBe(false);
    expect(ok(doc([{ id: 'nope', name: 'x' }]))).toBe(false);
    expect(ok({ ...doc([]), extra: 1 })).toBe(false);
    expect(ok({ ...doc([]), version: 2 })).toBe(false);
  });

  test('names: empty, too long, taken (case and spaces ignored), reserved', () => {
    const bad = (name: string, defaultName?: string) =>
      ok(
        doc(
          [
            { id: A, name: 'Alts' },
            { id: B, name },
          ],
          defaultName,
        ),
      );
    expect(bad('  ')).toBe(false);
    expect(bad('字'.repeat(21))).toBe(false);
    expect(bad('字'.repeat(20))).toBe(true);
    // Counted in characters, not UTF-16 units
    expect(bad('📈'.repeat(20))).toBe(true);
    expect(bad(' alts ')).toBe(false);
    expect(bad('Main', 'main')).toBe(false);
    expect(bad('默认布局')).toBe(false);
    expect(bad('Default Layout')).toBe(false);
  });
});

describe('marketsLayoutNameProblem', () => {
  const list = doc([{ id: A, name: 'Alts' }], 'Main');
  test('a new name, a rename to its own, the default’s', () => {
    expect(marketsLayoutNameProblem('ALTS', list)).toBe('taken');
    expect(marketsLayoutNameProblem('main', list)).toBe('taken');
    expect(marketsLayoutNameProblem('New', list)).toBeNull();
    expect(marketsLayoutNameProblem('alts', list, A)).toBeNull();
    expect(marketsLayoutNameProblem('MAIN', list, A)).toBe('taken');
    expect(marketsLayoutNameProblem('main', list, null)).toBeNull();
    expect(marketsLayoutNameProblem('alts', list, null)).toBe('taken');
    expect(marketsLayoutNameProblem('默认布局', list, null)).toBeNull();
  });
});
