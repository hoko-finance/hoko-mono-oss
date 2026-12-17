/**
 * Locks down the dictionary structure (apps/web/src/i18n/messages/,
 * conventions in i18n/index.ts).
 *
 * Since keys became flat slugs (Issue #213), "an entry missing a language"
 * and "a call site using a nonexistent slug" are both blocked by types
 * (`Messages` and `keyof typeof messages`). Types can't block the following,
 * hence these tests:
 *
 * 1. **Cross-file key collisions**: `messages/index.ts` merges the domains
 *    with `...spread`, so when one slug appears in two files the latter
 *    **silently overrides** the former — back when Chinese text was the key
 *    this really happened seven times ("归属" was translated Attribution in
 *    order.ts and Origin in positions.ts, and only the latter showed in the
 *    UI). Slugs prefixed with their file name can't collide; this locks that
 *    naming convention and directly compares entry counts before and after
 *    merging.
 * 2. **Slug shape**: kebab-case, no hierarchy. The orphan key check searches
 *    source for quoted slugs, and inconsistent shapes would make it miss.
 * 3. **Placeholders**: every `{name}` in a translation must also exist on the
 *    Chinese side. The Chinese is written and reviewed together with the call
 *    sites, while translations are written by someone else (or a future
 *    translation platform) — a misspelled placeholder name in a translation
 *    prints a bare `{count}` in the UI, invisible to typecheck and lint. The
 *    reverse isn't required: English dropping the Chinese direction words for
 *    grammar (`看涨 ↑{v0}` → `Call ↑`) is intentional.
 * 4. **`t()` picks the right column**: one i18n instance per language, the
 *    same slug yielding `zh` / `en` respectively; pipes in the text render
 *    verbatim (in the context-prefix era `t()` once stripped the first half of
 *    compound column headers like `成交均价 | 委托价`, see git log 858c4a19).
 */
import { expect, test } from 'bun:test';
import { account } from '../apps/web/src/i18n/messages/account';
import { apiKey } from '../apps/web/src/i18n/messages/api-key';
import { auth } from '../apps/web/src/i18n/messages/auth';
import { confirm } from '../apps/web/src/i18n/messages/confirm';
import { EDITION_MESSAGE_MODULES } from '../apps/web/src/i18n/messages/edition';
import { exchange } from '../apps/web/src/i18n/messages/exchange';
import { messages } from '../apps/web/src/i18n/messages/index';
import { marketData } from '../apps/web/src/i18n/messages/market-data';
import { markets } from '../apps/web/src/i18n/messages/markets';
import { misc } from '../apps/web/src/i18n/messages/misc';
import { notify } from '../apps/web/src/i18n/messages/notify';
import { oauth } from '../apps/web/src/i18n/messages/oauth';
import { option } from '../apps/web/src/i18n/messages/option';
import { order } from '../apps/web/src/i18n/messages/order';
import { paper } from '../apps/web/src/i18n/messages/paper';
import { perp } from '../apps/web/src/i18n/messages/perp';
import { positions } from '../apps/web/src/i18n/messages/positions';
import { priceAlert } from '../apps/web/src/i18n/messages/price-alert';
import { shell } from '../apps/web/src/i18n/messages/shell';
import { signupOffer } from '../apps/web/src/i18n/messages/signup-offer';
import { tpsl } from '../apps/web/src/i18n/messages/tpsl';
import { tradeNote } from '../apps/web/src/i18n/messages/trade-note';
import { tradePlaybook } from '../apps/web/src/i18n/messages/trade-playbook';
import type { Messages } from '../apps/web/src/i18n/messages/types';

/**
 * File name → module; the file name is also the prefix of the slugs in that
 * file.
 *
 * The edition seam's entries (#900: files under `src/cloud/messages/` and
 * `src/lib/tv/messages/`) are merged in via the module table the seam
 * provides — the open-source seam is empty, leaving only the open-source
 * dictionary here, so the checks hold for both artifacts.
 */
