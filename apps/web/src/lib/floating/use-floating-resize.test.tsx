import { expect, mock, test } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { setupDom } from '../../test/dom';
import type { Rect } from './geometry';
import { useFloatingResize } from './use-floating-resize';

/**
 * Resizing from a grip (#2083): the box follows the pointer live, the store
 * is written once on release (and not at all for a press that changed
 * nothing). The geometry itself is geometry.test.ts's.
 */

setupDom();

const RECT: Rect = { x: 100, y: 100, width: 500, height: 400 };
const AREA = { left: 0, top: 0, width: 1200, height: 800 };
const MIN = { width: 360, height: 280 };

function pointer(x: number, y: number): ReactPointerEvent<HTMLElement> {
  return {
    button: 0,
    pointerId: 1,
    clientX: x,
    clientY: y,
    currentTarget: { setPointerCapture: () => {} },
    preventDefault: () => {},
    stopPropagation: () => {},
  } as unknown as ReactPointerEvent<HTMLElement>;
}

function mount() {
  const onCommit = mock((_: Rect) => {});
  const hook = renderHook(() =>
    useFloatingResize({ rect: RECT, bounds: AREA, min: MIN, onCommit }),
  );
  return { ...hook, onCommit };
}

test('the west grip: live box while dragging, one commit on release', () => {
  const { result, onCommit } = mount();
  expect(result.current.grip('w').style.cursor).toBe('ew-resize');
  act(() => result.current.grip('w').onPointerDown(pointer(100, 300)));
  act(() => result.current.grip('w').onPointerMove(pointer(60, 300)));
  expect(result.current.live).toEqual({ ...RECT, x: 60, width: 540 });
  // way past the minimum: stops there, right edge where it was
  act(() => result.current.grip('w').onPointerMove(pointer(900, 300)));
  expect(result.current.live).toEqual({ ...RECT, x: 240, width: 360 });
  expect(onCommit).not.toHaveBeenCalled();
  act(() => result.current.grip('w').onPointerUp(pointer(900, 300)));
  expect(result.current.live).toBeNull();
  expect(onCommit).toHaveBeenCalledTimes(1);
  expect(onCommit.mock.calls[0]?.[0]).toEqual({ ...RECT, x: 240, width: 360 });
});

test('a press that changes nothing writes nothing', () => {
  const { result, onCommit } = mount();
  act(() => result.current.grip('se').onPointerDown(pointer(600, 500)));
  act(() => result.current.grip('se').onPointerUp(pointer(600, 500)));
  expect(onCommit).not.toHaveBeenCalled();
});
