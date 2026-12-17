import { describe, expect, test } from 'bun:test';
import type { PerpTpslLeg } from '@hoko/schemas';
import {
  type AttachedLegPlan,
  amendedAttachIsOrderScoped,
  planAttachedLeg,
} from './perp-order-tpsl';

/**
 * Conversion core for amending attached TP/SL on resting orders (4c review
 * #7).
 *
 * Every rule pinned here is of the "no error, just quietly places the wrong
 * order" kind; a smoke run takes over ten seconds and ties up a real demo
 * trading account, so pinning them statically is the first gate:
 * - **Check direction on the raw value first, then align** — done the other
 *   way round, `alignTriggerAwayFromAnchor` "pushes" a wrong-direction input
 *   one tick beyond the anchor, quietly laundering it into a valid value;
 * - Identical to the frozen leg = keep (Bitget re-sending the same preset
 *   hits 25571);
 * - Legs with `registered:false` don't count as existing (protection is
 *   missing; resubmitting as is must go out);
 * - Order price and trigger price snap to the tick grid the same way
 *   (unaligned, the next comparison always sees "changed" and wastes an
 *   exchange call).
 */

const ANCHOR = 60_000;
const TICK = 0.1;

const leg = (
  l: 'takeProfit' | 'stopLoss',
  triggerPrice: string,
  extra: Partial<PerpTpslLeg> = {},
): PerpTpslLeg => ({
  leg: l,
  triggerPrice,
  source: 'mark',
  carrier: 'native',
  ...extra,
});

const plan = (
  args: Partial<Parameters<typeof planAttachedLeg>[0]> = {},
): AttachedLegPlan =>
  planAttachedLeg({
    leg: 'takeProfit',
    patch: undefined,
    current: [],
    side: 'buy',
    anchor: ANCHOR,
    tick: TICK,
    ...args,
  });

describe('direction check (checks the raw value first, then aligns)', () => {
  test('long TP below the order price → rejected, not laundered by alignment', () => {
    expect(
      plan({
        leg: 'takeProfit',
        patch: {
          triggerPrice: '59999.95',
          source: 'mark',
          execution: 'market',
        },
      }),
    ).toEqual({ kind: 'reject', error: 'tp_trigger_side_invalid' });
  });
  test('long SL above the order price → rejected', () => {
    expect(
      plan({
        leg: 'stopLoss',
        patch: { triggerPrice: '60001', source: 'mark', execution: 'market' },
      }),
    ).toEqual({ kind: 'reject', error: 'sl_trigger_side_invalid' });
  });
  test('short (sell to open) is reversed: TP below and SL above are valid', () => {
    expect(
      plan({
        side: 'sell',
        leg: 'takeProfit',
        patch: { triggerPrice: '55000', source: 'mark', execution: 'market' },
      }).kind,
    ).toBe('set');
    expect(
      plan({
        side: 'sell',
        leg: 'stopLoss',
        patch: { triggerPrice: '66000', source: 'mark', execution: 'market' },
      }).kind,
    ).toBe('set');
  });
  test('a TP less than one tick away is pushed one tick past the anchor in its direction (only ever farther from the anchor)', () => {
    const p = plan({
      patch: { triggerPrice: '60000.04', source: 'mark', execution: 'market' },
    });
    expect(p.kind === 'set' && p.leg.triggerPrice).toBe('60000.1');
  });
});

describe('limit order price against its own trigger (#2041)', () => {
  test('long TP moved down with its sell limit left above the new trigger → rejected', () => {
    expect(
      plan({
        patch: {
          triggerPrice: '61000',
          source: 'last',
          execution: 'limit',
          price: '61500',
        },
      }),
    ).toEqual({ kind: 'reject', error: 'limit_price_beyond_trigger' });
  });
  test('limit at or below the trigger (long), at or above it (short) → set', () => {
    for (const price of ['61000', '60900']) {
      expect(
        plan({
          patch: {
            triggerPrice: '61000',
            source: 'last',
            execution: 'limit',
            price,
          },
        }).kind,
      ).toBe('set');
    }
    expect(
      plan({
        side: 'sell',
        leg: 'takeProfit',
        patch: {
          triggerPrice: '55000',
          source: 'last',
          execution: 'limit',
          price: '55100',
        },
      }).kind,
    ).toBe('set');
    expect(
      plan({
        side: 'sell',
        leg: 'stopLoss',
        patch: {
          triggerPrice: '66000',
          source: 'mark',
          execution: 'limit',
          price: '65900',
        },
      }),
    ).toEqual({ kind: 'reject', error: 'limit_price_beyond_trigger' });
  });
});

describe('comparison with frozen legs', () => {
  const same = {
    triggerPrice: '61000',
    source: 'mark',
    execution: 'market',
  } as const;
  test('identical → keep (no wasted exchange call)', () => {
    expect(
      plan({ patch: same, current: [leg('takeProfit', '61000')] }),
    ).toEqual({ kind: 'keep' });
  });
  test('trigger source changed → set', () => {
    expect(
      plan({
        patch: { ...same, source: 'last' },
        current: [leg('takeProfit', '61000')],
      }).kind,
    ).toBe('set');
  });
  test('switching market ↔ limit counts as a change', () => {
    expect(
      plan({
        patch: { ...same, execution: 'limit', price: '60900' },
        current: [leg('takeProfit', '61000')],
      }).kind,
    ).toBe('set');
    expect(
      plan({
        patch: same,
        current: [leg('takeProfit', '61000', { orderPrice: '60900' })],
      }).kind,
    ).toBe('set');
  });
  test('legs with registered:false do not count as existing: resubmitting them unchanged must go out', () => {
    expect(
      plan({
        patch: same,
        current: [leg('takeProfit', '61000', { registered: false })],
      }).kind,
    ).toBe('set');
    // The other two of the three states still compare as "exists"
    expect(
      plan({
        patch: same,
        current: [leg('takeProfit', '61000', { registered: true })],
      }),
    ).toEqual({ kind: 'keep' });
  });
  test('legs on the other side do not take part in the comparison', () => {
    expect(
      plan({ patch: same, current: [leg('stopLoss', '61000')] }).kind,
    ).toBe('set');
  });
});

