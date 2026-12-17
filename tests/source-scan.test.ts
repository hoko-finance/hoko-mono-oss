/**
 * Self-checks for tests/helpers/source-scan.ts (#1475). The guards built on
 * it are only as good as its "can't find it → throw" behavior: if a missing
 * definition or anchor quietly returned '' the negative assertions downstream
 * would all turn vacuously green.
 */
import { describe, expect, test } from 'bun:test';
import {
  dirSource,
  ENGINE_CONDITIONAL_DIR,
  findDefinition,
  maskNonCode,
  sliceFrom,
  sourceFiles,
} from './helpers/source-scan';

describe('source-scan helper', () => {
  test('a missing definition throws instead of returning empty text', () => {
    expect(() =>
      findDefinition(ENGINE_CONDITIONAL_DIR, 'noSuchMethodAnywhere1475'),
    ).toThrow(/exactly one definition/);
  });

  test('a missing slice anchor throws', () => {
    expect(() => sliceFrom('abc', 'x')).toThrow(/anchor not found/);
    expect(() => sliceFrom('abc', 'a', 'x')).toThrow(/end anchor not found/);
    expect(sliceFrom('a1b2c', 'b', 'c')).toBe('b2');
  });

  test('directory scans exclude tests by file name', () => {
    const files = sourceFiles(ENGINE_CONDITIONAL_DIR).map((f) => f.rel);
    expect(files.length).toBeGreaterThan(1);
    expect(files.some((f) => f.endsWith('.test.ts'))).toBe(false);
  });

  test('masking keeps offsets and hides braces inside strings, templates, regexes and comments', () => {
    const src =
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the sample is TS source containing a template literal
      "const a = '{'; // }\nconst b = `x${ {k: 1}.k }{`;\nconst r = /[}]/g;\n/* { */ function f() { return 1; }\n";
    const m = maskNonCode(src);
    expect(m.length).toBe(src.length);
    expect(countBraces(m)).toBe(0);
    // keepStrings blanks comments only
    const c = maskNonCode("x('// a'); // b\n", { keepStrings: true });
    expect(c).toContain("'// a'");
    expect(c).not.toContain('// b');
  });

  test('definition bodies are sliced by balanced braces (return-type object literals skipped)', () => {
    const def = findDefinition(ENGINE_CONDITIONAL_DIR, 'recoverAttempt');
    expect(def.body.startsWith('private async recoverAttempt(')).toBe(true);
    expect(def.body.trimEnd().endsWith('}')).toBe(true);
    expect(countBraces(maskNonCode(def.body))).toBe(0);
    // Stripped-comment directory text still contains code
    expect(
      dirSource(ENGINE_CONDITIONAL_DIR, { stripComments: true }),
    ).toContain('recoverAttempt(');
  });
});

function countBraces(text: string): number {
  let d = 0;
  for (const ch of text) {
    if (ch === '{') d++;
    else if (ch === '}') d--;
  }
  return d;
}
