import { describe, expect, test } from 'bun:test';
import { LANGS } from '../i18n/lang';
import {
  DEFAULT_MANIFEST_LANG,
  localizedManifest,
  MANIFEST_FILE,
  manifestFile,
  manifestIcons,
  PAPER_MANIFEST_FILE,
  paperManifest,
} from './pwa-manifest';

describe('PWA manifest localization', () => {
  /**
   * vite-plugin-pwa only knows one filename (manifestFilename), and the
   * `<link>` it injects points to that one by default; at runtime useApplyLang
   * rewrites href per language. If the per-language filenames collide,
   * switching language is a no-op — the context menu is always the same
   * language, with no error whatsoever.
   */
  test('one per language, with distinct file names', () => {
    const files = LANGS.map((l) => MANIFEST_FILE[l]);
    expect(new Set(files).size).toBe(LANGS.length);
    for (const f of files)
      expect(f).toMatch(/^manifest(\.[a-z]+)?\.webmanifest$/);
  });

  test('shortcuts in every language point to the same pages, only the names differ', () => {
    const urls = LANGS.map((l) =>
      localizedManifest(l).shortcuts.map((s) => s.url),
    );
    for (const u of urls) expect(u).toEqual(urls[0] ?? []);
    expect(localizedManifest('zh').shortcuts.map((s) => s.name)).toEqual([
      '期权',
      '合约',
      '通知',
    ]);
    expect(localizedManifest('en').shortcuts.map((s) => s.name)).toEqual([
      'Options',
      'Perps',
      'Notifications',
    ]);
  });

  /**
   * The default one holds `manifest.webmanifest`: installed apps and old
   * index.html files in the SW cache all point to that URL; moving it away
   * makes them read a 404 or another language. The default is English.
   */
  test('the default is the English one, keeping the old manifest.webmanifest address', () => {
    expect(DEFAULT_MANIFEST_LANG).toBe('en');
    expect(MANIFEST_FILE[DEFAULT_MANIFEST_LANG]).toBe('manifest.webmanifest');
  });
});

/**
 * The paper host's manifests (#1926): emitted by the same build next to the
 * live ones, the page repoints `<link rel="manifest">` on the paper host.
 * The live ones must not change at all.
 */
describe('paper manifest', () => {
  test('live: file names, icons and shortcuts as before', () => {
    for (const l of LANGS)
      expect(manifestFile(l, false)).toBe(MANIFEST_FILE[l]);
    expect(manifestIcons().map((i) => [i.src, i.sizes, i.purpose])).toEqual([
      ['/pwa-192.png', '192x192', 'any'],
      ['/pwa-512.png', '512x512', 'any'],
      ['/pwa-maskable-512.png', '512x512', 'maskable'],
    ]);
    expect(localizedManifest('en').description).toBe(
      localizedManifest('en', false).description,
    );
  });

  test('paper: its own files, never colliding with a live one', () => {
    const files = LANGS.map((l) => manifestFile(l, true));
    expect(files).toEqual(LANGS.map((l) => PAPER_MANIFEST_FILE[l]));
    expect(new Set([...files, ...Object.values(MANIFEST_FILE)]).size).toBe(
      LANGS.length * 2,
    );
    for (const f of files)
      expect(f).toMatch(/^manifest-paper(\.[a-z]+)?\.webmanifest$/);
  });

  test('paper: name, short name, paper icons, no options shortcut', () => {
    expect(paperManifest('en').name).toBe('Hoko Paper Trading');
    expect(paperManifest('zh').name).toBe('Hoko 模拟交易');
    for (const l of LANGS) {
      const m = paperManifest(l);
      expect(m.short_name).toBe('Hoko Terminal');
      expect(m.icons.map((i) => i.src)).toEqual([
        '/paper-pwa-192.png',
        '/paper-pwa-512.png',
        '/paper-pwa-maskable-512.png',
      ]);
      // Same sizes / purposes as the live set
      expect(m.icons.map((i) => [i.sizes, i.purpose])).toEqual(
        manifestIcons().map((i) => [i.sizes, i.purpose]),
      );
      expect(m.shortcuts.map((s) => s.url)).toEqual([
        '/perps',
        '/notifications',
      ]);
      expect(m.description).not.toBe(localizedManifest(l).description);
    }
  });
});
