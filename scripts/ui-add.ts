#!/usr/bin/env bun
// Adds shadcn primitives to @hoko/ui (#229): runs the shadcn CLI, then
// rewrites the generated imports back to this package's conventions.
//
//   bun run ui:add separator            # args passed through to `shadcn add`
//   bun run ui:add dialog sheet --overwrite
//
// Why not plain `bunx shadcn add`: the output location is already right
// (packages/ui/components.json's aliases + package.json's exports; running it
// under apps/web also lands in packages/ui), but since 2026-09 the upstream
// registry's new component source says `import { cn } from "cn"` — a
// clsx + tailwind-merge replacement shadcn just shipped, which bypasses the
// components.json utils alias, and the CLI also adds `cn` to the
// dependencies. Left alone, the package would have two class-merging
// implementations: old components using lib/utils' twMerge, new ones using
// the `cn` package, with no guarantee they resolve conflicting classes the
// same way, drifting apart on theme changes.
// So this script rewrites it back to `../lib/utils` and removes the `cn`
// dependency once nothing uses it; biome.jsonc also bans importing `cn`, so
// output from running the CLI directly, bypassing this script, gets caught
// by lint.
//
// Alias imports (`@hoko/ui/components/x`) are likewise rewritten to relative
// paths: existing components all use relative paths, and self-referencing the
// package name from inside relies on exports resolution; with one style
// nobody needs to remember that.
//
// The CLI version is pinned: the registry's source style changes with CLI
// major versions (that's how the `cn` package appeared); when upgrading, run
// it on a branch first to inspect the output, then change SHADCN.

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHADCN = 'shadcn@4.21.0';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const UI_DIR = join(ROOT, 'packages/ui');
const SRC_DIR = join(UI_DIR, 'src');
const PKG = '@hoko/ui';

/**
 * Import target → path relative to src; unknown targets return null (left as
 * is)
 */
function targetUnderSrc(specifier: string): string | null {
  if (specifier === 'cn') return 'lib/utils';
  for (const dir of ['components', 'lib', 'hooks']) {
    const prefix = `${PKG}/${dir}/`;
    if (specifier.startsWith(prefix)) {
      return `${dir}/${specifier.slice(prefix.length)}`;
    }
  }
  return null;
}

/**
 * Rewrites imports pointing at this package in a generated file to relative
 * paths. `fileUnderSrc` is the file's path relative to src (e.g.
 * `components/separator.tsx`); relative paths are computed from its
 * directory.
 */
export function rewriteImports(source: string, fileUnderSrc: string): string {
  const fromDir = dirname(fileUnderSrc);
  return source.replace(
    /(\bfrom\s+|\bimport\s+|\bimport\(\s*)(['"])([^'"]+)\2/g,
    (whole, lead: string, quote: string, specifier: string) => {
      const target = targetUnderSrc(specifier);
      if (target === null) return whole;
      let rel = relative(fromDir, target).split('\\').join('/');
      if (!rel.startsWith('.')) rel = `./${rel}`;
      return `${lead}${quote}${rel}${quote}`;
    },
  );
}

/**
 * All source files under src → contents, used to diff out what the CLI
 * created/changed this run
 */
function snapshot(dir: string, out = new Map<string, string>()) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) snapshot(p, out);
    else if (/\.(tsx?|jsx?)$/.test(name)) out.set(p, readFileSync(p, 'utf8'));
  }
  return out;
}

function run(cmd: string[], cwd: string) {
  const [bin, ...args] = cmd as [string, ...string[]];
  const r = spawnSync(bin, args, { cwd, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

function main(args: string[]) {
  if (args.length === 0) {
    console.error('用法：bun run ui:add <组件名…> [shadcn add 的其它参数]');
    process.exit(1);
  }
  const before = snapshot(SRC_DIR);
  run(['bunx', '--bun', SHADCN, 'add', ...args], UI_DIR);

  const touched: string[] = [];
  for (const [file, content] of snapshot(SRC_DIR)) {
    if (before.get(file) === content) continue;
    const next = rewriteImports(content, relative(SRC_DIR, file));
    if (next !== content) writeFileSync(file, next);
    touched.push(file);
  }

  // Remove the dependency only when nothing in the package imports `cn`
  // anymore (just rewritten above, so this normally holds)
  const pkgPath = join(UI_DIR, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const stillUsesCn = [...snapshot(SRC_DIR).values()].some((s) =>
    /\bfrom\s+['"]cn['"]/.test(s),
  );
  if (pkg.dependencies?.cn && !stillUsesCn) {
    const { cn: _dropped, ...rest } = pkg.dependencies;
    pkg.dependencies = rest;
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
    run(['bun', 'install'], ROOT);
  }

  if (touched.length > 0) {
    // Class sorting is an unsafe fix in Biome, which `check --write` won't
    // apply; --unsafe is enabled for this rule only, leaving other unsafe
    // fixes for a human. Registry class names are all comma-separated cn()
    // args with no `+` concatenation seams (the only case this rule breaks,
    // see biome.jsonc)
    run(
      [
        'bunx',
        'biome',
        'lint',
        '--write',
        '--unsafe',
        '--only=nursery/useSortedClasses',
        ...touched,
      ],
      ROOT,
    );
    run(['bunx', 'biome', 'check', '--write', ...touched], ROOT);
    console.log(
      `\n改动了：\n${touched.map((f) => `  ${relative(ROOT, f)}`).join('\n')}` +
        '\n别忘了在 packages/ui/src/index.ts 里导出新组件；web 只从 @hoko/ui 取。',
    );
  }
}

if (import.meta.main) main(process.argv.slice(2));
