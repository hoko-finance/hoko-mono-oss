import { afterEach, expect, test } from 'bun:test';
import { clampFloatRect } from '@/lib/floating/geometry';
import {
  defaultPlaybookFloatRect,
  PLAYBOOK_FLOAT_KEY,
  PLAYBOOK_FLOAT_MIN,
  readPlaybookFloatRect,
  writePlaybookFloatRect,
} from './playbook-float-rect';

/**
 * The playbook window's stored box (#2083): kept per device, and never
 * trusted as is — a missing / broken / unreadable value falls back to the
 * default, and a valid one is still fitted to the viewport.
 */

const had = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
afterEach(() => {
  if (had) Object.defineProperty(globalThis, 'localStorage', had);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

function fakeStorage(init: Record<string, string> = {}) {
  const data = new Map(Object.entries(init));
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
    },
  });
  return data;
}

test('round-trips through localStorage', () => {
  const data = fakeStorage();
  writePlaybookFloatRect({ x: 10, y: 60, width: 500, height: 400 });
  expect(JSON.parse(data.get(PLAYBOOK_FLOAT_KEY) ?? '')).toEqual({
    x: 10,
    y: 60,
    width: 500,
    height: 400,
  });
  expect(readPlaybookFloatRect()).toEqual({
    x: 10,
    y: 60,
    width: 500,
    height: 400,
  });
});

test('missing, malformed or unreadable: null (the default box is used)', () => {
  fakeStorage();
  expect(readPlaybookFloatRect()).toBeNull();
  fakeStorage({ [PLAYBOOK_FLOAT_KEY]: '{not json' });
  expect(readPlaybookFloatRect()).toBeNull();
  fakeStorage({ [PLAYBOOK_FLOAT_KEY]: '{"x":1,"y":2,"width":"wide"}' });
  expect(readPlaybookFloatRect()).toBeNull();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get: () => {
      throw new Error('denied');
    },
  });
  expect(readPlaybookFloatRect()).toBeNull();
  // writing where storage is denied doesn't throw either
  writePlaybookFloatRect({ x: 0, y: 0, width: 400, height: 300 });
});

test('a stored size under the minimum is pulled back to it', () => {
  fakeStorage({
    [PLAYBOOK_FLOAT_KEY]: '{"x":100,"y":80,"width":120,"height":90}',
  });
  const area = { left: 0, top: 48, width: 1440, height: 852 };
  const stored = readPlaybookFloatRect();
  expect(stored).not.toBeNull();
  if (!stored) return;
  expect(clampFloatRect(stored, area, PLAYBOOK_FLOAT_MIN)).toEqual({
    x: 100,
    y: 80,
    width: 360,
    height: 280,
  });
});

test('first open: top right of the area, within it', () => {
  const area = { left: 0, top: 48, width: 1440, height: 852 };
  const r = defaultPlaybookFloatRect(area);
  expect(r.x + r.width).toBe(1440 - 24);
  expect(r.y).toBe(48 + 24);
  expect(r.width).toBeGreaterThanOrEqual(PLAYBOOK_FLOAT_MIN.width);
  expect(r.height).toBeGreaterThanOrEqual(PLAYBOOK_FLOAT_MIN.height);
});
