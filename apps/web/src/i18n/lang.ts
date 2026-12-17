/**
 * Language types, persistence, and first-visit detection. **Depends on no
 * modules**: `t()` needs it at module load time (module-level copy tables
 * everywhere).
 *
 * Three priority levels, highest first:
 * 1. Account setting (server-side `users.lang`) — pulled down after login
 *    by hooks/use-sync-language.ts and written to localStorage, so what the
 *    process reads is still the local value below;
 * 2. Local choice (localStorage, see readStoredLang) — switched on the login
 *    page, or synced down from the server;
 * 3. Browser language (detectLang) — used once, only when "never chosen and
 *    not in the account either".
 */

export const LANGS = ['zh', 'en'] as const;

export type Lang = (typeof LANGS)[number];

/**
 * Self-names in the language switcher (always each language's own spelling,
 * never translated into one another like "英语/中文")
 */
export const LANG_LABEL: Record<Lang, string> = {
  zh: '中文',
  en: 'English',
};

/** Full tags for `<html lang>` and `Intl` */
export const LANG_TAG: Record<Lang, string> = {
  zh: 'zh-CN',
  en: 'en-US',
};

export function isLang(v: unknown): v is Lang {
  return LANGS.includes(v as Lang);
}

/**
 * Where the language choice is stored.
 *
 * Its own key, reading and writing localStorage directly, rather than going
 * into `hoko-ui` (zustand persist): `t()` is called **at module load time**
 * (module-level copy tables everywhere), when the store may not exist yet;
 * and a batch of files under lib/ are imported directly by the repo-root
 * tests/, so one more dependency on the store means one more `@/` alias that
 * can't be resolved in that environment.
 */
const STORAGE_KEY = 'hoko-lang';

export function readStoredLang(): Lang | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return isLang(raw) ? raw : null;
  } catch {
    // Private mode / storage disabled: degrade to following the browser
    // every time
    return null;
  }
}

export function writeStoredLang(lang: Lang): void {
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    // Same as above: failing to store only affects "remembered on the next
    // visit", not this one
  }
}

/**
 * Used once, only when "nothing stored locally and nothing in the account":
 * follows the browser, English for anything other than Chinese.
 *
 * The login page is the only entry that reaches here — there's no account
 * yet, so the browser language is the only clue. Once the user switches on
 * the login page, or the account has a setting after login, the browser is
 * never consulted again.
 */
export function detectLang(): Lang {
  const candidates =
    typeof navigator === 'undefined'
      ? []
      : [...(navigator.languages ?? []), navigator.language];
  for (const raw of candidates) {
    if (!raw) continue;
    const tag = raw.toLowerCase();
    if (tag.startsWith('zh')) return 'zh';
    if (tag.startsWith('en')) return 'en';
  }
  return 'en';
}
