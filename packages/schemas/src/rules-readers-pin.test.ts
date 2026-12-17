import { describe, expect, test } from 'bun:test';
import {
  digestCases,
  genReaderOptionRules,
  genReaderRules,
  PERP_PRICES,
} from './planners/rules-test-gen';
import {
  deriveTemplateFlags,
  tpslRulesUpsert,
  tpslTemplateUpsert,
} from './tpsl-template';

/**
 * #1619 pins what the save gates and the derived template flags answer for a
 * rule list, so moving them off the single-leg lowering keeps every verdict
 * and every message. Randomized over the planner suite's domain (it includes
 * lists the gates refuse); one digest per 500 cases. A digest that moves
 * means some list now gets a different verdict or message: find the case
 * (the chunk index narrows it) and decide whether that change is intended
 * before re-pinning.
 */

const N = 2_000;
const CHUNK = 500;

const issuesOf = (r: {
  success: boolean;
  error?: { issues: { path: PropertyKey[]; message: string }[] };
}) =>
  r.success
    ? 'ok'
    : (r.error?.issues ?? []).map((i) => [i.path.map(String), i.message]);

const PINNED: Record<string, readonly string[]> = {
  perpTemplate: [
    '49ce025bc19169de',
    'fefd77fba510bd4a',
    '8451fd567a158b71',
    '96ff512eb26fffa5',
  ],
  optionTemplate: [
    '65772585d6467ced',
    '67e5cc0e84dbbbd1',
    'ae565d20f9b31841',
    '5f2c63b70c0d8dc6',
  ],
  optionRulesUpsert: [
    'd2397f931fe4c535',
    'c3953dad59e65d93',
    '836996be6001662b',
    '1721ff3890932528',
  ],
  flags: [
    '826e8417a9828c37',
    'b6250330a0cf8c21',
    'ae50282880802dba',
    '56e2575a04114f76',
  ],
};

describe('save gates and derived flags read the rule list (#1619 pin)', () => {
  test('perp template save gate', () => {
    const got = digestCases(1619_01, N, CHUNK, (g) =>
      issuesOf(
        tpslTemplateUpsert.safeParse({
          name: 't',
          scope: 'perp',
          mode: 'all',
          isDefault: false,
          breakevenAfterTp: false,
          triggerPriceType: g.pick(['last', 'mark', 'index'] as const),
          rules: genReaderRules(g, PERP_PRICES),
        }),
      ),
    );
    expect(got).toEqual([...(PINNED.perpTemplate ?? [])]);
  });

  test('option template save gate (no absolute prices)', () => {
    const got = digestCases(1619_02, N, CHUNK, (g) =>
      issuesOf(
        tpslTemplateUpsert.safeParse({
          name: 't',
          scope: 'option',
          mode: 'all',
          isDefault: false,
          breakevenAfterTp: false,
          optionRules: genReaderOptionRules(g),
        }),
      ),
    );
    expect(got).toEqual([...(PINNED.optionTemplate ?? [])]);
  });

  test('option custom rules save gate (absolute prices allowed)', () => {
    const got = digestCases(1619_03, N, CHUNK, (g) =>
      issuesOf(
        tpslRulesUpsert.safeParse({
          breakevenAfterTp: false,
          optionRules: genReaderOptionRules(g),
        }),
      ),
    );
    expect(got).toEqual([...(PINNED.optionRulesUpsert ?? [])]);
  });

  test('derived list flags', () => {
    const got = digestCases(1619_04, N, CHUNK, (g) =>
      g.rnd() < 0.5
        ? deriveTemplateFlags({ rules: genReaderRules(g, PERP_PRICES) })
        : deriveTemplateFlags({ optionRules: genReaderOptionRules(g) }),
    );
    expect(got).toEqual([...(PINNED.flags ?? [])]);
  });

  /**
   * Readable anchors next to the digests: the checks the single-leg twin
   * used to contribute to the option gate (a stop at ≥ 100%, breakeven
   * with nothing left after the first TP)
   */
  test('option gate: a stop at 100% and breakeven over a TP that closes all', () => {
    const fixed = (
      side: 'tp' | 'sl',
      value: string,
      ratio = '100',
    ): {
      kind: 'fixed';
      side: 'tp' | 'sl';
      basis: 'change';
      value: string;
      ratio: string;
      exec: 'market';
    } => ({
      kind: 'fixed',
      side,
      basis: 'change',
      value,
      ratio,
      exec: 'market',
    });
    expect(
      issuesOf(
        tpslRulesUpsert.safeParse({
          breakevenAfterTp: false,
          optionRules: [fixed('sl', '100')],
        }),
      ),
    ).toEqual([
      [
        ['optionRules'],
        '止损幅度需小于 100%（≥100% 的触发价 ≤0，永远不可能触发）',
      ],
    ]);
    expect(
      issuesOf(
        tpslRulesUpsert.safeParse({
          breakevenAfterTp: false,
          optionRules: [fixed('sl', '20', '50'), fixed('sl', '100', '50')],
        }),
      ),
    ).toEqual([[['optionRules'], '止损各档触发幅度需小于 100%']]);
    expect(
      issuesOf(
        tpslRulesUpsert.safeParse({
          breakevenAfterTp: false,
          optionRules: [
            fixed('tp', '30'),
            fixed('sl', '20'),
            { kind: 'breakeven', side: 'sl' },
          ],
        }),
      ),
    ).toEqual([[['optionRules'], '止盈会一次平完，没有剩余仓位可保']]);
  });
});
