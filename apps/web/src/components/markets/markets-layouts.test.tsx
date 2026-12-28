import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { MARKETS_LAYOUT_RESERVED_KEYS } from '@hoko/schemas';
import { act, fireEvent, render, within } from '@testing-library/react';
import { useEffect } from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { toast } from 'react-toastify';
import { t } from '@/i18n';
import { markets as messages } from '@/i18n/messages/markets';
import { TAKE_OVER_MS } from '@/lib/markets/layout-hub';
import {
  lastMarketsLayout,
  rememberMarketsLayout,
} from '@/lib/markets/layouts';
import type { MarketsStateStore } from '@/lib/markets/state';
import {
  Browser,
  cacheKey,
  type FakeWindow,
  settle,
  stateKey,
} from '@/lib/markets/test-windows';
import { setupDom, typeInto } from '../../test/dom';
import {
  AccountLayouts,
  type MarketsLayoutChartProps,
} from './markets-layouts';

setupDom();

const A = 'aaaaaaaa';
const B = 'bbbbbbbb';
const LIST = 'markets-layouts:v1';
const SAVE_MS = 1500;

/** The charts mounted, oldest first */
let charts: FakeVela[] = [];
/**
 * Vela as far as saving goes: it holds an edit back until its own timer, a
 * flush or its end, and right after opening writes the document tidied up
 * (its defaults, the page's colors) with nobody having touched it
 */
class FakeVela {
  doc: Record<string, unknown>;
  pending = true;
  destroyed = false;
  constructor(readonly state: MarketsStateStore) {
    this.doc = { ...JSON.parse(state.initial ?? '{"lines":0}'), tidy: true };
  }
  edit(change: Record<string, unknown>) {
    this.doc = { ...this.doc, ...change };
    this.pending = true;
  }
  flushPendingState() {
    if (!this.pending) return;
    this.pending = false;
    this.state.storage.set('k', JSON.stringify(this.doc));
  }
  destroy() {
    this.flushPendingState();
    this.destroyed = true;
  }
}

/** Opens and closes its layout in the order markets-chart.tsx does */
function FakeChart({ layout, menu }: MarketsLayoutChartProps) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: built once, as the real one
  useEffect(() => {
    let ws: FakeVela | null = null;
    let closed = false;
    let dispose: (() => void) | undefined;
    void (async () => {
      const state = await layout.open({
        workspace: () => ws,
        onFailure: () => {},
      });
      if (closed) {
        state.dispose();
        return;
      }
      dispose = state.dispose;
      layout.onOpened(state);
      ws = new FakeVela(state);
      charts.push(ws);
    })();
    return () => {
      closed = true;
      ws?.destroy();
      dispose?.();
    };
  }, []);
  return <div>{menu}</div>;
}

const rest = async () => {
  await act(settle);
};
const elapse = async (browser: Browser, ms: number) => {
  await act(() => browser.advance(ms));
};

async function open(w: FakeWindow, address = '/markets', strict = false) {
  let location = '';
  let navigate: ReturnType<typeof useNavigate> = () => {};
  function Probe() {
    const at = useLocation();
    location = at.pathname + at.search;
    navigate = useNavigate();
    return null;
  }
  const view = render(
    <MemoryRouter initialEntries={[address]}>
      <Probe />
      <AccountLayouts
        scope='did:a'
        Chart={FakeChart}
        env={{
          remote: w.remote,
          store: w.store,
          hub: w.hub,
          schedule: w.schedule,
        }}
      />
    </MemoryRouter>,
    { reactStrictMode: strict },
  );
  await rest();
  const body = within(document.body);
  const click = async (name: string) => {
    fireEvent.click(body.getByRole('button', { name }));
    await rest();
  };
  const openMenu = async () => {
    const trigger = document.body.querySelector<HTMLElement>(
      'button[aria-haspopup="dialog"]',
    );
    if (!trigger) throw new Error('no menu');
    fireEvent.click(trigger);
    await rest();
    return trigger;
  };
  return {
    view,
    body,
    click,
    openMenu,
    location: () => location,
    navigate: async (to: string | number) => {
      act(() => {
        if (typeof to === 'number') navigate(to);
        else navigate(to);
      });
      await rest();
    },
    /** Names a layout in the open dialog and submits it */
    name: async (value: string) => {
      const field = body.getByRole('textbox') as HTMLInputElement;
      typeInto(field, value);
      const form = field.closest('form');
      if (form) fireEvent.submit(form);
      await rest();
    },
    chart: () => charts.at(-1) as FakeVela,
  };
}

