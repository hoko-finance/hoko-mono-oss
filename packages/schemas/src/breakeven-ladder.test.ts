import { describe, expect, test } from 'bun:test';
import { breakevenBackstopSpec } from './breakeven-backstop';
import {
  LADDER_BUFFER_TICKS,
  ladderNextTarget,
  ladderRungsOf,
  ladderTarget,
} from './breakeven-line';
import type { ConditionalSpec } from './conditional-order';
import { planRulesToSpecs } from './planners/rules';
import {
  checkPerpRules,
  ladderBlocker,
  perpRulesLadderBlocker,
} from './rules-check';
import { type PerpTpslRule, perpTpslRule } from './rules-schema';
import { tpslTemplateUpsert } from './tpsl-template';

/**
 * Breakeven ladder (#2232, Discussion #2231): TP1 → breakeven, TPk → TP(k−1)
 * a couple of ticks toward the entry. These pin the schema-side pieces every
 * process shares: the offer rule, the planner flag and the target.
 */

const tp = (value: string, ratio: string): PerpTpslRule => ({
  kind: 'fixed',
  side: 'tp',
  basis: 'change',
  value,
  ratio,
  exec: 'market',
});
const sl: PerpTpslRule = {
  kind: 'fixed',
  side: 'sl',
  basis: 'change',
  value: '5',
  ratio: '100',
  exec: 'market',
};
const trailTp: PerpTpslRule = {
  kind: 'trailing',
  side: 'tp',
  actBasis: 'change',
  act: '3',
  cbMode: 'ratio',
  cb: '1',
  ratio: '40',
};
const ladder: PerpTpslRule = { kind: 'breakeven', side: 'sl', mode: 'ladder' };
const entry: PerpTpslRule = { kind: 'breakeven', side: 'sl' };

describe('ladderBlocker (Discussion #2231 points 1 and 5)', () => {
  test('≥ 3 fixed TPs: offered', () => {
    expect(
      perpRulesLadderBlocker([tp('10', '30'), tp('20', '30'), tp('30', '40')]),
    ).toBeNull();
  });
  test('2 TPs leaving a runner: offered; 2 closing everything: not', () => {
    expect(perpRulesLadderBlocker([tp('10', '30'), tp('20', '30')])).toBeNull();
    expect(perpRulesLadderBlocker([tp('10', '50'), tp('20', '50')])).toBe(
      'ladder_too_few_rungs',
    );
  });
  test('one TP: not offered (ladder = plain breakeven)', () => {
    expect(perpRulesLadderBlocker([tp('10', '50')])).toBe(
      'ladder_too_few_rungs',
    );
  });
  test('a trailing TP anywhere: not offered', () => {
    expect(
      perpRulesLadderBlocker([tp('10', '30'), tp('20', '30'), trailTp]),
    ).toBe('ladder_tp_not_fixed');
  });
  test('rungs filled in earlier groups: one TP left is enough', () => {
    expect(
      ladderBlocker([{ side: 'tp', qty: '1', fixed: true }], '1', {
        filledRungs: 2,
      }),
    ).toBeNull();
    expect(ladderBlocker([], '1', { filledRungs: 2 })).toBe(
      'ladder_too_few_rungs',
    );
  });
  // Coin quantities (the protection set): 0.7 + 0.1 sums to
  // 0.7999999999999999 in floats, which read as "a runner is left" of a 0.8
  // position and offered the ladder on a set that closes everything
  test('2 TPs closing everything, float sum just under the total: not', () => {
    const two = (a: string, b: string) => [
      { side: 'tp' as const, qty: a, fixed: true },
      { side: 'tp' as const, qty: b, fixed: true },
    ];
    expect(ladderBlocker(two('0.7', '0.1'), '0.8')).toBe(
      'ladder_too_few_rungs',
    );
    expect(ladderBlocker(two('0.1', '0.2'), '0.3')).toBe(
      'ladder_too_few_rungs',
    );
    // A real runner, however small against the grid, still qualifies
    expect(ladderBlocker(two('0.7', '0.099'), '0.8')).toBeNull();
    expect(ladderBlocker(two('50', '49.99'), '100')).toBeNull();
  });
});

