/**
 * Path-independent source scanning for source-text guards (#1475).
 *
 * Why this exists: guards that hard-code `monitor.ts` / `executor.ts` and
 * slice a function "from its name up to the next method's name" are bound to
 * the file layout, not to the behavior they guard. Once a function moves into
 * a sibling file, positive assertions go red for an unrelated reason and —
 * worse — `not.toContain` style assertions silently go green, because the
 * text they scan no longer contains the code at all. So:
 *
 * - scan a **directory** (all non-test sources under it), never one file;
 * - locate a function by its **definition**, wherever it lives in that
 *   directory, and slice its body by balanced braces (not by "the next
 *   member"), so neighbours being inserted or reordered changes nothing;
 * - everything here **throws** when it can't find what it was asked for —
 *   an empty scan must never reach a negative assertion.
 *
 * Imported by guards in the root tests/ and by in-package guards in apps/*
 * (relative import): one implementation, not one per app.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export const REPO_ROOT = join(import.meta.dir, '..', '..');

/** The two directories the upcoming splits move code within */
export const ENGINE_CONDITIONAL_DIR = 'apps/engine/src/conditional-orders';
export const API_LIB_DIR = 'apps/api/src/lib';

export type SourceFile = { rel: string; src: string };

const TEST_FILE = /\.test\.tsx?$/;

/**
 * Every non-test `.ts`/`.tsx` under `dir` (repo-relative), recursively,
 * sorted by path. Tests are excluded **by file name** so a guard never matches
 * its own assertions.
 */
export function sourceFiles(dir: string): SourceFile[] {
  const out: SourceFile[] = [];
  const walk = (abs: string) => {
    for (const name of readdirSync(abs)) {
      if (name === 'node_modules' || name === 'dist') continue;
      const p = join(abs, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name) && !TEST_FILE.test(name)) {
        out.push({
          rel: relative(REPO_ROOT, p),
          src: readFileSync(p, 'utf8'),
        });
      }
    }
  };
  walk(join(REPO_ROOT, dir));
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  if (out.length === 0) throw new Error(`no source files under ${dir}`);
  return out;
}

/**
 * All non-test sources under `dir` joined into one text — for "appears
 * somewhere" / "appears N times anywhere under dir" assertions. Files are
 * separated by a marker line so a match can never straddle two files.
 */
export function dirSource(
  dir: string,
  opts: { stripComments?: boolean } = {},
): string {
  return sourceFiles(dir)
    .map(
      (f) =>
        `\n// ==== ${f.rel} ====\n${opts.stripComments ? maskNonCode(f.src, { keepStrings: true }) : f.src}`,
    )
    .join('\n');
}

/** Number of occurrences of `needle` (string or global regex) in `text` */
export function countIn(text: string, needle: string | RegExp): number {
  if (typeof needle === 'string') return text.split(needle).length - 1;
  if (!needle.global) throw new Error('countIn needs a global regex');
  return text.match(needle)?.length ?? 0;
}

/**
 * The file under `dir` containing `needle`. Exactly one file must match:
 * zero means the anchor moved out of the scanned area or was deleted (loud),
 * several means the anchor is ambiguous and the guard must be sharpened.
 */
export function fileContaining(dir: string, needle: string): SourceFile {
  const hits = sourceFiles(dir).filter((f) => f.src.includes(needle));
  if (hits.length !== 1) {
    throw new Error(
      `expected exactly one file under ${dir} containing ${JSON.stringify(needle)}, found ${hits.length}: ${hits.map((h) => h.rel).join(', ')}`,
    );
  }
  return hits[0] as SourceFile;
}

/**
 * Same length as `src`, with comment bodies and string/template/regex literal
 * contents blanked (newlines kept, `${…}` code inside templates kept). Lets
 * structural scans (definition search, brace matching) ignore braces and
 * look-alike text inside strings and comments, while offsets still index the
 * original source.
 *
 * `keepStrings`: blank comments only — for negative assertions that look for
 * a code shape (string literals included) and must not trip over a comment
 * that merely mentions the old name.
 */