/** An account with layouts A and B besides the default one */
function account(
  items = [
    { id: A, name: 'Alts' },
    { id: B, name: 'Macro' },
  ],
) {
  const browser = new Browser();
  browser.server.set(LIST, { version: 1, items });
  browser.server.set(stateKey(null), { lines: 1 });
  browser.server.set(stateKey(A), { lines: 2 });
  browser.server.set(stateKey(B), { lines: 3 });
  return browser;
}
const listed = (browser: Browser) =>
  (browser.server.get(LIST) as { items: { id: string; name: string }[] }).items;
/** A press anywhere: from here on changes are the user's */
const touch = () => fireEvent.pointerDown(document.body);

let info: ReturnType<typeof spyOn<typeof toast, 'info'>>;
let error: ReturnType<typeof spyOn<typeof toast, 'error'>>;
beforeEach(() => {
  charts = [];
  info = spyOn(toast, 'info').mockImplementation(() => '');
  error = spyOn(toast, 'error').mockImplementation(() => '');
});
afterEach(() => {
  info.mockRestore();
  error.mockRestore();
});

test('the default layout’s names are the reserved ones', () => {
  const { zh, en } = messages['markets-layout-default'];
  expect([zh.toLowerCase(), en.toLowerCase()]).toEqual([
    ...MARKETS_LAYOUT_RESERVED_KEYS,
  ]);
});

describe('which layout the address shows', () => {
  test('none named: the last one switched to here, written into the address', async () => {
    const w = account().window('one');
    rememberMarketsLayout('did:a', B, w.store);
    const page = await open(w);
    expect(page.location()).toBe(`/markets?layout=${B}`);
    expect(page.chart().state.initial).toBe('{"lines":3}');
    expect(charts).toHaveLength(1);
  });

  test('first visit: the default one', async () => {
    const page = await open(account().window('one'));
    expect(page.location()).toBe('/markets?layout=default');
    expect(page.chart().state.initial).toBe('{"lines":1}');
  });

  test('one named: that one; the rest of the address stays', async () => {
    const page = await open(
      account().window('one'),
      `/markets?layout=${A}&x=1`,
    );
    expect(page.location()).toBe(`/markets?layout=${A}&x=1`);
    expect(page.chart().state.initial).toBe('{"lines":2}');
  });

  test('comes back to the layout switched to; merely opening on one is no switch', async () => {
    const w = account().window('one');
    const linked = await open(w, `/markets?layout=${A}`);
    act(() => void window.dispatchEvent(new Event('focus')));
    linked.view.unmount();
    const page = await open(w);
    expect(page.location()).toBe('/markets?layout=default');
    await page.openMenu();
    await page.click('Macro');
    page.view.unmount();
    const again = await open(w);
    expect(again.location()).toBe(`/markets?layout=${B}`);
    // Back to the default one counts as well
    await again.openMenu();
    await again.click(t('markets-layout-default'));
    again.view.unmount();
    expect((await open(w)).location()).toBe('/markets?layout=default');
  });

  test('a window opened for a layout doesn’t change where the page comes back to', async () => {
    const w = account().window('one');
    const extra = await open(w, `/markets?solo=1&layout=${A}`);
    await extra.openMenu();
    await extra.click('Macro');
    expect(extra.location()).toBe(`/markets?solo=1&layout=${B}`);
    extra.view.unmount();
    expect((await open(w)).location()).toBe('/markets?layout=default');
  });

  test('not in the list: the default one, a notice, and nothing saved for it', async () => {
    const browser = account([{ id: B, name: 'Macro' }]);
    browser.server.delete(stateKey(A));
    const w = browser.window('one');
    rememberMarketsLayout('did:a', A, w.store);
    const page = await open(w);
    await elapse(browser, SAVE_MS);
    expect(page.location()).toBe('/markets?layout=default');
    expect(page.chart().state.initial).toBe('{"lines":1}');
    expect(info.mock.calls[0]?.[0]).toBe(t('markets-layout-not-found'));
    expect(browser.server.has(stateKey(A))).toBe(false);
    expect(browser.storage.has(cacheKey(A))).toBe(false);
    expect(lastMarketsLayout('did:a', w.store)).toBeNull();
  });

  test('an address that can’t be a layout: the default one and a notice', async () => {
    const page = await open(account().window('one'), '/markets?layout=nope!');
    expect(page.location()).toBe('/markets?layout=default');
    expect(info).toHaveBeenCalled();
  });

  test('the list can’t be read: the layout stays, it may well exist', async () => {
    const browser = account();
    const w = browser.window('one');
    browser.network = 'offline';
    const page = await open(w, `/markets?layout=${A}`);
    expect(page.location()).toBe(`/markets?layout=${A}`);
    expect(info).not.toHaveBeenCalled();
    expect(charts).toHaveLength(1);
  });

  // Offline for a while with edits made, then the list comes back without it
  test('missing from a list that couldn’t be read before: offers to keep the content', async () => {
    const browser = account([]);
    browser.network = 'offline';
    const page = await open(browser.window('one'), `/markets?layout=${A}`);
    browser.network = 'ok';
    await page.openMenu();
    expect(page.location()).toBe(`/markets?layout=${A}`);
    expect(page.body.getByText(t('markets-layout-deleted'))).toBeTruthy();
  });

  test('Back and Forward go between layouts; the nav link stays on the one shown', async () => {
    const w = account().window('one');
    const page = await open(w, `/markets?layout=${A}`);
    await page.navigate(`/markets?layout=${B}`);
    expect(page.chart().state.initial).toBe('{"lines":3}');
    await page.navigate(-1);
    expect(page.location()).toBe(`/markets?layout=${A}`);
    expect(charts).toHaveLength(3);
    // Another window used another one since
    rememberMarketsLayout('did:a', B, w.store);
    await page.navigate('/markets');
    expect(page.location()).toBe(`/markets?layout=${A}`);
    expect(charts).toHaveLength(3);
  });

  // The list on hand is from before it was made
  test('an address opened later is checked against a fresh list', async () => {
    const browser = account([]);
    const page = await open(browser.window('one'), '/markets?layout=default');
    browser.server.set(LIST, { version: 1, items: [{ id: A, name: 'Alts' }] });
    await page.navigate(`/markets?layout=${A}`);
    expect(page.location()).toBe(`/markets?layout=${A}`);
    expect(document.title).toBe('Alts · Markets');
  });
});

