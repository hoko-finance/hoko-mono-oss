import type { Lang } from '@/i18n';
import { PAPER_ICON } from '@/lib/product-brand';
import { manifestFile } from '@/lib/pwa-manifest';

/**
 * The paper host's `<head>` (#1926): title, favicons, iOS home-screen icon
 * and title, and the manifest link.
 *
 * index.html is shared by both origins and carries the live values; it
 * can't branch (an inline script would need 'unsafe-inline' in the hosted
 * CSP, see public/boot.js), so the paper host rewrites them at startup,
 * before the first render (the paper host's boot hook, host-edition.tsx,
 * called from main.tsx). By then the parser has seen the whole `<head>`,
 * including the manifest `<link>` vite-plugin-pwa injects.
 *
 * What gets read when:
 * - the tab title and favicon follow the DOM live;
 * - Chrome / Edge read the manifest when installing (and re-fetch it on
 *   launch), so the repointed link is what they install — paper's own
 *   name and icons, as a separate app (its own origin);
 * - iOS reads `apple-touch-icon` / `apple-mobile-web-app-title` from the
 *   DOM at the moment of "Add to Home Screen", i.e. after this ran.
 *
 * Never called on the live host in live mode: its `<head>` is index.html as
 * written. The language-dependent manifest swap after startup is
 * useApplyLang's (hooks/use-lang.ts), through the same `manifestFile`.
 *
 * A live host switched to paper (epic #2346) passes `installIdentity:
 * false`: the tab title and favicons still say paper (they're what tells
 * the user which mode the tab is in), but the manifest link, the iOS
 * home-screen icon and title stay live. Those are the installed app's
 * identity and belong to the origin: Chrome re-reads the manifest on launch
 * and would rename an installed live app to paper, and "Add to Home Screen"
 * from a switched tab still installs the live terminal.
 */
export function applyPaperDocument(
  doc: Document,
  opts: {
    title: string;
    shortName: string;
    lang: Lang;
    installIdentity?: boolean;
  },
): void {
  doc.title = opts.title;
  const set = (selector: string, attr: string, value: string) => {
    for (const el of doc.querySelectorAll(selector))
      el.setAttribute(attr, value);
  };
  set('link[rel="icon"][type="image/svg+xml"]', 'href', PAPER_ICON.svg);
  set('link[rel="icon"][type="image/png"]', 'href', PAPER_ICON.favicon32);
  if (opts.installIdentity === false) return;
  set('link[rel="apple-touch-icon"]', 'href', PAPER_ICON.appleTouch);
  set('meta[name="apple-mobile-web-app-title"]', 'content', opts.shortName);
  // Absent in dev (no PWA registered): nothing to repoint
  set('link[rel="manifest"]', 'href', `/${manifestFile(opts.lang, true)}`);
}
