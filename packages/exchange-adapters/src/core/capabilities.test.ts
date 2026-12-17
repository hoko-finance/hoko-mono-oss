import { describe, expect, test } from 'bun:test';
import { getAdapter } from '../index';

/**
 * The **market-type dimension** of attaching TP/SL to an order (added after
 * testing on both exchanges 2026-09-02).
 *
 * These assertions pin down tested conclusions, not what the docs say — the
 * two once disagreed, in the most dangerous direction: capabilities claimed
 * OKX supports attach, while on options it was dropped wholesale, so every
 * templated option order had to be sent and then looked up to learn it
 * wasn't placed. See the field comment on ExchangeCapabilities.orders for
 * the criteria (with reproduction steps).
 *
 * If this goes red some day, an exchange's behavior or declaration has
 * changed — first run the illegal-value probe in that comment to confirm
 * which side changed, then update the assertions.
 */
describe('product dimension of orders.attachedTpSl', () => {
  test('OKX: perps supported, options not (option attachAlgoOrds skips validation)', () => {
    const caps = getAdapter('okx').capabilities;
    expect(caps.orders.attachedTpSl.perp).toBe(true);
    expect(caps.orders.attachedTpSl.option).toBe(false);
  });

  test('Deribit: neither product supported', () => {
    const caps = getAdapter('deribit').capabilities;
    expect(caps.orders.attachedTpSl.perp).toBe(false);
    expect(caps.orders.attachedTpSl.option).toBe(false);
  });

  test('Bitget: no option product, option always false', () => {
    const caps = getAdapter('bitget').capabilities;
    expect(caps.marketTypes).not.toContain('option');
    expect(caps.orders.attachedTpSl.option).toBe(false);
  });

  /**
   * Options have no exchange-side protection on either exchange ⇒ the
   * platform side (engine conditional orders) is the only carrier. This
   * assertion is the machine-readable version of that product conclusion:
   * any options-capable exchange flipping option to true must first verify
   * on a real account that attach is actually registered, or acks will lie
   * in the "protected" direction.
   */
  test('for every exchange that supports options, native attach on the option side is false', () => {
    for (const ex of ['okx', 'deribit'] as const) {
      const caps = getAdapter(ex).capabilities;
      if (!caps.marketTypes.includes('option')) continue;
      expect(caps.orders.attachedTpSl.option).toBe(false);
    }
  });
});
