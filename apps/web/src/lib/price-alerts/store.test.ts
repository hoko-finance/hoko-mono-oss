import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { PriceAlert } from '@hoko/schemas';
import { setupDom } from '../../test/dom';
import { useFiringLogStore } from './log';
import {
  applyFiredAlert,
  clearEndedAlerts,
  createPriceAlert,
  loadPriceAlerts,
  pausePriceAlert,
  priceAlertsBackupKey,
  priceAlertsKey,
  priceAlertsV1Key,
  rearmPriceAlert,
  removeByDrawing,
  removePriceAlert,
  restorePriceAlerts,
  resumePriceAlert,
  serverPatchOf,
  setPriceAlertsTransport,
  updateLineAnchors,
  updatePriceAlert,
  usePriceAlertsStore,
} from './store';
import { fakeServer, newAlert, settle, T0 } from './test-fixtures';

setupDom();

/**
 * The page's copy of the server's alerts (#2025, #2066): changes show at
 * once and go to the server in order; a refused one reloads the server's
 * list; the phase-1 browser list is imported once.
 */

const USER = 'did:privy:alice';
const state = () => usePriceAlertsStore.getState().alerts;

const ANCHORS = [
  { time: T0, price: '100' },
  { time: T0 + 60_000, price: '110' },
];
const SCOPE = { env: 'live', symbol: 'BTC-USDT-PERP' } as const;
const lineInput = (drawingId = 'd1') =>
  newAlert({
    target: {
      kind: 'line',
      drawingId,
      tool: 'trendline',
      anchors: ANCHORS,
      extend: { left: false, right: true },
      scale: 'linear',
    },
  });

let server: ReturnType<typeof fakeServer>;
let warn: ReturnType<typeof spyOn>;
beforeEach(async () => {
  localStorage.clear();
  warn = spyOn(console, 'warn').mockImplementation(() => {});
  server = fakeServer();
  setPriceAlertsTransport(server.transport);
  await loadPriceAlerts(USER);
});
afterEach(async () => {
  warn.mockRestore();
  await loadPriceAlerts(null);
});

describe('writes: local at once, then the server, in order', () => {
  test('create shows the alert now and stores it on the server', async () => {
    const a = createPriceAlert(newAlert(), T0);
    expect(a?.status).toBe('active');
    expect(state().map((x) => x.id)).toEqual([a?.id ?? '']);
    await settle();
    expect(server.rows.get(a?.id ?? '')).toMatchObject({ status: 'active' });
  });

  test('a create and the edit right after reach the server in that order', async () => {
    const a = createPriceAlert(newAlert(), T0);
    if (!a) throw new Error('create');
    expect(updatePriceAlert(a.id, { name: 'Breakout' }, T0)).toBe(true);
    expect(pausePriceAlert(a.id)).toBe(true);
    await settle();
    expect(server.calls.filter((c) => c !== 'list')).toEqual([
      'create',
      'patch',
      'pause',
    ]);
    expect(server.rows.get(a.id)).toMatchObject({
      name: 'Breakout',
      status: 'paused',
    });
  });

  test('input the schema rejects is refused here and never sent', async () => {
    expect(
      createPriceAlert(newAlert({ condition: 'enterChannel' }), T0),
    ).toBeUndefined();
    await settle();
    expect(server.calls).not.toContain('create');
  });

  test('a write the server refuses reloads the server list', async () => {
    const a = createPriceAlert(newAlert(), T0);
    await settle();
    server.state.fail = true;
    expect(removePriceAlert(a?.id ?? '')).toBe(true);
    expect(state()).toHaveLength(0);
    await settle();
    server.state.fail = false;
    await settle();
    // Not deleted on the server: back on the page
    expect(state().map((x) => x.id)).toEqual([a?.id ?? '']);
  });

  test('pause / resume / re-arm apply only where they make sense', async () => {
    const a = createPriceAlert(newAlert(), T0);
    if (!a) throw new Error('create');
    expect(resumePriceAlert(a.id)).toBe(false);
    expect(pausePriceAlert(a.id)).toBe(true);
    expect(rearmPriceAlert(a.id)).toBe(false);
    expect(resumePriceAlert(a.id)).toBe(true);
    await settle();
    expect(server.rows.get(a.id)?.status).toBe('active');
  });

  test('signed out: nothing is created', async () => {
    await loadPriceAlerts(null);
    expect(createPriceAlert(newAlert(), T0)).toBeUndefined();
  });
});

