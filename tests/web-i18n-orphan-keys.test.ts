/**
 * The dictionary must not keep keys **nobody references**
 * (`apps/web/src/i18n/messages/`).
 *
 * ## Why this check is needed
 *
 * "Used but not translated" is covered: the key type of `t()` / `tNodes()` is
 * `keyof typeof messages` (`i18n/index.ts`), so a key missing from the
 * dictionary doesn't compile.
 *
 * **Nothing watches the other direction**: once the last call site is
 * deleted, the dictionary entry stays forever — typecheck isn't red, lint is
 * silent, and nothing shows in the UI. So it can only be caught by human eyes
 * in code review, and human eyes miss things: #268 deleted three retired keys
 * but missed a fourth (`'权利金{v0}'`), which review caught, giving #269. By
 * the time this check was set up, the repo had accumulated 70 of them (#274).
 *
 * Orphan keys aren't just dead data. They make "is this copy still used?"
 * unanswerable at the next copy edit, forcing a repo-wide search; with two
 * similar Chinese strings side by side, you can't tell which one is current.
 *
 * ## How the check works
 *
 * Keys come from **each messages module's `Object.keys()`**, not from regex
 * parsing those .ts files: reformatting the dictionary once would make a text
 * check falsely red, while what's needed here is the fact of "which keys the
 * dictionary has".
 *
 * The reference side scans .ts/.tsx source in `apps/` + `packages/`, **but
 * skips test files** (`*.test.ts` / `*.test.tsx`): a check file mentioning a
 * key would launder it, which is exactly what this gate must prevent.
 *
 * Originally it only said "don't scan the repo-root `tests/`", since web's
 * tests all lived there then. After #324 component tests moved into
 * `apps/web/src/**` and a directory-only exclusion missed them —
 * `option-custom-rules-form.test.tsx` asserts with
 * `t('保本要先有止盈规则…')`, so those keys were vouched for as "referenced" by
 * their own test, and deleting them all from the component would go
 * unreported. The check excludes by **file name**, regardless of directory
 * layout.
 *
 * ## Searching by quoted slug (Issue #213)
 *
 * Back when Chinese text was the key, this did **bare substring** matching on
 * source, so "删" (delete) was vouched for by "删除" (remove), "风险" (risk) by
 * "按风险" (by risk), and "第{v0}档" (tier {v0}) by " 第{v0}档" — the move to
 * slugs turned up dozens of orphans impersonated this way. Slugs now start
 * with the file name (`order-buy`), a different shape from business value
 * literals (`'buy'`), so the check is tightened to **the full quoted slug**:
 * `'order-buy'` isn't vouched for by `'order-buy-short'`.
 *
 * A wrong deletion is caught by typecheck on the spot (`t()`'s key type), so
 * **over-deleting is safe**; a miss (should report but doesn't) is this
 * check's own failure mode.
 *
 * ## Entries kept on purpose
 *
 * The dictionary may keep keys without call sites, but **it must say so**:
 * write `i18n-keep` and a reason in the section comment, and this check skips
 * from that marker to the next section comment (`// —— … ——`). Currently
 * there are two: tpsl.ts's "合约止盈止损策略表单·重构版（已下线）" (perp TP/SL
 * strategy form, redesigned version (retired)) — existing strategies still
 * hold that data, and restoring the entry point or writing a migration needs
 * the translations to compare against the originals; and paper.ts's fee
 * offer, whose only callers are seam halves the generic open-source export
 * drops.
 *
 * The check lives in the repo-root `tests/`: it scans the whole repo (`apps/`
 * + `packages/`) and belongs to no single package; `bun test` already runs in
 * CI's check job, so no extra workflow step is needed (same as
 * `web-i18n-messages.test.ts`).
 */

import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import { account } from '../apps/web/src/i18n/messages/account';
import { apiKey } from '../apps/web/src/i18n/messages/api-key';
import { auth } from '../apps/web/src/i18n/messages/auth';
import { EDITION_MESSAGE_MODULES } from '../apps/web/src/i18n/messages/edition';
import { exchange } from '../apps/web/src/i18n/messages/exchange';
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
import type { Messages } from '../apps/web/src/i18n/messages/types';

/**
 * Keys are taken per module so an error can say which file an orphan is in.
 * Paths are relative to `apps/web/src`.
 *
 * Entries used only by hosted code / TradingView live in their own
 * directories (#900) and are merged in via the module table the edition seam
 * provides: the open-source seam is empty, leaving only the open-source
 * dictionary here — hosted keys are still scanned in the private repo, and in
 * the open-source artifact they don't exist along with their callers, so they
 * never report as orphans.
 */
const MODULES: Record<string, Messages> = {
  'i18n/messages/api-key.ts': apiKey,
  'i18n/messages/account.ts': account,
  'i18n/messages/auth.ts': auth,
  'i18n/messages/exchange.ts': exchange,
  'i18n/messages/markets.ts': markets,
  'i18n/messages/misc.ts': misc,
  'i18n/messages/notify.ts': notify,
  'i18n/messages/oauth.ts': oauth,
  'i18n/messages/option.ts': option,
  'i18n/messages/order.ts': order,
  'i18n/messages/paper.ts': paper,
  'i18n/messages/perp.ts': perp,
  'i18n/messages/positions.ts': positions,
  'i18n/messages/price-alert.ts': priceAlert,
  'i18n/messages/shell.ts': shell,
  'i18n/messages/signup-offer.ts': signupOffer,
  'i18n/messages/tpsl.ts': tpsl,
  'i18n/messages/trade-note.ts': tradeNote,
  ...EDITION_MESSAGE_MODULES,
};

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WEB_SRC = 'apps/web/src';
/**
 * Directories holding dictionaries: the scan must exclude them entirely
 * (otherwise every key proves itself referenced on its own definition line,
 * see the test at the end of the file). Derived from the module table rather
 * than hardcoding i18n/messages — the edition seam's entries live in other
 * directories.
 */
