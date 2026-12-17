import { describe, expect, test } from 'bun:test';
import {
  clampFloatPos,
  clampFloatRect,
  RESIZE_DIRS,
  type Rect,
  type ResizeDir,
  resizeCursor,
  resizeRect,
} from './geometry';

/**
 * The floating window rules (#2083): drag clamping (shared with the
 * quick-order popover, whose own cases stay in quick-trade.test.ts) and
 * resizing from the eight grips.
 */

const MIN = { width: 360, height: 280 };
/** Viewport below a 48px top bar, above a status bar at 900 */
const AREA = { left: 0, top: 48, width: 1440, height: 852 };
const START: Rect = { x: 400, y: 200, width: 600, height: 500 };

const right = (r: Rect) => r.x + r.width;
const bottom = (r: Rect) => r.y + r.height;

describe('resizeRect: each of the eight grips', () => {
  const cases: [ResizeDir, number, number, Rect][] = [
    // edges: only their own axis, the opposite edge fixed
    ['e', 40, 99, { x: 400, y: 200, width: 640, height: 500 }],
    ['w', -40, 99, { x: 360, y: 200, width: 640, height: 500 }],
    ['s', 99, 30, { x: 400, y: 200, width: 600, height: 530 }],
    ['n', 99, -30, { x: 400, y: 170, width: 600, height: 530 }],
    // corners: both axes
    ['se', 40, 30, { x: 400, y: 200, width: 640, height: 530 }],
    ['sw', -40, 30, { x: 360, y: 200, width: 640, height: 530 }],
    ['ne', 40, -30, { x: 400, y: 170, width: 640, height: 530 }],
    ['nw', -40, -30, { x: 360, y: 170, width: 640, height: 530 }],
  ];
  for (const [dir, dx, dy, want] of cases) {
    test(`${dir} by (${dx}, ${dy})`, () => {
      expect(resizeRect(START, dir, dx, dy, AREA, MIN)).toEqual(want);
    });
  }

  test('dragging the left / top edge keeps the right / bottom edge where it was', () => {
    for (const d of [-100, -10, 10, 100]) {
      const r = resizeRect(START, 'nw', d, d, AREA, MIN);
      expect(right(r)).toBe(right(START));
      expect(bottom(r)).toBe(bottom(START));
    }
  });
});

describe('resizeRect: the minimum', () => {
  test('shrunk to 360 × 280 it stops; dragging further in changes nothing', () => {
    for (const dir of RESIZE_DIRS) {
      const atMin = resizeRect(
        START,
        dir,
        inward(dir).x * 5000,
        inward(dir).y * 5000,
        AREA,
        MIN,
      );
      const further = resizeRect(
        START,
        dir,
        inward(dir).x * 9000,
        inward(dir).y * 9000,
        AREA,
        MIN,
      );
      expect(further).toEqual(atMin);
      if (dir.includes('e') || dir.includes('w')) {
        expect(atMin.width).toBe(MIN.width);
      }
      if (dir.includes('n') || dir.includes('s')) {
        expect(atMin.height).toBe(MIN.height);
      }
    }
  });

  test('…and the opposite edge stays put (the window doesn’t slide)', () => {
    const w = resizeRect(START, 'w', 5000, 0, AREA, MIN);
    expect(right(w)).toBe(right(START));
    expect(w.x).toBe(right(START) - MIN.width);
    const n = resizeRect(START, 'n', 0, 5000, AREA, MIN);
    expect(bottom(n)).toBe(bottom(START));
    expect(n.y).toBe(bottom(START) - MIN.height);
    const e = resizeRect(START, 'e', -5000, 0, AREA, MIN);
    expect(e.x).toBe(START.x);
    const s = resizeRect(START, 's', 0, -5000, AREA, MIN);
    expect(s.y).toBe(START.y);
  });

  test('from the minimum it can still grow', () => {
    const small = { x: 400, y: 200, ...MIN };
    expect(resizeRect(small, 'se', 50, 40, AREA, MIN)).toEqual({
      x: 400,
      y: 200,
      width: 410,
      height: 320,
    });
  });
});

describe('resizeRect: the visible area', () => {
  test('the moving edge stops at the area’s edge', () => {
    expect(resizeRect(START, 'e', 5000, 0, AREA, MIN).width).toBe(
      1440 - START.x,
    );
    expect(resizeRect(START, 's', 0, 5000, AREA, MIN)).toMatchObject({
      y: 200,
      height: 900 - 200,
    });
    // not under the top bar
    expect(resizeRect(START, 'n', 0, -5000, AREA, MIN)).toMatchObject({
      y: 48,
      height: bottom(START) - 48,
    });
    expect(resizeRect(START, 'w', -5000, 0, AREA, MIN)).toMatchObject({
      x: 0,
      width: right(START),
    });
  });
});

describe('clampFloatRect: a stored box fitted to this viewport', () => {
  test('a size below the minimum is pulled back up', () => {
    expect(
      clampFloatRect({ x: 10, y: 60, width: 100, height: 50 }, AREA, MIN),
    ).toEqual({ x: 10, y: 60, width: 360, height: 280 });
  });

  test('a size larger than the area is cut to it, and the box moved inside', () => {
    expect(
      clampFloatRect({ x: 300, y: 10, width: 3000, height: 2000 }, AREA, MIN),
    ).toEqual({ x: 0, y: 48, width: 1440, height: 852 });
  });

  test('a box dragged off-screen in a bigger window comes back into view', () => {
    const r = clampFloatRect(
      { x: 2400, y: 1300, width: 600, height: 500 },
      AREA,
      MIN,
    );
    expect(r).toEqual({ x: 1440 - 600, y: 900 - 500, width: 600, height: 500 });
  });

  test('an area smaller than the minimum: the minimum wins, pinned top-left', () => {
    const tiny = { left: 0, top: 48, width: 300, height: 200 };
    expect(
      clampFloatRect({ x: 50, y: 90, width: 500, height: 400 }, tiny, MIN),
    ).toEqual({ x: 0, y: 48, width: 360, height: 280 });
  });
});

test('clampFloatPos: relative to an anchor, the area can start at negative coordinates', () => {
  const bounds = { left: -200, top: -60, width: 1000, height: 700 };
  const size = { width: 300, height: 100 };
  expect(clampFloatPos({ x: -999, y: -999 }, bounds, size)).toEqual({
    x: -200,
    y: -60,
  });
  expect(clampFloatPos({ x: 5000, y: 5000 }, bounds, size)).toEqual({
    x: 500,
    y: 540,
  });
});

test('each grip has the cursor of its direction', () => {
  expect(RESIZE_DIRS.map(resizeCursor)).toEqual([
    'ns-resize',
    'ns-resize',
    'ew-resize',
    'ew-resize',
    'nesw-resize',
    'nwse-resize',
    'nwse-resize',
    'nesw-resize',
  ]);
});

/** The direction that shrinks the box for a grip */
function inward(dir: ResizeDir): { x: number; y: number } {
  return {
    x: dir.includes('e') ? -1 : dir.includes('w') ? 1 : 0,
    y: dir.includes('s') ? -1 : dir.includes('n') ? 1 : 0,
  };
}
