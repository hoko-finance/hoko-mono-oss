import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * With `className={'a b' + (cond ? 'c' : 'd')}`, the seam between the two
 * literals must have a space; otherwise the last class and the first
 * conditional class glue into one invalid token like `bc` — **both** stop
 * working, while the page renders as usual and the console says nothing.
 *
 * Why this check is needed: `nursery/useSortedClasses` (#228 / #343) treated
 * the trailing space of a string as a sorting issue and deleted it;
 * `--write --unsafe` changed 703 sites in one go and created 13 glued seams
 * along the way (the vertical padding of `px-3 py-2.5` vanished wholesale
 * like this; see the binding page's inputs at the time). Adding the space
 * back isn't the answer: lint reports an error immediately, and the next
 * `--unsafe` deletes it again. The fix is a different form — `cn()` with
 * comma-separated args, each literal standalone, so there is no seam.
 *
 * The three verification steps biome.jsonc set for mass reordering are
 * **blind** to this bug: step 3, "built CSS byte-identical", can't catch it
 * because Tailwind scans the source text (`py-2.5` is still there); what
 * breaks is the class-name string on the runtime DOM. So the check can only
 * live on the source side.
 */

// The two frontend apps + UI primitives. The open-source edition has no
// marketing-site app (stripped on export, #903); a missing directory is
// handled by sourceFiles (treated as empty)
const ROOTS = [
  ...['web', 'website'].map((app) => `apps/${app}/src`),
  'packages/ui/src',
];

type Glue = { file: string; line: number; seam: string };

/**
 * The check looks at "the seam characters of two adjacent string literals",
 * not text shape: if neither the left string's last char nor the right
 * string's first char is whitespace, and a `+` sits between them, it's glued.
 */
function findGlue(source: string, file = '<inline>'): Glue[] {
  // The empty-string branch (`cond ? '' : 'x'`) adds no class but separates
  // the literals on either side so the pairing misses. Replace with
  // same-length whitespace: line numbers unchanged, and it no longer takes
  // part in pairing as a literal.
  const src = source.replace(/''/g, '  ');
  // Only expression characters allowed in between, excluding , ; { } — so
  // two unrelated strings across statements aren't paired
  const re = /'([^'\n]*)'([\w\s.!()?:+&|[\]=<>'-]*?)'([^'\n]*)'/g;
  const out: Glue[] = [];
  let m = re.exec(src);
  while (m) {
    const left = m[1] ?? '';
    const between = m[2] ?? '';
    const right = m[3] ?? '';
    const tail = left.at(-1);
    const head = right[0];
    if (
      between.includes('+') &&
      tail &&
      head &&
      !/\s/.test(tail) &&
      !/\s/.test(head)
    ) {
      out.push({
        file,
        line: src.slice(0, m.index).split('\n').length,
        seam: `${left.slice(-24)}⟪${tail}${head}⟫${right.slice(0, 24)}`,
      });
    }
    m = re.exec(src);
  }
  return out;
}

function sourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      // Test cases write counterexamples themselves; scanning them would let
      // the check whitewash itself (the lesson from #304)
      else if (/\.tsx?$/.test(p) && !/\.test\.tsx?$/.test(p)) out.push(p);
    }
  };
  try {
    walk(root);
  } catch {
    // Missing directory (single-package checkout) counts as empty; don't let
    // the check itself depend on the environment
  }
  return out;
}

describe('class name string concatenation must not glue tokens together', () => {
  // First prove the probe is alive: this goes red if the check breaks, while
  // the repo-wide one would be "green no matter what"
  it('the probe catches concatenations with no space on either side of the seam', () => {
    const bad = [
      "'flex px-3 py-2'",
      "(on ? 'border-up' : 'border-input')",
    ].join(' + ');
    expect(findGlue(bad).map((g) => g.seam)).toEqual([
      'flex px-3 py-2⟪2b⟫border-up',
    ]);
  });

  it('the probe does not count concatenations that already have a space as glued', () => {
    const ok = [
      "'flex px-3 py-2 '",
      "(on ? 'border-up' : 'border-input')",
    ].join(' + ');
    expect(findGlue(ok)).toEqual([]);
  });

  it('zero glued concatenations across the repo source', () => {
    const hits = ROOTS.flatMap((r) =>
      sourceFiles(r).flatMap((f) => findGlue(readFileSync(f, 'utf8'), f)),
    );
    expect(hits.map((h) => `${h.file}:${h.line}  ${h.seam}`)).toEqual([]);
  });
});
