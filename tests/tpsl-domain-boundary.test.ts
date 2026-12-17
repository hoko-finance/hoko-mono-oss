/**
 * Package boundary assertions for `@hoko/tpsl-domain` (static source analysis,
 * without executing it).
 *
 * Why this must be mechanized: the package's **only reason to exist** is
 * "api's routes and engine's propagation worker share one copy of the
 * CAS-guarded correctness logic", and `apps/engine` can't import `apps/api`
 * (sharing only goes as far as packages — that's why lock.ts was copied
 * twice). As soon as a `../../apps/api/src/lib/...` appears in the package,
 * the engine build breaks immediately; worse, someone copies the logic back
 * into an app "to make it run", the two implementations drift apart, and
 * each one's unit tests still pass.
 *
 * The second constraint is likewise about correctness, not tidiness: the
 * package **must not hold db / redis singletons**. Each app calls
 * `createDb(env.DATABASE_URL)` itself (api's and engine's `lib/db.ts`); if
 * the package created its own connection, the engine worker's item
 * transactions would run on a different connection — making `lock:close` and
 * the revision CAS pointless. So functions here always take `db` (or a
 * transaction handle `tx`) as a parameter, with locks injected via an
 * interface.
 *
 * Lives in the repo-root tests/ rather than the package: what's asserted is
 * "the relationship between the package and apps", and the package testing
 * itself shouldn't import apps to prove it doesn't import apps. Same reasoning
 * as lock-cross-impl.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const PKG_DIR = join(import.meta.dir, '../packages/tpsl-domain');
const SRC_DIR = join(PKG_DIR, 'src');

/**
 * Allowed bare module specifiers. Deliberately an **allowlist** rather than a
 * denylist: a denylist only blocks the names we can think of today, and
 * misses a newly added app or a package with global state.
 */
const ALLOWED_BARE_IMPORTS = new Set([
  // Schema and types only; the connection is injected by the caller (see the
  // next assertion)
  '@hoko/db',
  '@hoko/schemas',
  'drizzle-orm',
  'zod',
  'bun:test',
]);

/**
 * Assertions run after stripping comments. Nearly every check in this file is
 * **quoted once in a comment** (the package header says "each app calls
 * `createDb(env.DATABASE_URL)` itself"), so without stripping, the sentence
 * explaining a check would count as code violating it — and deleting comments
 * to turn tests green is clearly backwards.
 * A character-by-character scan rather than a regex: `//` inside string
 * literals (URLs) must not be taken as line comments.
 */
function stripComments(source: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  while (i < source.length) {
    const c = source[i] as string;
    const next = source[i + 1];
    if (quote) {
      if (c === '\\') {
        out += `${c}${next ?? ''}`;
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      out += c;
      i += 1;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      out += c;
      i += 1;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (c === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      i = end === -1 ? source.length : end;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * Specifiers of `import ... from 'x'` / `export ... from 'x'` / `import('x')`
 */
function importSpecifiers(source: string): string[] {
  const out: string[] = [];
  const re = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;
  let m = re.exec(source);
  while (m) {
    if (m[1]) out.push(m[1]);
    m = re.exec(source);
  }
  return out;
}

function srcFiles(): string[] {
  return readdirSync(SRC_DIR, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .map((f) => join(SRC_DIR, f));
}

const files = srcFiles();

describe('tpsl-domain package boundary: imports no apps/*', () => {
  test('source directory is non-empty (prevents all cases passing vacuously on a wrong glob)', () => {
    expect(files.length).toBeGreaterThan(3);
  });

  test.each(files.map((f) => [f.slice(PKG_DIR.length + 1), f]))(
    '%s 的每一条 import 都在白名单或包内相对路径',
    (_rel, file) => {
      const src = stripComments(readFileSync(file, 'utf8'));
      for (const spec of importSpecifiers(src)) {
        if (spec.startsWith('node:')) continue;
        if (spec.startsWith('.')) {
          // Relative paths must not escape the package (`../../apps/...` /
          // `../../apps/api/...`)
          expect(spec).not.toContain('..');
          continue;
        }
        expect(ALLOWED_BARE_IMPORTS).toContain(spec);
      }
    },
  );

  test('package.json dependencies contain no app', () => {
    const pkg = JSON.parse(
      readFileSync(join(PKG_DIR, 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> };
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      expect(dep).not.toMatch(/^@hoko\/(api|engine|web|jobs|website)$/);
    }
  });
});

describe('tpsl-domain package boundary: holds no db / redis singletons', () => {
  /**
   * `createDb` really creates a connection pool. Once the package calls it,
   * the engine worker's item transactions run on a different connection from
   * the caller's, and `lock:close` and the revision CAS become meaningless.
   */
  test.each(files.map((f) => [f.slice(PKG_DIR.length + 1), f]))(
    '%s 不自建连接（createDb / postgres() / drizzle()）',
    (_rel, file) => {
      const src = stripComments(readFileSync(file, 'utf8'));
      expect(src).not.toMatch(/\bcreateDb\s*\(/);
      expect(src).not.toMatch(/\bdrizzle\s*\(/);
      expect(src).not.toMatch(/\bpostgres\s*\(/);
    },
  );

  test('does not know Redis (locks are always injected via an interface)', () => {
    for (const file of files) {
      const src = stripComments(readFileSync(file, 'utf8'));
      expect(src).not.toMatch(/\bfrom\s+['"]ioredis['"]/);
      expect(src).not.toMatch(/\bnew\s+Redis\b/);
    }
  });

  /**
   * The positive counterpart: exported transactional functions really **take**
   * a db/tx parameter. The checks above only prove "doesn't create its own",
   * not "the interface is injected" — only together do they form the complete
   * check.
   */
  test('exported signatures of transactional modules take db/tx as a parameter', () => {
    for (const name of ['amend.ts', 'child-orders.ts', 'propagation.ts']) {
      const src = stripComments(readFileSync(join(SRC_DIR, name), 'utf8'));
      expect(src).toMatch(/\b(db|tx)\s*:/);
    }
  });
});
