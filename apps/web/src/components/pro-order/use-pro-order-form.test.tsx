import { describe, expect, test } from 'bun:test';
import { proOrderRequest } from '@hoko/schemas';
import { act, renderHook } from '@testing-library/react';
import { setupDom } from '../../test/dom';
import { PLAN_PRICE_MODES, useProOrderForm } from './use-pro-order-form';

/**
 * Plan order request shape (#792 / #793). Locks "what the form sends", not
 * the UI: the three execution price tiers must become `execution:'limit'` +
 * the matching priceOption, with no custom price; an empty expiry omits the
 * field (the server fills in 30 minutes), ticking "不设" (None) sends an
 * explicit null.
 */

setupDom();

const CTX = {
  exchange: 'okx' as const,
  underlying: 'BTC' as const,
  settle: 'coin' as const,
  expiryTs: 1_800_000_000_000,
  symbol: 'BTC-USD-250101-100000-C',
  quantity: '1',
};

function planForm() {
  const hook = renderHook(() => useProOrderForm());
  act(() => hook.result.current.switchTab('plan'));
  act(() => hook.result.current.setTriggerPrice('100000'));
  return hook;
}

describe('plan order: three execution price options', () => {
  test('all three send execution=limit + the matching priceOption and pass the schema', () => {
    for (const mode of PLAN_PRICE_MODES) {
      const hook = planForm();
      act(() => hook.result.current.setPriceMode(mode));
      const req = hook.result.current.buildRequest(CTX);
      expect(req.entryTrigger?.execution).toBe('limit');
      // The mode value is the request-level priceOption; sent as is
      expect(req.priceOption).toBe(mode);
      expect(req.customPrice).toBeUndefined();
      expect(proOrderRequest.safeParse(req).success).toBe(true);
    }
  });

  test('switching into plan order defaults to the best ask price', () => {
    const req = planForm().result.current.buildRequest(CTX);
    expect(req.priceOption).toBe('ask');
  });
});

describe('plan order: order validity period', () => {
  test('empty = field omitted (server fills 30), displayed value is 30', () => {
    const hook = planForm();
    expect(hook.result.current.usesTtl).toBe(true);
    expect(hook.result.current.effectiveTtlForDisplay).toBe(30);
    expect('ttlMinutes' in hook.result.current.buildRequest(CTX)).toBe(false);
  });

  test('checking "None" = explicit null', () => {
    const hook = planForm();
    act(() => hook.result.current.setNoTtl(true));
    expect(hook.result.current.buildRequest(CTX).ttlMinutes).toBe(null);
    expect(hook.result.current.effectiveTtlForDisplay).toBeUndefined();
  });

  test('an entered number is sent as is', () => {
    const hook = planForm();
    act(() => hook.result.current.setTtlInput('45'));
    expect(hook.result.current.buildRequest(CTX).ttlMinutes).toBe(45);
  });
});
