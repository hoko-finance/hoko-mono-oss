import { afterEach, expect, mock, test } from 'bun:test';
import {
  FOCUS_TTL_MS,
  onDrawingFocusRequest,
  requestDrawingFocus,
  resetDrawingFocus,
  takeDrawingFocus,
} from './focus';
import { T0 } from './test-fixtures';

/** The panel's "select this drawing" hand-off to the chart (#2024) */

afterEach(resetDrawingFocus);

const REQ = {
  env: 'live',
  symbol: 'ETH-USDT-PERP',
  drawingId: 'dw-3',
} as const;
const has =
  (...ids: string[]) =>
  (id: string) =>
    ids.includes(id);

test('taken once the chart shows that contract and holds the drawing', () => {
  const cb = mock(() => {});
  onDrawingFocusRequest(cb);
  requestDrawingFocus(REQ, T0);
  expect(cb).toHaveBeenCalledTimes(1);
  // Still on the old contract, which has its own dw-3: not that one
  expect(
    takeDrawingFocus({ env: 'live', symbol: 'BTC-USDT-PERP' }, has('dw-3'), T0),
  ).toBeUndefined();
  // New contract, drawings not swapped in yet
  expect(
    takeDrawingFocus({ env: 'live', symbol: 'ETH-USDT-PERP' }, has(), T0),
  ).toBeUndefined();
  expect(
    takeDrawingFocus(
      { env: 'live', symbol: 'ETH-USDT-PERP' },
      has('dw-3'),
      T0 + 1,
    ),
  ).toBe('dw-3');
  // Consumed
  expect(
    takeDrawingFocus({ env: 'live', symbol: 'ETH-USDT-PERP' }, has('dw-3'), T0),
  ).toBeUndefined();
});

test('the other environment never matches', () => {
  requestDrawingFocus(REQ, T0);
  expect(
    takeDrawingFocus({ env: 'demo', symbol: 'ETH-USDT-PERP' }, has('dw-3'), T0),
  ).toBeUndefined();
});

test('expires: an old request must not select a line later', () => {
  requestDrawingFocus(REQ, T0);
  expect(
    takeDrawingFocus(
      { env: 'live', symbol: 'ETH-USDT-PERP' },
      has('dw-3'),
      T0 + FOCUS_TTL_MS + 1,
    ),
  ).toBeUndefined();
});
