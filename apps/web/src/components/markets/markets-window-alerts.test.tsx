import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { act, render } from '@testing-library/react';
import { toast } from 'react-toastify';
import { readThemeColors } from '@/lib/chart-theme';
import {
  createPriceAlert,
  loadPriceAlerts,
  setPriceAlertsTransport,
  usePriceAlertsStore,
} from '@/lib/price-alerts/store';
import { fakeServer, newAlert } from '@/lib/price-alerts/test-fixtures';
import * as chartTrading from '@/lib/vela/chart-trading';
import { setupDom } from '../../test/dom';
import { MarketsWindowAlerts } from './markets-window-alerts';

setupDom();

const BTC = 'BTC-USDT-PERP';
const ETH = 'ETH-USDT-PERP';

let push: ReturnType<typeof spyOn<typeof chartTrading, 'pushOrderLines'>>;
let attach: ReturnType<typeof spyOn<typeof chartTrading, 'attachAlertTags'>>;
let said: ReturnType<typeof spyOn<typeof toast, 'success'>>;
beforeEach(async () => {
  push = spyOn(chartTrading, 'pushOrderLines');
  attach = spyOn(chartTrading, 'attachAlertTags');
  said = spyOn(toast, 'success').mockImplementation(() => '');
  setPriceAlertsTransport(fakeServer().transport);
  await loadPriceAlerts('u1');
});
afterEach(async () => {
  push.mockRestore();
  attach.mockRestore();
  said.mockRestore();
  await loadPriceAlerts(null);
});

/** What the window's layer was last given: `label` per alert */
const drawn = () => push.mock.calls.at(-1)?.[2]?.map((l) => l.label) ?? [];

function open(symbol: string, simulated = false) {
  const natives: string[] = [];
  const edited: string[] = [];
  const cell = {
    id: 'm1',
    host: document.createElement('div'),
    chart: {
      data: {},
      market: { symbol: `okx:${symbol}` },
      ready: async () => {},
      on: () => () => {},
      indicators: () => [],
      addNativeIndicator: (type: string) => natives.push(type),
      getVisibleRange: () => undefined,
    },
  };
  const ui = (s: string, sim: boolean) => (
    <MarketsWindowAlerts
      // As the page keys it
      key={`${sim}|${s}`}
      cell={cell as never}
      exchange='okx'
      simulated={sim}
      symbol={s}
      tick='0.1'
      colors={readThemeColors()}
      onEditAlert={(id) => edited.push(id)}
    />
  );
  const view = render(ui(symbol, simulated));
  return {
    natives,
    edited,
    view,
    show: (s: string, sim = false) => view.rerender(ui(s, sim)),
  };
}

test('a window that trades nothing draws its own contract’s alerts', async () => {
  createPriceAlert(newAlert());
  createPriceAlert(
    newAlert({ symbol: ETH, target: { kind: 'price', price: '7' } }),
  );
  createPriceAlert(
    newAlert({ env: 'demo', target: { kind: 'price', price: '90' } }),
  );
  const w = open(BTC);
  await act(async () => {});
  expect(w.natives).toEqual([...chartTrading.TRADING_NATIVES]);
  expect(drawn()).toEqual(['🔔 100.0']);
  // One added while it is up
  act(() => {
    createPriceAlert(newAlert({ target: { kind: 'price', price: '110' } }));
  });
  expect(drawn()).toEqual(['🔔 100.0', '🔔 110.0']);
  // Another contract, then the demo feed of the first
  w.show(ETH);
  expect(drawn()).toEqual(['🔔 7.0']);
  w.show(BTC, true);
  expect(drawn()).toEqual(['🔔 90.0']);
  w.view.unmount();
  expect(drawn()).toEqual([]);
});

test('a tag drags to a new price and opens its dialog', () => {
  createPriceAlert(newAlert());
  const w = open(BTC);
  const id = usePriceAlertsStore.getState().alerts[0]?.id ?? '';
  const tags = attach.mock.calls.at(-1)?.[2];
  const key = push.mock.calls.at(-1)?.[2]?.[0]?.key ?? '';
  expect(tags?.canDrag(key)).toBe(true);
  act(() => tags?.move(key, 104.27));
  expect(drawn()).toEqual(['🔔 104.2']);
  act(() => tags?.end(key, 104.27));
  expect(usePriceAlertsStore.getState().alerts[0]?.target).toEqual({
    kind: 'price',
    price: '104.2',
  });
  expect(said).toHaveBeenCalledTimes(1);
  // Dropped where nothing changes (Esc): it stays, nothing is said
  act(() => tags?.move(key, 200));
  act(() => tags?.end(key, Number.NaN));
  expect(drawn()).toEqual(['🔔 104.2']);
  expect(said).toHaveBeenCalledTimes(1);
  tags?.click(key);
  expect(w.edited).toEqual([id]);
});
