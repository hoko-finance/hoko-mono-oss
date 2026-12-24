import { afterEach, describe, expect, test } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import type { StopPct } from '@/lib/perp-loss-sizing';
import { setupDom } from '../test/dom';

// lib/trade-prefs pulls in the chart sync modules and lib/api, which reach
// lib/telemetry: it reads constants Vite's define injects at module
// evaluation. Same values as the other component tests, reporting off
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});
const { useChartDraftTpsl } = await import('./perp-chart-draft-tpsl');
type ChartPick = import('./perp-chart-pick-order').ChartPick;
const { draftRiskNow, updateTradePrefs } = await import('@/lib/trade-prefs');
const { draftLegKey } = await import('@/lib/vela/draft-tpsl');

setupDom();

/**
 * A draft line drawn under the market popover's Loss unit (#1974): it comes
 * up with both legs and the popover's amount stamped (`lossUnit`), and from
 * there behaves as a #1819 draft — with the preset switched **off** (the
 * default), which is the point: the popover's unit leads, not the preset.
 *
 * Buy Limit @ 100,000, 10x: SL 95,000 (stop 50%), TP 110,000 (R:R 2),
 * loss 10 → 10 ÷ 5,000 = 0.002 on a 0.0001 lot
 */
const DRAFT: ChartPick = {
  order: { side: 'buy', kind: 'limit' },
  price: '100000.0',
  tpsl: { sl: '95000.0', tp: [{ id: 1, price: '110000.0', ratio: '100' }] },
  risk: { lossAmount: 10, lossUnit: true },
};

function setup(maxQty = 1, stopPct: StopPct = 50, initial: ChartPick = DRAFT) {
  return renderHook(() => {
    const [draft, setDraft] = useState<ChartPick | undefined>(initial);
    const hook = useChartDraftTpsl({
      draft,
      setDraft: (next) => setDraft(next),
      dragPrice: undefined,
      tick: '0.1',
      qty: 0.0001,
      grid: { lotSize: 0.0001, qtyDp: 4, minSize: 0.0001 },
      always: false,
      compact: false,
      risk: {
        leverage: 10,
        marginMode: 'cross',
        maxQty,
        available: 1000,
        base: 'BTC',
        quote: 'USDT',
        stopPct,
      },
    });
    return { hook, draft };
  });
}

/** Drag a dropped leg and release it at `price` */
function moveLeg(
  r: ReturnType<typeof setup>['result'],
  key: string,
  price: number,
) {
  act(() => {
    r.current.hook.drag.start(key);
  });
  act(() => {
    r.current.hook.drag.move(key, price);
  });
  act(() => {
    r.current.hook.drag.end(key, price);
  });
}

describe('a Loss-unit draft line (#1974), preset off', () => {
  test('sized from the stamped amount at its SL, said as the popover says it', () => {
    expect(draftRiskNow().enabled).toBe(false);
    const { result } = setup();
    expect(result.current.hook.riskQty).toBe('0.002');
    expect(result.current.hook.sizeText).toContain('0.002 BTC');
    expect(result.current.hook.sizeText).toContain('10 USDT');
    expect(result.current.hook.confirmBlock).toBeUndefined();
  });

  test('dragging the SL keeps the amount and resizes; dragging the TP changes only the TP', () => {
    const { result } = setup();
    moveLeg(result, draftLegKey({ leg: 'sl' }), 97_500);
    expect(result.current.draft?.tpsl?.sl).toBe('97500.0');
    // 10 ÷ 2,500
    expect(result.current.hook.riskQty).toBe('0.004');
    moveLeg(result, draftLegKey({ leg: 'tp', id: 1 }), 120_000);
    expect(result.current.draft?.tpsl?.tp?.[0]?.price).toBe('120000.0');
    expect(result.current.draft?.tpsl?.sl).toBe('97500.0');
    expect(result.current.hook.riskQty).toBe('0.004');
  });

  test('an SL released in the over-margin band snaps back (#1969), the line stays as it was', () => {
    // Max-open 0.003: an SL nearer than 10 ÷ 0.0031 ≈ 3,226 is over
    const { result } = setup(0.003);
    moveLeg(result, draftLegKey({ leg: 'sl' }), 98_000);
    expect(result.current.draft?.tpsl?.sl).toBe('95000.0');
    expect(result.current.hook.riskQty).toBe('0.002');
  });

  test('a size past max-open blocks Confirm (never clamped)', () => {
    const { result } = setup(0.001);
    expect(result.current.hook.confirmBlock).toBeDefined();
  });

  test('× on the SL: back to the plain size; × on both: the stamp goes too', () => {
    const { result } = setup();
    act(() => {
      result.current.hook.close(draftLegKey({ leg: 'sl' }));
    });
    expect(result.current.hook.riskQty).toBeUndefined();
    expect(result.current.draft?.risk?.lossUnit).toBe(true);
    act(() => {
      result.current.hook.close(draftLegKey({ leg: 'tp', id: 1 }));
    });
    expect(result.current.draft?.tpsl).toBeUndefined();
    expect(result.current.draft?.risk).toBeUndefined();
  });
});

describe('the preset’s stop-distance mode on ATR (#2514)', () => {
  const bare: ChartPick = {
    order: { side: 'buy', kind: 'limit' },
    price: '100000.0',
  };
  const atr = { mult: 1.5, length: 14, interval: '1H' };
  const dragTp = (r: ReturnType<typeof setup>['result'], price: number) => {
    const { buttons, buttonDrag } = r.current.hook;
    const id = String(buttons.find((b) => b.id === 'draft-drag-tp')?.id);
    act(() => buttonDrag.move('pick', id, price));
    act(() => r.current.hook.buttonDrag.end('pick', id, price));
  };
  afterEach(() => act(() => updateTradePrefs(() => ({}))));

  test('a TP dragged out brings the SL at the ATR distance, whatever the leverage', () => {
    act(() =>
      updateTradePrefs(() => ({
        draftRisk: { enabled: true, mode: 'costPct', stopBasis: 'atr' },
      })),
    );
    const { result } = setup(1, { ...atr, changePct: 3 }, bare);
    dragTp(result, 110_000);
    expect(result.current.draft?.tpsl?.sl).toBe('97000.0');
    expect(result.current.draft?.tpsl?.tp?.[0]?.price).toBe('110000.0');
  });

  test('no ATR: the TP isn’t taken either — never a draft without its stop', () => {
    act(() =>
      updateTradePrefs(() => ({
        draftRisk: { enabled: true, mode: 'costPct', stopBasis: 'atr' },
      })),
    );
    const { result } = setup(
      1,
      { ...atr, changePct: undefined, unready: 'failed' },
      bare,
    );
    dragTp(result, 110_000);
    expect(result.current.draft?.tpsl).toBeUndefined();
  });
});
