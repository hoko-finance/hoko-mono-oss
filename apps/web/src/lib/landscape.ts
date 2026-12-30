/**
 * "Landscape" for the small-screen chart page (#609).
 *
 * Whether it can really rotate depends on the platform:
 * - Android Chrome: the Screen Orientation API's `lock('landscape')`,
 *   **provided fullscreen is already entered** (required by the spec;
 *   calling outside fullscreen is rejected outright), so requestFullscreen
 *   first, then lock;
 * - iPhone (Safari and home-screen PWAs): no `lock`, so web pages can't
 *   rotate the screen; with the user's portrait lock on, physical rotation
 *   does nothing either. Here we **rotate the whole page 90° with CSS**
 *   (`fakeLandscape`, #628).
 *
 *   This approach was rejected in #609 because "TradingView computes drags
 *   from clientX/clientY, so after rotating the page, a horizontal finger
 *   drag moves the chart vertically" — true for elements **in the same
 *   document**; but Advanced Charts renders in its own iframe, the browser
 *   maps the parent page's transform back in, and the iframe gets
 *   coordinates in its own coordinate system. Probed on a real iPhone
 *   (portrait lock on) 2026-09-28: one-finger drag, crosshair, pinch zoom
 *   and in-chart buttons all track the finger. The cost: **same-document
 *   popovers can't be used under fake rotation**: Radix Popover portals to
 *   body and positions against the unrotated viewport, appearing upright
 *   next to a sideways trigger — so the compact bar's contract dropdown
 *   becomes static text under fake rotation.
 *   If the user turns off the lock and physically rotates, the viewport
 *   becomes real landscape, and fake rotation is removed automatically as
 *   `(orientation: portrait)` flips, so it never rotates twice.
 *
 * **enterLandscape must be called in the same call stack as the click**:
 * fullscreen needs user activation, which is lost after one await or inside
 * a useEffect. A click inside TradingView's iframe works too — user
 * activation in a same-origin iframe propagates to the parent page.
 */

type LockableOrientation = ScreenOrientation & {
  lock?: (o: 'landscape') => Promise<void>;
  unlock?: () => void;
};

/**
 * "A real phone": primarily touch + a phone UA. Either alone misjudges — a
 * narrow-window desktop browser isn't a phone (shouldn't lock orientation),
 * and an iPad is touch but wide enough either way, so no need to rotate.
 */
export function isRealPhone(
  env: { coarse: boolean; ua: string } = {
    coarse:
      typeof matchMedia === 'function' &&
      matchMedia('(pointer: coarse)').matches,
    ua: typeof navigator === 'undefined' ? '' : navigator.userAgent,
  },
): boolean {
  return env.coarse && /Android|iPhone|iPod|Mobile/i.test(env.ua);
}

/**
 * `locked`: actually rotated; `manual`: platform unsupported, the user must
 * turn the phone sideways themselves
 */
export type LandscapeResult = 'locked' | 'manual';

/**
 * Max total wait for the fullscreen request plus orientation lock (#628).
 * Some in-app browsers / WebViews neither resolve nor reject
 * requestFullscreen (observed in the Claude desktop app's built-in
 * browser); without a cap this promise hangs forever: neither `manual` nor
 * `locked`, and tapping "横屏" (Landscape) does nothing. A timeout counts as
 * "can't lock" and goes to CSS fake rotation; on real Android devices it
 * settles in tens of milliseconds, nowhere near this line.
 */
const ENTER_TIMEOUT_MS = 1_500;

export async function enterLandscape(
  doc: Document = document,
  orientation: LockableOrientation | undefined = typeof screen === 'undefined'
    ? undefined
    : (screen.orientation as LockableOrientation | undefined),
  timeoutMs: number = ENTER_TIMEOUT_MS,
): Promise<LandscapeResult> {
  if (!orientation?.lock) return 'manual';
  // Issue the fullscreen request synchronously first (this consumes user
  // activation), then wait for it to settle before locking orientation
  const full = doc.fullscreenElement
    ? Promise.resolve()
    : doc.documentElement.requestFullscreen?.();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('enterLandscape: timed out')),
      timeoutMs,
    );
  });
  try {
    await Promise.race([
      (async () => {
        await full;
        await orientation.lock('landscape');
      })(),
      deadline,
    ]);
    return 'locked';
  } catch {
    // Can't lock (browser settings / tablet / user refused): if fullscreen
    // was entered, exit it — don't trap the user in fullscreen
    if (doc.fullscreenElement) await doc.exitFullscreen().catch(() => {});
    return 'manual';
  } finally {
    clearTimeout(timer);
  }
}