describe('rule list validation', () => {
  const issues = (rules: PerpTpslRule[]) => {
    const out: string[] = [];
    checkPerpRules(rules, {
      addIssue: (i: { message?: string }) => out.push(i.message ?? ''),
    } as never);
    return out;
  };
  test('ladder on a shape that can’t climb is refused; entry is not', () => {
    const two = [tp('10', '50'), tp('20', '50'), sl];
    expect(issues([...two, entry])).toEqual([]);
    expect(issues([...two, ladder])).toHaveLength(1);
    expect(
      issues([tp('10', '30'), tp('20', '30'), tp('30', '40'), sl, ladder]),
    ).toEqual([]);
  });
  test('a stored rule without mode still parses, as entry', () => {
    expect(perpTpslRule.parse({ kind: 'breakeven', side: 'sl' })).toEqual({
      kind: 'breakeven',
      side: 'sl',
    });
  });
  test('options refuse the ladder', () => {
    const r = tpslTemplateUpsert.safeParse({
      name: 'opt',
      scope: 'option',
      mode: 'all',
      breakevenAfterTp: false,
      isDefault: false,
      optionRules: [
        { ...tp('10', '30') },
        { ...tp('20', '30') },
        { ...tp('30', '40') },
        ladder,
      ],
    });
    expect(r.success).toBe(false);
    if (!r.success)
      expect(r.error.issues.map((i) => i.message)).toContain(
        '按档位移动止损目前只支持永续合约',
      );
  });
});

describe('planner writes the mode on the stops and the backstop', () => {
  const market = {
    market: 'perp' as const,
    side: 'buy' as const,
    anchorPrice: '100',
    tickSize: 0.1,
    source: 'last' as const,
  };
  const ctx = { sizing: { leverage: 10 }, marginMode: 'cross' as const };
  const stops = (rules: PerpTpslRule[]) => {
    const out = planRulesToSpecs(rules, market, ctx);
    if (!out.ok) throw new Error(out.reason);
    return out.specs.filter(
      (s): s is Extract<ConditionalSpec, { kind: 'sl' }> => s.kind === 'sl',
    );
  };
  const tps = [tp('10', '30'), tp('20', '30'), tp('30', '40')];
  test('ladder', () => {
    const s = stops([...tps, sl, ladder]);
    expect(s.length).toBeGreaterThan(0);
    for (const leg of s) {
      expect(leg.breakevenAfterTp).toBe(true);
      expect(leg.breakevenMode).toBe('ladder');
    }
  });
  test('entry / no mode: no breakevenMode key at all', () => {
    for (const leg of stops([...tps, sl, entry]))
      expect('breakevenMode' in leg).toBe(false);
  });
  test('no stop rule: the backstop is the whole stop and carries ladder', () => {
    const s = stops([...tps, ladder]);
    expect(s).toHaveLength(1);
    expect(s[0]?.role).toBe('breakevenBackstop');
    expect(s[0]?.breakevenMode).toBe('ladder');
  });
  test('a stop covering part: the backstop copies the stop’s mode', () => {
    const half: PerpTpslRule = { ...sl, ratio: '50' } as PerpTpslRule;
    const specs = planRulesToSpecs([...tps, half, ladder], market, ctx);
    if (!specs.ok) throw new Error(specs.reason);
    const backstop = breakevenBackstopSpec(
      specs.specs.filter((x) => !(x.kind === 'sl' && x.role)),
    );
    expect(backstop?.breakevenMode).toBe('ladder');
  });
});