describe('removal', () => {
  test('leg exists locally → remove', () => {
    expect(
      plan({
        patch: { remove: true },
        current: [leg('takeProfit', '61000')],
      }),
    ).toEqual({ kind: 'remove' });
  });
  test('legs with registered:false are cleared locally only, without calling the exchange (it never had them)', () => {
    expect(
      plan({
        patch: { remove: true },
        current: [leg('takeProfit', '61000', { registered: false })],
      }),
    ).toEqual({ kind: 'remove_local' });
  });
  test('registered:true / unverified legs → really removed', () => {
    expect(
      plan({
        patch: { remove: true },
        current: [leg('takeProfit', '61000', { registered: true })],
      }),
    ).toEqual({ kind: 'remove' });
  });
  test('leg not present locally → keep (OKX treats sending 0 without an attachAlgoId as a parameter error)', () => {
    expect(plan({ patch: { remove: true }, current: [] })).toEqual({
      kind: 'keep',
    });
    expect(
      plan({ patch: { remove: true }, current: [leg('stopLoss', '5')] }),
    ).toEqual({ kind: 'keep' });
  });
  test('omitted = unchanged', () => {
    expect(plan({ patch: undefined })).toEqual({ kind: 'keep' });
  });
});

describe('order price (limit execution)', () => {
  test('snapped to the tick grid before freezing, the same value sent to the adapter', () => {
    const p = plan({
      patch: {
        triggerPrice: '61000',
        source: 'mark',
        execution: 'limit',
        price: '60899.97',
      },
    });
    expect(p.kind === 'set' && p.price).toBe('60900');
    expect(p.kind === 'set' && p.leg.orderPrice).toBe('60900');
  });
  test('same as the frozen value after alignment → keep (the next submission makes no wasted exchange call)', () => {
    expect(
      plan({
        patch: {
          triggerPrice: '61000',
          source: 'mark',
          execution: 'limit',
          price: '60899.97',
        },
        current: [leg('takeProfit', '61000', { orderPrice: '60900' })],
      }),
    ).toEqual({ kind: 'keep' });
  });
  test('market execution carries no order price', () => {
    const p = plan({
      patch: { triggerPrice: '61000', source: 'mark', execution: 'market' },
    });
    expect(p.kind === 'set' && p.price).toBeUndefined();
    expect(p.kind === 'set' && p.leg.orderPrice).toBeUndefined();
  });
});

describe('tick unavailable (tick=0)', () => {
  test('no grid alignment and no decimal truncation; the direction check still applies', () => {
    const p = plan({
      tick: 0,
      patch: { triggerPrice: '61000.123', source: 'mark', execution: 'market' },
    });
    expect(p.kind === 'set' && p.leg.triggerPrice).toBe('61000.123');
    expect(
      plan({
        tick: 0,
        patch: { triggerPrice: '59000', source: 'mark', execution: 'market' },
      }),
    ).toEqual({ kind: 'reject', error: 'tp_trigger_side_invalid' });
  });
  /**
   * Low-priced coin regression: `snapDecimals(x, undefined)` truncates to 0
   * decimals, turning 0.18 into `0` — and 0 is both exchanges' dialect for
   * "delete this leg", so the stop-loss would silently vanish.
   */
  test('not a single decimal place may be cut on low-priced contracts (0.18 must not become 0)', () => {
    const p = plan({
      tick: 0,
      anchor: 0.2,
      leg: 'stopLoss',
      patch: { triggerPrice: '0.18', source: 'mark', execution: 'market' },
    });
    expect(p.kind === 'set' && p.leg.triggerPrice).toBe('0.18');
  });
});

/**
 * Whether adding a leg after the fact may bypass the platform-leg gate
 * (#1015): the registry is in `nativeAttachIsOrderScoped` (carrier
 * `order_amend`); this pins the extra condition the amend path adds — only
 * open for orders with no fill at all.
 */
describe('per-order decision for legs added after placement (#1015)', () => {
  const scoped = (
    exchange: 'okx' | 'bitget' | 'deribit',
    positionMode: 'one_way' | 'hedge' | null,
    orderStatus: string,
  ) => amendedAttachIsOrderScoped({ exchange, positionMode, orderStatus });

  test('unfilled OKX / Bitget orders in net mode: per-order, allowed', () => {
    expect(scoped('okx', 'one_way', 'open')).toBe(true);
    expect(scoped('bitget', 'one_way', 'open')).toBe(true);
  });

  test('partially filled orders: untested, still blocked', () => {
    expect(scoped('okx', 'one_way', 'partiallyFilled')).toBe(false);
    expect(scoped('bitget', 'one_way', 'partiallyFilled')).toBe(false);
  });

  test('hedge mode: unfilled orders on both exchanges allowed (observed per-order), partial fills still blocked', () => {
    expect(scoped('okx', 'hedge', 'open')).toBe(true);
    expect(scoped('bitget', 'hedge', 'open')).toBe(true);
    expect(scoped('okx', 'hedge', 'partiallyFilled')).toBe(false);
    expect(scoped('bitget', 'hedge', 'partiallyFilled')).toBe(false);
  });

  test('unknown position mode and Deribit: still blocked', () => {
    expect(scoped('okx', null, 'open')).toBe(false);
    expect(scoped('deribit', 'one_way', 'open')).toBe(false);
  });
});
