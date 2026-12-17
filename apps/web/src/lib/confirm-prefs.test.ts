import { describe, expect, test } from 'bun:test';
import { CONFIRM_PREFS_KEY, type ConfirmPrefsDoc } from '@hoko/schemas';
import {
  CONFIRM_DEFAULTS,
  type ConfirmAction,
  EMPTY_CONFIRM_PREFS,
  LOCKED_CONFIRM_ACTIONS,
  needsConfirm,
  needsRiskNotice,
  pullConfirmPrefs,
  resolveConfirmPrefs,
  type ToggleableConfirmAction,
  toggleConfirm,
  turnOffAcked,
  withAcked,
  withConfirm,
} from './confirm-prefs';
import type { RemoteChartStore } from './vela/chart-persistence';

/**
 * Trade confirmation toggles (#1039): the check, defaults, the three
 * non-toggleable actions, and how pulling from the server works
 */

const TOGGLEABLE = Object.keys(CONFIRM_DEFAULTS) as ToggleableConfirmAction[];

describe('needsConfirm', () => {
  test('defaults: the contract order panel and the chart draft line do not confirm (status quo), everything else confirms', () => {
    for (const a of TOGGLEABLE) {
      expect(needsConfirm(EMPTY_CONFIRM_PREFS, a)).toBe(
        a !== 'perp-order-panel' && a !== 'chart-pick-line',
      );
    }
  });

  test('the three non-optional items are always true: a stored false is ignored', () => {
    expect([...LOCKED_CONFIRM_ACTIONS].sort()).toEqual([
      'cancel-all',
      'cancel-stop-loss',
      'reverse',
    ]);
    const forged: ConfirmPrefsDoc = {
      confirm: Object.fromEntries(
        LOCKED_CONFIRM_ACTIONS.map((a) => [a, false]),
      ),
      acked: [...LOCKED_CONFIRM_ACTIONS],
    };
    for (const a of LOCKED_CONFIRM_ACTIONS) {
      expect(needsConfirm(forged, a)).toBe(true);
      expect(needsConfirm(EMPTY_CONFIRM_PREFS, a)).toBe(true);
    }
  });

  test('user settings win, in both directions', () => {
    let doc = withConfirm(EMPTY_CONFIRM_PREFS, 'cancel-order', false);
    expect(needsConfirm(doc, 'cancel-order')).toBe(false);
    // Other actions are unaffected
    expect(needsConfirm(doc, 'close-all')).toBe(true);
    doc = withConfirm(doc, 'perp-order-panel', true);
    expect(needsConfirm(doc, 'perp-order-panel')).toBe(true);
    doc = withConfirm(doc, 'cancel-order', true);
    expect(needsConfirm(doc, 'cancel-order')).toBe(true);
  });

  test('setting back to the default is also stored explicitly: if the default changes later, a hand-picked choice does not flip', () => {
    const doc = withConfirm(EMPTY_CONFIRM_PREFS, 'close-all', true);
    expect(doc.confirm['close-all']).toBe(true);
  });

  test('every ConfirmAction item is either optional or non-optional (the settings page lists everything from these two tables)', () => {
    const all: ConfirmAction[] = [...TOGGLEABLE, ...LOCKED_CONFIRM_ACTIONS];
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBe(12);
  });
});

describe('risk notice: shown once the first time each item is turned off', () => {
  test('shown if never seen, not again once seen; other items still show it', () => {
    expect(needsRiskNotice(EMPTY_CONFIRM_PREFS, 'cancel-order')).toBe(true);
    const doc = withAcked(EMPTY_CONFIRM_PREFS, 'cancel-order');
    expect(needsRiskNotice(doc, 'cancel-order')).toBe(false);
    expect(needsRiskNotice(doc, 'close-all')).toBe(true);
    // Recording it again doesn't store it again
    expect(withAcked(doc, 'cancel-order')).toBe(doc);
  });
});