export function maskNonCode(
  src: string,
  opts: { keepStrings?: boolean } = {},
): string {
  const out = src.split('');
  const blankComment = (i: number) => {
    if (out[i] !== '\n') out[i] = ' ';
  };
  const blank = (i: number) => {
    if (!opts.keepStrings) blankComment(i);
  };
  // Stack of open `{`: 'b' a plain brace, 't' a `${` inside a template
  const braces: Array<'b' | 't'> = [];
  let i = 0;
  const n = src.length;
  const prevSignificant = (at: number): string => {
    let j = at - 1;
    while (j >= 0 && /\s/.test(out[j] as string)) j--;
    if (j < 0) return '';
    if (/[\w$]/.test(out[j] as string)) {
      let k = j;
      while (k >= 0 && /[\w$]/.test(out[k] as string)) k--;
      return src.slice(k + 1, j + 1);
    }
    return out[j] as string;
  };
  const scanTemplate = (): void => {
    // At the char after an opening backtick or after the `}` closing a `${`
    while (i < n) {
      const c = src[i];
      if (c === '\\') {
        blank(i);
        if (i + 1 < n) blank(i + 1);
        i += 2;
      } else if (c === '`') {
        i++;
        return;
      } else if (c === '$' && src[i + 1] === '{') {
        braces.push('t');
        i += 2;
        return;
      } else {
        blank(i);
        i++;
      }
    }
  };
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') blankComment(i++);
    } else if (c === '/' && d === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      while (i < stop) blankComment(i++);
    } else if (c === "'" || c === '"') {
      i++;
      while (i < n && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\') blank(i++);
        blank(i++);
      }
      i++;
    } else if (c === '`') {
      i++;
      scanTemplate();
    } else if (c === '{') {
      braces.push('b');
      i++;
    } else if (c === '}') {
      const top = braces.pop();
      i++;
      if (top === 't') scanTemplate();
    } else if (c === '/') {
      const prev = prevSignificant(i);
      const isRegex =
        prev === '' ||
        /^[(,=:[!&|?{};+\-*%<>~^]$/.test(prev) ||
        /^(return|typeof|case|in|of|void|throw|new|delete|yield|await)$/.test(
          prev,
        );
      i++;
      if (!isRegex) continue;
      let inClass = false;
      while (i < n && src[i] !== '\n') {
        const r = src[i];
        if (r === '\\') {
          blank(i++);
          blank(i++);
          continue;
        }
        if (r === '[') inClass = true;
        else if (r === ']') inClass = false;
        else if (r === '/' && !inClass) break;
        blank(i++);
      }
      i++;
    } else {
      i++;
    }
  }
  return out.join('');
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Regexes recognizing a definition of `name`: a function declaration, a class
 * member with at least one modifier (`private async name(`, `static name<T>(`
 * …), or `const name = (async)? (…) =>` / `function`. A bare `name(` at line
 * start is deliberately not a definition — that's a call statement.
 */
function definitionPatterns(name: string): RegExp[] {
  const n = escapeRe(name);
  return [
    new RegExp(
      `^[ \\t]*(?:export[ \\t]+)?(?:default[ \\t]+)?(?:async[ \\t]+)?function[ \\t]*\\*?[ \\t]*${n}[ \\t]*[<(]`,
      'gm',
    ),
    new RegExp(
      `^[ \\t]*(?:(?:private|protected|public|static|readonly|override|async)[ \\t]+)+${n}[ \\t]*[<(]`,
      'gm',
    ),
    new RegExp(
      `^[ \\t]*(?:export[ \\t]+)?(?:const|let)[ \\t]+${n}[ \\t]*(?::[^=\\n]+)?=[ \\t]*(?:async[ \\t]*)?(?:\\(|function\\b|<)`,
      'gm',
    ),
  ];
}

/** Index just past the bracket matching the one at `open` (masked text) */
function matchClose(masked: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '{': '}', '[': ']' };
  const stack: string[] = [];
  for (let i = open; i < masked.length; i++) {
    const c = masked[i] as string;
    if (c in pairs) stack.push(pairs[c] as string);
    else if (c === ')' || c === '}' || c === ']') {
      if (stack.pop() !== c) {
        throw new Error(`unbalanced ${c} at ${i}`);
      }
      if (stack.length === 0) return i + 1;
    }
  }
  throw new Error(`unclosed bracket at ${open}`);
}

