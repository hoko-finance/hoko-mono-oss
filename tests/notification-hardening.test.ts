import { describe, expect, test } from 'bun:test';
import { exchangeChildResultLine, pnlLine } from '@hoko/notifications';
import {
  isKnownPushEndpoint,
  pushSubscriptionInput,
  safeNotificationUrl,
  sanitizeNotificationPath,
} from '@hoko/schemas';
import { failureCode } from '../apps/engine/src/lib/notify-events';

/**
 * Several hardenings from the #428 notification-path review. Each is written
 * in the shape "before the change it would let through / say the wrong
 * thing".
 */

describe('push endpoint allowlist (blind SSRF)', () => {
  test('real endpoint forms of all four push services are allowed', () => {
    for (const ep of [
      'https://fcm.googleapis.com/fcm/send/abc:def',
      'https://updates.push.services.mozilla.com/wpush/v2/gAAA',
      'https://web.push.apple.com/QGx1',
      'https://wns2-by3p.notify.windows.com/w/?token=AwY',
    ]) {
      expect(isKnownPushEndpoint(ep)).toBe(true);
    }
  });

  test('intranet / arbitrary hosts / non-https / explicit ports / suffix spoofing are all rejected', () => {
    for (const ep of [
      'https://169.254.169.254/latest/meta-data',
      'https://localhost:6379/',
      'http://fcm.googleapis.com/fcm/send/x',
      'https://fcm.googleapis.com:8443/fcm/send/x',
      'https://evilfcm.googleapis.com.attacker.io/x',
      'https://notfcm.googleapis.com.evil/x',
      'not a url',
    ]) {
      expect(isKnownPushEndpoint(ep)).toBe(false);
    }
  });

  test('the subscription entry schema uses the same check', () => {
    const keys = { p256dh: 'p', auth: 'a' };
    expect(
      pushSubscriptionInput.safeParse({
        endpoint: 'https://10.0.0.5/x',
        keys,
      }).success,
    ).toBe(false);
    expect(
      pushSubscriptionInput.safeParse({
        endpoint: 'https://fcm.googleapis.com/fcm/send/x',
        keys,
      }).success,
    ).toBe(true);
  });
});

describe('in-app paths: control characters that URL parsing strips', () => {
  const origin = 'https://app.hoko.test';

  test('`/\\t/evil.com` does not literally start with // but parses as cross-site — must be rejected', () => {
    expect(sanitizeNotificationPath('/\t/evil.com')).toBeUndefined();
    expect(sanitizeNotificationPath('/\n/evil.com')).toBeUndefined();
    expect(safeNotificationUrl('/\t/evil.com', origin)).toBe(
      `${origin}/notifications`,
    );
  });

  test('normal in-app paths are unaffected', () => {
    expect(sanitizeNotificationPath('/perps')).toBe('/perps');
    expect(safeNotificationUrl('/options?tab=1', origin)).toBe(
      `${origin}/options?tab=1`,
    );
  });
});

describe('failure reasons normalized by code', () => {
  test('reasons with a tail take the code before the colon', () => {
    expect(failureCode('ack_unknown: fetch failed: ETIMEDOUT')).toBe(
      'ack_unknown',
    );
    expect(failureCode('ioc_partial:0.3/1')).toBe('ioc_partial');
    expect(failureCode('no_position')).toBe('no_position');
  });
});

