import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A limiter only counts the methods it names (`middleware/rate-limit.ts`
 * lets every other method through untouched), so a limiter attached to a
 * route whose method it doesn't name is no limit at all — and reads like
 * one. That is how `PUT /perps/positions/protection`, one of the heaviest
 * exchange-writing endpoints, went unlimited behind the POST-only
 * `tradeRateLimit` (#1525). This scans every `createRoute` in this folder
 * and checks each limiter in its `middleware` names the route's method.
 *
 * Read from source because the route configs aren't exported; limiters are
 * resolved the three ways the routes write them: inline `rateLimit({...})`,
 * `rateLimit(CONFIG)` with a config object declared in this folder, and a
 * named `const x = rateLimit(...)` / `publicRateLimit(...)` (GET-only) in
 * the same file. A limiter written any other way fails the scan, not passes.
 */
const DIR = import.meta.dir;
const files = readdirSync(DIR)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .map((f) => ({ name: f, src: readFileSync(join(DIR, f), 'utf8') }));

function methodsOf(list: string): string[] {
  return [...list.matchAll(/'([A-Z]+)'/g)].map((m) => m[1] as string);
}

// `const X = { ... methods: [...] }` config objects, folder-wide
const configs = new Map<string, string[]>();
for (const { src } of files) {
  for (const m of src.matchAll(
    /const (\w+)\s*=\s*\{[^{}]*?methods:\s*\[([^\]]*)\][^{}]*?\}/g,
  )) {
    configs.set(m[1] as string, methodsOf(m[2] as string));
  }
}

/** Methods a limiter call's argument text names; undefined = unresolved */
function callMethods(fn: string, args: string): string[] | undefined {
  if (fn === 'publicRateLimit') return ['GET'];
  const inline = /methods:\s*\[([^\]]*)\]/.exec(args);
  if (inline) return methodsOf(inline[1] as string);
  const ident = /^\s*(\w+)\s*$/.exec(args);
  return ident ? configs.get(ident[1] as string) : undefined;
}

type Found = {
  file: string;
  method: string;
  path: string;
  limiters: { text: string; methods: string[] | undefined }[];
};

const routes: Found[] = [];
for (const { name, src } of files) {
  const named = new Map<string, string[] | undefined>();
  for (const m of src.matchAll(
    /const (\w+)\s*=\s*(publicRateLimit|\brateLimit)\(([\s\S]*?)\);/g,
  )) {
    named.set(m[1] as string, callMethods(m[2] as string, m[3] as string));
  }
  for (const chunk of src.split('createRoute({').slice(1)) {
    const method = /method:\s*'(\w+)'/.exec(chunk)?.[1];
    const path = /path:\s*'([^']+)'/.exec(chunk)?.[1];
    const mw = /middleware:\s*\[([\s\S]*?)\]\s*as const/.exec(chunk)?.[1];
    if (!method || !path || mw === undefined) continue;
    const limiters: Found['limiters'] = [];
    for (const m of mw.matchAll(
      /(publicRateLimit|\brateLimit)\(((?:\{[\s\S]*?\})|\w*)\)/g,
    )) {
      limiters.push({
        text: m[0],
        methods: callMethods(m[1] as string, m[2] as string),
      });
    }
    for (const m of mw.matchAll(/\b(\w+)\b/g)) {
      const id = m[1] as string;
      if (named.has(id)) limiters.push({ text: id, methods: named.get(id) });
    }
    routes.push({ file: name, method: method.toUpperCase(), path, limiters });
  }
}

describe('route limiters name the route method (#1525)', () => {
  test('the scan sees the routes (not vacuously green)', () => {
    expect(routes.length).toBeGreaterThan(50);
    expect(routes.filter((r) => r.limiters.length > 0).length).toBeGreaterThan(
      40,
    );
    expect(routes.some((r) => r.method === 'PUT')).toBe(true);
    expect(routes.some((r) => r.method === 'PATCH')).toBe(true);
  });

  test('every limiter resolves and counts its route method', () => {
    const bad = routes.flatMap((r) =>
      r.limiters
        .filter((l) => !l.methods?.includes(r.method))
        .map(
          (l) =>
            `${r.file} ${r.method} ${r.path}: ${l.text} counts ${
              l.methods ? `[${l.methods.join(',')}]` : '(unresolved)'
            }`,
        ),
    );
    expect(bad).toEqual([]);
  });

  test('PUT /perps/positions/protection is limited', () => {
    const r = routes.find(
      (x) =>
        x.file === 'perps.ts' &&
        x.method === 'PUT' &&
        x.path === '/positions/protection',
    );
    expect(r?.limiters.some((l) => l.methods?.includes('PUT'))).toBe(true);
  });
});
