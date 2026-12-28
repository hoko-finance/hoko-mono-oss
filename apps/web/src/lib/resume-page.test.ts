import { describe, expect, test } from 'bun:test';
import {
  forgetLastPage,
  lastPerpSymbol,
  pageToResume,
  type ResumeEnv,
  rememberPage,
  rememberPerpSymbol,
} from './resume-page';

function storage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}

const ORIGIN = 'https://app.example';
const at = (path: string) => new URL(path, ORIGIN);

/** The app on one device: `launch` = opened anew, with a fresh session */
function app(over: Partial<ResumeEnv> = {}) {
  const store = storage();
  const env = (): ResumeEnv => ({
    installed: true,
    store,
    session: storage(),
    scoped: false,
    ...over,
  });
  return {
    store,
    env,
    launch: (path = '/', referrer = '') =>
      pageToResume(at(path), referrer, env()),
  };
}

describe('the page an installed app opens on', () => {
  test('launched on the start address: the page it was quit on', () => {
    const a = app();
    expect(a.launch()).toBeNull();
    rememberPage('/perps', a.env());
    expect(a.launch()).toBe('/perps');
    rememberPage('/', a.env());
    expect(a.launch()).toBeNull();
  });

  test('an address that says where to go wins', () => {
    const a = app();
    rememberPage('/perps', a.env());
    for (const path of ['/notifications', '/?code=abc', '/#x'])
      expect(a.launch(path)).toBeNull();
  });

  test('a refresh of the dashboard stays on it, also after a launch elsewhere', () => {
    const a = app();
    const env = a.env();
    expect(pageToResume(at('/notifications'), '', env)).toBeNull();
    // Another window of the app moved on meanwhile
    rememberPage('/perps', a.env());
    expect(pageToResume(at('/'), '', env)).toBeNull();
  });

  test('a window the app opened itself is not a launch', () => {
    const a = app();
    rememberPage('/perps', a.env());
    expect(a.launch('/', `${ORIGIN}/assets`)).toBeNull();
    expect(a.launch('/', 'https://app.example.evil/')).toBe('/perps');
  });

  test('a browser tab neither writes nor moves', () => {
    const a = app();
    const tab = { ...a.env(), installed: false };
    rememberPage('/perps', tab);
    rememberPerpSymbol('ETH-USDT-PERP', tab);
    expect(a.store.length).toBe(0);
    rememberPage('/perps', a.env());
    rememberPerpSymbol('ETH-USDT-PERP', a.env());
    expect(pageToResume(at('/'), '', tab)).toBeNull();
    expect(lastPerpSymbol(tab)).toBeUndefined();
  });

  test('one-off pages leave the page before them; the edition adds its own', () => {
    const a = app();
    rememberPage('/assets', a.env());
    for (const path of ['/api-binding', '/register/okx', '/extra'])
      rememberPage(path, a.env());
    expect(a.launch()).toBe('/assets');

    const b = app({ extraPages: ['/extra'] });
    rememberPage('/extra', b.env());
    expect(b.launch()).toBe('/extra');
  });

  test('a stored value that is no page of ours is not opened', () => {
    const a = app();
    rememberPage('/perps', a.env());
    const key = a.store.key(0) ?? '';
    for (const bad of ['//evil.example', 'https://evil.example', '/gone', '']) {
      a.store.setItem(key, bad);
      expect(a.launch()).toBeNull();
    }
  });

  test('live and paper on one host keep their own', () => {
    const live = app();
    const paper = () => ({ ...live.env(), scoped: true });
    rememberPage('/perps', live.env());
    rememberPerpSymbol('ETH-USDT-PERP', live.env());
    expect(pageToResume(at('/'), '', paper())).toBeNull();
    expect(lastPerpSymbol(paper())).toBeUndefined();
  });

  test('after a crash it opens on the dashboard and the default contract', () => {
    const a = app();
    rememberPage('/perps', a.env());
    rememberPerpSymbol('ETH-USDT-PERP', a.env());
    forgetLastPage(a.env());
    expect(a.launch()).toBeNull();
    expect(lastPerpSymbol(a.env())).toBeUndefined();
  });

  test('storage that throws or is missing: opens as before', () => {
    const boom = () => {
      throw new Error('blocked');
    };
    const broken = { getItem: boom, setItem: boom, removeItem: boom };
    for (const s of [broken, null]) {
      const env = { installed: true, store: s, session: s };
      rememberPage('/perps', env);
      expect(pageToResume(at('/'), '', env)).toBeNull();
      expect(lastPerpSymbol(env)).toBeUndefined();
    }
  });
});

test('the perps contract: the last one, nothing when it is not a contract', () => {
  const a = app();
  expect(lastPerpSymbol(a.env())).toBeUndefined();
  rememberPerpSymbol('ETH-USDT-PERP', a.env());
  expect(lastPerpSymbol(a.env())).toBe('ETH-USDT-PERP');
  rememberPerpSymbol('nonsense', a.env());
  expect(lastPerpSymbol(a.env())).toBeUndefined();
});
