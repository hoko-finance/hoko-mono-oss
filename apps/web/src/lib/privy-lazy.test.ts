import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Source-text checks for moving Privy out of the first-screen bundle (#1117):
 * `@privy-io/react-auth` may only appear in privy-bridge.tsx, which in turn may
 * only be loaded via a **dynamic** import from providers.tsx. Any static import
 * (even of a single function) drags the ~600 kB gzip wallet stack back into
 * the entry chunk with no visible functional symptom — only the home page LCP
 * quietly regresses — hence mechanized here. The build-output check (index.html
 * doesn't modulepreload the Privy chunk) is in the PR.
 */
const SRC = path.resolve(import.meta.dirname, '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

describe('Privy enters only via the lazily loaded bridge', () => {
  const files = sourceFiles(SRC);

  test('only privy-bridge.tsx has a runtime import of @privy-io/react-auth', () => {
    const importers = files.filter((f) =>
      // `import type` is erased at compile time and never reaches the bundle
      /^import(?!\s+type\b)[^;]*?from\s+'@privy-io\/react-auth'/m.test(
        readFileSync(f, 'utf8'),
      ),
    );
    expect(importers.map((f) => path.relative(SRC, f))).toEqual([
      'privy-bridge.tsx',
    ]);
  });

  test('privy-bridge is never statically imported; only providers.tsx imports it dynamically', () => {
    const staticRefs = files.filter((f) =>
      /^import[^;]*?from\s+'(?:\.\/|@\/|\.\.\/)+privy-bridge'/m.test(
        readFileSync(f, 'utf8'),
      ),
    );
    expect(staticRefs).toEqual([]);
    const dynamicRefs = files.filter((f) =>
      /import\(\s*'(?:\.\/|@\/)privy-bridge'\s*\)/.test(
        readFileSync(f, 'utf8'),
      ),
    );
    expect(dynamicRefs.map((f) => path.relative(SRC, f))).toEqual([
      'providers.tsx',
    ]);
  });
});
