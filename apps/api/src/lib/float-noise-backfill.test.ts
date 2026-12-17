import { describe, expect, test } from 'bun:test';
import {
  denoise,
  type JsonChange,
  rewriteJson,
  sigDigits,
} from './float-noise-backfill';

/**
 * Checks for the existing float-tail backfill (#413): only touch values with
 * > 15 significant digits, the value is numerically unchanged after rewrite,
 * and in jsonb only price/qty keys change. The backfill irreversibly changes
 * other people's data, so the criteria can't be one notch too loose.
 */
describe('denoise', () => {
  test('real samples stored before #399: the tail is removed', () => {
    expect(denoise('84471.130000000005')).toBe('84471.13');
    expect(denoise('46130.300000000003')).toBe('46130.3');
    expect(denoise('84094.889999999999')).toBe('84094.89');
    expect(denoise('8029.999999999999')).toBe('8030');
    expect(denoise('0.19999999999999998')).toBe('0.2');
  });

  test('valid values with ≤ 15 significant digits are never touched (including forms with trailing zeros)', () => {
    for (const s of [
      '84471.13',
      '0.10',
      '100',
      '0.000000003',
      '123456789012345',
      '0.123456789012345',
      '-2721.99',
    ]) {
      expect(denoise(s)).toBeUndefined();
    }
  });

  test('non-decimal strings are not touched', () => {
    for (const s of ['', 'abc', '1e-7', 'NaN', '1.2.3']) {
      expect(denoise(s)).toBeUndefined();
    }
  });

  test('fine digits of low-priced coins are not cut by the decimal-place cap', () => {
    // Tiny value with 17 significant digits: trim significant digits only,
    // don't truncate to 0 at fixed decimal places
    expect(denoise('0.000000012345678901234567')).toBe(
      '0.0000000123456789012346',
    );
  });

  test('sigDigits counts significant digits, not characters', () => {
    expect(sigDigits('0.000123')).toBe(3);
    expect(sigDigits('84471.130000000005')).toBe(17);
    expect(sigDigits('100')).toBe(1);
    expect(sigDigits('-0.10')).toBe(1);
  });
});

describe('rewriteJson', () => {
  test('only prices/sizes under whitelisted keys change, each path recorded; other keys unchanged', () => {
    const changes: JsonChange[] = [];
    const out = rewriteJson(
      {
        tpsl: [
          {
            leg: 'stopLoss',
            triggerPrice: '84471.130000000005',
            source: 'mark',
          },
        ],
        tpslAnchorPrice: '85757.490000000005',
        // Not on the whitelist: never touched even if it looks like noise
        ratioPct: '33.333333333333336',
        clientOrderId: '1234567890123456789',
        // 19-digit exchange order id: it's the most common >15-digit string
        // in the dev DB; changing it breaks the order id match
        exchangeOrder: {
          orderId: '1479049458836983808',
          price: '124713.20000000001',
        },
        // Real precision of a weighted average price, not a binary tail
        lastRescaledAvgPrice: '77595.6666666666666667',
        trailing: { callbackAbs: '24.150000000000002' },
      },
      'raw',
      changes,
    );
    expect(out).toEqual({
      tpsl: [{ leg: 'stopLoss', triggerPrice: '84471.13', source: 'mark' }],
      tpslAnchorPrice: '85757.49',
      ratioPct: '33.333333333333336',
      clientOrderId: '1234567890123456789',
      exchangeOrder: { orderId: '1479049458836983808', price: '124713.2' },
      lastRescaledAvgPrice: '77595.6666666666666667',
      trailing: { callbackAbs: '24.15' },
    });
    expect(changes.map((c) => c.path)).toEqual([
      'raw.tpsl[0].triggerPrice',
      'raw.tpslAnchorPrice',
      'raw.exchangeOrder.price',
      'raw.trailing.callbackAbs',
    ]);
  });

  test('nothing to change produces no changes (idempotent: a second run yields 0)', () => {
    const changes: JsonChange[] = [];
    const v = { trigger: { price: '84471.13', refPrice: '85757.49' } };
    expect(rewriteJson(v, 'spec', changes)).toEqual(v);
    expect(changes).toEqual([]);
  });
});
