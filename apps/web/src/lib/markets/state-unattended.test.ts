import { describe, expect, test } from 'bun:test';
import type { KeyValueStore } from '@/lib/vela/chart-persistence';
import { type MarketsLayoutStatus, openMarketsState } from './state';
import { Browser, cacheKey, type FakeWindow, stateKey } from './test-windows';

/**
 * What a window may put on the server without its user having changed
 * anything: nothing. Each case here once replaced a layout another device
 * had saved (PR #2500 review)
 */

const L = 'aaaaaaaa';
const doc = (v: object) => JSON.stringify(v);

/** A page whose chart is played by hand: `held` is an edit Vela sits on */
async function open(w: FakeWindow, store: KeyValueStore = w.store) {
  const page = {
    touched: false,
    held: null as string | null,
    seen: [] as MarketsLayoutStatus[],
  };
  const state = await openMarketsState({
    scope: 'did:a',
    layoutId: L,
    remote: w.remote(stateKey(L)),
    store,
    schedule: w.schedule,
    exclusive: {
      hub: w.hub,
      onStatus: (s) => page.seen.push(s),
      touched: () => page.touched,
      collect: () => {
        const { held } = page;
        page.held = null;
        if (held !== null) state.storage.set('k', held);
      },
    },
  });
  return Object.assign(page, { state });
}

/** Offline with an old copy cached, while the account has a newer one */
async function outdated() {
  const browser = new Browser();
  browser.server.set(stateKey(L), { v: 'newer', activeCellId: 'a' });
  browser.storage.set(cacheKey(L), doc({ v: 'old', activeCellId: 'a' }));
  browser.network = 'offline';
  const w = browser.window('one');
  const page = await open(w);
  expect(page.state.status()).toBe('writer');
  return { browser, w, page };
}
const saved = (browser: Browser) => browser.server.get(stateKey(L));

describe('an old copy shown while the server can’t be read', () => {
  test('selecting another chart is no edit: the newer layout opens', async () => {
    const { browser, page } = await outdated();
    page.touched = true;
    page.state.storage.set('k', doc({ v: 'old', activeCellId: 'b' }));
    browser.network = 'ok';
    await browser.advance(10_000);
    expect(saved(browser)).toMatchObject({ v: 'newer' });
    expect(page.seen).toEqual(['reload']);
  });

  test('a write Vela still holds back as the server answers isn’t saved', async () => {
    const { browser, page } = await outdated();
    page.held = doc({ v: 'old', tidied: 1 });
    browser.network = 'ok';
    await browser.advance(10_000);
    expect(saved(browser)).toMatchObject({ v: 'newer' });
    expect(page.seen).toEqual(['reload']);
  });

  test('the server answers during a hand-over that falls through', async () => {
    const { browser, page } = await outdated();
    const other = browser.window('two');
    const asking = await open(other);
    await browser.advance(3500);
    void asking.state.takeOver();
    for (let i = 0; i < 50 && page.state.status() === 'writer'; i++) {
      await Promise.resolve();
    }
    await other.close();
    browser.network = 'ok';
    await browser.advance(15_000);
    expect(saved(browser)).toMatchObject({ v: 'newer' });
    expect(page.seen.at(-1)).toBe('reload');
  });

  test('reopened with its own read failing again: the newer copy, no reload loop', async () => {
    const { browser, w, page } = await outdated();
    browser.network = 'ok';
    await browser.advance(5000);
    expect(page.seen).toEqual(['reload']);
    page.state.dispose();
    browser.network = 'offline';
    const again = await open(w);
    expect(again.state.initial).toBe(doc({ v: 'newer', activeCellId: 'a' }));
    browser.network = 'ok';
    await browser.advance(10_000);
    expect(again.seen).toEqual([]);
  });

  test('an edit made offline goes out by itself once the server is back', async () => {
    const { browser, page } = await outdated();
    page.touched = true;
    page.state.storage.set('k', doc({ v: 'edit' }));
    await browser.advance(3000);
    browser.network = 'ok';
    await browser.advance(10_000);
    expect(saved(browser)).toEqual({ v: 'edit' });
  });
});

test('a window left open saves nothing by itself over another device’s layout', async () => {
  const browser = new Browser();
  browser.server.set(stateKey(L), { v: 1 });
  const page = await open(browser.window('one'));
  browser.server.set(stateKey(L), { v: 2 });
  // The theme switched, say: Vela's document holds the colors
  page.state.storage.set('k', doc({ v: 1, theme: 'light' }));
  page.state.dispose();
  await browser.advance(5000);
  expect(saved(browser)).toEqual({ v: 2 });
});

test('taking over from a closed window offline: another device’s newer layout still wins', async () => {
  const browser = new Browser();
  browser.server.set(stateKey(L), { v: 'old' });
  const first = browser.window('one');
  await open(first);
  const page = await open(browser.window('two'));
  browser.server.set(stateKey(L), { v: 'newer' });
  browser.network = 'offline';
  await first.close();
  await browser.advance(1000);
  expect(page.state.status()).toBe('writer');
  browser.network = 'ok';
  await browser.advance(10_000);
  expect(page.seen).toEqual(['writer', 'reload']);
  expect(saved(browser)).toEqual({ v: 'newer' });
});

test('an edit too large for the cache doesn’t leave the next copy marked unsent', async () => {
  const browser = new Browser();
  browser.server.set(stateKey(L), { v: 1 });
  const w = browser.window('one');
  let full = false;
  const store = {
    ...w.store,
    setItem: (k: string, v: string) => {
      if (full && v.length > 40) throw new Error('QuotaExceededError');
      w.store.setItem(k, v);
    },
  };
  const page = await open(w, store);
  full = true;
  browser.network = 'offline';
  page.touched = true;
  page.state.storage.set('k', doc({ v: 'too large'.repeat(10) }));
  page.state.dispose();
  await browser.advance(1000);
  full = false;
  browser.network = 'ok';
  (await open(w, store)).state.dispose();
  await browser.advance(1000);
  browser.server.set(stateKey(L), { v: 'other device' });
  const last = await open(w, store);
  await browser.advance(5000);
  expect(last.state.initial).toBe(doc({ v: 'other device' }));
  expect(saved(browser)).toEqual({ v: 'other device' });
});
