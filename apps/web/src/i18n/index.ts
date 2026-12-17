import {
  detectLang,
  LANG_TAG,
  type Lang,
  readStoredLang,
  writeStoredLang,
} from './lang';
import { messages } from './messages';

export { LANG_LABEL, LANG_TAG, LANGS, type Lang } from './lang';

/**
 * The multilingual entry point for in-app copy.
 *
 * ## Keys are flat slugs (Issue #213)
 *
 * `t('order-cancel-order-confirm')`: kebab-case, no hierarchy; the first
 * segment is the name of the `messages/*.ts` file holding the entry (`order` /
 * `perp` / `tpsl` …), the rest taken from the English translation. Each entry
 * writes all languages side by side **in one place** (`{ zh, en }`, see
 * `messages/types.ts`), so adding copy is still two places: the call site +
 * one entry; missing a language fails the build.
 *
 * Previously "the Chinese source text is the key" (the gettext / FormatJS
 * defaultMessage approach); why it was replaced, and the cost:
 * - With Chinese as the key **Chinese itself has no dictionary**, so adding a
 *   third language or handing off to external translators or a translation
 *   platform has nowhere to start — they need a "key → each language" table;
 * - When the same Chinese sentence needs different English in different
 *   places, it could only be split with a context prefix (gettext's
 *   msgctxt), and `t()` once chopped half off a column header containing a
 *   pipe while stripping the context prefix; with slugs two places are just
 *   two keys;
 * - Changing a Chinese sentence = changing the key = changing call sites
 *   repo-wide; with slugs only the entry changes.
 * - Cost: the call site doesn't show the source text (jump to the entry in
 *   the editor); a key mistyped as a neighboring entry still compiles — the
 *   common weakness of semantic keys, covered by review and component tests.
 *
 * The slug prefix carries the file name, first so it never has the same
 * shape as business value literals like `'buy'` / `'limit'` (the orphan key
 * check searches source for quoted slugs, see
 * tests/web-i18n-orphan-keys.test.ts), and second so `...spread` merging the
 * domains never overwrites (check in tests/web-i18n-messages.test.ts).
 *
 * ## Interpolation
 *
 * Placeholders are written `{name}`:
 * `t('shell-count-sections-failed-load', { count })`. Chinese and English
 * word order differ, and concatenation (`count + ' 家…'`) is bound to be
 * misordered in English, so sentences with variables always go into the
 * dictionary whole; an entry's placeholder set must match across languages
 * (same check as above).
 *
 * ## Relation to React
 *
 * `t()` is a plain function, not a hook — pure functions in `lib/*` (order
 * validation copy, notification titles etc.) use it too, and module-level
 * copy tables (order statuses, column headers) translate right at the
 * definition. The cost is that components don't re-render when the language
 * changes, so switching language does a full page reload, see `setLang`
 * below.
 */

export type MessageKey = keyof typeof messages;

/**
 * undefined is allowed to stay equivalent to the template strings it
 * replaced: `${maybe}` renders as "undefined" anyway. These spots
 * (`instQ.data?.tickSize` and the like) behaved that way in the original
 * code, and i18n shouldn't quietly change it — real missing-value handling
 * belongs at the call site, not in t() silently swallowing it.
 */
export type TParams = Record<string, string | number | undefined>;

const PLACEHOLDER = /\{(\w+)\}/g;

function interpolate(text: string, params?: TParams): string {
  if (!params) return text;
  return text.replace(PLACEHOLDER, (whole, name: string) =>
    name in params ? String(params[name]) : whole,
  );
}

/**
 * Current language. Computed once at module level: switching language does
 * a full page reload (see setLang), so it never changes within the process;
 * and `t()` is called extremely often (every column header on every render),
 * so there's no need to read localStorage each time.
 */
const current: Lang = readStoredLang() ?? detectLang();

/** Current language. Non-component code (lib/*, event callbacks) reads this. */
export function currentLang(): Lang {
  return current;
}

/**
 * Translate. Every entry has every language (guaranteed by the types in
 * `messages/types.ts`), so there is no fallback branch.
 */
export function t(key: MessageKey, params?: TParams): string {
  return interpolate(messages[key][currentLang()], params);
}

/**
 * Reads the current language in components. No subscription needed — a
 * language change reloads the whole page (see setLang), so this value is
 * constant for a page's lifetime.
 */
export function useLang(): Lang {
  return current;
}

/**
 * Switch language: persist, then **full page reload**.
 *
 * Not remounting the React tree, nor making every component subscribe to
 * the language. Three kinds of in-app copy are unaffected by React
 * re-renders: (1) many module-level constant tables (order types, order
 * statuses, column headers, exchange metadata) evaluated once at module
 * load; (2) copy computed in useMemo/useCallback whose dependency arrays
 * lack the language; (3) translated strings already stored in the
 * react-query cache and zustand.
 *
 * Reworking those three one by one is possible, but the cost is changing
 * every copy table site-wide to "store the key, translate at render", and
 * the only gain is skipping one reload — language is something each user
 * switches a handful of times in their life. A reload guarantees in one go
 * that "everything is right after switching", with none of the
 * hardest-to-debug half-Chinese, half-English states.
 */
export function setLang(lang: Lang): void {
  if (lang === current) return;
  writeStoredLang(lang);
  window.location.reload();
}

/**
 * Separator for list items: the Chinese enumeration comma "、" / English
 * comma + space. `items.join('、')` is a jarring Chinese punctuation mark
 * in the English UI, making the whole sentence "look garbled".
 */
export function joinSep(): string {
  return currentLang() === 'zh' ? '、' : ', ';
}

/** Shorthand for `items.join(joinSep())` */
export function joinList(items: readonly string[]): string {
  return items.join(joinSep());
}

/** Locale tag for `Intl.NumberFormat` / `toLocaleString`. */
export function localeTag(): string {
  return LANG_TAG[currentLang()];
}
