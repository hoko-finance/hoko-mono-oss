import { describe, expect, test } from 'bun:test';
import { PARK_MS, TAKE_OVER_MS } from './layout-hub';
import { Browser, cacheKey, lines, settle, stateKey } from './test-windows';

const A = 'aaaaaaaa';
const B = 'bbbbbbbb';
const SAVE_MS = 1500;

/** Two windows on one layout: the first saves it, the second is read-only */
async function pair(saved: unknown = { lines: 1 }, has?: Browser['has']) {
  const browser = new Browser(has);
  if (saved !== null) browser.server.set(stateKey(A), saved);
  const w1 = browser.window('one');
  const w2 = browser.window('two');
  const p1 = await w1.open(A);
  const p2 = await w2.open(A);
  expect(p1.state.status()).toBe('writer');
  expect(p2.state.status()).toBe('readonly');
  return { browser, w1, w2, p1, p2 };
}

describe('one writer per layout', () => {
  test('windows on different layouts both save, each under its own keys', async () => {
    const browser = new Browser();
    const p1 = await browser.window('one').open(A);
    const p2 = await browser.window('two').open(B);
    p1.state.storage.set('k', lines(1));
    p2.state.storage.set('k', lines(2));
    await browser.advance(SAVE_MS);
    expect(browser.server.get(stateKey(A))).toEqual({ lines: 1 });
    expect(browser.server.get(stateKey(B))).toEqual({ lines: 2 });
    expect(browser.storage.get(cacheKey(A))).toBe(lines(1));
    expect(browser.storage.get(cacheKey(B))).toBe(lines(2));
    expect(p1.seen).toEqual([]);
    expect(p2.seen).toEqual([]);
  });

  // One flag used to serve every window: A's confirmed save cleared B's, and
  // B's unsent edit lost to the older server copy at the next open
  test('a confirmed save leaves another layout’s pending flag alone', async () => {
    const browser = new Browser();
    const w2 = browser.window('two');
    const p1 = await browser.window('one').open(null);
    const p2 = await w2.open(B, {
      remote: {
        get: async () => ({ lines: 0 }),
        put: async () => {
          throw new TypeError('offline');
        },
      },
    });
    p1.state.storage.set('k', lines(1));
    p2.state.storage.set('k', lines(2));
    await browser.advance(SAVE_MS);
    expect(browser.storage.has(`${cacheKey(null)}:pending`)).toBe(false);
    expect(browser.storage.get(`${cacheKey(B)}:pending`)).toBe('1');
    await w2.close();
    browser.server.set(stateKey(B), { lines: 0 });
    const again = await browser.window('three').open(B);
    expect(again.state.initial).toBe(lines(2));
  });

  test('the second window writes nothing, and keeps its edits to copy', async () => {
    const { browser, p1, p2 } = await pair();
    p2.state.storage.set('k', lines(9));
    p2.state.flush();
    await browser.advance(SAVE_MS);
    p2.state.dispose();
    await settle();
    expect(browser.puts).toEqual([]);
    expect(browser.storage.get(cacheKey(A))).toBe('{"lines":1}');
    expect(p2.state.current()).toBe(lines(9));
    expect(p1.seen).toEqual([]);
  });

  test('the second window opens with the first one’s unsent edits', async () => {
    const { browser, w1, p1 } = await pair();
    browser.network = 'offline';
    p1.state.storage.set('k', lines(2));
    await browser.advance(SAVE_MS);
    browser.network = 'ok';
    const p3 = await browser.window('three').open(A);
    expect(p3.state.initial).toBe(lines(2));
    await browser.advance(SAVE_MS);
    expect(browser.puts).toEqual([]);
    expect(browser.storage.get(`${cacheKey(A)}:pending`)).toBe('1');
    expect(w1.closed).toBe(false);
  });

  test('another account, and paper next to live, are other layouts', async () => {
    const browser = new Browser();
    const w1 = browser.window('one');
    const w2 = browser.window('two');
    await w1.open(null);
    const paper = await w2.open(null, { hub: w2.hubFor('did:a', true) });
    const other = await w2.open(null, { hub: w2.hubFor('did:b') });
    expect(paper.state.status()).toBe('writer');
    expect(other.state.status()).toBe('writer');
    const third = await browser.window('three').open(null);
    expect(third.state.status()).toBe('readonly');
  });
});

