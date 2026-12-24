import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { act, fireEvent, render, within } from '@testing-library/react';
import { useEffect } from 'react';
import { toast } from 'react-toastify';
import { t } from '@/i18n';
import { Browser, settle, stateKey } from '@/lib/markets/test-windows';
import { setupDom, typeInto } from '../../test/dom';
import { AccountPopout, type MarketsPopoutChartProps } from './markets-popout';

setupDom();

const LIST = 'markets-layouts:v1';
let lines = 1;
let mounts = 0;
/** As far as saving goes: its document can be read while it is up */
function FakeChart({ menu, docRef }: MarketsPopoutChartProps) {
  useEffect(() => {
    mounts++;
    docRef.current = () => JSON.stringify({ lines });
    return () => {
      docRef.current = null;
    };
  }, [docRef]);
  return <div>{menu}</div>;
}

let success: ReturnType<typeof spyOn<typeof toast, 'success'>>;
beforeEach(() => {
  lines = 1;
  mounts = 0;
  success = spyOn(toast, 'success').mockImplementation(() => '');
});
afterEach(() => success.mockRestore());

const rest = async () => {
  await act(settle);
};
async function open(items: { id: string; name: string }[] = []) {
  const browser = new Browser();
  browser.server.set(LIST, { version: 1, items });
  const w = browser.window('popout');
  render(
    <AccountPopout
      scope='did:a'
      Chart={FakeChart}
      popout={{ symbol: 'okx:BTC-USDT-PERP', timeframe: '5' }}
      env={{ remote: w.remote, store: w.store, hub: w.hub }}
    />,
  );
  await rest();
  const body = within(document.body);
  return {
    browser,
    body,
    saveAs: async () => {
      fireEvent.click(
        body.getByRole('button', { name: t('markets-popout-save-as') }),
      );
      await rest();
    },
    name: async (value: string) => {
      const field = body.getByRole('textbox') as HTMLInputElement;
      typeInto(field, value);
      const form = field.closest('form');
      if (form) fireEvent.submit(form);
      await rest();
    },
    items: () =>
      (browser.server.get(LIST) as { items: { id: string; name: string }[] })
        .items,
  };
}

test('saves what the window shows now; other windows list it, this one stays', async () => {
  const page = await open();
  const main = page.browser.window('main').layouts();
  await rest();
  lines = 5;
  await page.saveAs();
  await page.name(' BTC ');
  const [made] = page.items();
  expect(made?.name).toBe('BTC');
  expect(page.browser.server.get(stateKey(made?.id ?? ''))).toEqual({
    lines: 5,
  });
  expect(main.get().doc.items).toEqual(page.items());
  main.dispose();
  expect(success.mock.calls[0]?.[0]).toBe(
    t('markets-popout-saved', { name: 'BTC' }),
  );
  expect(page.body.queryByRole('textbox')).toBeNull();
  expect(mounts).toBe(1);
  // It doesn't hold the new layout, nor write to it from here on
  expect(page.browser.held.size).toBe(0);
});

test('a name taken, or no answer: the dialog says why, nothing is said saved', async () => {
  const page = await open([{ id: 'aaaaaaaa', name: 'Alts' }]);
  await page.saveAs();
  await page.name('alts');
  const alert = () => page.body.getByRole('alert').textContent;
  expect(alert()).toBe(t('markets-layout-name-taken', { name: 'alts' }));
  page.browser.network = 'offline';
  await page.name('Mine');
  expect(alert()).toBe(t('markets-layout-failed-retry'));
  expect(page.items()).toHaveLength(1);
  expect(success).not.toHaveBeenCalled();
});

test('twenty layouts: says so and doesn’t save', async () => {
  const page = await open(
    Array.from({ length: 19 }, (_, i) => ({
      id: `layout${String(i).padStart(2, '0')}`,
      name: `L${i}`,
    })),
  );
  await page.saveAs();
  expect(page.body.getByRole('alert').textContent).toBe(
    t('markets-layout-limit', { max: 20 }),
  );
  await page.name('More');
  expect(page.items()).toHaveLength(19);
});
