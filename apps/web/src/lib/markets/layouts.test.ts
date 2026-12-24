import { describe, expect, test } from 'bun:test';
import {
  chartStateKey,
  MARKETS_LAYOUTS_KEY,
  MARKETS_LAYOUTS_MAX,
  marketsLayoutsDoc,
} from '@hoko/schemas';
import { PARK_MS } from './layout-hub';
import { lastMarketsLayout, rememberMarketsLayout } from './layouts';
import { Browser, cacheKey, lines, settle, stateKey } from './test-windows';

const A = 'aaaaaaaa';
const B = 'bbbbbbbb';

function browserWith(...items: { id: string; name: string }[]) {
  const browser = new Browser();
  browser.server.set(MARKETS_LAYOUTS_KEY, { version: 1, items });
  return browser;
}
const names = (b: Browser) =>
  marketsLayoutsDoc
    .parse(b.server.get(MARKETS_LAYOUTS_KEY))
    .items.map((l) => l.name);

describe('reading the list', () => {
  test('none saved yet = no further layouts', async () => {
    const l = new Browser().window('one').layouts();
    expect(l.get().status).toBe('loading');
    await settle();
    expect(l.get()).toEqual({
      status: 'ready',
      doc: { version: 1, items: [] },
    });
  });

  // A newer version's list: shown as unknown, and never written over
  test('one it can’t read neither crashes nor gets replaced', async () => {
    const browser = new Browser();
    const theirs = { version: 2, groups: [] };
    browser.server.set(MARKETS_LAYOUTS_KEY, theirs);
    const l = browser.window('one').layouts();
    await settle();
    expect(l.get().status).toBe('unreadable');
    expect(await l.create('短线', null)).toEqual({
      ok: false,
      reason: 'unreadable',
    });
    expect(browser.server.get(MARKETS_LAYOUTS_KEY)).toBe(theirs);
  });

  test('offline keeps the last known list and says so', async () => {
    const browser = browserWith({ id: A, name: '短线' });
    const l = browser.window('one').layouts();
    await settle();
    browser.network = 'offline';
    await l.refresh();
    expect(l.get().status).toBe('failed');
    expect(l.get().doc.items).toHaveLength(1);
    expect(await l.rename(A, '长线')).toEqual({ ok: false, reason: 'retry' });
  });
});

describe('creating a layout', () => {
  test('a copy: the document is saved before the list has it', async () => {
    const browser = new Browser();
    const w = browser.window('one');
    const l = w.layouts();
    const r = await l.create('  短线 ', lines(3));
    if (!r.ok) throw new Error(r.reason);
    expect(chartStateKey.safeParse(stateKey(r.id)).success).toBe(true);
    expect(browser.puts.map((p) => p.key)).toEqual([
      stateKey(r.id),
      MARKETS_LAYOUTS_KEY,
    ]);
    expect(names(browser)).toEqual(['短线']);
    expect((await w.open(r.id)).state.initial).toBe(lines(3));
  });

  test('a blank one has no document and opens as a fresh chart', async () => {
    const browser = new Browser();
    const w = browser.window('one');
    const r = await w.layouts().create('空白', null);
    if (!r.ok) throw new Error(r.reason);
    expect(browser.puts.map((p) => p.key)).toEqual([MARKETS_LAYOUTS_KEY]);
    const p = await w.open(r.id);
    expect(p.state.initial).toBeNull();
    expect(p.state.status()).toBe('writer');
    p.state.storage.set('k', lines(1));
    await browser.advance(1500);
    expect(browser.server.get(stateKey(r.id))).toEqual({ lines: 1 });
  });

  test('the copy can’t be saved: nothing is listed', async () => {
    const browser = browserWith();
    const l = browser.window('one').layouts();
    browser.network = 413;
    expect(await l.create('短线', lines(1))).toEqual({
      ok: false,
      reason: 'rejected',
    });
    browser.network = 503;
    expect(await l.create('短线', lines(1))).toEqual({
      ok: false,
      reason: 'retry',
    });
    expect(names(browser)).toEqual([]);
  });

  test('the list is refused: the copy is removed again', async () => {
    const browser = browserWith();
    const w = browser.window('one');
    const l = w.layouts((key) =>
      key === MARKETS_LAYOUTS_KEY
        ? { ...w.remote(key), put: async () => ({ ok: false, status: 400 }) }
        : w.remote(key),
    );
    expect(await l.create('短线', lines(1))).toEqual({
      ok: false,
      reason: 'rejected',
    });
    expect([...browser.server.keys()]).toEqual([MARKETS_LAYOUTS_KEY]);
  });

  test('the list was saved but the answer got lost: it is created', async () => {
    const browser = browserWith();
    const w = browser.window('one');
    const l = w.layouts((key) => ({
      ...w.remote(key),
      put: async (v) => {
        await browser.put(key, v, 'one');
        if (key === MARKETS_LAYOUTS_KEY) throw new TypeError('timeout');
        return { ok: true, status: 200 };
      },
    }));
    expect((await l.create('短线', lines(1))).ok).toBe(true);
    expect(l.get().doc.items).toHaveLength(1);
  });

  test('names and the limit are checked against the server’s list', async () => {
    const browser = browserWith();
    const l = browser.window('one').layouts();
    await settle();
    // Another device, since this page read the list
    browser.server.set(MARKETS_LAYOUTS_KEY, {
      version: 1,
      items: [{ id: A, name: 'Scalp' }],
    });
    expect(await l.create('scalp', null)).toEqual({
      ok: false,
      reason: 'name',
      problem: 'taken',
    });
    browser.server.set(MARKETS_LAYOUTS_KEY, {
      version: 1,
      items: Array.from({ length: MARKETS_LAYOUTS_MAX - 1 }, (_, i) => ({
        id: `layout${String(i).padStart(2, '0')}`,
        name: `n${i}`,
      })),
    });
    expect(await l.create('短线', null)).toEqual({
      ok: false,
      reason: 'limit',
    });
    expect(browser.puts).toEqual([]);
  });

  test('two windows at once: neither loses the other’s', async () => {
    const browser = browserWith();
    const l1 = browser.window('one').layouts();
    const l2 = browser.window('two').layouts();
    await Promise.all([l1.create('甲', null), l2.create('乙', lines(1))]);
    expect(names(browser).sort()).toEqual(['乙', '甲']);
    await settle();
    // And each window's own menu has both
    expect(l1.get().doc.items).toHaveLength(2);
    expect(l2.get().doc.items).toHaveLength(2);
  });
});