describe('serverPatchOf', () => {
  test('a clearable key with no value becomes null; absent stays absent', () => {
    expect(
      serverPatchOf({ name: undefined, note: '', condition: 'crossUp' }),
    ).toEqual({ name: null, note: null, condition: 'crossUp' });
    expect(serverPatchOf({ condition: 'crossUp' })).toEqual({
      condition: 'crossUp',
    });
  });

  test('an edit clears the note on the page and on the server', async () => {
    const a = createPriceAlert(newAlert({ note: 'x' }), T0);
    if (!a) throw new Error('create');
    updatePriceAlert(a.id, { note: undefined }, T0);
    expect(state()[0]?.note).toBeUndefined();
    await settle();
    expect(server.rows.get(a.id)?.note).toBeUndefined();
  });
});

describe('drawing alerts', () => {
  test('a moved drawing moves its alerts here and on the server', async () => {
    const a = createPriceAlert(lineInput('d1'), T0);
    const other = createPriceAlert(lineInput('d2'), T0);
    await settle();
    const moved = [
      { time: T0, price: '100' },
      { time: T0 + 60_000, price: '120' },
    ];
    expect(updateLineAnchors(SCOPE, 'd1', moved)).toBe(true);
    const price = (x?: PriceAlert) =>
      x?.target.kind === 'line' ? x.target.anchors[1]?.price : undefined;
    expect(price(state().find((x) => x.id === a?.id))).toBe('120');
    expect(price(state().find((x) => x.id === other?.id))).toBe('110');
    await settle();
    expect(price(server.rows.get(a?.id ?? ''))).toBe('120');
    // Same drawing id on another contract is another line
    expect(
      updateLineAnchors({ env: 'live', symbol: 'ETH-USDT-PERP' }, 'd1', [
        ...moved,
      ]),
    ).toBe(false);
  });

  test('a deleted drawing takes its alerts; undo puts them back as they were', async () => {
    const a = createPriceAlert(lineInput('d1'), T0);
    await settle();
    const removed = removeByDrawing(SCOPE, 'd1');
    expect(removed.map((x) => x.id)).toEqual([a?.id ?? '']);
    expect(state()).toHaveLength(0);
    await settle();
    expect(server.rows.size).toBe(0);
    expect(restorePriceAlerts(removed)).toBe(1);
    expect(restorePriceAlerts(removed)).toBe(0);
    await settle();
    expect(server.rows.get(a?.id ?? '')).toEqual(removed[0] as PriceAlert);
  });
});

describe('clear ended', () => {
  async function firedAlert(): Promise<PriceAlert> {
    const a = createPriceAlert(newAlert(), T0);
    if (!a) throw new Error('create');
    await settle();
    const fired: PriceAlert = { ...a, status: 'triggered', triggeredAt: T0 };
    server.rows.set(a.id, fired);
    applyFiredAlert(fired);
    return fired;
  }

  test('one request for all of them; an undo puts them back as they were', async () => {
    const one = await firedAlert();
    const two = await firedAlert();
    const active = createPriceAlert(newAlert(), T0);
    const removed = clearEndedAlerts();
    expect(removed.map((a) => a.id)).toEqual([one.id, two.id]);
    expect(state().map((a) => a.id)).toEqual([active?.id ?? '']);
    await settle();
    expect(server.calls.filter((c) => c === 'clearEnded')).toHaveLength(1);
    expect([...server.rows.keys()]).toEqual([active?.id ?? '']);

    expect(restorePriceAlerts(removed)).toBe(2);
    await settle();
    expect(server.rows.get(one.id)).toEqual(one);
  });

  test('one re-enabled in another tab stays, and comes back on the page', async () => {
    const a = await firedAlert();
    server.rows.set(a.id, { ...a, status: 'active' });
    clearEndedAlerts();
    expect(state()).toHaveLength(0);
    await settle();
    await settle();
    expect(state()).toMatchObject([{ id: a.id, status: 'active' }]);
  });

  test('nothing ended: nothing sent', async () => {
    createPriceAlert(newAlert(), T0);
    expect(clearEndedAlerts()).toEqual([]);
    await settle();
    expect(server.calls).not.toContain('clearEnded');
  });
});