const MESSAGES_DIRS = [
  ...new Set(
    Object.keys(MODULES).map(
      (file) => `${WEB_SRC}/${file.replace(/\/[^/]+$/, '')}`,
    ),
  ),
];

/**
 * How source references a slug: only full quoted literals count (see the file
 * header)
 */
function candidates(key: string): string[] {
  return [`'${key}'`, `"${key}"`, `\`${key}\``];
}

function collectSources(
  dir: string,
  out: { path: string; text: string }[],
): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === 'node_modules' || name === 'dist' || name === 'build')
      continue;
    const posix = p.replaceAll('\\', '/');
    if (MESSAGES_DIRS.some((d) => posix.includes(d))) continue;
    if (statSync(p).isDirectory()) collectSources(p, out);
    // Tests don't count as "referenced" (see the file header): exclude by file
    // name, not directory — component tests live next to the components they
    // test
    else if (name.endsWith('.test.ts') || name.endsWith('.test.tsx')) continue;
    else if (name.endsWith('.ts') || name.endsWith('.tsx'))
      out.push({ path: p, text: readFileSync(p, 'utf8') });
    // The public editions ship lib/vela as compiled .js (#1941): those are
    // real callers. Only files carrying the generator's header count — a
    // bare `.js` rule would sweep in the vendored bundles under public/.
    // Minified output keeps slugs as string literals, which `candidates`
    // already matches.
    else if (name.endsWith('.js')) {
      const text = readFileSync(p, 'utf8');
      if (text.startsWith(GENERATED_JS_HEADER)) out.push({ path: p, text });
    }
  }
}

/** Must match `JS_HEADER` in scripts/oss-export/compile-vela.ts. */
const GENERATED_JS_HEADER = '/*! Hoko — compiled output;';

/**
 * The marker must be **at the start of a comment line** (`// i18n-keep …` or a
 * block comment's ` * i18n-keep …`), not "this line mentions i18n-keep".
 *
 * `includes('i18n-keep')` was tried and fooled itself immediately: that
 * section's comment body has to explain what the marker does, so **that
 * sentence in the body** turned `inKept` on again — delete the leading marker
 * and the check still considered the whole section protected. A sentence like
 * "don't misuse i18n-keep" anywhere else would have the same effect, silently
 * letting a whole section of orphans through.
 */
const KEEP_MARK = /^\s*\*?\s*i18n-keep\b/;

/**
 * Keys in sections marked `i18n-keep` (see the file header). The dictionary
 * files are scanned as text — the marker is a comment, so this is the only way
 * to read it; missing a marker results in a false orphan report, never in
 * letting one through.
 */
function keptKeys(file: string): Set<string> {
  const text = readFileSync(join(ROOT, WEB_SRC, file), 'utf8');
  const kept = new Set<string>();
  let inKept = false;
  for (const line of text.split('\n')) {
    if (KEEP_MARK.test(line)) inKept = true;
    else if (/^ {2}\/\/ —— /.test(line)) inKept = false;
    const m = /^ {2}'([a-z0-9-]+)':/.exec(line);
    if (m?.[1] !== undefined && inKept) kept.add(m[1]);
  }
  return kept;
}

const sources: { path: string; text: string }[] = [];
for (const base of ['apps', 'packages'])
  collectSources(join(ROOT, base), sources);
const blob = sources.map((s) => s.text).join('\n');

// Every key is substring-searched over the whole apps/ + packages/ source
// blob: a couple of seconds locally, 5.46s on a CI runner (release PR #1410),
// past bun's 5s default. The work grows with the dictionary, so the cap is
// generous.
test.skipIf(PAPER_ONLY_BUILD)(
  'the dictionary has no unreferenced keys (intentionally kept ones are marked with i18n-keep)',
  () => {
    const orphans: string[] = [];
    for (const [file, mod] of Object.entries(MODULES)) {
      const kept = keptKeys(file);
      for (const key of Object.keys(mod)) {
        if (kept.has(key)) continue;
        if (candidates(key).some((c) => blob.includes(c))) continue;
        orphans.push(`${file}  ${key}`);
      }
    }
    expect(orphans).toEqual([]);
  },
  30_000,
);

/**
 * The only way the test above can **falsely pass**: the scan reads
 * `messages/` itself too — then every key finds a "reference" on its own
 * definition line, and the check is permanently green without anyone noticing.
 *
 * (The opposite failure needs no test: a wrong path or changed directory
 * layout makes the blob empty, and the test above immediately blows up with
 * two thousand orphans, impossible to miss.)
 */
test('the scan excludes the messages directory itself (otherwise every key would prove its own reference)', () => {
  expect(sources.length).toBeGreaterThan(200);
  for (const dir of MESSAGES_DIRS)
    expect(sources.filter((s) => s.path.includes(dir))).toEqual([]);
});