describe('result line of child orders placed by the exchange', () => {
  test('terminal with 0 filled: says clearly it did not go through, never "order placed on your behalf"', () => {
    const line = exchangeChildResultLine('zh', {
      reduceOnly: true,
      filledQuantity: '0',
      status: 'canceled',
    });
    expect(line).toContain('未成交即被撤销');
    expect(line).not.toContain('已代为下单');
  });

  test('still in flight: keeps "fill progress per the order list"', () => {
    expect(
      exchangeChildResultLine('zh', {
        reduceOnly: true,
        filledQuantity: '0',
        status: 'open',
      }),
    ).toContain('已代为下单');
  });

  test('with fills: close per strategy + size', () => {
    expect(
      exchangeChildResultLine('zh', {
        reduceOnly: true,
        filledQuantity: '0.1',
        avgFillPrice: '3000',
        status: 'filled',
      }),
    ).toContain('0.1');
  });

  test('the English dictionary has both new lines', () => {
    const en = exchangeChildResultLine('en', {
      reduceOnly: true,
      filledQuantity: '0',
      status: 'canceled',
    });
    expect(en).not.toMatch(/[一-鿿]/);
  });
});

describe('PnL line: small amounts that cannot be printed must not become a signed zero', () => {
  test('the −0.00001 measured on demo: reads "loss under 0.0001", not -0.0000', () => {
    const line = pnlLine({ pnl: -0.00001, currency: 'USDT' }, 'zh');
    expect(line).toBe('本笔盈亏 亏损不足 0.0001 USDT（未计手续费）');
    expect(line).not.toMatch(/[+-]0\.0+\b/);
  });

  test('the same for the positive side', () => {
    expect(pnlLine({ pnl: 0.00003, currency: 'USDT' }, 'zh')).toBe(
      '本笔盈亏 盈利不足 0.0001 USDT（未计手续费）',
    );
  });

  test('amounts always have four decimals (including ≥1 and exact breakeven)', () => {
    expect(pnlLine({ pnl: 0.0042, currency: 'USDT' }, 'zh')).toContain(
      '+0.0042 USDT',
    );
    expect(pnlLine({ pnl: -12.34567, currency: 'USDT' }, 'zh')).toContain(
      '-12.3457 USDT',
    );
    expect(pnlLine({ pnl: 0, currency: 'USDT' }, 'zh')).toContain(
      '本笔盈亏 0.0000 USDT',
    );
  });

  /**
   * Both percentages must carry names: on a 10x position a +1% price move and
   * a +10% ROE differ tenfold; printing bare percentages guarantees users
   * can't match them against the exchange app.
   */
  test('price change and ROE are both printed, each labeled', () => {
    expect(
      pnlLine(
        { pnl: 6, currency: 'USDT', priceChangeRatio: 0.01, roe: 0.1 },
        'zh',
      ),
    ).toBe('本笔盈亏 +6.0000 USDT（价格 +1.00%，收益率 +10.00%，未计手续费）');
    expect(
      pnlLine(
        { pnl: -6, currency: 'USDT', priceChangeRatio: -0.01, roe: -0.1 },
        'en',
      ),
    ).toBe(
      'Realized P&L -6.0000 USDT (price -1.00%, ROE -10.00%, before fees)',
    );
  });

  /**
   * #469: a short's take-profit is "price fell, made money". pnlLine prints
   * the data as is and doesn't flip the sign of any percentage — opposite
   * signs are correct; don't "unify" them to the same sign here.
   */
  test('short take-profit: negative price change, positive PnL and ROE, each printed with its own sign', () => {
    expect(
      pnlLine(
        { pnl: 80, currency: 'USDT', priceChangeRatio: -0.01, roe: 0.1 },
        'zh',
      ),
    ).toBe('本笔盈亏 +80.0000 USDT（价格 -1.00%，收益率 +10.00%，未计手续费）');
  });

  test('without ROE only the price is printed; a percentage rounded to zero is not printed as -0.00%', () => {
    expect(
      pnlLine(
        { pnl: -0.5, currency: 'USDT', priceChangeRatio: -0.00001 },
        'zh',
      ),
    ).toBe('本笔盈亏 -0.5000 USDT（价格 -<0.01%，未计手续费）');
  });

  test('English has entries (direction words are translated too)', () => {
    const en = pnlLine({ pnl: -0.00001, currency: 'USDT' }, 'en');
    expect(en).toBe('Realized P&L: loss under 0.0001 USDT (before fees)');
  });
});
