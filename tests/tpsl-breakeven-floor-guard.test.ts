import { describe, expect, test } from 'bun:test';
import {
  ENGINE_CONDITIONAL_DIR,
  fileContaining,
  maskNonCode,
  type SourceFile,
  sourceFiles,
} from './helpers/source-scan';

/**
 * #1487: one writer per field of a TP/SL leg's lines.
 *
 * Before, `state.effectiveTriggerPrice` meant "post-breakeven or
 * user-amended price" on a fixed leg and "breakeven floor" on a trailing leg,
 * and api amend, template propagation and the engine ratchet all wrote it —
 * so the ratchet's output couldn't be engine-owned, and breakeven / trailing
 * incidents kept coming back through whichever writer forgot the other
 * meaning. Now:
 * - `state.breakevenFloor` is written by the breakeven ratchet only
 *   (engine `breakeven.ts`); engine may also clear it (fill re-anchoring);
 * - user amends / propagation write `spec.trigger.price` only, and no code
 *   writes `state.effectiveTriggerPrice` any more.
 *
 * #1510: the pre-#1487 dual-read fallbacks are gone too (production had no
 * live leg left in the old shape, 2026-11-19), and the field left the state
 * schema. No code may read, clear or drop the legacy state field: a read
 * would revive a second source for a line that now has exactly one, and a
 * clear/drop only made sense while rows were being migrated.
 *
 * Every scan runs over directories (never named files), with comments
 * blanked so prose that names a field doesn't count. Each rule is pinned
 * against a verbatim copy of the shape it forbids (`the shapes bite`).
 */

const code = (f: SourceFile) => maskNonCode(f.src, { keepStrings: true });

const ALL_SOURCE_DIRS = [
  'apps/api/src',
  'apps/engine/src',
  'apps/web/src',
  'packages',
] as const;
const allSources = (): SourceFile[] =>
  ALL_SOURCE_DIRS.flatMap((d) => sourceFiles(d));

/** Processes outside engine that touch leg rows */
const NON_ENGINE_WRITER_DIRS = ['apps/api/src', 'packages/tpsl-domain/src'];
const nonEngineWriters = (): SourceFile[] =>
  NON_ENGINE_WRITER_DIRS.flatMap((d) => sourceFiles(d));

/**
 * The one-off float-noise backfill (#399) rewrites the **same value** with
 * fewer digits in whitelisted price keys of every jsonb column; it names both
 * fields as keys to normalise, never sets a line. Exempt by file, with this
 * reason.
 */
const FLOAT_NOISE_BACKFILL = 'apps/api/src/lib/float-noise-backfill.ts';