export async function exitLandscape(
  doc: Document = document,
  orientation: LockableOrientation | undefined = typeof screen === 'undefined'
    ? undefined
    : (screen.orientation as LockableOrientation | undefined),
): Promise<void> {
  try {
    orientation?.unlock?.();
  } catch {
    // unlock throws on some browsers when never locked; harmless
  }
  if (doc.fullscreenElement) await doc.exitFullscreen().catch(() => {});
}

/**
 * Whether the landscape layout should revert when a system gesture exits
 * fullscreen (Android back button / swipe down) (#619).
 *
 * `entering`: `enterLandscape` hasn't settled. A `fullscreenchange` during
 * this window isn't a user gesture but **us** exiting fullscreen after the
 * orientation lock was rejected (see enterLandscape's catch), and it fires
 * before the promise settles; without excluding it, the layout reverts
 * before `manualRotate` is set — the first tap on "横屏" (Landscape)
 * flashes back to portrait, and only the second works.
 * `manualRotate`: the platform won't rotate (iPhone), fullscreen was never
 * entered, so exit events are none of our business.
 */
export function shouldRevertOnFullscreenChange(s: {
  fullscreenElement: unknown;
  manualRotate: boolean;
  entering: boolean;
}): boolean {
  return !s.fullscreenElement && !s.manualRotate && !s.entering;
}

/**
 * Whether to use CSS fake rotation (#628): the platform won't rotate
 * (`manual`) and the viewport is still portrait. Once the viewport becomes
 * real landscape (the user turned off the lock and rotated physically) it's
 * removed — otherwise it would rotate twice. Narrow desktop windows don't go
 * through enterLandscape; result is undefined, so no fake rotation either.
 */
export function fakeLandscape(s: {
  landscape: boolean;
  result: LandscapeResult | undefined;
  portrait: boolean;
}): boolean {
  return s.landscape && s.result === 'manual' && s.portrait;
}

/**
 * Whether to exit landscape when the viewport orientation changes in
 * landscape mode (#633).
 *
 * Fake rotation is only on while "the viewport is still portrait"; when the
 * user, with the lock off, rotates physically, the viewport becomes real
 * landscape and fake rotation is removed — `fakeLandscape` already handles
 * that half. The other half: rotating back to portrait makes `portrait` true
 * again, and fake rotation would turn on **again**, so the user sees
 * "holding it upright but it's sideways". Going real landscape once and back
 * means exiting landscape, not another round of fake landscape. So in
 * landscape mode, once **real landscape has been seen**, returning to
 * portrait exits, equivalent to tapping "还原" (Restore). Always-locked (real
 * landscape never seen) is unaffected; fake rotation stays as usual.
 */
export function shouldExitOnPortrait(s: {
  landscape: boolean;
  portrait: boolean;
  sawRealLandscape: boolean;
}): boolean {
  return s.landscape && s.portrait && s.sawRealLandscape;
}

/**
 * How the full-page chart's panel sits on the screen: filling it, or rotated
 * a quarter turn for fake landscape.
 *
 * `transition-none` is load-bearing (2026-12-30). ModalSheet's `duration-200`
 * is meant for its slide-in animation, but it also sets
 * `transition-duration`, and `transition-property` defaults to `all`: leaving
 * fake landscape switched the layout to portrait at once while the
 * `transform` took another 200ms to turn back. Vela re-measures once, on the
 * resize, with `getBoundingClientRect` — of a box still lying on its side —
 * so its canvases stayed 457×375 in a 375×457 plot: no price axis, and a gap
 * under the chart until the next resize. Entering goes through the same
 * transition, so both placements turn it off.
 */
export function chartSheetPlacement(fake: boolean): string {
  return fake
    ? 'transition-none fixed top-0 left-0 origin-top-left pr-[env(safe-area-inset-top,0px)] pl-[env(safe-area-inset-bottom,0px)] [transform:rotate(-90deg)_translateX(-100%)]'
    : 'transition-none absolute inset-0 h-auto w-auto pr-[env(safe-area-inset-right,0px)] pl-[env(safe-area-inset-left,0px)]';
}