describe('switching', () => {
  test('the last edit goes to the layout left, nothing of it to the next', async () => {
    const browser = account();
    const page = await open(browser.window('one'), `/markets?layout=${A}`);
    const first = page.chart();
    touch();
    // Still in Vela's own wait when the user switches
    first.edit({ lines: 20 });
    await page.openMenu();
    await page.click('Macro');
    expect(page.location()).toBe(`/markets?layout=${B}`);
    expect(first.destroyed).toBe(true);
    // A late word from the closed chart goes nowhere
    first.edit({ lines: 99 });
    first.flushPendingState();
    await elapse(browser, SAVE_MS * 2);
    expect(browser.server.get(stateKey(A))).toEqual({ lines: 20, tidy: true });
    expect(browser.server.get(stateKey(B))).toEqual({ lines: 3 });
    expect(browser.storage.get(cacheKey(B))).toBe('{"lines":3}');
    // And the next one's edits only to it
    touch();
    page.chart().edit({ lines: 30 });
    page.chart().flushPendingState();
    await elapse(browser, SAVE_MS);
    expect(browser.server.get(stateKey(A))).toEqual({ lines: 20, tidy: true });
    expect(browser.server.get(stateKey(B))).toEqual({ lines: 30, tidy: true });
  });

  test('picking the one shown keeps the chart', async () => {
    const page = await open(account().window('one'), `/markets?layout=${A}`);
    await page.openMenu();
    await page.click('Alts');
    expect(charts).toHaveLength(1);
    expect(page.body.queryByRole('list')).toBeNull();
  });

  test('one another window has can’t be picked, the default one included, until it is free', async () => {
    const browser = account();
    const other = browser.window('other');
    await other.open(B);
    const third = browser.window('third');
    await third.open(null);
    const page = await open(browser.window('one'), `/markets?layout=${A}`);
    await page.openMenu();
    const row = (name: string) =>
      page.body
        .getAllByRole('listitem')
        .map((li) => li.querySelector<HTMLButtonElement>('[aria-current]'))
        .find((b) => b?.textContent?.startsWith(name)) as HTMLButtonElement;
    const pickable = () =>
      [t('markets-layout-default'), 'Alts', 'Macro'].filter(
        (name) => !row(name).disabled,
      );
    expect(pickable()).toEqual(['Alts']);
    fireEvent.click(row('Macro'));
    await rest();
    expect(page.location()).toBe(`/markets?layout=${A}`);
    expect(charts).toHaveLength(1);
    // Closed: can be picked with the menu still open, once that is noticed
    await act(() => other.close());
    await elapse(browser, 2000);
    expect(pickable()).toEqual(['Alts', 'Macro']);
    fireEvent.click(row('Macro'));
    await rest();
    expect(page.location()).toBe(`/markets?layout=${B}`);
    expect(page.body.queryByText(t('markets-layout-readonly'))).toBeNull();
  });

  test('the one shown stays pickable though another window saves it: it only closes the menu', async () => {
    const browser = account();
    await browser.window('other').open(A);
    const page = await open(browser.window('one'), `/markets?layout=${A}`);
    await page.openMenu();
    await page.click(`Alts ${t('markets-layout-in-use')}`);
    expect(charts).toHaveLength(1);
    expect(page.body.queryByRole('list')).toBeNull();
  });
});