describe('taking a layout over', () => {
  test('the holder’s last edit comes along, though still in its chart', async () => {
    const { browser, w2, p1, p2 } = await pair();
    p1.state.storage.set('k', lines(2));
    p1.unsaved = lines(3);
    expect(await p2.state.takeOver()).toBe(true);
    await settle();
    expect(p1.state.status()).toBe('readonly');
    expect(p2.seen).toEqual(['reload']);
    expect(browser.server.get(stateKey(A))).toEqual({ lines: 3 });
    // The page opens the layout again, in the same tab
    p2.state.dispose();
    const again = await w2.open(A);
    expect(again.state.initial).toBe(lines(3));
    expect(again.state.status()).toBe('writer');
    // From here on only the new one saves
    p1.state.storage.set('k', lines(4));
    p1.state.flush();
    again.state.storage.set('k', lines(5));
    await browser.advance(TAKE_OVER_MS + SAVE_MS);
    expect(browser.puts.map((p) => [p.from, p.value])).toEqual([
      ['one', { lines: 3 }],
      ['two', { lines: 5 }],
    ]);
    expect(p1.state.status()).toBe('readonly');
    expect(p1.state.current()).toBe(lines(4));
  });

  test('edits made while read-only are given up', async () => {
    const { w2, p2 } = await pair();
    p2.state.storage.set('k', lines(9));
    expect(await p2.state.takeOver()).toBe(true);
    // Not saved over the layout before the page reloaded it either
    p2.state.storage.set('k', lines(10));
    p2.state.dispose();
    expect((await w2.open(A)).state.initial).toBe('{"lines":1}');
  });

  test('the upload fails: the next holder has the edit and sends it', async () => {
    const { browser, w2, p1, p2 } = await pair();
    browser.network = 'offline';
    p1.state.storage.set('k', lines(2));
    expect(await p2.state.takeOver()).toBe(true);
    browser.network = 'ok';
    p2.state.dispose();
    const again = await w2.open(A);
    expect(again.state.initial).toBe(lines(2));
    await browser.advance(SAVE_MS);
    expect(browser.puts).toEqual([
      { key: stateKey(A), value: { lines: 2 }, from: 'two' },
    ]);
    expect(browser.storage.has(`${cacheKey(A)}:pending`)).toBe(false);
  });

  // The upload doesn't come back: handing over waits a while for it, then
  // drops it, or it could land on top of the next holder's saves
  test('the lock goes while a save is under way', async () => {
    const { browser, w2, p1, p2 } = await pair();
    browser.network = 'hang';
    p1.state.storage.set('k', lines(2));
    await browser.advance(SAVE_MS);
    const taking = p2.state.takeOver();
    await browser.advance(TAKE_OVER_MS - 100);
    expect(await taking).toBe(true);
    p2.state.dispose();
    const again = await w2.open(A);
    expect(again.state.initial).toBe(lines(2));
    await browser.land();
    expect(browser.puts).toEqual([]);
    expect(browser.storage.get(`${cacheKey(A)}:pending`)).toBe('1');
    again.state.storage.set('k', lines(3));
    await browser.advance(SAVE_MS);
    expect(browser.server.get(stateKey(A))).toEqual({ lines: 3 });
    expect(p1.failures).toEqual([]);
  });

  test('an edit made while the holder waits for its upload comes along', async () => {
    const { browser, w2, p1, p2 } = await pair();
    browser.network = 'hang';
    p1.state.storage.set('k', lines(2));
    const taking = p2.state.takeOver();
    await settle();
    p1.unsaved = lines(3);
    await browser.advance(TAKE_OVER_MS);
    expect(await taking).toBe(true);
    p2.state.dispose();
    expect((await w2.open(A)).state.initial).toBe(lines(3));
  });

  // A keepalive over 64KB is refused and goes again: not once the layout
  // is another window's
  test('a refused save isn’t sent again after the lock is lost', async () => {
    const browser = new Browser();
    const w1 = browser.window('one');
    const w2 = browser.window('two');
    const sent: boolean[] = [];
    let refuse = () => {};
    const p1 = await w1.open(A, {
      remote: {
        get: async () => null,
        put: (_v, keepalive) => {
          sent.push(keepalive);
          return new Promise((_resolve, reject) => {
            refuse = () => reject(new TypeError('Failed to fetch'));
          });
        },
      },
    });
    const p2 = await w2.open(A);
    p1.state.storage.set('k', lines(2));
    p1.state.flush();
    const taking = p2.state.takeOver();
    await browser.advance(TAKE_OVER_MS);
    expect(await taking).toBe(true);
    refuse();
    await settle();
    expect(sent).toEqual([true]);
    expect(p1.failures).toEqual([]);
  });

  test('a holder that doesn’t answer loses it after 3s, and can’t write when it wakes', async () => {
    const { browser, w1, w2, p1, p2 } = await pair();
    p1.state.storage.set('k', lines(2));
    w1.frozen = true;
    let done = false;
    const taking = p2.state.takeOver().then((ok) => {
      done = true;
      return ok;
    });
    await browser.advance(TAKE_OVER_MS - 1);
    expect(done).toBe(false);
    await browser.advance(1);
    expect(await taking).toBe(true);
    p2.state.dispose();
    const again = await w2.open(A);
    // Its last edit was in the cache already
    expect(again.state.initial).toBe(lines(2));
    again.state.storage.set('k', lines(3));
    await browser.advance(SAVE_MS);
    await w1.thaw();
    p1.state.flush();
    await browser.advance(SAVE_MS);
    expect(browser.puts.map((p) => p.from)).toEqual(['two']);
    expect(browser.storage.get(cacheKey(A))).toBe(lines(3));
    expect(p1.seen).toEqual(['readonly']);
  });

  test('the asking window closes before taking it: the holder goes on saving', async () => {
    const { browser, w2, p1, p2 } = await pair();
    browser.network = 'hang';
    p1.state.storage.set('k', lines(2));
    void p2.state.takeOver();
    await settle();
    await w2.close();
    await browser.advance(2000);
    expect(p1.state.status()).toBe('readonly');
    p1.state.storage.set('k', lines(3));
    await browser.land();
    await browser.advance(TAKE_OVER_MS + SAVE_MS);
    expect(p1.state.status()).toBe('writer');
    expect(browser.server.get(stateKey(A))).toEqual({ lines: 3 });
  });

  test('other windows waiting don’t get in between', async () => {
    const { browser, p1, p2 } = await pair();
    const p3 = await browser.window('three').open(A);
    expect(await p3.state.takeOver()).toBe(true);
    await browser.advance(TAKE_OVER_MS);
    expect(p1.state.status()).toBe('readonly');
    expect(p2.seen).toEqual([]);
    expect(p3.state.status()).toBe('reload');
  });

  test('without a BroadcastChannel it waits out the timeout and takes it', async () => {
    const { browser, w2, p1, p2 } = await pair(undefined, {
      locks: true,
      channel: false,
    });
    p1.state.storage.set('k', lines(2));
    const taking = p2.state.takeOver();
    await browser.advance(TAKE_OVER_MS);
    expect(await taking).toBe(true);
    expect(p1.state.status()).toBe('readonly');
    p2.state.dispose();
    expect((await w2.open(A)).state.initial).toBe(lines(2));
  });
});

