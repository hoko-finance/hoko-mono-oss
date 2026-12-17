import { describe, expect, test } from 'bun:test';
import { orderHaptic } from './trade-haptics';

describe('orderHaptic (#2340)', () => {
  test('placing and closing: accepted buzzes success, a rejection error', () => {
    for (const key of [
      'perp_order',
      'perp_plan_order',
      'perp_position_close',
      'perp_position_reverse',
      'option_novice_order',
      'option_pro_order',
      'option_position_close',
    ]) {
      expect(orderHaptic([key], { ok: true })).toBe('success');
      expect(orderHaptic([key], { ok: false, error: new Error('x') })).toBe(
        'error',
      );
    }
  });

  test('cancels, amends, TP/SL and other writes stay silent', () => {
    for (const key of [
      'perp_order_cancel',
      'perp_order_amend',
      'perp_plan_order_cancel',
      'tpsl_amend',
      'trade_note_save',
    ]) {
      expect(orderHaptic([key], { ok: true })).toBeNull();
      expect(
        orderHaptic([key], { ok: false, error: new Error('x') }),
      ).toBeNull();
    }
    expect(orderHaptic(undefined, { ok: true })).toBeNull();
  });

  test('an aborted request (left the page) is not a rejection', () => {
    const abort = new DOMException('gone', 'AbortError');
    expect(orderHaptic(['perp_order'], { ok: false, error: abort })).toBeNull();
  });
});
