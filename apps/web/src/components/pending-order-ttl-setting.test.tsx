import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { act, fireEvent, render, within } from '@testing-library/react';
import { useId } from 'react';
import { t } from '@/i18n';
import { updateTradePrefs, usePendingOrderTtl } from '@/lib/trade-prefs';
import { setupDom, typeInto } from '../test/dom';
import { PendingOrderTtlRow } from './pending-order-ttl-setting';

setupDom();

beforeEach(() => updateTradePrefs(() => ({})));
afterAll(() => updateTradePrefs(() => ({})));

let stored: ReturnType<typeof usePendingOrderTtl>;
function Probe() {
  stored = usePendingOrderTtl();
  return null;
}

function Row() {
  return <PendingOrderTtlRow id={useId()} />;
}

function mount() {
  const view = render(
    <>
      <Row />
      <Probe />
    </>,
  );
  const input = view.container.querySelector('input') as HTMLInputElement;
  const type = (value: string) => typeInto(input, value);
  return { view, input, type };
}

describe('PendingOrderTtlRow', () => {
  test('never set: shows 15 minutes', () => {
    const { input } = mount();
    expect(input.value).toBe('15');
    expect(stored).toEqual({ value: 15, unit: 'min' });
  });

  test('commits on blur, not per keystroke', () => {
    const { input, type } = mount();
    type('30');
    expect(stored).toEqual({ value: 15, unit: 'min' });
    fireEvent.blur(input);
    expect(stored).toEqual({ value: 30, unit: 'min' });
  });

  test('blank and 0 both mean no expiry', () => {
    const { input, type } = mount();
    for (const v of ['', '0']) {
      type('5');
      fireEvent.blur(input);
      type(v);
      fireEvent.blur(input);
      expect(stored).toBeNull();
      expect(input.value).toBe('');
    }
  });

  test('over 30 days: flagged, not stored, the stored value comes back', () => {
    updateTradePrefs(() => ({ pendingOrderTtl: { value: 2, unit: 'hour' } }));
    const { view, input, type } = mount();
    type('721');
    expect(
      within(view.container).getByText(
        t('perp-expiry-can-most-v0-days', { v0: 30 }),
      ),
    ).toBeTruthy();
    fireEvent.blur(input);
    expect(input.value).toBe('2');
    expect(stored).toEqual({ value: 2, unit: 'hour' });
  });

  test('a stray keystroke is dropped, not the number typed so far', () => {
    const { input, type } = mount();
    type('12');
    type('12a');
    expect(input.value).toBe('12');
  });

  test('changed on another device: number and unit both follow', () => {
    const { input, type } = mount();
    act(() =>
      updateTradePrefs(() => ({ pendingOrderTtl: { value: 4, unit: 'hour' } })),
    );
    expect(input.value).toBe('4');
    // happy-dom's Radix trigger shows no text; the unit shows in what's stored
    type('5');
    fireEvent.blur(input);
    expect(stored).toEqual({ value: 5, unit: 'hour' });
  });
});
