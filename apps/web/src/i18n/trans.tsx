import { Fragment, type ReactNode } from 'react';
import { type MessageKey, t } from '.';

const PLACEHOLDER = /\{(\w+)\}/g;

/**
 * For sentences with an embedded link / emphasis: replaces `{name}` in the
 * translation with React nodes.
 *
 * Concatenation won't do (fragment entries like
 * `<>{t('我已阅读并同意')}<a>…</a>{t('与')}…</>`) — Chinese and English word
 * order differ, so concatenation welds Chinese word order into the code and
 * English can only get a misordered sentence; putting the fragments ("与"
 * (and), "，并" (, and)) into the dictionary on their own is untranslatable
 * too, since a conjunction out of context has no single translation. Whole
 * sentences in the dictionary with placeholders marking insertion points are
 * the only way to express both word orders.
 *
 * Usage:
 * ```tsx
 * // Entry: { zh: '我已阅读并同意{terms}与{disclaimer}…', en: 'I have read and agree to the {terms}…' }
 * <p>{tNodes('auth-i-have-read-agree-terms-disclaimer-privacy', { terms: <a href="…">…</a>, disclaimer: …, privacy: … })}</p>
 * ```
 */
export function tNodes(
  key: MessageKey,
  slots: Record<string, ReactNode>,
): ReactNode[] {
  // No params passed: placeholders must be replaced here, with nodes rather
  // than strings
  const text = t(key);
  const out: ReactNode[] = [];
  let cursor = 0;
  let slot = 0;
  PLACEHOLDER.lastIndex = 0;
  let m = PLACEHOLDER.exec(text);
  while (m) {
    if (m.index > cursor) out.push(text.slice(cursor, m.index));
    const name = m[1] ?? '';
    // Placeholders in the dictionary that the call site didn't supply are
    // left as is: seeing `{terms}` in the UI is easier to notice than a
    // sentence missing half its words.
    //
    // The check is **whether the key is in** slots, not whether the value is
    // undefined: call sites commonly write `v0: cond && <Node/>`, and
    // whenever cond isn't a boolean (`props.x && (a || b)`, a query result
    // still loading) the whole short-circuit expression evaluates to
    // undefined — checking by value would misjudge "supplied, just not
    // rendered this time" as "not supplied" and print a bare `{v0}` in the
    // UI. It has leaked like that before: the end of the strategy card read
    // "…edit them on the strategy page{v0}".
    const node = name in slots ? slots[name] : undefined;
    out.push(
      name in slots ? <Fragment key={`s${slot}`}>{node}</Fragment> : m[0],
    );
    slot += 1;
    cursor = m.index + m[0].length;
    m = PLACEHOLDER.exec(text);
  }
  if (cursor < text.length) out.push(text.slice(cursor));
  return out;
}
