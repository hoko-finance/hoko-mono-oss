import { useEffect } from 'react';

/**
 * iOS standalone mode after "Add to Home Screen" (PWA), as opposed to opening
 * in a Safari tab
 */
function isIosStandalone(): boolean {
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    // iOS Safari still doesn't report display-mode; only this private
    // property exists
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  const ua = navigator.userAgent;
  // Since iPadOS 13 the UA claims Macintosh; only the touch point count tells
  // an iPad from a real Mac
  const ios =
    /iP(hone|ad|od)/.test(ua) ||
    (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  return standalone && ios;
}

/**
 * Smooths out the viewport misalignment on the first frame of an iOS home
 * screen PWA launch.
 *
 * Symptom: right after opening the app the bottom tab bar sits too high;
 * switching tabs once and back fixes it.
 *
 * Real-device timeline (iPhone 430x932, measured with temporary diagnostics in
 * `dd16716`; the code is deleted, see that commit to reproduce): during the
 * first ~200ms of launch `innerHeight` is **873** (= 932 − 59, exactly missing
 * the top safe area) while `env()` is **0** on all four sides — i.e.
 * `viewport-fit=cover` hasn't taken effect yet; only later does it jump to
 * `inner 932 / env 59/34`. `screenY` stays 0 throughout, so the missing 59px
 * is at the **bottom**: the tab bar fixed at `bottom:0` sticks to the bottom
 * edge of a viewport 59px shorter than the screen and looks like it's
 * floating. Before the fix it could stay stuck at 873 for over 15 seconds
 * (diagnostics read 873 still at t=15134); it doesn't fix itself.
 *
 * Three actions stacked; the first two were dead ends, kept because they cost
 * nothing:
 * ① **Only forcing a reflow** (change a layout property, then read geometry
 *    synchronously): no effect; the reflow still uses the miscomputed
 *    viewport.
 * ② **Changing the viewport meta to force a recompute** (maximum-scale
 *    1.0↔1.01; initial-scale stays 1.0 throughout, so no visual change): no
 *    effect.
 * ③ **Actually scrolling**: works. WebKit only recalibrates the viewport on
 *    **scroll**, and ①'s 1px changed back within the same frame produces no
 *    scroll at all. So first stretch the document tall enough to be
 *    scrollable, scroll out 1px, and scroll back next frame. This is also why
 *    the user manually "switching tabs once and back" cures it: page height
 *    changed, scroll position moved. With this in place calibration completes
 *    within 209ms.
 *
 * Timing: first frame, 300ms and 1200ms cover the splash screen fade-out and
 * the switch completing later on slow devices; one frame after `resize`
 * covers that switch itself and rotation; `pageshow` covers returning from
 * the background (iOS reuses the same page). Never runs outside iOS
 * standalone mode.
 */
export function useStandaloneViewportFix(): void {
  useEffect(() => {
    if (!isIosStandalone()) return;
    let restore = 0;
    let unscroll = 0;
    /**
     * The document's own min-height while a stretch is pending (null = not
     * stretched). Read only by the first nudge of a stretch: a second one in
     * the same frame (pageshow and a timer together) would otherwise read
     * the stretched value, cancel the first restore and put the stretch
     * back — leaving the page 240px taller for good
     */
    let unstretched: string | null = null;
    const unstretch = () => {
      if (unstretched === null) return;
      window.scrollTo(0, 0);
      document.documentElement.style.minHeight = unstretched;
      unstretched = null;
    };
    const nudge = () => {
      // ① Force WebKit to recompute the **viewport** (not a reflow): only
      //    triggers when content actually changes.
      //    This substring exists only on iOS: index.html's inline script
      //    injects it by UA, Android's meta doesn't have it (#212), and this
      //    hook only runs in iOS standalone mode anyway.
      const meta = document.querySelector<HTMLMetaElement>(
        'meta[name="viewport"]',
      );
      if (meta?.content.includes('maximum-scale=1.0,')) {
        const base = meta.content;
        meta.content = base.replace(
          'maximum-scale=1.0,',
          'maximum-scale=1.01,',
        );
        cancelAnimationFrame(restore);
        restore = requestAnimationFrame(() => {
          meta.content = base;
        });
      }
      // ② Actually scroll. A 1px reflow changed back within the same frame
      //    doesn't count: WebKit only recalibrates the viewport on **scroll**,
      //    so first stretch the document tall enough to be scrollable, scroll
      //    out 1px, then next frame scroll back and remove the stretch. The
      //    user never sees this 1px.
      const el = document.documentElement;
      unstretched ??= el.style.minHeight;
      el.style.minHeight = `${window.innerHeight + 240}px`;
      window.scrollTo(0, 1);
      cancelAnimationFrame(unscroll);
      unscroll = requestAnimationFrame(unstretch);
    };
    // After the viewport size changes (the fullscreen switch at launch,
    // rotation), nudge once more on the **next frame**: the faulty pass is
    // WebKit's own computation during that resize, so wait for it to settle
    let pending = 0;
    const nudgeNextFrame = () => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(nudge);
    };
    nudgeNextFrame();
    const timers = [setTimeout(nudge, 300), setTimeout(nudge, 1200)];
    window.addEventListener('resize', nudgeNextFrame);
    window.addEventListener('pageshow', nudge);
    return () => {
      cancelAnimationFrame(restore);
      cancelAnimationFrame(unscroll);
      cancelAnimationFrame(pending);
      unstretch();
      for (const t of timers) clearTimeout(t);
      window.removeEventListener('resize', nudgeNextFrame);
      window.removeEventListener('pageshow', nudge);
    };
  }, []);
}
