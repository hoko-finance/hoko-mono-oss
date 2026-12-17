import { describe, expect, test } from 'bun:test';
import { renderHook } from '@testing-library/react';
import { setupDom } from '../test/dom';
import { SETTLE_TICK_MS, useSettleWhileBusy } from './use-settle-while-busy';

setupDom();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The one in-flight tick the chart hosts share (2026-10-21 review: six
 * copies): ticks only while busy, and each tick runs the latest settle
 */
describe('useSettleWhileBusy', () => {
  test('ticks while busy with the latest settle; stops when not busy', async () => {
    const calls: string[] = [];
    const h = renderHook(
      ({ busy, tag }) => useSettleWhileBusy(busy, () => calls.push(tag)),
      { initialProps: { busy: true, tag: 'first' } },
    );
    h.rerender({ busy: true, tag: 'latest' });
    await wait(SETTLE_TICK_MS + 150);
    expect(calls).toEqual(['latest']);
    h.rerender({ busy: false, tag: 'latest' });
    await wait(SETTLE_TICK_MS + 150);
    expect(calls).toEqual(['latest']);
    h.unmount();
  });
});
