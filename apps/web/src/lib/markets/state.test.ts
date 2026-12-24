import { describe, expect, test } from 'bun:test';
import { createLayoutHub } from './layout-hub';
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

  // The flag is one byte and still fits: with the older document kept, the
  // next open took it for the unsent edit and pushed it over the server's
  test('a document too large for the browser leaves no older one behind', async () => {
    const store = memStore();
    const { remote, puts } = fakeRemote({ layout: 'server' });
    const timers = manualTimers();
    const open = () =>
      openMarketsState({
        scope: 'did:a',
        remote,
        store: {
          ...store,
          setItem: (k, v) => {
            if (v.includes('big')) throw new Error('QuotaExceededError');
            store.setItem(k, v);
          },
        },
        schedule: timers.schedule,
      });
    const s = await open();
    s.storage.set('k', '{"layout":"big"}');
    expect(store.m.has(LOCAL_KEY)).toBe(false);
    timers.fire();
    await flushMicrotasks();
    expect(puts).toEqual([{ layout: 'big' }]);
    // As if that save had failed: the flag stayed, the document didn't
    store.m.set(PENDING_KEY, '1');
    const again = await open();
    expect(again.initial).toBe('{"layout":"server"}');
    timers.fire();
    await flushMicrotasks();
    expect(puts).toHaveLength(1);
    again.dispose();
  });

  /** An account whose server can be cut off, opened by the page's chart */
  function flaky(saved: unknown, cached?: string) {
    const store = memStore();
    if (cached !== undefined) store.m.set(LOCAL_KEY, cached);
    const timers = manualTimers();
    const account = { saved, up: false, puts: [] as unknown[] };
    const remote: MarketsStateRemote = {
      get: async () => {
        if (!account.up) throw new Error('timeout');
        return account.saved;
      },
      put: async (v) => {
        if (!account.up) throw new Error('timeout');
        account.puts.push(v);
        account.saved = v;
        return { ok: true, status: 200 };
      },
    };
    const page = { touched: false, seen: [] as string[] };
    const open = () =>
      openMarketsState({
        scope: 'did:a',
        remote,
        store,
        schedule: timers.schedule,
        exclusive: {
          touched: () => page.touched,
          onStatus: (status) => page.seen.push(status),
          hub: createLayoutHub({
            scope: 'did:a',
            locks: undefined,
            openChannel: () => null,
            schedule: timers.schedule,
          }),
        },
      });
    const tick = async () => {
      timers.fire();
      for (let i = 0; i < 4; i++) await flushMicrotasks();
    };
    return { store, account, page, open, tick };
  }

  describe('the account’s layout couldn’t be read (a slow or dead network)', () => {
    // Vela writes its document by itself after opening; saved, the blank one
    // replaced the account's layout
    test('nothing cached: blank, says it isn’t saving, and opens the layout once read', async () => {
      const { store, account, page, open, tick } = flaky({ layout: 'mine' });
      const s = await open();
      expect(s.initial).toBeNull();
      expect(s.status()).toBe('unread');
      s.storage.set('k', '{"layout":"blank"}');
      await tick();
      expect(store.m.size).toBe(0);
      account.up = true;
      await tick();
      expect(account.puts).toEqual([]);
      expect(page.seen).toEqual(['reload']);
      s.dispose();
      expect((await open()).initial).toBe('{"layout":"mine"}');
    });

    // They used to vanish with the reload, without a word
    test('nothing cached, edited meanwhile: the user picks, nothing is dropped', async () => {
      const { account, page, open, tick } = flaky({ layout: 'mine' });
      const s = await open();
      page.touched = true;
      s.storage.set('k', '{"layout":"edited"}');
      expect(s.edited()).toBe(true);
      account.up = true;
      await tick();
      expect(page.seen).toEqual(['newer']);
      expect(s.current()).toBe('{"layout":"edited"}');
      expect(account.puts).toEqual([]);
      expect(await s.takeOver()).toBe(true);
      expect(page.seen).toEqual(['newer', 'reload']);
      s.dispose();
      expect((await open()).initial).toBe('{"layout":"mine"}');
    });

    test('nothing cached, and the account has none: what was done is saved', async () => {
      const { account, page, open, tick } = flaky(null);
      const s = await open();
      page.touched = true;
      s.storage.set('k', '{"layout":"first"}');
      account.up = true;
      await tick();
      expect(page.seen).toEqual(['writer']);
      await tick();
      expect(account.puts).toEqual([{ layout: 'first' }]);
      s.dispose();
    });

    // The same overwrite with an old copy in the cache: another device's
    // newer layout lost to it with nobody touching anything
    test('an older copy cached: Vela’s own write doesn’t reach the server, the newer one opens', async () => {
      const { account, page, open, tick } = flaky(
        { layout: 'newer' },
        '{"layout":"old"}',
      );
      const s = await open();
      expect(s.initial).toBe('{"layout":"old"}');
      expect(s.status()).toBe('writer');
      s.storage.set('k', '{"layout":"old","tidied":true}');
      account.up = true;
      await tick();
      await tick();
      expect(account.puts).toEqual([]);
      expect(account.saved).toEqual({ layout: 'newer' });
      expect(page.seen).toEqual(['reload']);
      s.dispose();
      expect((await open()).initial).toBe('{"layout":"newer"}');
    });

    test('the cached copy is the saved one: goes on, no reload', async () => {
      const { account, page, open, tick } = flaky(
        { layout: 'same' },
        '{"layout":"same"}',
      );
      const s = await open();
      s.storage.set('k', '{"layout":"same","tidied":true}');
      account.up = true;
      await tick();
      expect(page.seen).toEqual([]);
      page.touched = true;
      s.storage.set('k', '{"layout":"changed"}');
      await tick();
      expect(account.puts).toEqual([{ layout: 'changed' }]);
      s.dispose();
    });

    // Editing offline with a cached copy keeps working as it did: kept in
    // this browser, sent later, last write wins
    test('an older copy cached and edited: kept here and sent once reachable', async () => {
      const { store, account, page, open, tick } = flaky(
        { layout: 'newer' },
        '{"layout":"old"}',
      );
      const s = await open();
      page.touched = true;
      s.storage.set('k', '{"layout":"edited"}');
      expect(store.m.get(LOCAL_KEY)).toBe('{"layout":"edited"}');
      expect(store.m.get(PENDING_KEY)).toBe('1');
      account.up = true;
      await tick();
      expect(account.puts).toEqual([{ layout: 'edited' }]);
      await tick();
      expect(page.seen).toEqual([]);
      s.dispose();
    });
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