describe('the menu', () => {
  test('lists the default one first, marks the shown one and those in use elsewhere', async () => {
    const browser = account();
    await browser.window('other').open(B);
    const page = await open(browser.window('one'), `/markets?layout=${A}`);
    const trigger = await page.openMenu();
    expect(trigger.textContent).toBe('Alts');
    const rows = page.body.getAllByRole('listitem');
    expect(rows.map((r) => r.textContent)).toEqual([
      t('markets-layout-default'),
      'Alts',
      `Macro${t('markets-layout-in-use')}`,
    ]);
    expect(
      rows.map((r) =>
        r.querySelector('[aria-current]')?.getAttribute('aria-current'),
      ),
    ).toEqual(['false', 'true', 'false']);
    // The default one can be renamed, not deleted
    expect(
      page.body.queryByRole('button', {
        name: t('markets-layout-delete-v0', {
          v0: t('markets-layout-default'),
        }),
      }),
    ).toBeNull();
  });

  test('a new blank layout opens; a copy has what is on screen', async () => {
    const browser = account([]);
    const page = await open(browser.window('one'));
    await page.openMenu();
    await page.click(t('markets-layout-new'));
    const field = page.body.getByRole('textbox') as HTMLInputElement;
    expect(field.value).toBe('Layout 2');
    await page.name('Fresh');
    const [blank] = listed(browser);
    expect(blank?.name).toBe('Fresh');
    expect(page.location()).toBe(`/markets?layout=${blank?.id}`);
    expect(page.chart().state.initial).toBeNull();
    expect(page.body.queryByRole('textbox')).toBeNull();

    touch();
    page.chart().edit({ lines: 7 });
    await page.openMenu();
    await page.click(t('markets-layout-copy'));
    await page.name('Twin');
    const twin = listed(browser)[1];
    expect(page.location()).toBe(`/markets?layout=${twin?.id}`);
    expect(JSON.parse(page.chart().state.initial ?? '')).toMatchObject({
      lines: 7,
    });
  });

  test('two submits at once make one layout', async () => {
    const browser = account([]);
    const page = await open(browser.window('one'));
    await page.openMenu();
    await page.click(t('markets-layout-new'));
    const form = page.body.getByRole('textbox').closest('form');
    if (!form) throw new Error('no form');
    fireEvent.submit(form);
    fireEvent.submit(form);
    await rest();
    expect(listed(browser)).toHaveLength(1);
  });

  test('a name that can’t be used says why and isn’t sent', async () => {
    const browser = account();
    const page = await open(browser.window('one'));
    await page.openMenu();
    await page.click(t('markets-layout-new'));
    const alert = () => page.body.queryByRole('alert')?.textContent;
    expect(alert()).toBeUndefined();
    for (const [name, why] of [
      ['  ', t('markets-layout-name-empty')],
      [' alts ', t('markets-layout-name-taken', { name: 'alts' })],
      ['默认布局', t('markets-layout-name-reserved', { name: '默认布局' })],
      ['x'.repeat(21), t('markets-layout-name-long', { max: 20 })],
    ] as const) {
      await page.name(name);
      expect(alert()).toBe(why);
    }
    expect(browser.puts.filter((p) => p.key === LIST)).toEqual([]);
  });

  test('a save that fails keeps the dialog and says why', async () => {
    const browser = account();
    const page = await open(browser.window('one'));
    await page.openMenu();
    await page.click(t('markets-layout-rename-v0', { v0: 'Alts' }));
    for (const [network, why] of [
      ['offline', t('markets-layout-failed-retry')],
      [413, t('markets-layout-failed-rejected')],
    ] as const) {
      browser.network = network;
      await page.name('Memes');
      expect(page.body.getByRole('alert').textContent).toBe(why);
    }
    // Deleted on another device meanwhile
    browser.network = 'ok';
    browser.server.set(LIST, { version: 1, items: [] });
    await page.name('Memes');
    expect(page.body.getByRole('alert').textContent).toBe(
      t('markets-layout-failed-missing'),
    );
  });

  test('renaming the layout shown renames the window', async () => {
    document.title = 'Hoko Terminal';
    const browser = account();
    const page = await open(browser.window('one'), '/markets?layout=default');
    expect(document.title).toBe('Default layout · Markets');
    await page.openMenu();
    await page.click(
      t('markets-layout-rename-v0', { v0: t('markets-layout-default') }),
    );
    await page.name('Majors');
    expect(document.title).toBe('Majors · Markets');
    // Another window's rename too
    const elsewhere = browser.window('two').layouts();
    await act(() => elsewhere.rename(null, 'Crypto'));
    await rest();
    expect(document.title).toBe('Crypto · Markets');
    elsewhere.dispose();
    page.view.unmount();
    expect(document.title).toBe('Hoko Terminal');
  });

  test('twenty layouts: no more, and says so', async () => {
    const browser = account(
      Array.from({ length: 19 }, (_, i) => ({
        id: `layout${String(i).padStart(2, '0')}`,
        name: `L${i}`,
      })),
    );
    const page = await open(browser.window('one'));
    await page.openMenu();
    for (const name of [t('markets-layout-new'), t('markets-layout-copy')]) {
      expect(
        (page.body.getByRole('button', { name }) as HTMLButtonElement).disabled,
      ).toBe(true);
    }
    expect(
      page.body.getByText(t('markets-layout-limit', { max: 20 })),
    ).toBeTruthy();
  });

  test('a newer version’s list isn’t changed from here', async () => {
    const browser = account();
    browser.server.set(LIST, { version: 2 });
    const page = await open(browser.window('one'), `/markets?layout=${A}`);
    expect(page.location()).toBe(`/markets?layout=${A}`);
    await page.openMenu();
    expect(
      page.body.getByText(t('markets-layout-failed-unreadable')),
    ).toBeTruthy();
    expect(
      page.body.queryByRole('button', {
        name: t('markets-layout-rename-v0', {
          v0: t('markets-layout-default'),
        }),
      }),
    ).toBeNull();
  });

  test('the list can’t be read: says so, and Retry reads it again', async () => {
    const browser = account();
    browser.network = 'offline';
    const page = await open(browser.window('one'));
    await page.openMenu();
    expect(page.body.getAllByRole('listitem')).toHaveLength(1);
    browser.network = 'ok';
    await page.click(t('markets-layout-list-retry'));
    expect(page.body.getAllByRole('listitem')).toHaveLength(3);
  });
});

