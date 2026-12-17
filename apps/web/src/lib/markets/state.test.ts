import { describe, expect, test } from 'bun:test';
import { type MarketsStateRemote, openMarketsState } from './state';

/** In-memory localStorage */
function memStore() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

/** Timers fired by hand */
function manualTimers() {
  const due: (() => void)[] = [];
  return {
    schedule: (fn: () => void) => {
      due.push(fn);
      return () => {
        const i = due.indexOf(fn);
        if (i >= 0) due.splice(i, 1);
      };
    },
    fire: () => {
      for (const fn of due.splice(0)) fn();
    },
  };
}

function fakeRemote(server: unknown, status = 200) {
  const puts: unknown[] = [];
  const remote: MarketsStateRemote = {
    get: async () => {
      if (server instanceof Error) throw server;
      return server;
    },
    put: async (v) => {
      puts.push(v);
      return { ok: status < 300, status };
    },
  };
  return { remote, puts };
}

const LOCAL_KEY = 'hoko-vela:u:did:a:markets:v1';
const PENDING_KEY = 'hoko-vela:u:did:a:markets:v1:pending';
const flushMicrotasks = () => new Promise((r) => setTimeout(r, 0));

describe('markets workspace following the account', () => {
  test('the server copy wins over this browser’s older one', async () => {
    const store = memStore();
    store.m.set(LOCAL_KEY, '{"layout":"old"}');
    const { remote } = fakeRemote({ layout: 'server' });
    const s = await openMarketsState({ scope: 'did:a', remote, store });
    expect(s.initial).toBe('{"layout":"server"}');
    expect(store.m.get(LOCAL_KEY)).toBe('{"layout":"server"}');
    s.dispose();
  });

  // Edits made right before the tab closed may never have reached the
  // server: the pending flag keeps them from being overwritten
  test('unsent local edits win, and are sent', async () => {
    const store = memStore();
    store.m.set(LOCAL_KEY, '{"layout":"mine"}');
    store.m.set(PENDING_KEY, '1');
    const { remote, puts } = fakeRemote({ layout: 'server' });
    const timers = manualTimers();
    const s = await openMarketsState({
      scope: 'did:a',
      remote,
      store,
      schedule: timers.schedule,
    });
    expect(s.initial).toBe('{"layout":"mine"}');
    timers.fire();
    await flushMicrotasks();
    expect(puts).toEqual([{ layout: 'mine' }]);
    expect(store.m.has(PENDING_KEY)).toBe(false);
    s.dispose();
  });

  test('offline: opens with the local copy and sends nothing yet', async () => {
    const store = memStore();
    store.m.set(LOCAL_KEY, '{"layout":"local"}');
    const { remote, puts } = fakeRemote(new Error('offline'));
    const timers = manualTimers();
    const s = await openMarketsState({
      scope: 'did:a',
      remote,
      store,
      schedule: timers.schedule,
    });
    expect(s.initial).toBe('{"layout":"local"}');
    timers.fire();
    await flushMicrotasks();
    expect(puts).toEqual([]);
  });

  test('a save is debounced to the last document and clears pending once confirmed', async () => {
    const store = memStore();
    const { remote, puts } = fakeRemote(null);
    const timers = manualTimers();
    const s = await openMarketsState({
      scope: 'did:a',
      remote,
      store,
      schedule: timers.schedule,
    });
    expect(s.initial).toBeNull();
    s.storage.set('k', '{"n":1}');
    s.storage.set('k', '{"n":2}');
    expect(store.m.get(PENDING_KEY)).toBe('1');
    timers.fire();
    await flushMicrotasks();
    expect(puts).toEqual([{ n: 2 }]);
    expect(store.m.has(PENDING_KEY)).toBe(false);
    expect(s.storage.get('k')).toBe('{"n":2}');
  });

  test('a rejected save (too large / quota) is reported and keeps the local copy', async () => {
    const store = memStore();
    const { remote } = fakeRemote(null, 413);
    const timers = manualTimers();
    const failures: string[] = [];
    const s = await openMarketsState({
      scope: 'did:a',
      remote,
      store,
      schedule: timers.schedule,
      onFailure: (f) => failures.push(f),
    });
    s.storage.set('k', '{"big":true}');
    timers.fire();
    await flushMicrotasks();
    expect(failures).toEqual(['rejected']);
    expect(store.m.get(LOCAL_KEY)).toBe('{"big":true}');
  });

  test('each account has its own local copy', async () => {
    const store = memStore();
    store.m.set(LOCAL_KEY, '{"who":"a"}');
    const { remote } = fakeRemote(new Error('offline'));
    const s = await openMarketsState({ scope: 'did:b', remote, store });
    expect(s.initial).toBeNull();
  });

  // Vela rewrites the whole document on every unload; the server copy came
  // back from jsonb with its keys reordered. Read as an edit, that write left
  // `pending` set (the keepalive confirmation never runs on a closed page)
  // and the next open pushed this stale copy over another device's
  test('rewriting the same document in another key order is not an edit', async () => {
    const store = memStore();
    const { remote, puts } = fakeRemote({ b: 2, a: { y: 1, x: [1, 2] } });
    const timers = manualTimers();
    const s = await openMarketsState({
      scope: 'did:a',
      remote,
      store,
      schedule: timers.schedule,
    });
    s.storage.set('k', '{"a":{"x":[1,2],"y":1},"b":2}');
    timers.fire();
    s.dispose();
    await flushMicrotasks();
    expect(puts).toEqual([]);
    expect(store.m.has(PENDING_KEY)).toBe(false);
    // A real change still is
    const again = await openMarketsState({
      scope: 'did:a',
      remote,
      store,
      schedule: timers.schedule,
    });
    again.storage.set('k', '{"a":{"x":[1,3],"y":1},"b":2}');
    expect(store.m.get(PENDING_KEY)).toBe('1');
    again.dispose();
  });

  // Browsers refuse keepalive bodies over 64KB: the save goes again as a
  // normal request instead of waiting for the next open
  test('a refused keepalive save is sent again without keepalive', async () => {
    const store = memStore();
    const sent: boolean[] = [];
    const remote: MarketsStateRemote = {
      get: async () => null,
      put: async (_v, keepalive) => {
        sent.push(keepalive);
        if (keepalive) throw new TypeError('Failed to fetch');
        return { ok: true, status: 200 };
      },
    };
    const failures: string[] = [];
    const s = await openMarketsState({
      scope: 'did:a',
      remote,
      store,
      schedule: manualTimers().schedule,
      onFailure: (f) => failures.push(f),
    });
    s.storage.set('k', '{"big":true}');
    s.flush();
    await flushMicrotasks();
    expect(sent).toEqual([true, false]);
    expect(failures).toEqual([]);
    expect(store.m.has(PENDING_KEY)).toBe(false);
    s.dispose();
  });
});
