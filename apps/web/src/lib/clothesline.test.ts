import { describe, expect, test } from 'bun:test';
import {
  CLUSTER_GAP,
  COMPACT_CARD_W,
  clotheslineLayout,
  isDesktopAutoHide,
  isIpad,
  NAV_CARD_W,
  ROPE_EDGE_Y,
  ROPE_SAG,
  ropeY,
  TOOL_INSET,
  TOOL_SIZE,
  topBarAutoHideMode,
} from './clothesline';

describe('ropeY', () => {
  test('edges sit at the edge height, the middle sags fully', () => {
    expect(ropeY(0, 1440)).toBe(ROPE_EDGE_Y);
    expect(ropeY(1440, 1440)).toBe(ROPE_EDGE_Y);
    expect(ropeY(720, 1440)).toBe(ROPE_EDGE_Y + ROPE_SAG);
  });

  test('symmetric and clamped outside the window', () => {
    expect(ropeY(300, 1440)).toBeCloseTo(ropeY(1140, 1440));
    expect(ropeY(-50, 1440)).toBe(ROPE_EDGE_Y);
    expect(ropeY(2000, 1440)).toBe(ROPE_EDGE_Y);
  });
});

describe('clotheslineLayout', () => {
  test('wide window: nav centred, tools at the right end', () => {
    const l = clotheslineLayout(1440, 5, 4);
    expect(l.cardW).toBe(NAV_CARD_W);
    expect(l.navX[2]).toBe(720);
    const lastTool = l.toolX[3] ?? 0;
    expect(lastTool + TOOL_SIZE / 2).toBe(1440 - TOOL_INSET);
    const navRight = (l.navX[4] ?? 0) + NAV_CARD_W / 2;
    const toolLeft = (l.toolX[0] ?? 0) - TOOL_SIZE / 2;
    expect(toolLeft - navRight).toBeGreaterThanOrEqual(CLUSTER_GAP);
    expect(l.right).toBe(1440 - TOOL_INSET);
  });

  test('narrow window: one centred row of smaller cards, no overlap', () => {
    const l = clotheslineLayout(900, 5, 4);
    expect(l.cardW).toBe(COMPACT_CARD_W);
    const navRight = (l.navX[4] ?? 0) + COMPACT_CARD_W / 2;
    const toolLeft = (l.toolX[0] ?? 0) - TOOL_SIZE / 2;
    expect(toolLeft - navRight).toBe(CLUSTER_GAP);
    expect(l.left).toBeGreaterThanOrEqual(16);
    expect((l.left + l.right) / 2).toBeCloseTo(450);
  });

  test('without tools the nav stays centred', () => {
    const l = clotheslineLayout(1200, 4, 0);
    expect(l.toolX).toEqual([]);
    expect(((l.navX[1] ?? 0) + (l.navX[2] ?? 0)) / 2).toBe(600);
  });
});

describe('isDesktopAutoHide', () => {
  const env = (overrides: Record<string, boolean>) => (q: string) =>
    overrides[q] ?? true;

  test('wide + mouse, installed app or browser tab alike (#1767)', () => {
    expect(isDesktopAutoHide(env({}))).toBe(true);
    // display-mode is no longer asked at all
    expect(
      isDesktopAutoHide(env({ '(display-mode: standalone)': false })),
    ).toBe(true);
  });

  test('a narrow window or a touch screen is not', () => {
    expect(isDesktopAutoHide(env({ '(min-width: 768px)': false }))).toBe(false);
    expect(
      isDesktopAutoHide(env({ '(hover: hover) and (pointer: fine)': false })),
    ).toBe(false);
  });

  test('an unknown answer (no matchMedia) counts as no', () => {
    expect(isDesktopAutoHide(() => undefined)).toBe(false);
  });
});

describe('isIpad', () => {
  const IPAD_DESKTOP_UA =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15';
  test('an iPad, including one claiming to be a Mac', () => {
    expect(isIpad('Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)', 5)).toBe(
      true,
    );
    expect(isIpad(IPAD_DESKTOP_UA, 5)).toBe(true);
  });
  test('a real Mac, an iPhone or an Android tablet is not', () => {
    expect(isIpad(IPAD_DESKTOP_UA, 0)).toBe(false);
    expect(isIpad('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)', 5)).toBe(false);
    expect(isIpad('Mozilla/5.0 (Linux; Android 14; SM-X910)', 10)).toBe(false);
  });
});

describe('topBarAutoHideMode', () => {
  const all = () => true;
  const without =
    (...off: string[]) =>
    (q: string) =>
      !off.includes(q);

  test('desktop with a mouse, browser tab or installed app (#1767)', () => {
    expect(topBarAutoHideMode({ matches: all, ipad: false })).toBe('desktop');
    expect(
      topBarAutoHideMode({
        matches: without('(display-mode: standalone)'),
        ipad: false,
      }),
    ).toBe('desktop');
  });

  test('iPad md-wide, home-screen app or Safari tab, touch or trackpad alike', () => {
    expect(
      topBarAutoHideMode({
        matches: without(
          '(hover: hover) and (pointer: fine)',
          '(display-mode: standalone)',
        ),
        ipad: true,
      }),
    ).toBe('ipad');
    expect(topBarAutoHideMode({ matches: all, ipad: true })).toBe('ipad');
  });

  test('an iPad narrower than md (mini portrait) is neither', () => {
    expect(
      topBarAutoHideMode({
        matches: without('(min-width: 768px)'),
        ipad: true,
      }),
    ).toBeNull();
  });

  test('a phone or other touch screen that is not an iPad stays out', () => {
    expect(
      topBarAutoHideMode({
        matches: without('(hover: hover) and (pointer: fine)'),
        ipad: false,
      }),
    ).toBeNull();
    expect(
      topBarAutoHideMode({
        matches: without(
          '(min-width: 768px)',
          '(hover: hover) and (pointer: fine)',
        ),
        ipad: false,
      }),
    ).toBeNull();
  });
});
