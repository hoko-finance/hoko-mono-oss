/**
 * Step string → decimal places (`decimalsOf` in
 * `apps/web/src/lib/price-format.ts`), and "this is the only implementation
 * in the repo".
 *
 * Why it's worth mechanizing: this number doesn't only drive display; it's
 * the precision basis for **snapping to the grid before placing orders** (the
 * trailing `toFixed(dp)` in `snapToStep(v, step, dp)`). One place short means
 * one fewer significant digit on the order price, and `dp=0` rounds the order
 * price to an integer — sent out, it's either rejected by the exchange or
 * filled at a price the user never saw on screen.
 *
 * There used to be two implementations: `lib/price-format.ts` had the
 * scientific notation fix, while the copy inside
 * `components/option-order-form.tsx` didn't (issue #179). The option side
 * happened to feed only decimal strings, so it never surfaced — "happened not
 * to hit it" is exactly this kind of bug's best disguise. The copy first
 * became a forwarder (#181), then that file was split up, and both option
 * dialogs now reference this module directly; the check at the end of the
 * file ensures no second copy grows anywhere in the repo.
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-perp-bbo).
 */
import { describe, expect, test } from 'bun:test';
import { decimalsOf } from '../apps/web/src/lib/price-format';

describe('decimalsOf', () => {
  test('decimal strings counted by the decimal point (the part where both implementations always agreed)', () => {
    expect(decimalsOf('0.0001')).toBe(4);
    expect(decimalsOf('0.0005')).toBe(4);
    expect(decimalsOf('0.1')).toBe(1);
    expect(decimalsOf('1')).toBe(0);
    expect(decimalsOf('5')).toBe(0);
    // Trailing zeros are significant: if the exchange reports '0.00010', snap
    // to 5 places; don't simplify it
    expect(decimalsOf('0.00010')).toBe(5);
  });

  /**
   * Scientific notation only comes out of `String(someNumber)` (JS switches to
   * it for |x| < 1e-6), and the fallback branches of both option dialogs say
   * exactly `String(baseStep)`. Today `fallbackPriceStep` only returns 0.1 /
   * 0.0001, so it can't be hit — this locks "if the fallback ever gets
   * smaller, it won't silently blow up".
   */
  test('scientific notation must not count as 0 places', () => {
    expect(String(1e-7)).toBe('1e-7'); // the premise itself is locked too
    expect(decimalsOf('1e-7')).toBe(7);
    expect(decimalsOf(1e-7)).toBe(7);
    // A mantissa with decimals: 2.5e-7 = 0.00000025, 8 places, not 7
    expect(decimalsOf('2.5e-7')).toBe(8);
    expect(decimalsOf('1E-7')).toBe(7); // uppercase E
  });

  test('absent and blank: gives 0 rather than NaN/throwing', () => {
    expect(decimalsOf(undefined)).toBe(0);
    expect(decimalsOf('')).toBe(0);
    expect(decimalsOf(' 0.001 ')).toBe(3);
  });
});

/**
 * Only this one definition is allowed in the whole repo.
 *
 * Originally only `option-order-form.tsx` could be scanned, and only for
 * "does it forward" — that file is .tsx, and importing it would pull in the
 * `@/hooks/use-market-ws` alias, which bun test can't resolve. Once the pure
 * functions moved into lib/*.ts, `decimalsOf` and the three grid functions
 * could be imported directly (see web-grid), so this now scans the whole
 * repo: any new copy anywhere — whichever file it's in, and whether or not it
 * turned the forwarder into dead code — turns this red.
 */
describe('a single definition across the repo', () => {
  /** Each function's rightful home, allowed by the scan */
  const HOME: Record<string, string> = {
    decimalsOf: 'lib/price-format.ts',
    snapToStep: 'lib/grid.ts',
    snapToStepAtLeastOne: 'lib/grid.ts',
    floorToStep: 'lib/grid.ts',
  };

  test.each(Object.keys(HOME))(
    '%s is defined only in the canonical place',
    async (fn) => {
      const root = new URL('../apps/web/src/', import.meta.url);
      const glob = new Bun.Glob('**/*.{ts,tsx}');
      const hits: string[] = [];
      for await (const rel of glob.scan({ cwd: Bun.fileURLToPath(root) })) {
        const src = await Bun.file(new URL(rel, root)).text();
        // Strip comments: these function names appear a lot in prose, and
        // without stripping, comments would be taken for code
        const code = src
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '');
        // Recognize both forms: `function x(){}` and `const x = () => {}`.
        // Recognizing only the former, the same code written the other way goes
        // completely unseen — and the previous copy of these four functions
        // lived in a .tsx
        const decl = new RegExp(
          `function\\s+${fn}\\b|(?:const|let|var)\\s+${fn}\\s*[=:]`,
        );
        if (decl.test(code)) hits.push(rel);
      }
      expect(hits.sort()).toEqual([HOME[fn] as string]);
    },
  );
});
