/**
 * Source-text guard: this package is pure (index.ts header). A database
 * handle or a network call sneaking in would make the "one implementation
 * for api and engine" promise conditional on where it runs, and unit tests
 * would quietly start depending on infrastructure. Raw text is scanned
 * (comments included) so a commented-out `fetch(` reads as a smell too.
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = import.meta.dir;
const sources = readdirSync(SRC)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .map((f) => ({ file: f, text: readFileSync(join(SRC, f), 'utf8') }));

/** Import specifiers allowed in non-test sources. */
const ALLOWED = new Set(['@hoko/schemas', 'zod']);

function specifiers(text: string): string[] {
  const out: string[] = [];
  const re =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
  for (const m of text.matchAll(re)) if (m[1]) out.push(m[1]);
  return out;
}

describe('@hoko/paper-exchange stays pure', () => {
  test('scans every module (guard against an empty glob)', () => {
    const names = sources.map((s) => s.file);
    for (const f of [
      'analytics.ts',
      'rules.ts',
      'matching.ts',
      'margin.ts',
      'triggers.ts',
      'funding.ts',
      'replay.ts',
      'ledger.ts',
      'options.ts',
      'index.ts',
    ]) {
      expect(names).toContain(f);
    }
  });

  test('imports only @hoko/schemas, zod and sibling modules', () => {
    const bad: string[] = [];
    for (const { file, text } of sources) {
      for (const spec of specifiers(text)) {
        if (spec.startsWith('./')) continue;
        if (!ALLOWED.has(spec)) bad.push(`${file}: ${spec}`);
      }
    }
    expect(bad).toEqual([]);
  });

  test('no database, Redis or network primitives', () => {
    const banned = [
      /@hoko\/db/,
      /drizzle-orm/,
      /\bpostgres\b/,
      /ioredis/,
      /\bfetch\s*\(/,
      /\bWebSocket\b/,
      /XMLHttpRequest/,
      /\bBun\.(?:connect|listen|serve|spawn|file|write)\b/,
      /\bnode:(?:net|http|https|tls|dgram|fs|child_process)\b/,
      /\bprocess\.env\b/,
    ];
    const hits: string[] = [];
    for (const { file, text } of sources) {
      for (const re of banned) if (re.test(text)) hits.push(`${file}: ${re}`);
    }
    expect(hits).toEqual([]);
  });

  test('package.json declares no runtime dependency beyond the allowlist', () => {
    const pkg = JSON.parse(
      readFileSync(join(SRC, '..', 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> };
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual(
      [...ALLOWED].sort(),
    );
  });

  test('the scanner itself catches what it is meant to', () => {
    expect(specifiers("import { db } from '@hoko/db';")).toEqual(['@hoko/db']);
    expect(specifiers("const m = await import('ioredis');")).toEqual([
      'ioredis',
    ]);
    expect(specifiers("import type { X } from './rules';")).toEqual([
      './rules',
    ]);
  });
});
