import { useEffect } from 'react';
import { LANG_TAG, useLang } from '@/i18n';
import { IS_PAPER_HOST } from '@/lib/paper-mode';
import { manifestFile } from '@/lib/pwa-manifest';

/**
 * Applies the language choice to the DOM (`<html lang>`).
 *
 * The hard-coded `lang="zh-CN"` in index.html is only the first-paint
 * default. This one attribute affects more than the "which language"
 * metadata: browsers pick word-breaking rules and default fonts from it (an
 * English UI tagged `zh-CN` lays out English in a Chinese font), screen
 * readers pick pronunciation from it, and the translate bar decides whether
 * to pop up based on it.
 *
 * The PWA manifest is also swapped here for the current language's copy: the
 * shortcut names in the Dock / desktop icon context menu live in the
 * manifest, and when the browser installs or updates the app it reads the
 * one `<link rel="manifest">` points to at that moment (why not one manifest
 * with multiple languages: see lib/pwa-manifest.ts). In dev, with no PWA
 * registered, the page has no such `<link>` and nothing happens.
 *
 * Like useApplyTheme, it must be mounted **outside** the login guard: the
 * login page and terms page are both outside Layout.
 */
export function useApplyLang(): void {
  const lang = useLang();
  useEffect(() => {
    document.documentElement.lang = LANG_TAG[lang];
    const manifest = document.querySelector<HTMLLinkElement>(
      'link[rel="manifest"]',
    );
    // The paper host reads its own set (#1926, lib/host-document.ts). By
    // host, not trading mode: the manifest is the installed app's identity,
    // and a live host switched to paper (epic #2346) is still the live app —
    // pointing it at the paper manifest would rename an installed live PWA
    const href = `/${manifestFile(lang, IS_PAPER_HOST)}`;
    if (manifest && manifest.getAttribute('href') !== href)
      manifest.setAttribute('href', href);
  }, [lang]);
}
