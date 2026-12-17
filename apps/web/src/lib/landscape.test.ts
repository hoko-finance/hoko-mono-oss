import { describe, expect, test } from 'bun:test';
import {
  enterLandscape,
  exitLandscape,
  fakeLandscape,
  isRealPhone,
  shouldExitOnPortrait,
  shouldRevertOnFullscreenChange,
} from './landscape';

/**
 * Phone landscape (#609). Real rotation can only be verified on a device;
 * here stubs lock down three things that are easy to get backwards: the
 * fullscreen request must be sent **synchronously** (it consumes user
 * activation), orientation lock comes after fullscreen, and if locking fails,
 * fullscreen is exited.
 */

function fakeDoc() {
  const log: string[] = [];
  const doc = {
    fullscreenElement: null as unknown,
    documentElement: {
      requestFullscreen: () => {
        log.push('requestFullscreen');
        doc.fullscreenElement = {};
        return Promise.resolve();
      },
    },
    exitFullscreen: () => {
      log.push('exitFullscreen');
      doc.fullscreenElement = null;
      return Promise.resolve();
    },
  };
  return { doc: doc as unknown as Document, log };
}

describe('isRealPhone', () => {
  test('only touch + phone UA counts; narrow desktop windows and iPads do not', () => {
    const iphone =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148';
    const android = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile Safari';
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
    const ipad = 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)';
    expect(isRealPhone({ coarse: true, ua: iphone })).toBe(true);
    expect(isRealPhone({ coarse: true, ua: android })).toBe(true);
    expect(isRealPhone({ coarse: false, ua: mac })).toBe(false);
    expect(isRealPhone({ coarse: false, ua: iphone })).toBe(false);
    expect(isRealPhone({ coarse: true, ua: ipad })).toBe(false);
  });
});

describe('enterLandscape', () => {
  test('orientation lock supported (Android): requests fullscreen synchronously, then locks landscape', async () => {
    const { doc, log } = fakeDoc();
    const orientation = {
      lock: async (o: string) => {
        log.push(`lock:${o}`);
      },
    } as unknown as ScreenOrientation;
    const p = enterLandscape(doc, orientation);
    // Not awaited yet: the fullscreen request must already be sent, or user
    // activation expires
    expect(log).toEqual(['requestFullscreen']);
    expect(await p).toBe('locked');
    expect(log).toEqual(['requestFullscreen', 'lock:landscape']);
  });

  test('no lock (iPhone): no fullscreen, the user rotates manually', async () => {
    const { doc, log } = fakeDoc();
    expect(await enterLandscape(doc, {} as ScreenOrientation)).toBe('manual');
    expect(await enterLandscape(doc, undefined)).toBe('manual');
    expect(log).toEqual([]);
  });

  test('lock fails: exits the fullscreen already entered, never trapping the user in fullscreen', async () => {
    const { doc, log } = fakeDoc();
    const orientation = {
      lock: async () => {
        throw new Error('NotSupportedError');
      },
    } as unknown as ScreenOrientation;
    expect(await enterLandscape(doc, orientation)).toBe('manual');
    expect(log).toEqual(['requestFullscreen', 'exitFullscreen']);
  });

  // #628: in-app browsers / WebViews may neither resolve nor reject
  // requestFullscreen
  test('fullscreen request never settles: timeout treated as lock failure, returns manual instead of hanging forever', async () => {
    const { doc, log } = fakeDoc();
    doc.documentElement.requestFullscreen = () => {
      log.push('requestFullscreen');
      return new Promise<void>(() => {});
    };
    const orientation = {
      lock: async (o: string) => {
        log.push(`lock:${o}`);
      },
    } as unknown as ScreenOrientation;
    expect(await enterLandscape(doc, orientation, 20)).toBe('manual');
    // Fullscreen was never entered (never settled), so don't exit it
    expect(log).toEqual(['requestFullscreen']);
  });

  test('exit: unlocks orientation and exits fullscreen', async () => {
    const { doc, log } = fakeDoc();
    (doc as unknown as { fullscreenElement: unknown }).fullscreenElement = {};
    await exitLandscape(doc, {
      unlock: () => log.push('unlock'),
    } as unknown as ScreenOrientation);
    expect(log).toEqual(['unlock', 'exitFullscreen']);
  });
});

// #619: orientation lock rejected → we exit fullscreen ourselves →
// fullscreenchange fires before enterLandscape settles; that event must not
// be taken as a user gesture reverting the landscape layout (the first tap
// would flash back to portrait, and only the second would work)
describe('shouldRevertOnFullscreenChange', () => {
  test('exiting fullscreen while enterLandscape is in flight does not revert the layout', () => {
    expect(
      shouldRevertOnFullscreenChange({
        fullscreenElement: null,
        manualRotate: false,
        entering: true,
      }),
    ).toBe(false);
  });
  test('only a user-gesture fullscreen exit after settling reverts; manual mode (iPhone) never entered fullscreen, so no revert either', () => {
    expect(
      shouldRevertOnFullscreenChange({
        fullscreenElement: null,
        manualRotate: false,
        entering: false,
      }),
    ).toBe(true);
    expect(
      shouldRevertOnFullscreenChange({
        fullscreenElement: {},
        manualRotate: false,
        entering: false,
      }),
    ).toBe(false);
    expect(
      shouldRevertOnFullscreenChange({
        fullscreenElement: null,
        manualRotate: true,
        entering: false,
      }),
    ).toBe(false);
  });
});

// #628: CSS fake rotation under iPhone portrait lock — only on when "the
// platform won't rotate + the viewport is still portrait"
describe('fakeLandscape', () => {
  test('manual + portrait viewport → fake rotation; real landscape arrived / locked / narrow desktop window → no fake rotation', () => {
    expect(
      fakeLandscape({ landscape: true, result: 'manual', portrait: true }),
    ).toBe(true);
    expect(
      fakeLandscape({ landscape: true, result: 'manual', portrait: false }),
    ).toBe(false);
    expect(
      fakeLandscape({ landscape: true, result: 'locked', portrait: true }),
    ).toBe(false);
    expect(
      fakeLandscape({ landscape: true, result: undefined, portrait: true }),
    ).toBe(false);
    expect(
      fakeLandscape({ landscape: false, result: 'manual', portrait: true }),
    ).toBe(false);
  });
});

// #633: lock off → fake landscape → physically rotated (real landscape) →
// back to portrait should exit landscape rather than fake-rotate again
describe('shouldExitOnPortrait', () => {
  test('viewport back to portrait after real landscape was seen → exit; fake rotation all along (never saw real landscape) → keep', () => {
    expect(
      shouldExitOnPortrait({
        landscape: true,
        portrait: true,
        sawRealLandscape: true,
      }),
    ).toBe(true);
    expect(
      shouldExitOnPortrait({
        landscape: true,
        portrait: true,
        sawRealLandscape: false,
      }),
    ).toBe(false);
    // Still in real landscape / not in landscape mode: neither exits
    expect(
      shouldExitOnPortrait({
        landscape: true,
        portrait: false,
        sawRealLandscape: true,
      }),
    ).toBe(false);
    expect(
      shouldExitOnPortrait({
        landscape: false,
        portrait: true,
        sawRealLandscape: true,
      }),
    ).toBe(false);
  });
});
