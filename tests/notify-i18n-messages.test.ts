/**
 * Pinning the notification dictionary's rules
 * (packages/notifications/src/i18n.ts; conventions in that file's header).
 *
 * "`nt()` uses a nonexistent slug" and "an entry missing a language" are
 * blocked by types (`NotifyKey` and `satisfies Record<NotifyLang, string>`).
 * The three things types can't block are written as tests, on the same basis
 * as the frontend's tests/web-i18n-messages.test.ts and
 * web-i18n-orphan-keys.test.ts:
 *
 * 1. Slugs are kebab-case and start with a registered notification category
 *    — a new notification category registers its prefix here, so one
 *    category doesn't scatter into several near-synonym prefixes;
 * 2. Every placeholder in a translation also exists on the Chinese side (a
 *    misspelled placeholder name prints a bare `{symbol}` in the push);
 * 3. No entries referenced by nobody: search non-test source in `apps/` +
 *    `packages/` for **the full quoted slug**. In the Chinese-as-key era this
 *    gate didn't exist; the migration turned up a "入场触发" (entry
 *    triggered) that had never been sent.
 */
import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { NOTIFY_MESSAGES } from '@hoko/notifications';
import { Glob } from 'bun';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DICT = 'packages/notifications/src/i18n.ts';

/**
 * Notification category prefixes (the i18n.ts file header says which
 * notification category each prefix is)
 */
const PREFIXES = [
  'account',
  'fill',
  'pnl',
  'expiry',
  'ttl',
  'reap',
  'claim',
  'cond',
  'fail',
  'void',
  'liq',
  'wrong-sl',
  'price',
  'copy',
  'test',
  'fault',
  'tg',
  'quiet',
];

const entries = Object.entries(NOTIFY_MESSAGES) as [
  string,
  Readonly<Record<string, string>>,
][];

test('every slug is kebab-case and starts with a registered notification category', () => {
  const bad = entries
    .map(([k]) => k)
    .filter(
      (k) =>
        !/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(k) ||
        !PREFIXES.some((p) => k.startsWith(`${p}-`)),
    );
  expect(bad).toEqual([]);
});

const placeholders = (s: string) =>
  new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]));

test('placeholders in translations all exist on the Chinese side, and no language is an empty string', () => {
  const bad: string[] = [];
  for (const [key, entry] of entries) {
    const zh = placeholders(entry.zh ?? '');
    for (const [lang, text] of Object.entries(entry)) {
      if (text === '') bad.push(`${key}.${lang}: empty`);
      if (lang === 'zh') continue;
      for (const name of placeholders(text))
        if (!zh.has(name)) bad.push(`${key}.${lang}: {${name}}`);
    }
  }
  expect(bad).toEqual([]);
});

test('the dictionary has no unreferenced entries', async () => {
  let blob = '';
  let scanned = 0;
  for (const base of ['apps', 'packages']) {
    for await (const rel of new Glob('**/*.{ts,tsx}').scan(`${ROOT}${base}`)) {
      const path = `${base}/${rel}`;
      if (path.includes('node_modules') || path === DICT) continue;
      // Tests don't count as "referenced": a check file mentioning a slug
      // itself would whitewash it
      if (/\.test\.tsx?$/.test(rel)) continue;
      blob += await Bun.file(`${ROOT}${path}`).text();
      scanned++;
    }
  }
  expect(scanned).toBeGreaterThan(200);
  const orphans = entries
    .map(([k]) => k)
    .filter(
      (k) => ![`'${k}'`, `"${k}"`, `\`${k}\``].some((q) => blob.includes(q)),
    );
  expect(orphans).toEqual([]);
});
