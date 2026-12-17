import { describe, expect, test } from 'bun:test';
import { listAdapters } from '../src';

/**
 * Conformance suite: every adapter must pass the same set of behavioral
 * assertions (reconnect compensation, idempotency, precision rounding, error
 * mapping, declared capabilities matching actual behavior), run against
 * testnet/mock. Adding an exchange = implement the interface + pass
 * conformance.
 *
 * TODO: getFills compensation after reconnect loses no events; clientOrderId
 *       idempotency; QTY_NOT_REPRESENTABLE rounding; consistency of
 *       capabilities with actual behavior.
 */
describe('exchange adapter conformance', () => {
  test('every registered adapter declares capabilities', () => {
    for (const adapter of listAdapters()) {
      expect(adapter.capabilities.marketTypes.length).toBeGreaterThan(0);
      expect(adapter.capabilities.broker.mechanism).toBeDefined();
    }
  });
});