const MODULES: Record<string, Messages> = {
  'api-key': apiKey,
  account,
  auth,
  confirm,
  exchange,
  'market-data': marketData,
  markets,
  misc,
  notify,
  oauth,
  option,
  order,
  paper,
  perp,
  positions,
  'price-alert': priceAlert,
  shell,
  'signup-offer': signupOffer,
  tpsl,
  'trade-note': tradeNote,
  'trade-playbook': tradePlaybook,
  ...Object.fromEntries(
    Object.entries(EDITION_MESSAGE_MODULES).map(([path, mod]) => [
      path.replace(/^.*\//, '').replace(/\.ts$/, ''),
      mod,
    ]),
  ),
};

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;

test('every slug is kebab-case and starts with its file name', () => {
  const bad: string[] = [];
  for (const [file, mod] of Object.entries(MODULES)) {
    for (const key of Object.keys(mod)) {
      if (!SLUG.test(key) || !key.startsWith(`${file}-`))
        bad.push(`${file}.ts  ${key}`);
    }
  }
  expect(bad).toEqual([]);
});

test('nothing lost after merging: no domain has its entries silently overwritten by a later one', () => {
  const total = Object.values(MODULES).reduce(
    (n, mod) => n + Object.keys(mod).length,
    0,
  );
  expect(Object.keys(messages).length).toBe(total);
});

test('no translation of any entry is an empty string', () => {
  const empty: string[] = [];
  for (const [key, entry] of Object.entries(messages as Messages)) {
    for (const [lang, text] of Object.entries(entry))
      if (text.trim() === '') empty.push(`${key}.${lang}`);
  }
  expect(empty).toEqual([]);
});

const placeholders = (s: string) =>
  new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]));

test('placeholders in translations all exist on the Chinese side (a misspelled placeholder name would be printed verbatim)', () => {
  const bad: string[] = [];
  for (const [key, entry] of Object.entries(messages as Messages)) {
    const zh = placeholders(entry.zh);
    for (const [lang, text] of Object.entries(entry)) {
      if (lang === 'zh') continue;
      for (const name of placeholders(text))
        if (!zh.has(name)) bad.push(`${key}.${lang}: {${name}}`);
    }
  }
  expect(bad).toEqual([]);
});

/**
 * The language is a **module-level constant** of the i18n module (switching
 * languages does a full page reload, see setLang), so changing localStorage
 * after import has no effect. And the root `bun test` runs every test in one
 * process, where another test may have loaded it first — a direct import gets
 * that run's language.
 *
 * So a query suffix is appended to the specifier to force a fresh instance,
 * and the string is **built at runtime**: written as a literal, tsc can't
 * resolve the module with the `?`. The specifier must be a **relative path**:
 * in absolute file:// form Bun normalizes the query away and both loads
 * return the same instance.
 */
async function loadI18n(lang: 'zh' | 'en') {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => lang, setItem: () => {} },
  });
  const spec = `../apps/web/src/i18n/index.ts?slug-${lang}`;
  return (await import(spec)) as typeof import('../apps/web/src/i18n');
}

const zh = await loadI18n('zh');
const en = await loadI18n('en');

test('the two instances each have a fixed language (otherwise the assertions below never test the Chinese side)', () => {
  expect(zh.currentLang()).toBe('zh');
  expect(en.currentLang()).toBe('en');
});

test('t() takes the column for the current language, and pipes in the text render as is', () => {
  const entries = Object.entries(messages as Messages);
  const piped = entries.filter(([, e]) => e.zh.includes('|'));
  // The option order panel's four compound column headers are in this batch
  expect(piped.length).toBeGreaterThanOrEqual(4);
  for (const [key, entry] of entries) {
    // Entries with placeholders keep `{name}` verbatim when no args are
    // passed, equal character for character to the entry text
    expect(zh.t(key as never)).toBe(entry.zh);
    expect(en.t(key as never)).toBe(entry.en);
  }
});