describe('the phase-1 browser list', () => {
  const local = (id: string) => ({
    ...newAlert(),
    id,
    status: 'triggered',
    createdAt: T0 - 1,
    triggeredAt: T0,
    lastTriggeredAt: T0,
    triggerCount: 1,
  });
  const ID = '00000000-0000-4000-8000-0000000000aa';

  test('imported once, as is; v2 emptied (not removed), a backup kept', async () => {
    await loadPriceAlerts(null);
    localStorage.setItem(priceAlertsKey(USER), JSON.stringify([local(ID)]));
    await loadPriceAlerts(USER);
    expect(server.rows.get(ID)).toMatchObject({ status: 'triggered' });
    expect(state().map((x) => x.id)).toEqual([ID]);
    expect(localStorage.getItem(priceAlertsKey(USER))).toBe('[]');
    expect(
      JSON.parse(localStorage.getItem(priceAlertsBackupKey(USER)) ?? '[]'),
    ).toHaveLength(1);

    server.calls.length = 0;
    await loadPriceAlerts(USER);
    expect(server.calls).not.toContain('import');
  });

  test('v1 is read when v2 was never written', async () => {
    await loadPriceAlerts(null);
    localStorage.setItem(priceAlertsV1Key(USER), JSON.stringify([local(ID)]));
    await loadPriceAlerts(USER);
    expect(server.rows.has(ID)).toBe(true);
    // An old build reading v2 now finds a list, and copies nothing over
    expect(localStorage.getItem(priceAlertsKey(USER))).toBe('[]');
  });

  test('a failed import keeps the browser list for the next sign-in', async () => {
    await loadPriceAlerts(null);
    localStorage.setItem(priceAlertsKey(USER), JSON.stringify([local(ID)]));
    server.state.fail = true;
    await loadPriceAlerts(USER);
    expect(
      JSON.parse(localStorage.getItem(priceAlertsKey(USER)) ?? ''),
    ).toHaveLength(1);
  });
});

describe('from the server', () => {
  test('the list and the firing log load with the user', async () => {
    const a = createPriceAlert(newAlert(), T0);
    await settle();
    server.setFirings([
      {
        id: '00000000-0000-4000-8000-0000000000f1',
        alertId: a?.id ?? '',
        firedAt: T0,
        exchange: 'okx',
        env: 'live',
        symbol: 'BTC-USDT-PERP',
        price: 101,
        level: 100,
        direction: 'up',
        late: false,
      },
    ]);
    await loadPriceAlerts(USER);
    expect(state()).toHaveLength(1);
    expect(useFiringLogStore.getState().log).toHaveLength(1);
  });

  test('a pushed firing replaces the alert with the recorded one', async () => {
    const a = createPriceAlert(newAlert(), T0);
    await settle();
    if (!a) throw new Error('create');
    applyFiredAlert({ ...a, status: 'triggered', triggeredAt: T0 + 5 });
    expect(state()[0]?.status).toBe('triggered');
  });

  test('answers for a user who signed out are dropped', async () => {
    createPriceAlert(newAlert(), T0);
    await loadPriceAlerts(null);
    await settle();
    expect(state()).toHaveLength(0);
    expect(usePriceAlertsStore.getState().userId).toBeNull();
  });
});
