import { describe, expect, test } from 'bun:test';
import {
  ENGINE_CONDITIONAL_DIR,
  fileContaining,
  findDefinition,
  maskNonCode,
  type SourceFile,
  sourceFiles,
} from './helpers/source-scan';

/**
 * #1484: the trailing line, the breakeven price and the favorable direction
 * live once, in `packages/schemas/src/trailing-line.ts`. Before, the trailing
 * line was computed three times (engine monitor, web perp-trailing-line, web
 * option-activity-panel) and the favorable direction derived five ways
 * (monitor by trigger direction, the breakeven ratchet by market type +
 * position side, tpsl-domain amend twice, web) — engine trades on one copy,
 * the chart draws another, and a drift between them shows a line the
 * position won't actually close on.
 *
 * Scans every non-test source under the three readers' directories (not
 * named files, so a copy moved into a sibling file is still caught), with
 * comments blanked so a comment naming the old shape doesn't count.
 */
const HOME = 'packages/schemas/src/trailing-line.ts';
const READER_DIRS = [
  'apps/engine/src',
  'apps/web/src',
  'packages/tpsl-domain/src',
] as const;

const NAMES = [
  'trailingTriggerLevel',
  'trailingEffectiveFloor',
  'trailingHit',
  'breakevenTriggerPrice',
  'legFavorableUp',
  'optionAxisFavorableUp',
] as const;

const code = (f: SourceFile) => maskNonCode(f.src, { keepStrings: true });
const readers = (): SourceFile[] => READER_DIRS.flatMap((d) => sourceFiles(d));

/** Files under the reader dirs whose code matches any of `res` */
const offenders = (res: RegExp[]): string[] =>
  readers()
    .filter((f) => res.some((re) => re.test(code(f))))
    .map((f) => f.rel);

/**
 * Shapes of the old copies. Each is pinned against a verbatim old copy below
 * (`the shapes catch the old copies`), so a guard that stops biting goes red
 * there rather than silently green here.
 */
const SHAPES = {
  // `const favorableUp = trigger.direction === 'risesTo'`,
  // `const up = o.trigger?.direction === 'risesTo'`,
  // `const favorableUp = isPerp ? spec.positionSide !== 'short' : true`,
  // `const favorableUp = next.positionSide ? … : next.trigger?.direction …`
  favorableDerivation:
    /\b(?:favorableUp|favorUp|up)\s*=[^;]*?(?:direction\s*===\s*'risesTo'|positionSide\s*!==\s*'short')/,
  // `isPremiumAxisSource(src) || ctx.optionType === 'call'`
  optionAxis: /isPremiumAxisSource\([^;]*?\)\s*\|\|\s*[\w.?]*optionType\s*===/,
  // `favorableUp ? price <= level : price >= level` (also read off the
  // trigger direction in place)
  crossing:
    /(?:\b(?:favorableUp|favorUp|up)|direction\s*===\s*'risesTo')\s*\?\s*[\w.]+\s*<=\s*[\w.]+\s*:\s*[\w.]+\s*>=/,
  // `extreme * (up ? 1 - pct / 100 : …)`, `extreme + (up ? -1 : 1) * abs`,
  // `args.extreme - args.callbackAbs`
  pullback: /[Ee]xtreme\)?\s*[*+-]\s*(?:\(|[\w.]*callbackAbs\b)/,
  // `up ? Math.max(raw, floor) : Math.min(raw, floor)`,
  // `up ? Math.max(...floors) : Math.min(...floors)` — "take the side that
  // exits earlier", which is the floor / level combination itself
  earlierExit: /Math\.max\([^()]*\)\s*:\s*Math\.min\(/,
};

describe('source check: line calculations have a single definition (#1484)', () => {
  test.each(NAMES)('%s is defined only in schemas trailing-line.ts', (name) => {
    expect(findDefinition('packages/schemas/src', name).rel).toBe(HOME);
    const def = new RegExp(
      `(?:function\\s+${name}\\b|(?:const|let)\\s+${name}\\s*[:=])`,
    );
    expect(offenders([def])).toEqual([]);
  });

  test('no reader re-derives the favorable direction in place', () => {
    expect(
      offenders([
        SHAPES.favorableDerivation,
        SHAPES.optionAxis,
        SHAPES.crossing,
      ]),
    ).toEqual([]);
  });

  test('no reader re-computes the trailing pullback line or floor in place', () => {
    expect(offenders([SHAPES.pullback, SHAPES.earlierExit])).toEqual([]);
  });

  test('the shapes catch the old copies', () => {
    const old = {
      favorableDerivation: [
        "const favorableUp = trigger.direction === 'risesTo';",
        "const up = o.trigger?.direction === 'risesTo';",
        "const favorableUp = isPerp ? spec.positionSide !== 'short' : true;",
        "const favorableUp = next.positionSide\n      ? next.positionSide !== 'short'\n      : next.trigger?.direction === 'risesTo';",
      ],
      optionAxis: [
        "const favorableUp =\n      isPremiumAxisSource(rule.triggerPriceSource ?? 'premium') ||\n      ctx.optionType === 'call';",
      ],
      crossing: [
        'const crossed = favorableUp ? args.refPrice <= hs : args.refPrice >= hs;',
        "return spec.trigger.direction === 'risesTo' ? current <= hs : current >= hs;",
      ],
      pullback: [
        'extreme * (up ? 1 - Number(pct) / 100 : 1 + Number(pct) / 100)',
        ': extreme + (up ? -1 : 1) * Number(o.trailing.callbackAbs ?? 0);',
        '? args.extreme - args.callbackAbs',
      ],
      earlierExit: [
        'return args.favorableUp ? Math.max(retrace, floor) : Math.min(retrace, floor);',
        '? up\n        ? Math.max(...floors)\n        : Math.min(...floors)',
      ],
    } satisfies Record<keyof typeof SHAPES, string[]>;
    for (const [shape, samples] of Object.entries(old)) {
      for (const s of samples) {
        expect({
          shape,
          s,
          hit: SHAPES[shape as keyof typeof SHAPES].test(s),
        }).toEqual({ shape, s, hit: true });
      }
    }
  });

  test('engine trailing evaluation and the breakeven ratchet read legFavorableUp', () => {
    const evaluate = findDefinition(ENGINE_CONDITIONAL_DIR, 'evaluateTrailing');
    expect(evaluate.body).toContain('legFavorableUp(');
    // monitor.ts has a delegating applyBreakeven too; the ratchet's own
    // lives in the file holding the class
    const ratchet = maskNonCode(
      fileContaining(ENGINE_CONDITIONAL_DIR, 'export class BreakevenRatchet')
        .src,
    );
    expect(ratchet).toContain('legFavorableUp(spec)');
    expect(ratchet).toContain('breakevenTriggerPrice(');
  });
});
