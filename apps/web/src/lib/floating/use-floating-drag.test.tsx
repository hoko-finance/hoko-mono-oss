import { describe, expect, mock, test } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { setupDom } from '../../test/dom';
import type { Pos } from './geometry';
import { useFloatingDrag } from './use-floating-drag';

/**
 * The shared drag hook (#2083; the quick-order popover and the playbook
 * window both use it): what's shown is clamped, the store is written once
 * on release and only after a real move.
 */

setupDom();

const SIZE = { width: 300, height: 200 };

function pointer(
  x: number,
  y: number,
  extra: Partial<{ button: number; pointerId: number }> = {},
): ReactPointerEvent<HTMLElement> {
  return {
    button: 0,
    pointerId: 1,
    clientX: x,
    clientY: y,
    currentTarget: { setPointerCapture: () => {} },
    ...extra,
  } as unknown as ReactPointerEvent<HTMLElement>;
}

function mount(stored: Pos | null, onCommit = mock((_: Pos) => {})) {
  const elRef = { current: null };
  const hook = renderHook(
    ({ s }: { s: Pos | null }) =>
      useFloatingDrag({
        elRef,
        stored: s,
        fallback: () => ({ x: 40, y: 30 }),
        size: SIZE,
        onCommit,
      }),
    { initialProps: { s: stored } },
  );
  return { ...hook, onCommit };
}

const view = () => ({
  width: document.documentElement.clientWidth || window.innerWidth,
  height: window.innerHeight,
});

describe('useFloatingDrag', () => {
  test('never dragged: the fallback; stored: the stored position', () => {
    expect(mount(null).result.current.pos).toEqual({ x: 40, y: 30 });
    expect(mount({ x: 100, y: 120 }).result.current.pos).toEqual({
      x: 100,
      y: 120,
    });
  });

  test('a stored position off-screen is pulled back into view', () => {
    const { width, height } = view();
    const { result } = mount({ x: 9000, y: -50 });
    expect(result.current.pos).toEqual({ x: width - SIZE.width, y: 0 });
    expect(result.current.bounds).toMatchObject({ left: 0, top: 0, height });
  });

  test('a drag follows the pointer and commits once, on release', () => {
    const { result, onCommit } = mount({ x: 100, y: 100 });
    act(() => result.current.handle.onPointerDown(pointer(110, 105)));
    act(() => result.current.handle.onPointerMove(pointer(160, 145)));
    expect(result.current.dragging).toBe(true);
    expect(result.current.pos).toEqual({ x: 150, y: 140 });
    act(() => result.current.handle.onPointerMove(pointer(210, 185)));
    expect(onCommit).not.toHaveBeenCalled();
    act(() => result.current.handle.onPointerUp(pointer(210, 185)));
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit.mock.calls[0]?.[0]).toEqual({ x: 200, y: 180 });
    expect(result.current.dragging).toBe(false);
  });

  test('dragged past the edge: shown and committed clamped', () => {
    const { width, height } = view();
    const { result, onCommit } = mount({ x: 100, y: 100 });
    act(() => result.current.handle.onPointerDown(pointer(100, 100)));
    act(() => result.current.handle.onPointerMove(pointer(9000, 9000)));
    const edge = { x: width - SIZE.width, y: height - SIZE.height };
    expect(result.current.pos).toEqual(edge);
    act(() => result.current.handle.onPointerUp(pointer(9000, 9000)));
    expect(onCommit.mock.calls[0]?.[0]).toEqual(edge);
  });

  test('a click on the handle (no real move) writes nothing', () => {
    const { result, onCommit } = mount({ x: 100, y: 100 });
    act(() => result.current.handle.onPointerDown(pointer(110, 110)));
    act(() => result.current.handle.onPointerMove(pointer(111, 111)));
    act(() => result.current.handle.onPointerUp(pointer(111, 111)));
    expect(onCommit).not.toHaveBeenCalled();
  });

  test('other buttons and other pointers are ignored', () => {
    const { result, onCommit } = mount({ x: 100, y: 100 });
    act(() =>
      result.current.handle.onPointerDown(pointer(110, 110, { button: 2 })),
    );
    expect(result.current.dragging).toBe(false);
    act(() => result.current.handle.onPointerDown(pointer(110, 110)));
    act(() =>
      result.current.handle.onPointerMove(pointer(300, 300, { pointerId: 2 })),
    );
    expect(result.current.pos).toEqual({ x: 100, y: 100 });
    act(() =>
      result.current.handle.onPointerUp(pointer(300, 300, { pointerId: 2 })),
    );
    expect(result.current.dragging).toBe(true);
    act(() => result.current.handle.onPointerCancel(pointer(110, 110)));
    expect(result.current.dragging).toBe(false);
    expect(onCommit).not.toHaveBeenCalled();
  });

  test('the area starts below the app top bar', () => {
    const header = document.createElement('div');
    header.setAttribute('data-app-header', '');
    header.getBoundingClientRect = () =>
      ({ bottom: 48, top: 0, left: 0, right: 0, height: 48 }) as DOMRect;
    document.body.append(header);
    try {
      const { result } = mount({ x: 10, y: 0 });
      expect(result.current.pos).toEqual({ x: 10, y: 48 });
    } finally {
      header.remove();
    }
  });
});
