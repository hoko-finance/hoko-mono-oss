import { describe, expect, test } from 'bun:test';
import {
  isPaperTriggerSource,
  isTriggered,
  planTriggerDirection,
  tpslTriggerDirection,
  triggerPrice,
} from './triggers';

describe('trigger sources', () => {
  test('last and mark only; index is not evaluated by paper', () => {
    expect(isPaperTriggerSource('last')).toBe(true);
    expect(isPaperTriggerSource('mark')).toBe(true);
    expect(isPaperTriggerSource('index')).toBe(false);
  });

  test('last prefers the real trade price', () => {
    expect(
      triggerPrice(
        { last: '100', lastTradePrice: '101', markPrice: '102' },
        'last',
      ),
    ).toBe(101);
    expect(triggerPrice({ last: '100' }, 'last')).toBe(100);
  });

  test("OKX's last: '0' placeholder never fires a fall trigger", () => {
    expect(
      triggerPrice({ last: '0', markPrice: '100' }, 'last'),
    ).toBeUndefined();
  });

  test('mark has no fallback', () => {
    expect(triggerPrice({ last: '100' }, 'mark')).toBeUndefined();
    expect(triggerPrice({ last: '100', markPrice: '99.5' }, 'mark')).toBe(99.5);
  });
});

describe('directions', () => {
  test('plan order direction is fixed from the reference at placement', () => {
    expect(planTriggerDirection(110, 100)).toBe('rise');
    expect(planTriggerDirection(90, 100)).toBe('fall');
    expect(planTriggerDirection(100, 100)).toBe('rise');
  });

  test('TP/SL direction follows the position side', () => {
    expect(tpslTriggerDirection('long', 'tp')).toBe('rise');
    expect(tpslTriggerDirection('long', 'sl')).toBe('fall');
    expect(tpslTriggerDirection('short', 'tp')).toBe('fall');
    expect(tpslTriggerDirection('short', 'sl')).toBe('rise');
  });
});

describe('isTriggered', () => {
  test('inclusive at the trigger price', () => {
    expect(isTriggered({ direction: 'rise', triggerAt: 100, price: 100 })).toBe(
      true,
    );
    expect(
      isTriggered({ direction: 'rise', triggerAt: 100, price: 99.9 }),
    ).toBe(false);
    expect(isTriggered({ direction: 'fall', triggerAt: 100, price: 100 })).toBe(
      true,
    );
    expect(
      isTriggered({ direction: 'fall', triggerAt: 100, price: 100.1 }),
    ).toBe(false);
  });

  test('no price, no trigger', () => {
    expect(
      isTriggered({ direction: 'fall', triggerAt: 100, price: undefined }),
    ).toBe(false);
    expect(isTriggered({ direction: 'fall', triggerAt: 100, price: 0 })).toBe(
      false,
    );
  });

  test('a stop already beyond mark fires on the next evaluation', () => {
    const direction = tpslTriggerDirection('long', 'sl');
    expect(isTriggered({ direction, triggerAt: 100, price: 95 })).toBe(true);
  });
});