describe('toggleConfirm: flipping a switch in settings', () => {
  test('the first turn-off needs the risk notice; after confirming it turns off and is remembered; no notice on later turn-offs', () => {
    expect(toggleConfirm(EMPTY_CONFIRM_PREFS, 'cancel-order', false)).toBe(
      'ask',
    );
    const off = turnOffAcked(EMPTY_CONFIRM_PREFS, 'cancel-order');
    expect(needsConfirm(off, 'cancel-order')).toBe(false);
    const on = toggleConfirm(off, 'cancel-order', true);
    if (on === null || on === 'ask') throw new Error('打开不该提示');
    expect(needsConfirm(on, 'cancel-order')).toBe(true);
    const offAgain = toggleConfirm(on, 'cancel-order', false);
    if (offAgain === null || offAgain === 'ask')
      throw new Error('看过不再提示');
    expect(needsConfirm(offAgain, 'cancel-order')).toBe(false);
  });

  test('turning on (including contract orders, unconfirmed by default) shows no notice; non-optional ones cannot be flipped', () => {
    const r = toggleConfirm(EMPTY_CONFIRM_PREFS, 'perp-order-panel', true);
    expect(
      r !== null && r !== 'ask' && needsConfirm(r, 'perp-order-panel'),
    ).toBe(true);
    for (const a of LOCKED_CONFIRM_ACTIONS) {
      expect(toggleConfirm(EMPTY_CONFIRM_PREFS, a, false)).toBeNull();
    }
  });
});

describe('resolveConfirmPrefs', () => {
  test('an unrecognized blob counts as never set (all defaults)', () => {
    for (const raw of [null, undefined, 'x', [], { confirm: 1 }, {}]) {
      expect(resolveConfirmPrefs(raw)).toEqual(EMPTY_CONFIRM_PREFS);
    }
  });

  test('unknown actions are preserved: an older frontend changing another switch does not wipe items added by a newer frontend', () => {
    const raw = {
      confirm: { 'future-action': false, 'cancel-order': false },
      acked: ['future-action'],
    };
    const doc = withConfirm(resolveConfirmPrefs(raw), 'close-all', false);
    expect(doc.confirm['future-action']).toBe(false);
    expect(doc.acked).toEqual(['future-action']);
  });
});

function fakeRemote(opts: {
  server?: unknown;
  pending?: boolean;
  fail?: boolean;
}): RemoteChartStore & { writes: unknown[] } {
  const writes: unknown[] = [];
  return {
    writes,
    async read(keys) {
      if (opts.fail) throw new Error('offline');
      const m = new Map<string, unknown>();
      if (opts.server !== undefined && keys.includes(CONFIRM_PREFS_KEY)) {
        m.set(CONFIRM_PREFS_KEY, opts.server);
      }
      return m;
    },
    write(_key, value) {
      writes.push(value);
    },
    pending: () => opts.pending === true,
    flush() {},
  };
}

describe('pullConfirmPrefs: cross-device sync', () => {
  const off = withConfirm(EMPTY_CONFIRM_PREFS, 'cancel-order', false);

  test('server has a value: server wins (turned off on another device means off here too)', async () => {
    const remote = fakeRemote({ server: off });
    expect(
      await pullConfirmPrefs(remote, EMPTY_CONFIRM_PREFS, () => true),
    ).toEqual(off);
    expect(remote.writes).toEqual([]);
  });

  test('unsynced local changes: local wins and is resent, not overwritten by the stale server value', async () => {
    const remote = fakeRemote({ server: EMPTY_CONFIRM_PREFS, pending: true });
    expect(await pullConfirmPrefs(remote, off, () => true)).toBeUndefined();
    expect(remote.writes).toEqual([off]);
  });

  test('user changed something during the pull: the pulled value does not overwrite it', async () => {
    const remote = fakeRemote({ server: off });
    expect(
      await pullConfirmPrefs(remote, EMPTY_CONFIRM_PREFS, () => false),
    ).toBeUndefined();
  });

  test('offline: keeps local, writes nothing', async () => {
    const remote = fakeRemote({ fail: true });
    expect(await pullConfirmPrefs(remote, off, () => true)).toBeUndefined();
    expect(remote.writes).toEqual([]);
  });

  test('server has nothing: local settings are uploaded once; nothing written when local is empty too', async () => {
    const a = fakeRemote({});
    expect(await pullConfirmPrefs(a, off, () => true)).toBeUndefined();
    expect(a.writes).toEqual([off]);
    const b = fakeRemote({});
    await pullConfirmPrefs(b, EMPTY_CONFIRM_PREFS, () => true);
    expect(b.writes).toEqual([]);
  });
});