describe('the holder closes', () => {
  test('nothing changed anywhere: the waiting window saves from now on', async () => {
    const { browser, w1, p2 } = await pair();
    await w1.close();
    expect(p2.seen).toEqual(['writer']);
    p2.state.storage.set('k', lines(2));
    await browser.advance(SAVE_MS);
    expect(browser.server.get(stateKey(A))).toEqual({ lines: 2 });
  });

  test('the holder had saved changes: the waiting window has to reload', async () => {
    const { browser, w1, w2, p1, p2 } = await pair();
    p1.state.storage.set('k', lines(2));
    // Closed inside the debounce: only the cache has the edit
    await w1.close();
    expect(p2.seen).toEqual(['reload']);
    p2.state.storage.set('k', '{"lines":1,"active":2}');
    await browser.advance(SAVE_MS);
    expect(browser.puts).toEqual([]);
    p2.state.dispose();
    const again = await w2.open(A);
    expect(again.state.initial).toBe(lines(2));
    await browser.advance(SAVE_MS);
    expect(browser.server.get(stateKey(A))).toEqual({ lines: 2 });
  });

  test('edited while read-only: stays read-only and says the layout is free', async () => {
    const { browser, w1, w2, p2 } = await pair();
    // Not written out by the chart yet: still an edit
    p2.unsaved = lines(9);
    await w1.close();
    expect(p2.seen).toEqual(['free']);
    await browser.advance(SAVE_MS);
    expect(browser.puts).toEqual([]);
    expect(p2.state.current()).toBe(lines(9));
    expect(await p2.state.takeOver()).toBe(true);
    expect(p2.seen).toEqual(['free', 'reload']);
    p2.state.dispose();
    expect((await w2.open(A)).state.initial).toBe('{"lines":1}');
  });

  test('two edited windows both say free, until one takes it', async () => {
    const { browser, w1, p2 } = await pair();
    const p3 = await browser.window('three').open(A);
    p2.state.storage.set('k', lines(8));
    p3.state.storage.set('k', lines(9));
    await w1.close();
    await browser.advance(100);
    expect(p2.seen).toEqual(['free']);
    expect(p3.seen).toEqual(['free']);
    expect(await p3.state.takeOver()).toBe(true);
    await settle();
    expect(p2.seen).toEqual(['free', 'readonly']);
  });

  // The layout can't be read: going on could save an old copy over it
  test('offline with nothing cached, the user decides', async () => {
    const { browser, w1, p2 } = await pair();
    browser.storage.clear();
    browser.network = 'offline';
    await w1.close();
    expect(p2.seen).toEqual(['free']);
  });
});