const SHAPES = {
  // Setting a floor: `state.breakevenFloor = decStr(next)`,
  // `s['breakevenFloor'] = x` (clearing it, `= undefined`, is `floorClear`)
  floorAssign:
    /(?:\.breakevenFloor|\[\s*['"]breakevenFloor['"]\s*\])\s*=(?!=|\s*undefined\b)/,
  // Clearing a floor: `state.breakevenFloor = undefined`
  floorClear:
    /(?:\.breakevenFloor|\[\s*['"]breakevenFloor['"]\s*\])\s*=\s*undefined\b/,
  // `{ ...state, breakevenFloor: x }` (a destructuring rename to `_x` is a
  // drop, not a write)
  floorKey: /\bbreakevenFloor\s*:(?!\s*_)/,
  // a jsonb path / key string: `jsonb_set(state, '{breakevenFloor}', …)`
  floorString: /['"{]breakevenFloor['"}]/,
  // `state.effectiveTriggerPrice = patch.triggerPrice`, and since #1510 the
  // clear `= undefined` too (no row is left to migrate out of the old shape)
  legacyAssign:
    /(?:\.effectiveTriggerPrice|\[\s*['"]effectiveTriggerPrice['"]\s*\])\s*=(?!=)/,
  // `{ ...rest, effectiveTriggerPrice: nextTrigger }`, and since #1510 a
  // destructuring drop (`effectiveTriggerPrice: _legacyLine`) as well
  legacyKey: /\beffectiveTriggerPrice\s*:/,
  // A read of the stored field off a state object (#1510):
  // `state.effectiveTriggerPrice`, `target.state?.effectiveTriggerPrice`,
  // `nextState.effectiveTriggerPrice`, `s.effectiveTriggerPrice`. View
  // objects (`v?.effectiveTriggerPrice`, `leg.effectiveTriggerPrice`) carry
  // the computed view field of the same name and don't match. Also the cast
  // form `(state as { effectiveTriggerPrice?: string })?.effectiveTriggerPrice`
  // (the field left the type, so a revived read needs a cast) and bracket
  // access `state['effectiveTriggerPrice']`
  legacyRead:
    /(?:state|State|\bs)\??\.(?:effectiveTriggerPrice\b|\[\s*['"]effectiveTriggerPrice['"]\s*\])|(?:state|State|\bs)\[\s*['"]effectiveTriggerPrice['"]\s*\]|\(\s*[\w.?]*(?:state|State)\b[^()]*\)\s*\??\.effectiveTriggerPrice\b/,
  legacyString: /['"{]effectiveTriggerPrice['"}]/,
} as const;

const offenders = (files: SourceFile[], re: RegExp): string[] =>
  files.filter((f) => re.test(code(f))).map((f) => f.rel);

describe('breakevenFloor has one writer: the engine ratchet (#1487)', () => {
  test('assignments only in engine breakeven.ts', () => {
    expect(offenders(allSources(), SHAPES.floorAssign)).toEqual([
      `${ENGINE_CONDITIONAL_DIR}/breakeven.ts`,
    ]);
  });

  test('only engine clears it (fill re-anchoring resets the ratchet)', () => {
    const clears = offenders(allSources(), SHAPES.floorClear);
    expect(clears.length).toBeGreaterThan(0);
    expect(
      clears.every((f) => f.startsWith(`${ENGINE_CONDITIONAL_DIR}/`)),
    ).toBe(true);
  });

  test('api and tpsl-domain never build a floor into a state literal or a jsonb path', () => {
    const files = nonEngineWriters().filter(
      (f) => f.rel !== FLOAT_NOISE_BACKFILL,
    );
    expect(offenders(files, SHAPES.floorKey)).toEqual([]);
    expect(offenders(files, SHAPES.floorString)).toEqual([]);
  });

  test('the breakeven fields are engine-owned (overlaid on a CAS retry)', () => {
    const f = fileContaining(
      ENGINE_CONDITIONAL_DIR,
      'export const ENGINE_OWNED_STATE_FIELDS',
    );
    const at = f.src.indexOf('export const ENGINE_OWNED_STATE_FIELDS');
    const list = f.src.slice(at, f.src.indexOf('] as const', at));
    for (const field of [
      'breakevenFloor',
      'breakevenApplied',
      'breakevenProvisional',
    ]) {
      expect(list).toContain(`'${field}'`);
    }
  });
});

describe('effectiveTriggerPrice is gone from stored state (#1487, #1510)', () => {
  test('no assignment anywhere, a clear (`= undefined`) included', () => {
    expect(offenders(allSources(), SHAPES.legacyAssign)).toEqual([]);
  });

  test('engine and tpsl-domain never put it into a state literal or a jsonb path', () => {
    const files = [
      ...sourceFiles('apps/engine/src'),
      ...sourceFiles('packages/tpsl-domain/src'),
    ];
    expect(offenders(files, SHAPES.legacyKey)).toEqual([]);
    expect(offenders(files, SHAPES.legacyString)).toEqual([]);
  });

  /**
   * In api the field name is also the **view** field the panel reads
   * (conditionalOrderView / PlatformTpslItem keep their pre-#1487 shape), so
   * the only object-literal form allowed is that view output,
   * `{ effectiveTriggerPrice: effective }` — computed by the shared readers.
   */
  test('api: only the view output carries the name as a key', () => {
    const files = sourceFiles('apps/api/src').filter(
      (f) => f.rel !== FLOAT_NOISE_BACKFILL,
    );
    const bad = files.filter((f) =>
      code(f)
        .replace(/\{\s*effectiveTriggerPrice:\s*effective\s*\}/g, '')
        .match(SHAPES.legacyKey),
    );
    expect(bad.map((f) => f.rel)).toEqual([]);
    expect(offenders(files, SHAPES.legacyString)).toEqual([]);
  });

  /**
   * The api view output and the float-noise backfill never match
   * `legacyRead` (a key, a string), so no exemption is needed here; web is
   * scanned too, where the name is only ever the view field.
   */
  test('no code reads the legacy state field at all (#1510)', () => {
    expect(offenders(allSources(), SHAPES.legacyRead)).toEqual([]);
  });

  test('no legacy-shape fallback marker is left in source (#1510)', () => {
    const marked = allSources()
      .filter((f) => f.src.includes('legacy-shape (#1487)'))
      .map((f) => f.rel);
    expect(marked).toEqual([]);
  });
});

describe('the shapes bite (verbatim pre-#1487 writers)', () => {
  test('amend.ts: the user price overwrote the ratcheted line', () => {
    expect(
      SHAPES.legacyAssign.test(
        'state.effectiveTriggerPrice = patch.triggerPrice;',
      ),
    ).toBe(true);
  });

  test('propagation.ts: the override followed the new price', () => {
    expect(
      SHAPES.legacyKey.test(
        ': { ...rest, effectiveTriggerPrice: nextTrigger };',
      ),
    ).toBe(true);
    // #1510: the legacy-shape branch's destructuring drop is caught too
    expect(SHAPES.legacyKey.test('effectiveTriggerPrice: _legacyLine,')).toBe(
      true,
    );
  });

  test('breakeven.ts: the ratchet wrote the shared field; a floor write elsewhere is caught', () => {
    expect(
      SHAPES.legacyAssign.test('state.effectiveTriggerPrice = decStr(next);'),
    ).toBe(true);
    expect(
      SHAPES.floorAssign.test('state.breakevenFloor = decStr(next);'),
    ).toBe(true);
    expect(SHAPES.floorKey.test('{ ...state, breakevenFloor: line }')).toBe(
      true,
    );
    expect(
      SHAPES.floorString.test("jsonb_set(state, '{breakevenFloor}', x)"),
    ).toBe(true);
  });

  test('comparisons are not writes; a clear is told apart from a set', () => {
    expect(SHAPES.floorAssign.test('state.breakevenFloor === x')).toBe(false);
    expect(SHAPES.floorAssign.test('state.breakevenFloor = undefined;')).toBe(
      false,
    );
    expect(SHAPES.floorClear.test('state.breakevenFloor = undefined;')).toBe(
      true,
    );
    // #1510: the legacy clear is no longer allowed (breakeven.ts, verbatim)
    expect(
      SHAPES.legacyAssign.test('state.effectiveTriggerPrice = undefined;'),
    ).toBe(true);
    expect(
      SHAPES.legacyAssign.test('next.effectiveTriggerPrice = undefined;'),
    ).toBe(true);
    // `undefinedLine` is a value, not the undefined literal
    expect(
      SHAPES.legacyAssign.test('s.effectiveTriggerPrice = undefinedLine'),
    ).toBe(true);
    expect(SHAPES.legacyAssign.test('s.effectiveTriggerPrice == x')).toBe(
      false,
    );
  });
});

describe('the read rule bites (verbatim pre-#1510 fallbacks)', () => {
  test('breakeven.ts / trailing-line.ts / amend.ts / propagation.ts reads are caught', () => {
    for (const line of [
      'const legacy = state.effectiveTriggerPrice;',
      'if (spec.trailing && state?.effectiveTriggerPrice !== undefined) {',
      '    return state.effectiveTriggerPrice;',
      'if (state.effectiveTriggerPrice !== undefined) {',
      '              target.state?.effectiveTriggerPrice',
      // the forms a revival would need now that the type lacks the field
      '(state as { effectiveTriggerPrice?: string })?.effectiveTriggerPrice',
      '(state as { effectiveTriggerPrice?: string } | null)\n  ?.effectiveTriggerPrice',
      "state['effectiveTriggerPrice']",
      "row.state?.['effectiveTriggerPrice']",
    ]) {
      expect({ line, caught: SHAPES.legacyRead.test(line) }).toEqual({
        line,
        caught: true,
      });
    }
  });

  test('the computed view field of the same name is not a state read', () => {
    for (const line of [
      '...(effective ? { effectiveTriggerPrice: effective } : {}),',
      'effective: v?.effectiveTriggerPrice,',
      'const px = leg.effectiveTriggerPrice ?? leg.triggerPrice;',
      'items.effectiveTriggerPrice',
      '(leg as PlatformTpslItem).effectiveTriggerPrice',
    ]) {
      expect({ line, caught: SHAPES.legacyRead.test(line) }).toEqual({
        line,
        caught: false,
      });
    }
  });
});
