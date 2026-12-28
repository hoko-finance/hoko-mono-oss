import { expect, test } from 'bun:test';
import { render } from '@testing-library/react';
import { setupDom } from '../../test/dom';
import { useMarketsTitle, useMarketsTitleQuote } from './window-title';

setupDom();

function Quote({ text }: { text: string | undefined }) {
  useMarketsTitleQuote(text);
  return null;
}
function Page({
  name,
  quotes,
}: {
  name: string;
  quotes: (string | undefined)[];
}) {
  useMarketsTitle(name);
  return quotes.map((q, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: fixed windows
    <Quote key={i} text={q} />
  ));
}

test('the active window’s quote, then the layout; the title before comes back', () => {
  document.title = 'Hoko Terminal';
  const at = (name: string, ...quotes: (string | undefined)[]) => (
    <Page name={name} quotes={quotes} />
  );
  const view = render(at('Majors', 'BTC 1', undefined));
  expect(document.title).toBe('BTC 1 · Majors');
  view.rerender(at('Majors', 'BTC 2', undefined));
  expect(document.title).toBe('BTC 2 · Majors');
  // Another window picked: whichever of the two updates first
  view.rerender(at('Majors', undefined, 'ETH 3'));
  expect(document.title).toBe('ETH 3 · Majors');
  view.rerender(at('Majors', 'BTC 4', undefined));
  expect(document.title).toBe('BTC 4 · Majors');
  view.rerender(at('Alts', 'BTC 4', undefined));
  expect(document.title).toBe('BTC 4 · Alts');
  // Its window closed
  view.rerender(at('Alts'));
  expect(document.title).toBe('Alts');
  view.rerender(at('Alts', 'BTC 5'));
  view.unmount();
  expect(document.title).toBe('Hoko Terminal');
});
