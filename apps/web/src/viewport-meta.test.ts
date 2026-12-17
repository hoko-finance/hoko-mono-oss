import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The viewport's two locks (maximum-scale / user-scalable=no) may appear only
 * in the iOS branch (Issue #212). Once the static meta carries them, Android
 * Chrome and embedded WebViews honor them and users can't zoom the 11~13px
 * market numbers (WCAG 1.4.4); once the iOS branch loses the
 * "maximum-scale=1.0," substring, the PWA first-frame viewport calibration in
 * hooks/use-standalone-viewport.ts silently stops working (it matches on the
 * substring and writes it back as is). Both are source-level checks invisible
 * in the browser, so they're locked here.
 */
const html = readFileSync(join(import.meta.dir, '..', 'index.html'), 'utf8');
// The iOS branch used to be an inline script in index.html; moved to
// public/boot.js for the site CSP
const boot = readFileSync(
  join(import.meta.dir, '..', 'public', 'boot.js'),
  'utf8',
);

const staticMeta = (() => {
  const m = html.match(/<meta\s+name="viewport"\s+content="([^"]*)"\s*\/?>/);
  if (!m?.[1]) throw new Error('index.html 里找不到 viewport meta');
  return m[1];
})();

const iosContent = (() => {
  // That string in the script is the content the iOS branch writes back
  const m = boot.match(/meta\.content\s*=\s*\n?\s*'([^']*)'/);
  if (!m?.[1])
    throw new Error('public/boot.js 里找不到 iOS 分支的 viewport 字符串');
  return m[1];
})();

describe('viewport meta (#212)', () => {
  test('the static meta has no zoom lock: Android / desktop keep pinch zoom', () => {
    expect(staticMeta).toContain('width=device-width');
    expect(staticMeta).toContain('viewport-fit=cover');
    expect(staticMeta).not.toContain('maximum-scale');
    expect(staticMeta).not.toContain('user-scalable');
  });

  test('the iOS branch has the zoom lock and keeps the substring the PWA first-frame calibration relies on', () => {
    expect(iosContent).toContain('user-scalable=no');
    expect(iosContent).toContain('viewport-fit=cover');
    // Matches includes('maximum-scale=1.0,') in use-standalone-viewport.ts
    expect(iosContent).toContain('maximum-scale=1.0,');
  });

  test('the hook still matches on the same substring', () => {
    const hook = readFileSync(
      join(import.meta.dir, 'hooks', 'use-standalone-viewport.ts'),
      'utf8',
    );
    expect(hook).toContain("includes('maximum-scale=1.0,')");
  });
});

/**
 * The hosted site's CSP (set by nginx) allows only 'self' in script-src: any
 * inline script in index.html silently doesn't run in
 * enforce mode — first-screen synchronous logic such as the iOS input zoom
 * fix and Zod's eval probe quietly breaks, invisible in the UI. All
 * first-screen synchronous scripts go in public/boot.js.
 */
describe('index.html and CSP', () => {
  // The comments also mention <script>; strip them first
  const code = html.replace(/<!--[\s\S]*?-->/g, '');

  test('no inline scripts', () => {
    const scripts = [
      ...code.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g),
    ];
    for (const [, attrs, body] of scripts) {
      expect(attrs).toContain('src=');
      expect(body?.trim()).toBe('');
    }
  });

  test('boot.js loads as a synchronous script before the entry module', () => {
    const tag = code.match(/<script\b[^>]*src="\/boot\.js"[^>]*>/)?.[0];
    expect(tag).toBeDefined();
    expect(tag).not.toMatch(/type="module"|\bdefer\b|\basync\b/);
    expect(code.indexOf('/boot.js')).toBeLessThan(
      code.indexOf('type="module"'),
    );
    expect(boot).toContain('jitless: true');
  });
});
