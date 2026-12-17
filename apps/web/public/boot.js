// First-screen synchronous script: loaded by index.html as a plain
// <script src> before the entry module (blocks parsing, runs before every
// module). It used to be an inline script in index.html; it moved out so the
// site CSP's script-src can be just 'self', with no 'unsafe-inline' and no
// sha256 either — change one character of an inline script and its hash
// changes, and in enforce mode the script silently doesn't run, with no error
// at all. The CSP itself is set by the hosted site's nginx.
//
// The filename has no hash (public/ is copied as is), so nginx groups it with
// sw.js / index.html as not browser-cacheable; the PWA precache swaps it with
// each new version by content revision.

// 1) Turn off Zod 4's JIT. The CSP has no 'unsafe-eval', and Zod probes eval
//    with `Function('')` as soon as it **constructs** an object schema
//    (triggered when module-level schema definitions load). When blocked it
//    falls back to interpretation on its own, with no functional impact, but
//    every page load leaves a script-src 'eval' violation report that drowns
//    out the ones worth looking at. zod reads globalThis.__zod_globalConfig at
//    load, so it must be set before any module — a z.config() in the entry
//    module is already too late (the modules it imports evaluate first).
globalThis.__zod_globalConfig = Object.assign(
  globalThis.__zod_globalConfig || {},
  { jitless: true },
);

// 2) iOS viewport zoom lock (Issue #212). The static meta has no
//    maximum-scale / user-scalable=no: Android Chrome and embedded WebViews
//    honor both, which stops users from zooming the 11~13px market numbers
//    and liquidation prices (WCAG 1.4.4). iOS needs them for one thing only —
//    suppressing "focusing an input with font-size < 16px auto-zooms the page
//    and never zooms back"; and iOS Safari has ignored both for pinch zoom
//    since iOS 10, so adding them back **on iOS only** costs nothing in
//    accessibility.
//    Note: the written-back string must contain "maximum-scale=1.0," —
//    hooks/use-standalone-viewport.ts relies on that substring for the PWA
//    first-frame viewport calibration (locked by src/viewport-meta.test.ts).
(() => {
  const ua = navigator.userAgent;
  // Since iPadOS 13 the UA claims Macintosh; touch points tell iPad apart
  // from a real Mac
  const ios =
    /iP(hone|ad|od)/.test(ua) ||
    (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  if (!ios) return;
  // 3) Mark the iOS home-screen app on <html>, synchronously, so the static
  //    status-bar band in index.html (styled in src/index.css) is there on
  //    the very first frame — see the comment on that band. A data attribute,
  //    not a class: the theme code owns <html>'s class list.
  if (navigator.standalone === true) {
    document.documentElement.setAttribute('data-ios-standalone', '');
  }
  const meta = document.querySelector('meta[name="viewport"]');
  if (meta) {
    meta.content =
      'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover';
  }
})();