/**
 * Body range of the definition starting at `start` (masked text): skip the
 * parameter list, skip the return type annotation (object-literal types
 * included), and match the body's braces.
 */
function definitionEnd(masked: string, start: number): number {
  const paren = masked.indexOf('(', start);
  if (paren < 0) throw new Error(`no parameter list after ${start}`);
  let i = matchClose(masked, paren);
  let angle = 0;
  for (; i < masked.length; i++) {
    const c = masked[i] as string;
    if (c === '<') angle++;
    else if (c === '>' && masked[i - 1] !== '=') angle--;
    else if (c === '(' || c === '[') i = matchClose(masked, i) - 1;
    else if (c === '{') {
      let j = i - 1;
      while (j >= 0 && /\s/.test(masked[j] as string)) j--;
      const prev = masked[j] as string;
      // `{` inside a generic, or right after `:` `|` `&` `,` = a type
      // literal in the return type, not the body
      if (angle > 0 || /[:|&,<]/.test(prev)) {
        i = matchClose(masked, i) - 1;
        continue;
      }
      return matchClose(masked, i);
    } else if (c === ';') {
      throw new Error(`definition at ${start} has no body (overload?)`);
    }
  }
  throw new Error(`no body found for definition at ${start}`);
}

export type Definition = SourceFile & { start: number; body: string };

/**
 * Locate the single definition of `name` among the non-test sources under
 * `dir` and return its full text (signature through closing brace). Throws if
 * there is none or more than one — so a guard keeps following the function
 * when it moves to a sibling file, and goes red (not vacuously green) when it
 * is renamed or deleted.
 */
export function findDefinition(dir: string, name: string): Definition {
  const found: Definition[] = [];
  for (const f of sourceFiles(dir)) {
    const masked = maskNonCode(f.src);
    for (const re of definitionPatterns(name)) {
      for (const m of masked.matchAll(re)) {
        const start = (m.index ?? 0) + (m[0].length - m[0].trimStart().length);
        const end = definitionEnd(masked, start);
        found.push({ ...f, start, body: f.src.slice(start, end) });
      }
    }
  }
  if (found.length !== 1) {
    throw new Error(
      `expected exactly one definition of ${name} under ${dir}, found ${found.length}: ${found.map((d) => d.rel).join(', ')}`,
    );
  }
  const def = found[0] as Definition;
  if (!def.body.includes('{')) {
    throw new Error(`definition of ${name} in ${def.rel} has an empty body`);
  }
  return def;
}

/** Shorthand: the text of `name`'s definition anywhere under `dir` */
export function functionBody(dir: string, name: string): string {
  return findDefinition(dir, name).body;
}

/**
 * `text` from the first `from` up to (not including) the next `to` after it,
 * or to the end when `to` is omitted. Throws when either anchor is missing —
 * `src.slice(src.indexOf(x))` silently returns the last character (or the
 * whole text) when `x` is gone, which turns a negative assertion vacuous.
 */
export function sliceFrom(text: string, from: string, to?: string): string {
  const a = text.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${JSON.stringify(from)}`);
  if (to === undefined) return text.slice(a);
  const b = text.indexOf(to, a + from.length);
  if (b < 0) throw new Error(`end anchor not found: ${JSON.stringify(to)}`);
  return text.slice(a, b);
}
