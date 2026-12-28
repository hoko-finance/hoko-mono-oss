import { describe, expect, test } from 'bun:test';
import { findChunkCycle } from './chunk-cycle';

const graph = (g: Record<string, string[]>) => new Map(Object.entries(g));

describe('findChunkCycle', () => {
  test('two chunks importing each other, reached from an entry', () => {
    expect(
      findChunkCycle(
        graph({
          entry: ['shared'],
          shared: ['runtime', 'vela'],
          vela: ['runtime', 'shared'],
          runtime: [],
        }),
      ),
    ).toEqual(['shared', 'vela', 'shared']);
  });

  test('a loop through a third chunk', () => {
    expect(findChunkCycle(graph({ a: ['b'], b: ['c'], c: ['a'] }))).toEqual([
      'a',
      'b',
      'c',
      'a',
    ]);
  });

  test('a chunk shared by several importers is not a loop', () => {
    expect(
      findChunkCycle(
        graph({ a: ['b', 'c'], b: ['d'], c: ['d', 'external'], d: [] }),
      ),
    ).toBeNull();
  });
});