describe('the same tab', () => {
  test('React StrictMode: the second mount isn’t blocked by the first', async () => {
    const browser = new Browser();
    const w = browser.window('one');
    const first = w.open(A);
    const second = w.open(A);
    (await first).state.dispose();
    const p = await second;
    expect(p.state.status()).toBe('writer');
    p.state.storage.set('k', lines(1));
    await browser.advance(PARK_MS + SAVE_MS);
    expect(browser.server.get(stateKey(A))).toEqual({ lines: 1 });
    expect(p.state.status()).toBe('writer');
  });

  test('leaving and coming straight back keeps the layout, others waiting', async () => {
    const { browser, w1, p1, p2 } = await pair();
    p1.state.storage.set('k', lines(2));
    p1.state.dispose();
    const back = await w1.open(A);
    expect(back.state.initial).toBe(lines(2));
    expect(back.state.status()).toBe('writer');
    await browser.advance(PARK_MS + SAVE_MS);
    expect(back.state.status()).toBe('writer');
    expect(p2.seen).toEqual([]);
  });

  // Released earlier, the confirmation couldn't clear `pending`, and the
  // next open would push this copy over another device's newer one
  test('leaving keeps the lock until the last save is confirmed', async () => {
    const { browser, p1, p2 } = await pair();
    browser.network = 'hang';
    p1.state.storage.set('k', lines(2));
    p1.state.dispose();
    await browser.advance(PARK_MS * 2);
    expect(p2.seen).toEqual([]);
    await browser.land();
    expect(browser.storage.has(`${cacheKey(A)}:pending`)).toBe(false);
    await browser.advance(PARK_MS);
    expect(p2.seen).toEqual(['reload']);
  });

  test('coming back later opens it again', async () => {
    const browser = new Browser();
    const w = browser.window('one');
    (await w.open(A)).state.dispose();
    await browser.advance(PARK_MS);
    expect(browser.held.size).toBe(0);
    expect((await w.open(A)).state.status()).toBe('writer');
  });
});

describe('layouts in use', () => {
  test('lists other windows’ layouts and follows changes', async () => {
    const browser = new Browser();
    const w1 = browser.window('one');
    const w2 = browser.window('two');
    await w1.open(null);
    await w1.open(A);
    await w2.open(B);
    const seen: (string | null)[][] = [];
    const stop = w2.hub.watchInUse((s) => seen.push([...s]));
    await settle();
    // Its own isn't "in use by another window"
    expect(seen).toEqual([[null, A]]);
    expect(await w1.hub.inUse()).toEqual(new Set([B]));
    await w1.close();
    await browser.advance(2000);
    expect(seen).toEqual([[null, A], []]);
    stop();
    expect(browser.timers.filter((t) => t.win === w2)).toEqual([]);
  });
});

test('without Web Locks every window saves, as before', async () => {
  const browser = new Browser({ locks: false, channel: true });
  const w2 = browser.window('two');
  const p1 = await browser.window('one').open(A);
  const p2 = await w2.open(A);
  p1.state.storage.set('k', lines(1));
  p2.state.storage.set('k', lines(2));
  await browser.advance(SAVE_MS);
  expect(browser.puts.map((p) => p.from)).toEqual(['one', 'two']);
  expect(await w2.hub.inUse()).toEqual(new Set());
  expect(p2.state.status()).toBe('writer');
});

// The cache then holds the other window's unsent edit: the flag is its own
test('without Web Locks a confirmed save keeps the flag of a newer edit', async () => {
  const browser = new Browser({ locks: false, channel: true });
  const p1 = await browser.window('one').open(null);
  const p2 = await browser.window('two').open(null);
  p1.state.storage.set('k', lines(1));
  await browser.advance(1000);
  p2.state.storage.set('k', lines(2));
  await browser.advance(500);
  expect(browser.server.get(stateKey(null))).toEqual({ lines: 1 });
  expect(browser.storage.get(`${cacheKey(null)}:pending`)).toBe('1');
});