describe('ladderTarget', () => {
  const rungs = (filled: number[], prices = [110, 120, 130]) =>
    prices.map((price) => ({ price, filled: filled.includes(price) }));
  const long = { anchor: 100, favorableUp: true, tick: 0.1, breakeven: 100.1 };
  const short = {
    anchor: 100,
    favorableUp: false,
    tick: 0.1,
    breakeven: 99.9,
  };
  const buffer = LADDER_BUFFER_TICKS * 0.1;

  test('nothing filled: no target', () => {
    expect(ladderTarget({ ...long, rungs: rungs([]) })).toBeUndefined();
  });
  test('long: TP1 → breakeven, TP2 → TP1 − buffer, TP3 → TP2 − buffer', () => {
    expect(ladderTarget({ ...long, rungs: rungs([110]) })).toEqual({
      rung: 1,
      line: 100.1,
    });
    const t2 = ladderTarget({ ...long, rungs: rungs([110, 120]) });
    expect(t2?.rung).toBe(2);
    expect(t2?.line).toBeCloseTo(110 - buffer, 9);
    const t3 = ladderTarget({ ...long, rungs: rungs([110, 120, 130]) });
    expect(t3?.rung).toBe(3);
    expect(t3?.line).toBeCloseTo(120 - buffer, 9);
  });
  test('short: rungs below the entry, buffer upward', () => {
    const t = ladderTarget({
      ...short,
      rungs: rungs([90, 80], [90, 80, 70]),
    });
    expect(t?.rung).toBe(2);
    expect(t?.line).toBeCloseTo(90 + buffer, 9);
  });
  test('order of input doesn’t matter; farthest filled rung decides', () => {
    // A limit TP2 filled while TP1's limit order sat unfilled
    const t = ladderTarget({ ...long, rungs: rungs([120], [130, 120, 110]) });
    expect(t?.rung).toBe(2);
    expect(t?.line).toBeCloseTo(110 - buffer, 9);
  });
  test('never less favorable than breakeven', () => {
    // TP1 one tick above breakeven: TP1 − 2 ticks would sit below it
    const t = ladderTarget({
      ...long,
      rungs: [
        { price: 100.2, filled: true },
        { price: 101, filled: true },
      ],
    });
    expect(t).toEqual({ rung: 2, line: 100.1 });
  });
  test('duplicates collapse; prices on the losing side are not rungs', () => {
    const t = ladderTarget({
      ...long,
      rungs: [
        { price: 95, filled: true },
        { price: 110, filled: true },
        { price: 110, filled: false },
        { price: 120, filled: false },
      ],
    });
    expect(t).toEqual({ rung: 1, line: 100.1 });
  });
  test('no tick: no buffer', () => {
    const t = ladderTarget({ ...long, tick: undefined, rungs: rungs([120]) });
    expect(t).toEqual({ rung: 2, line: 110 });
  });
});

describe('ladderNextTarget (#2244 preview)', () => {
  const long = (filled: number[], held = 0) =>
    ladderNextTarget({
      rungs: [110, 120, 130].map((price) => ({
        price,
        filled: filled.includes(price),
      })),
      anchor: 100,
      favorableUp: true,
      tick: 0.01,
      breakeven: 100.1,
      held,
    });

  test('多：未成交 → TP1 后到保本；过 TP1 → TP2 后到 TP1 − 2 tick；过 TP2 → TP2 − 2 tick', () => {
    expect(long([])).toEqual({ rung: 1, tpPrice: 110, line: '100.1' });
    expect(long([110], 100.1)).toEqual({
      rung: 2,
      tpPrice: 120,
      line: '109.98',
    });
    expect(long([110, 120], 109.98)).toEqual({
      rung: 3,
      tpPrice: 130,
      line: '119.98',
    });
  });

  test('最后一档成交后没有下一档；乱序成交按最远那档', () => {
    expect(long([110, 120, 130])).toBeUndefined();
    // TP2 filled before TP1: the next is TP3
    expect(long([120], 109.98)?.tpPrice).toBe(130);
  });

  test('已持有更有利的线：预告不往回落', () => {
    expect(long([], 105)?.line).toBe('105');
  });

  test('空：档位在开仓价下方，落点向上让 2 tick', () => {
    const short = (filled: number[], held = 0) =>
      ladderNextTarget({
        rungs: [90, 80].map((price) => ({
          price,
          filled: filled.includes(price),
        })),
        anchor: 100,
        favorableUp: false,
        tick: 0.5,
        breakeven: 99.9,
        held,
      });
    expect(short([])).toEqual({ rung: 1, tpPrice: 90, line: '99.5' });
    expect(short([90], 99.5)).toEqual({ rung: 2, tpPrice: 80, line: '91' });
    expect(short([90, 80])).toBeUndefined();
  });

  test('没有固定止盈：没有预告', () => {
    expect(
      ladderNextTarget({
        rungs: [],
        anchor: 100,
        favorableUp: true,
        tick: 0.01,
        breakeven: 100.1,
        held: 0,
      }),
    ).toBeUndefined();
  });
});

describe('ladderRungsOf (moved from engine, #2244)', () => {
  test('移动止盈不算档；换组携带的档算已成交', () => {
    expect(
      ladderRungsOf({
        tpRows: [
          { id: 'a', spec: { kind: 'tp', trigger: { price: '110' } } },
          {
            id: 'b',
            spec: { kind: 'tp', trailing: {}, trigger: { price: '120' } },
          },
        ],
        closedByTp: new Map([['a', 0.3]]),
        carried: [['105'], undefined],
      }),
    ).toEqual([
      { price: 110, filled: true },
      { price: 105, filled: true },
    ]);
  });
});