describe('open in a new window', () => {
  const entry = (name: string) =>
    t('markets-layout-open-window-v0', { v0: name });
  let opens: ReturnType<typeof spyOn<Window, 'open'>>;
  beforeEach(() => {
    opens = spyOn(window, 'open').mockImplementation(() => null);
  });
  afterEach(() => {
    opens.mockRestore();
    Reflect.deleteProperty(window, 'hokoDesktop');
  });

  test('every row but the one shown and the default one; this window stays on its layout', async () => {
    const page = await open(account().window('one'), `/markets?layout=${A}`);
    await page.openMenu();
    expect(page.body.queryByRole('button', { name: entry('Alts') })).toBeNull();
    expect(
      page.body.queryByRole('button', {
        name: entry(t('markets-layout-default')),
      }),
    ).toBeNull();
    await page.click(entry('Macro'));
    expect(opens.mock.calls[0]?.[0]).toBe(`/markets?solo=1&layout=${B}`);
    expect(page.location()).toBe(`/markets?layout=${A}`);
    expect(page.body.queryByRole('list')).toBeNull();
    expect(info).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  test('already open in another window: no entry, that window is out of reach', async () => {
    const browser = account();
    const other = browser.window('other');
    await other.open(B);
    const page = await open(browser.window('one'), '/markets');
    await page.openMenu();
    const offered = () =>
      ['Alts', 'Macro'].filter((name) =>
        page.body.queryByRole('button', { name: entry(name) }),
      );
    expect(offered()).toEqual(['Alts']);
    // Closed: offered again with the menu still open, once that is noticed
    await act(() => other.close());
    await elapse(browser, 2000);
    expect(offered()).toEqual(['Alts', 'Macro']);
  });

  test('desktop app: for one in use, the entry goes to its window', async () => {
    const asked: unknown[] = [];
    window.hokoDesktop = {
      platform: 'electron',
      openLayoutWindow: async (id) => void asked.push(id),
    };
    const browser = account();
    await browser.window('other').open(B);
    const page = await open(browser.window('one'), `/markets?layout=${A}`);
    await page.openMenu();
    expect(
      page.body.queryByRole('button', { name: entry('Macro') }),
    ).toBeNull();
    await page.click(t('markets-layout-show-window-v0', { v0: 'Macro' }));
    expect(asked).toEqual([B]);
  });

  test('in the window opened that way, another layout keeps it without the navigation', async () => {
    const page = await open(
      account().window('one'),
      `/markets?solo=1&layout=${B}`,
    );
    await page.openMenu();
    await page.click('Alts');
    expect(page.location()).toBe(`/markets?solo=1&layout=${A}`);
  });

  test('desktop app: through the shell, a refusal is told; an older shell has no entry', async () => {
    window.hokoDesktop = {
      platform: 'electron',
      openLayoutWindow: () => Promise.reject(new Error('six')),
    };
    const page = await open(account().window('one'), `/markets?layout=${A}`);
    await page.openMenu();
    await page.click(entry('Macro'));
    expect(opens).not.toHaveBeenCalled();
    expect(error.mock.calls[0]?.[0]).toBe(t('markets-open-in-window-failed'));
    page.view.unmount();

    window.hokoDesktop = {
      platform: 'electron',
      openChartWindow: async () => {},
    };
    const older = await open(account().window('one'), `/markets?layout=${A}`);
    await older.openMenu();
    expect(older.body.getAllByRole('listitem')).toHaveLength(3);
    expect(
      older.body.queryByRole('button', { name: entry('Macro') }),
    ).toBeNull();
  });
});

describe('deleting', () => {
  test('asks first; the page stays on its layout', async () => {
    const browser = account();
    const page = await open(browser.window('one'), `/markets?layout=${B}`);
    await page.openMenu();
    await page.click(t('markets-layout-delete-v0', { v0: 'Alts' }));
    expect(
      page.body.getByRole('heading', {
        name: t('markets-layout-delete-title', { name: 'Alts' }),
      }),
    ).toBeTruthy();
    expect(page.body.queryByText(t('markets-layout-delete-in-use'))).toBeNull();
    expect(listed(browser)).toHaveLength(2);
    await page.click(t('markets-layout-delete'));
    await elapse(browser, SAVE_MS);
    expect(listed(browser).map((l) => l.id)).toEqual([B]);
    expect(browser.server.has(stateKey(A))).toBe(false);
    expect(page.location()).toBe(`/markets?layout=${B}`);
    expect(charts).toHaveLength(1);
    expect(page.body.queryByRole('alertdialog')).toBeNull();
  });

  test('one in use, here or in another window: not offered', async () => {
    const C = 'cccccccc';
    const browser = account([
      { id: A, name: 'Alts' },
      { id: B, name: 'Macro' },
      { id: C, name: 'Memes' },
    ]);
    await browser.window('other').open(B);
    const page = await open(browser.window('one'), `/markets?layout=${A}`);
    const offered = () =>
      ['Alts', 'Macro', 'Memes'].filter((v0) =>
        page.body.queryByRole('button', {
          name: t('markets-layout-delete-v0', { v0 }),
        }),
      );
    await page.openMenu();
    expect(offered()).toEqual(['Memes']);
    // Left for another one, it can go
    await page.click('Memes');
    await page.openMenu();
    expect(offered()).toEqual(['Alts']);
  });

  // Listed as free when the menu was read, taken by the time it is clicked
  test('opened in another window meanwhile: the dialog says what happens there', async () => {
    const browser = account();
    const page = await open(browser.window('one'), `/markets?layout=${A}`);
    await page.openMenu();
    const remove = page.body.getByRole('button', {
      name: t('markets-layout-delete-v0', { v0: 'Macro' }),
    });
    const other = await browser.window('other').open(B);
    fireEvent.click(remove);
    await rest();
    expect(page.body.getByText(t('markets-layout-delete-in-use'))).toBeTruthy();
    await page.click(t('markets-layout-delete'));
    expect(other.state.status()).toBe('deleted');
    expect(page.location()).toBe(`/markets?layout=${A}`);
    expect(charts).toHaveLength(1);
  });

  test('a failure stays in the dialog', async () => {
    const browser = account();
    const page = await open(browser.window('one'));
    await page.openMenu();
    await page.click(t('markets-layout-delete-v0', { v0: 'Alts' }));
    browser.network = 'offline';
    await page.click(t('markets-layout-delete'));
    expect(page.body.getByRole('alert').textContent).toBe(
      t('markets-layout-failed-retry'),
    );
    expect(listed(browser)).toHaveLength(2);
  });

  test('deleted while shown here: says so; keep it as a new one', async () => {
    const browser = account();
    const page = await open(browser.window('one'), `/markets?layout=${A}`);
    touch();
    page.chart().edit({ lines: 60 });
    const elsewhere = browser.window('two').layouts();
    await act(() => elsewhere.remove(A));
    await rest();
    expect(page.location()).toBe(`/markets?layout=${A}`);
    expect(page.body.getByText(t('markets-layout-deleted'))).toBeTruthy();
    await page.click(t('markets-layout-save-as'));
    await page.name('Kept');
    const kept = listed(browser).at(-1);
    expect(kept?.name).toBe('Kept');
    expect(page.location()).toBe(`/markets?layout=${kept?.id}`);
    expect(page.chart().doc).toMatchObject({ lines: 60 });
    expect(page.body.queryByText(t('markets-layout-deleted'))).toBeNull();
    expect(browser.server.has(stateKey(A))).toBe(false);
  });

  // No word from this browser's windows: only the list tells
  test('deleted on another device: noticed with the next list', async () => {
    const browser = account();
    const page = await open(browser.window('one'), `/markets?layout=${A}`);
    browser.server.set(LIST, { version: 1, items: [] });
    await page.openMenu();
    expect(page.body.getByText(t('markets-layout-deleted'))).toBeTruthy();
    await page.click(t('markets-layout-go-default'));
    expect(page.location()).toBe('/markets?layout=default');
    expect(page.body.queryByText(t('markets-layout-deleted'))).toBeNull();
  });
});

describe('another window has the layout', () => {
  async function second() {
    const browser = account();
    const w1 = browser.window('one');
    const p1 = await w1.open(A);
    const page = await open(browser.window('two'), `/markets?layout=${A}`);
    const says = (key: Parameters<typeof t>[0]) =>
      page.body.queryByText(t(key)) !== null;
    expect(says('markets-layout-readonly')).toBe(true);
    return { browser, w1, p1, page, says };
  }

  test('what is changed here isn’t saved, but can be as a new layout', async () => {
    const { browser, page, says } = await second();
    touch();
    page.chart().edit({ lines: 40 });
    await page.click(t('markets-layout-save-as'));
    await page.name('Mine');
    const mine = listed(browser).at(-1);
    expect(page.location()).toBe(`/markets?layout=${mine?.id}`);
    expect(browser.server.get(stateKey(mine?.id ?? ''))).toMatchObject({
      lines: 40,
    });
    expect(browser.server.get(stateKey(A))).toEqual({ lines: 2 });
    expect(says('markets-layout-readonly')).toBe(false);
  });

  test('edit here: opens again on what the other window did last', async () => {
    const { browser, p1, page, says } = await second();
    p1.unsaved = '{"lines":12}';
    // Vela tidied its document on opening: that is no edit to warn about
    page.chart().flushPendingState();
    await page.click(t('markets-layout-take-over'));
    expect(page.body.queryByRole('alertdialog')).toBeNull();
    expect(charts).toHaveLength(2);
    expect(page.chart().state.initial).toBe('{"lines":12}');
    expect(p1.state.status()).toBe('readonly');
    expect(says('markets-layout-readonly')).toBe(false);
    touch();
    page.chart().edit({ lines: 13 });
    page.chart().flushPendingState();
    await elapse(browser, SAVE_MS);
    expect(browser.server.get(stateKey(A))).toMatchObject({ lines: 13 });
  });

  test('edit here with changes made here: asks before dropping them', async () => {
    const { page } = await second();
    touch();
    page.chart().edit({ lines: 41 });
    await page.click(t('markets-layout-take-over'));
    expect(
      page.body.getByRole('heading', {
        name: t('markets-layout-take-over-title'),
      }),
    ).toBeTruthy();
    await page.click(t('markets-layout-cancel'));
    expect(charts).toHaveLength(1);
    expect(page.chart().doc).toMatchObject({ lines: 41 });
    await page.click(t('markets-layout-take-over'));
    await page.click(t('markets-layout-take-over-confirm'));
    expect(charts).toHaveLength(2);
    expect(page.chart().state.initial).toBe('{"lines":2}');
  });

  test('while the other window doesn’t answer, it says it is waiting', async () => {
    const { browser, w1, page, says } = await second();
    w1.frozen = true;
    await page.click(t('markets-layout-take-over'));
    expect(says('markets-layout-taking-over')).toBe(true);
    for (const name of [
      t('markets-layout-save-as'),
      t('markets-layout-take-over'),
    ]) {
      expect(
        (page.body.getByRole('button', { name }) as HTMLButtonElement).disabled,
      ).toBe(true);
    }
    await elapse(browser, TAKE_OVER_MS);
    expect(says('markets-layout-readonly')).toBe(false);
    expect(charts).toHaveLength(2);
    expect(error).not.toHaveBeenCalled();
  });

  test('it closes, nothing touched here: this window saves from now on', async () => {
    const { browser, w1, page, says } = await second();
    page.chart().flushPendingState();
    await act(() => w1.close());
    await rest();
    expect(says('markets-layout-readonly')).toBe(false);
    expect(says('markets-layout-free')).toBe(false);
    expect(charts).toHaveLength(1);
    touch();
    page.chart().edit({ lines: 14 });
    page.chart().flushPendingState();
    await elapse(browser, SAVE_MS);
    expect(browser.server.get(stateKey(A))).toMatchObject({ lines: 14 });
  });

  test('it closes with newer content saved: opens again on that', async () => {
    const { p1, w1, page, says } = await second();
    p1.state.storage.set('k', '{"lines":15}');
    await act(() => w1.close());
    await rest();
    expect(charts).toHaveLength(2);
    expect(page.chart().state.initial).toBe('{"lines":15}');
    expect(says('markets-layout-readonly')).toBe(false);
  });

  test('it closes, changed here: the user picks; selecting a chart is no change', async () => {
    const { w1, page, says } = await second();
    touch();
    page.chart().edit({ activeCellId: 'm2' });
    expect(page.chart().state.edited()).toBe(false);
    page.chart().edit({ lines: 42 });
    await act(() => w1.close());
    await rest();
    expect(says('markets-layout-free')).toBe(true);
    expect(charts).toHaveLength(1);
    await page.click(t('markets-layout-take-over'));
    await page.click(t('markets-layout-take-over-confirm'));
    expect(page.chart().state.initial).toBe('{"lines":2}');
    expect(says('markets-layout-free')).toBe(false);
  });
});

// Dev mounts everything twice: the first chart closes while opening
test('React StrictMode: the page still saves, and shows no other window', async () => {
  const browser = account();
  const page = await open(browser.window('one'), '/markets', true);
  expect(page.location()).toBe('/markets?layout=default');
  expect(page.chart().state.status()).toBe('writer');
  expect(page.body.queryByText(t('markets-layout-readonly'))).toBeNull();
  touch();
  page.chart().edit({ lines: 80 });
  await page.openMenu();
  await page.click('Alts');
  await elapse(browser, SAVE_MS);
  expect(browser.server.get(stateKey(null))).toMatchObject({ lines: 80 });
  expect(page.location()).toBe(`/markets?layout=${A}`);
});

test('leaving the page saves, stops listening and lets the layout go', async () => {
  const browser = account();
  const page = await open(browser.window('one'), `/markets?layout=${A}`);
  touch();
  page.chart().edit({ lines: 70 });
  page.view.unmount();
  await elapse(browser, SAVE_MS);
  expect(browser.server.get(stateKey(A))).toMatchObject({ lines: 70 });
  expect(browser.held.size).toBe(0);
  expect(browser.timers).toEqual([]);
});

describe('the account couldn’t be reached on opening (a new device)', () => {
  test('says it isn’t saving; edited meanwhile, the user picks what to keep', async () => {
    const browser = account();
    browser.network = 'offline';
    const page = await open(browser.window('one'), `/markets?layout=${A}`);
    const says = (key: Parameters<typeof t>[0]) =>
      page.body.queryByText(t(key)) !== null;
    expect(says('markets-layout-unread')).toBe(true);
    // Nothing to take over yet
    expect(
      page.body.queryByRole('button', { name: t('markets-layout-take-over') }),
    ).toBeNull();
    touch();
    page.chart().edit({ lines: 50 });
    await elapse(browser, SAVE_MS);
    expect(browser.server.get(stateKey(A))).toEqual({ lines: 2 });

    browser.network = 'ok';
    await elapse(browser, 5000);
    expect(says('markets-layout-newer')).toBe(true);
    expect(page.chart().doc).toMatchObject({ lines: 50 });
    await page.click(t('markets-layout-load-saved'));
    await page.click(t('markets-layout-take-over-confirm'));
    expect(page.chart().state.initial).toBe('{"lines":2}');
    expect(says('markets-layout-newer')).toBe(false);
    expect(browser.server.get(stateKey(A))).toEqual({ lines: 2 });
  });

  test('left alone, the layout opens by itself once it can be read', async () => {
    const browser = account();
    browser.network = 'offline';
    const page = await open(browser.window('one'), `/markets?layout=${A}`);
    page.chart().flushPendingState();
    browser.network = 'ok';
    await elapse(browser, 5000);
    expect(page.chart().state.initial).toBe('{"lines":2}');
    expect(page.body.queryByText(t('markets-layout-unread'))).toBeNull();
    expect(browser.puts).toEqual([]);
  });
});
