import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  PERP_NEW_RULE_DEFAULTS,
  PERP_RULES_DEFAULT_TRIGGER_SOURCE,
  PERP_SINGLE_LEG_TRIGGER_SOURCE,
  planStoredPerpStrategy,
} from '@hoko/schemas';
import { newRule } from '../apps/web/src/lib/position-tpsl-rules';
import { planPerpLegs } from '../packages/schemas/src/planners/legs-testkit';

/**
 * #1480: the default perp TP/SL trigger sources live in one module
 * (`packages/schemas/src/tpsl-trigger-defaults.ts`), one constant per format
 * / leg kind. They used to be bare `'last'` / `'mark'` literals in seven-odd
 * places, and two dialogs disagreed on a new rule's source.
 *
 * The scan targets the shapes a default is written in — `?? 'x'`, an object
 * field `triggerPriceType: 'x'` / `triggerSource: 'x'` / `src: 'x'`, the
 * per-kind ternary and a `TRIGGER_SOURCE = 'x'` declaration. Type positions
 * (`src: 'last' | 'mark' | 'index'`) are not defaults and are skipped by the
 * `(?!\s*\|)` lookahead. Fallbacks on an already-chosen leg's own source
 * (`leg?.source ?? 'mark'`) aren't format defaults and aren't matched.
 */
const root = join(import.meta.dir, '..');
const CONSTANTS = 'packages/schemas/src/tpsl-trigger-defaults.ts';
const dirs = ['apps/web/src', 'apps/api/src', 'apps/engine/src', 'packages'];
const files: string[] = [];
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(p);
  }
};
for (const d of dirs) walk(join(root, d));
const rel = (f: string) => f.slice(root.length + 1);

const LIT = String.raw`'(?:last|mark|index)'(?!\s*\|)`;
const DEFAULT_SHAPES = [
  new RegExp(
    String.raw`\b(?:triggerPriceType|triggerSource|src)\s*\?\?\s*${LIT}`,
  ),
  new RegExp(String.raw`\b(?:triggerPriceType|triggerSource|src):\s*${LIT}`),
  /\bsrc:\s*kind\s*===/,
  /\bTRIGGER_SOURCE\s*=\s*'/,
  // `[...srcs][0] ?? 'last'` — the adhoc lowering's old shape
  new RegExp(String.raw`\]\s*\?\?\s*${LIT}`),
];

describe('source check: perp TP/SL trigger defaults have a single definition', () => {
  test('no default-source literal outside tpsl-trigger-defaults.ts', () => {
    const offenders = files.filter(
      (f) =>
        rel(f) !== CONSTANTS &&
        DEFAULT_SHAPES.some((re) => re.test(readFileSync(f, 'utf8'))),
    );
    expect(offenders.map(rel)).toEqual([]);
  });

  test('the scan would have caught the old copies', () => {
    for (const old of [
      "const triggerSource = input.triggerPriceType ?? 'last';",
      "const source = input.triggerSource ?? 'mark';",
      "triggerPriceType: editing.triggerPriceType ?? 'last',",
      "      triggerSource: 'mark',",
      "    src: kind === 'trailing' ? 'last' : 'mark',",
      "const src: RuleSource = rules[0]?.src ?? 'last';",
      "const triggerPriceType = [...srcs][0] ?? 'last';",
      "const TRIGGER_SOURCE = 'mark' as const;",
    ]) {
      expect(DEFAULT_SHAPES.some((re) => re.test(old))).toBe(true);
    }
    expect(
      DEFAULT_SHAPES.some((re) => re.test("  src: 'last' | 'mark' | 'index';")),
    ).toBe(false);
  });
});

describe('the constants are what the paths actually use (values unchanged by #1480)', () => {
  test('rule list without a type plans on last; single-leg planner defaults to mark', () => {
    expect(PERP_RULES_DEFAULT_TRIGGER_SOURCE).toBe('last');
    expect(PERP_SINGLE_LEG_TRIGGER_SOURCE).toBe('mark');
    const lowered = planStoredPerpStrategy(
      {
        rules: [
          {
            kind: 'fixed',
            side: 'sl',
            basis: 'change',
            value: '5',
            ratio: '100',
            exec: 'market',
          },
        ],
      },
      { market: 'perp', side: 'buy', anchorPrice: '100' },
    );
    expect(lowered.ok && lowered.triggerSource).toBe(
      PERP_RULES_DEFAULT_TRIGGER_SOURCE,
    );
    const planned = planPerpLegs({
      side: 'buy',
      anchorPrice: '100',
      tickSize: 0.1,
      rules: {
        stopLoss: {
          triggerType: 'market_trigger',
          execution: 'market',
          value: '5',
        },
        breakevenAfterTp: false,
      },
    });
    expect(
      planned.specs
        .map((s) => ('trigger' in s ? s.trigger?.source : undefined))
        .every((src) => src === PERP_SINGLE_LEG_TRIGGER_SOURCE),
    ).toBe(true);
    expect(planned.specs.length).toBeGreaterThan(0);
  });

  test('new rule card (#1628): fixed TP last + limit, fixed SL mark + market, trailing last + market', () => {
    expect(PERP_NEW_RULE_DEFAULTS).toEqual({
      tp: {
        fixed: { src: 'last', exec: 'limit' },
        trailing: { src: 'last', exec: 'market' },
      },
      sl: {
        fixed: { src: 'mark', exec: 'market' },
        trailing: { src: 'last', exec: 'market' },
      },
    });
    const pick = (r: ReturnType<typeof newRule>) => [r.src, r.exec, r.limit];
    // An empty limit cell = at the trigger price (no max slippage)
    expect(pick(newRule('tp', 'fixed'))).toEqual(['last', 'limit', '']);
    expect(pick(newRule('sl', 'fixed'))).toEqual(['mark', 'market', '']);
    expect(pick(newRule('tp', 'trailing'))).toEqual(['last', 'market', '']);
    expect(pick(newRule('sl', 'trailing'))).toEqual(['last', 'market', '']);
    // A caller seeding from an existing leg still wins
    expect(
      pick(newRule('tp', 'fixed', { src: 'mark', exec: 'market' })),
    ).toEqual(['mark', 'market', '']);
  });
});