describe('renaming', () => {
  test('a layout, the default one, and one deleted meanwhile', async () => {
    const browser = browserWith({ id: A, name: '短线' });
    const l = browser.window('one').layouts();
    expect(await l.rename(A, ' 日内 ')).toEqual({ ok: true });
    expect(await l.rename(null, '主力')).toEqual({ ok: true });
    expect(browser.server.get(MARKETS_LAYOUTS_KEY)).toEqual({
      version: 1,
      defaultName: '主力',
      items: [{ id: A, name: '日内' }],
    });
    expect(await l.rename(A, '主力')).toEqual({
      ok: false,
      reason: 'name',
      problem: 'taken',
    });
    expect(await l.rename(B, '长线')).toEqual({ ok: false, reason: 'missing' });
  });
});

describe('deleting', () => {
  test('list, then document, then everything kept in this browser', async () => {
    const browser = browserWith({ id: A, name: '短线' }, { id: B, name: 'x' });
    browser.server.set(stateKey(A), { lines: 1 });
    const w = browser.window('one');
    const page = await w.open(A);
    page.state.storage.set('k', lines(2));
    page.state.dispose();
    await browser.advance(PARK_MS);
    rememberMarketsLayout('did:a', A, w.store);
    browser.puts.length = 0;
    expect(await w.layouts().remove(A)).toEqual({ ok: true });
    expect(browser.puts.map((p) => [p.key, p.value === null])).toEqual([
      [MARKETS_LAYOUTS_KEY, false],
      [stateKey(A), true],
    ]);
    expect([...browser.storage.keys()]).toEqual([]);
    expect(names(browser)).toEqual(['x']);
  });

  // Their next save would put the document back
  test('windows showing it stop saving it', async () => {
    const browser = browserWith({ id: A, name: '短线' });
    const w1 = browser.window('one');
    const here = await w1.open(A);
    const there = await browser.window('two').open(A);
    here.state.storage.set('k', lines(2));
    expect((await w1.layouts().remove(A)).ok).toBe(true);
    await settle();
    expect(here.seen).toEqual(['deleted']);
    expect(there.seen).toEqual(['deleted']);
    here.state.storage.set('k', lines(3));
    here.state.dispose();
    await browser.advance(5000);
    expect(await there.state.takeOver()).toBe(false);
    expect(browser.server.has(stateKey(A))).toBe(false);
    expect(browser.storage.has(cacheKey(A))).toBe(false);
    expect(browser.held.size).toBe(0);
  });

  test('the list can’t be saved: the document stays', async () => {
    const browser = browserWith({ id: A, name: '短线' });
    browser.server.set(stateKey(A), { lines: 1 });
    const l = browser.window('one').layouts();
    browser.network = 503;
    expect(await l.remove(A)).toEqual({ ok: false, reason: 'retry' });
    expect(browser.server.has(stateKey(A))).toBe(true);
  });
});

describe('the layout last used on this device', () => {
  test('per account; the default one, and anything unknown, is null', () => {
    const { store } = new Browser().window('one');
    expect(lastMarketsLayout('did:a', store)).toBeNull();
    rememberMarketsLayout('did:a', A, store);
    expect(lastMarketsLayout('did:a', store)).toBe(A);
    expect(lastMarketsLayout('did:b', store)).toBeNull();
    rememberMarketsLayout('did:a', null, store);
    expect(lastMarketsLayout('did:a', store)).toBeNull();
    rememberMarketsLayout('did:a', 'not an id', store);
    expect(lastMarketsLayout('did:a', store)).toBeNull();
    expect(lastMarketsLayout('did:a', null)).toBeNull();
  });
});
