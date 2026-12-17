import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { renderHook } from '@testing-library/react';
import { setupDom } from '../test/dom';
import { useStandaloneViewportFix } from './use-standalone-viewport';

setupDom();

/** requestAnimationFrame driven by hand: `flush()` runs one frame */
function manualFrames() {
  let queue = new Map<number, FrameRequestCallback>();
  let id = 0;
  const raf = globalThis.requestAnimationFrame;
  const caf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => {
    queue.set(++id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (h) => {
    queue.delete(h);
  };
  return {
    flush() {
      const run = queue;
      queue = new Map();
      for (const cb of run.values()) cb(0);
    },
    restore() {
      globalThis.requestAnimationFrame = raf;
      globalThis.cancelAnimationFrame = caf;
    },
  };
}

describe('useStandaloneViewportFix', () => {
  let frames: ReturnType<typeof manualFrames>;
  const ua = navigator.userAgent;

  beforeEach(() => {
    Object.defineProperty(navigator, 'standalone', {
      value: true,
      configurable: true,
    });
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
      configurable: true,
    });
    window.scrollTo = () => {};
    frames = manualFrames();
  });

  afterEach(() => {
    frames.restore();
    Object.defineProperty(navigator, 'standalone', {
      value: undefined,
      configurable: true,
    });
    Object.defineProperty(navigator, 'userAgent', {
      value: ua,
      configurable: true,
    });
    document.documentElement.style.minHeight = '';
  });

  test('two nudges in one frame still put the original min-height back', () => {
    const view = renderHook(() => useStandaloneViewportFix());
    frames.flush(); // the first-frame nudge stretches
    // pageshow and a timer landing before the restore frame
    window.dispatchEvent(new Event('pageshow'));
    window.dispatchEvent(new Event('pageshow'));
    expect(document.documentElement.style.minHeight).not.toBe('');
    frames.flush();
    expect(document.documentElement.style.minHeight).toBe('');
    view.unmount();
  });

  test('unmounting mid-stretch puts the min-height back too', () => {
    const view = renderHook(() => useStandaloneViewportFix());
    frames.flush();
    expect(document.documentElement.style.minHeight).not.toBe('');
    view.unmount();
    expect(document.documentElement.style.minHeight).toBe('');
  });
});
