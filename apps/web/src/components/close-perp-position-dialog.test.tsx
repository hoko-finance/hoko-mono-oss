import { describe, expect, mock, test } from 'bun:test';
import type { Position } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, within } from '@testing-library/react';
import { t } from '../i18n';
import { setupDom, typeInto } from '../test/dom';

// Submits go through apiFetch, which fetches a Privy token first
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const {
  ClosePerpPositionDialog,
  breakEvenClosePrice,
  closeFillReference,
  limitCloseCrosses,
  limitPriceForMode,
} = await import('./close-perp-position-dialog');

/**
 * The close / reduce dialog's limit price source ("自定义" / "保本价"): the
 * break-even is the exchange's own price snapped to tick on the side that
 * doesn't lose (long up, short down), never the avg entry price; a limit
 * already past the book fills now and is said so.
 *
 * Radix Select's options are portaled and don't mount under happy-dom, so
 * picking an option is covered through `limitPriceForMode` (what the pick
 * writes) and in the browser; the dialog tests cover the trigger, hand edits
 * and the crossing hint.
 */

setupDom();

const ACC = '11111111-1111-4111-8111-111111111111';
const SYMBOL = 'BTC-USDT-PERP';

function position(over: Partial<Position>): Position & { accountId: string } {
  return {
    accountId: ACC,
    ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
    side: 'long',
    quantity: '0.01',
    entryPrice: '84000',
    markPrice: '84500',
    marginMode: 'cross',
    ts: 1,
    ...over,
  } as Position & { accountId: string };
}

function mount(p: Position & { accountId: string }) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  client.setQueryData(['exchange-accounts'], []);
  client.setQueryData(['perp-instrument', 'okx', SYMBOL, false], {
    tickSize: '0.1',
    lotSize: '0.001',
    minSize: '0.001',
  });
  const r = render(
    <QueryClientProvider client={client}>
      <ClosePerpPositionDialog position={p} exchange='okx' onClose={() => {}} />
    </QueryClientProvider>,
  );
  const ui = within(r.baseElement as HTMLElement);
  fireEvent.click(ui.getByRole('button', { name: t('perp-limit-close') }));
  const source = () =>
    ui.getByRole('combobox', { name: t('perp-close-price-source') });
  const priceInput = () =>
    ui.getByRole('textbox', {
      name: t('order-order-price'),
    }) as HTMLInputElement;
  return { ui, source, priceInput };
}

describe('limitPriceForMode', () => {
  test('break-even writes the snapped break-even; none → no change', () => {
    expect(
      limitPriceForMode('breakeven', {
        breakEven: 84123.5,
        mark: 84500,
        priceDp: 1,
      }),
    ).toBe('84123.5');
    expect(
      limitPriceForMode('breakeven', {
        breakEven: undefined,
        mark: 84500,
        priceDp: 1,
      }),
    ).toBeUndefined();
  });

  test('custom goes back to the current mark price', () => {
    expect(
      limitPriceForMode('custom', {
        breakEven: 84123.5,
        mark: 84612.3,
        priceDp: 1,
      }),
    ).toBe('84612.3');
  });
});

describe('crossing the book', () => {
  const ticker = (bid: string, ask: string, at = 1_000) => ({
    data: {
      bid,
      ask,
      last: bid,
      ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
    },
    at,
  });

  test('a long closes into the bid, a short into the ask; stale book → mark', () => {
    const tk = ticker('1499', '1501') as unknown as Parameters<
      typeof closeFillReference
    >[1];
    expect(closeFillReference('long', tk, 1500, 1_000)).toEqual({
      price: 1499,
      fromBook: true,
    });
    expect(closeFillReference('short', tk, 1500, 1_000)).toEqual({
      price: 1501,
      fromBook: true,
    });
    expect(closeFillReference('long', tk, 1500, 1_000 + 60_000)).toEqual({
      price: 1500,
      fromBook: false,
    });
    expect(closeFillReference('long', undefined, 1500)).toEqual({
      price: 1500,
      fromBook: false,
    });
  });

  test('long: a sell at or below the bid crosses; short: a buy at or above the ask', () => {
    const bid = { price: 1499, fromBook: true };
    const ask = { price: 1501, fromBook: true };
    expect(limitCloseCrosses('long', 1200, bid)).toBe(true);
    expect(limitCloseCrosses('long', 1499, bid)).toBe(true);
    expect(limitCloseCrosses('long', 1600, bid)).toBe(false);
    expect(limitCloseCrosses('short', 1600, ask)).toBe(true);
    expect(limitCloseCrosses('short', 1400, ask)).toBe(false);
    // Against the mark price only strictly past it counts (the dialog opens
    // at the mark price and must not say "fills now" by default)
    const mark = { price: 1500, fromBook: false };
    expect(limitCloseCrosses('long', 1500, mark)).toBe(false);
    expect(limitCloseCrosses('long', 1499.9, mark)).toBe(true);
  });
});

describe('breakEvenClosePrice', () => {
  test('long rounds up, short rounds down to the tick', () => {
    const be = { breakEvenPrice: '84123.43' };
    expect(breakEvenClosePrice({ ...be, side: 'long' }, 0.1, 1)).toBe(84123.5);
    expect(breakEvenClosePrice({ ...be, side: 'short' }, 0.1, 1)).toBe(84123.4);
  });

  test('already on the grid stays put (no extra tick from float noise)', () => {
    const be = { breakEvenPrice: '0.29' };
    expect(breakEvenClosePrice({ ...be, side: 'long' }, 0.01, 2)).toBe(0.29);
    expect(breakEvenClosePrice({ ...be, side: 'short' }, 0.01, 2)).toBe(0.29);
  });

  test('missing / zero / garbage → none', () => {
    for (const v of [undefined, '', '0', 'abc'])
      expect(
        breakEvenClosePrice({ breakEvenPrice: v, side: 'long' }, 0.1, 1),
      ).toBeUndefined();
  });

  test('tick unknown → the exchange value as is', () => {
    expect(
      breakEvenClosePrice({ breakEvenPrice: '84123.43', side: 'long' }, 0, 0),
    ).toBe(84123.43);
  });
});

describe('ClosePerpPositionDialog limit price source', () => {
  test('opens on "custom" at the mark price, with the source picker in place of the label', () => {
    const { source, priceInput } = mount(
      position({ side: 'long', breakEvenPrice: '84123.43' }),
    );
    // The trigger's value text is a Radix portal mirror (not mounted under
    // happy-dom); the picker being there + the mark-price default is what's
    // checked here
    expect(source()).toBeTruthy();
    expect(priceInput().value).toBe('84500');
  });

  test('a typed price past the book is said to fill now (long below mark)', () => {
    const { ui, priceInput } = mount(position({ side: 'long' }));
    const warning = t('perp-close-limit-crosses-long-mark', { v0: '84,500.0' });
    // Opens at the mark price: no "fills now" by default
    expect(ui.queryByText(warning)).toBeNull();
    typeInto(priceInput(), '84000');
    expect(ui.queryByText(warning)).toBeTruthy();
    typeInto(priceInput(), '85000');
    expect(ui.queryByText(warning)).toBeNull();
  });

  test('short: a buy above mark crosses', () => {
    const { ui, priceInput } = mount(position({ side: 'short' }));
    typeInto(priceInput(), '85000');
    expect(
      ui.queryByText(
        t('perp-close-limit-crosses-short-mark', { v0: '84,500.0' }),
      ),
    ).toBeTruthy();
  });
});
