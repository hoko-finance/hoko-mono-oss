import { describe, expect, test } from 'bun:test';
import { AlertToastSlots, maxAlertToasts } from './alert-toasts';

describe('AlertToastSlots', () => {
  test('a later firing of the same alert refreshes its toast', () => {
    const s = new AlertToastSlots();
    const first = s.place('a', 4);
    expect(first.update).toBe(false);
    const again = s.place('a', 4);
    expect(again).toEqual({ toastId: first.toastId, update: true, evict: [] });
    expect(s.shown()).toEqual([first.toastId]);
  });

  test('past the cap the least recently fired toast closes', () => {
    const s = new AlertToastSlots();
    const a = s.place('a', 2).toastId;
    const b = s.place('b', 2).toastId;
    // `a` fires again: now `b` is the oldest
    s.place('a', 2);
    const c = s.place('c', 2);
    expect(c.evict).toEqual([b]);
    expect(s.shown()).toEqual([a, c.toastId]);
    // `b` fires again after its eviction: a new toast, evicting `a`
    const b2 = s.place('b', 2);
    expect(b2.update).toBe(false);
    expect(b2.toastId).not.toBe(b);
    expect(b2.evict).toEqual([a]);
  });

  test('a dismissed toast frees its slot, and the next firing gets a new id', () => {
    const s = new AlertToastSlots();
    const a = s.place('a', 2).toastId;
    s.place('b', 2);
    s.closed(a);
    const again = s.place('a', 2);
    expect(again.update).toBe(false);
    expect(again.evict).toEqual([]);
    // Not the old id: the library would drop a toast whose id is still in
    // its map during the old one's exit animation
    expect(again.toastId).not.toBe(a);
  });

  test('the cap shrinking (rotating to mobile) evicts down to it', () => {
    const s = new AlertToastSlots();
    for (const id of ['a', 'b', 'c', 'd']) s.place(id, 4);
    const e = s.place('e', 2);
    expect(e.evict).toHaveLength(3);
    expect(s.shown()).toHaveLength(2);
  });

  test('caps follow the app breakpoint', () => {
    expect(maxAlertToasts(true)).toBe(2);
    expect(maxAlertToasts(false)).toBe(4);
  });
});
