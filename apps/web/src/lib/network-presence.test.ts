import { describe, expect, test } from 'bun:test';
import { createNetworkPresence, OFFLINE_GRACE_MS } from './network-presence';

/** A presence with hand-run timers and a recovery counter */
function harness() {
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let next = 1;
  let recovered = 0;
  let changes = 0;
  const p = createNetworkPresence({
    onRecover: () => {
      recovered += 1;
    },
    schedule: (fn, ms) => {
      const id = next++;
      timers.set(id, { fn, ms });
      return id;
    },
    cancel: (id) => timers.delete(id),
  });
  p.subscribe(() => {
    changes += 1;
  });
  const elapse = () => {
    for (const [id, t] of [...timers]) {
      timers.delete(id);
      t.fn();
    }
  };
  return {
    p,
    timers,
    elapse,
    recovered: () => recovered,
    changes: () => changes,
  };
}

describe('network presence (#2340)', () => {
  test('starting online shows nothing and recovers nothing', () => {
    const h = harness();
    h.p.update(true);
    h.p.update(true);
    expect(h.p.offline()).toBe(false);
    expect(h.timers.size).toBe(0);
    expect(h.recovered()).toBe(0);
  });

  test('a lost connection shows the screen after the grace, not before', () => {
    const h = harness();
    h.p.update(false);
    expect(h.p.offline()).toBe(false);
    expect([...h.timers.values()].map((t) => t.ms)).toEqual([OFFLINE_GRACE_MS]);
    h.elapse();
    expect(h.p.offline()).toBe(true);
    expect(h.changes()).toBe(1);
  });

  test('repeated "offline" reports arm one timer only', () => {
    const h = harness();
    h.p.update(false);
    h.p.update(false);
    expect(h.timers.size).toBe(1);
    h.elapse();
    h.p.update(false);
    expect(h.timers.size).toBe(0);
  });

  test('back online: the screen goes and recovery runs once', () => {
    const h = harness();
    h.p.update(false);
    h.elapse();
    h.p.update(true);
    h.p.update(true);
    expect(h.p.offline()).toBe(false);
    expect(h.recovered()).toBe(1);
    expect(h.changes()).toBe(2);
  });

  test('a blip shorter than the grace never shows the screen, but still recovers', () => {
    const h = harness();
    h.p.update(false);
    h.p.update(true);
    expect(h.timers.size).toBe(0);
    expect(h.p.offline()).toBe(false);
    expect(h.changes()).toBe(0);
    expect(h.recovered()).toBe(1);
  });

  test('disposed: the pending timer goes and later reports do nothing', () => {
    const h = harness();
    h.p.update(false);
    h.p.dispose();
    expect(h.timers.size).toBe(0);
    h.p.update(true);
    expect(h.recovered()).toBe(0);
  });
});
