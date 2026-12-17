import { afterEach, describe, expect, test } from 'bun:test';
import { setupDom } from '../test/dom';
import {
  externalLinkTarget,
  installExternalLinkHandler,
} from './external-links';

setupDom();

const APP = 'capacitor://localhost/perps';

function link(attrs: Record<string, string>, text = 'x'): HTMLAnchorElement {
  const a = document.createElement('a');
  for (const [k, v] of Object.entries(attrs)) a.setAttribute(k, v);
  a.textContent = text;
  document.body.append(a);
  return a;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('externalLinkTarget', () => {
  test('http(s) links leave the app, wherever the click lands inside the link', () => {
    const a = link({ href: 'https://t.me/hoko', target: '_blank' });
    const span = document.createElement('span');
    a.append(span);
    expect(externalLinkTarget(a, APP)).toBe('https://t.me/hoko');
    expect(externalLinkTarget(span, APP)).toBe('https://t.me/hoko');
    expect(
      externalLinkTarget(link({ href: 'http://example.com/a' }), APP),
    ).toBe('http://example.com/a');
  });

  test('in-app routes, other schemes, downloads and non-links stay put', () => {
    expect(externalLinkTarget(link({ href: '/perps' }), APP)).toBeNull();
    expect(externalLinkTarget(link({ href: '#top' }), APP)).toBeNull();
    expect(externalLinkTarget(link({ href: 'mailto:a@b.c' }), APP)).toBeNull();
    expect(
      externalLinkTarget(
        link({ href: 'https://x.example/f.csv', download: '' }),
        APP,
      ),
    ).toBeNull();
    expect(externalLinkTarget(document.body, APP)).toBeNull();
    expect(externalLinkTarget(null, APP)).toBeNull();
  });

  test('a link to the page’s own origin is not external (browser-served pages)', () => {
    expect(
      externalLinkTarget(
        link({ href: 'https://app.example.com/x' }),
        'https://app.example.com/perps',
      ),
    ).toBeNull();
  });
});

describe('installExternalLinkHandler', () => {
  test('routes external clicks to open and cancels the navigation', () => {
    const opened: string[] = [];
    const off = installExternalLinkHandler(document, (u) => opened.push(u));
    try {
      const a = link({ href: 'https://example.com/help', target: '_blank' });
      const e = new MouseEvent('click', { bubbles: true, cancelable: true });
      a.dispatchEvent(e);
      expect(opened).toEqual(['https://example.com/help']);
      expect(e.defaultPrevented).toBe(true);
    } finally {
      off();
    }
  });

  test('leaves clicks a component already handled, and in-app links, alone', () => {
    const opened: string[] = [];
    const off = installExternalLinkHandler(document, (u) => opened.push(u));
    try {
      const handled = link({ href: 'https://example.com/a' });
      handled.addEventListener('click', (e) => e.preventDefault());
      handled.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
      const inApp = link({ href: '/settings' });
      const e = new MouseEvent('click', { bubbles: true, cancelable: true });
      inApp.dispatchEvent(e);
      expect(opened).toEqual([]);
      expect(e.defaultPrevented).toBe(false);
    } finally {
      off();
    }
  });
});
