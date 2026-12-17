/**
 * The plan order trigger price string sent upstream (planTriggerPriceStr in
 * apps/web/src/lib/perp-format.ts).
 *
 * #399 changed it from a hardcoded 8 places to "the tick's decimal places",
 * which, with a power-of-10 tick, means snapping to the nearest tick: a
 * trigger price entered right at the current price got pushed to the other
 * side of it, the server then judged "rises to" as "falls to", and the order
 * was placed with the opposite meaning (release #401 review). Two things are
 * locked here: no nearest rounding, and no truncating real digits when the
 * tick is finer.
 */
import { describe, expect, test } from 'bun:test';
import { planTriggerPriceStr } from '../apps/web/src/lib/perp-format';

describe('planTriggerPriceStr', () => {
  test('input finer than the tick is sent as is, not snapped (rounding is left to the server, directionally)', () => {
    // BTC tick 0.1: rounding 84471.14 to 1 decimal place would give 84471.1
    expect(planTriggerPriceStr('84471.14', 1)).toBe('84471.14');
    expect(planTriggerPriceStr('84471.16', 1)).toBe('84471.16');
    expect(planTriggerPriceStr('100.5', 0)).toBe('100.5');
  });

  test('follows the tick when it is finer than 8 digits, never truncating real digits', () => {
    expect(planTriggerPriceStr('0.0000123456', 10)).toBe('0.0000123456');
  });

  test('strips only float tails and trailing zeros', () => {
    expect(planTriggerPriceStr(84471.13, 1)).toBe('84471.13');
    expect(planTriggerPriceStr('46130.30', 1)).toBe('46130.3');
  });
});
