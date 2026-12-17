import { describe, expect, test } from 'bun:test';
import { changedPaths, specHistoryFields } from './protection-set-write';

/**
 * `spec_history[].fields` of a protection-set rewrite, worked out from the
 * rows (#1597): a regroup that only restated `breakevenAfterTp` / `ratioPct`
 * / `baseQty` recorded `["groupId"]`.
 */
describe('changedPaths', () => {
  test('dotted leaf paths of plain objects; arrays and scalars as a whole; key order and absent vs undefined ignored', () => {
    expect(
      changedPaths(
        {
          kind: 'sl',
          trigger: { price: '95', source: 'mark' },
          stages: [1, 2],
          breakevenAfterTp: true,
          gone: 'x',
        },
        {
          trigger: { source: 'mark', price: '96' },
          kind: 'sl',
          stages: [1, 3],
          breakevenAfterTp: true,
          added: undefined,
        },
      ),
    ).toEqual(['gone', 'stages', 'trigger.price']);
    expect(changedPaths({ a: { b: 1 } }, { a: { b: 1 } })).toEqual([]);
    // An object replaced by a scalar is a change of the key itself
    expect(changedPaths({ a: { b: 1 } }, { a: 2 })).toEqual(['a']);
  });
});

describe('specHistoryFields', () => {
  const prev = {
    kind: 'sl',
    trigger: { price: '95', source: 'mark' },
    execution: { type: 'market' },
    ratioPct: '100',
    baseQty: '0.1',
    breakevenAfterTp: true,
  };
  test('a regroup that only restates the set: the spec fields it changed, not just groupId', () => {
    expect(
      specHistoryFields({
        columns: [],
        prevSpec: prev,
        nextSpec: {
          ...prev,
          ratioPct: '50',
          baseQty: '0.2',
          breakevenAfterTp: false,
        },
      }),
    ).toEqual(['baseQty', 'breakevenAfterTp', 'ratioPct']);
  });
  test('columns first, then the planner paths, then the rest; a path under a listed one is not repeated', () => {
    expect(
      specHistoryFields({
        columns: ['groupId', 'scope'],
        planned: ['trigger.price', 'execution'],
        prevSpec: prev,
        nextSpec: {
          ...prev,
          trigger: { price: '96', source: 'mark' },
          execution: { type: 'limit', price: '95.5' },
          ratioPct: '50',
        },
        prevState: {},
        nextState: { breakevenTpFilled: true },
      }),
    ).toEqual([
      'groupId',
      'scope',
      'trigger.price',
      'execution',
      'ratioPct',
      'state.breakevenTpFilled',
    ]);
  });
  test('nothing changed: nothing listed', () => {
    expect(
      specHistoryFields({ prevSpec: prev, nextSpec: { ...prev } }),
    ).toEqual([]);
  });
});
