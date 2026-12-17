import { describe, expect, test } from 'bun:test';
import { type PriceAlert, priceAlert } from '@hoko/schemas';
import { alertDecimals, renderPriceAlertFired } from './price-alert';

/** #2025: the pushed words of a price alert firing */

function alert(over: Record<string, unknown> = {}): PriceAlert {
  return priceAlert.parse({
    id: '00000000-0000-4000-8000-000000000001',
    exchange: 'bitget',
    env: 'demo',
    symbol: 'ETH-USDT-PERP',
    target: { kind: 'price', price: '3000.5' },
    condition: 'cross',
    frequency: { kind: 'once' },
    status: 'triggered',
    createdAt: 1,
    ...over,
  });
}

describe('renderPriceAlertFired', () => {
  test('generated title, crossing, price, market line (demo marked)', () => {
    const r = renderPriceAlertFired('zh', {
      alert: alert(),
      direction: 'up',
      level: 3000.5,
      price: 3001.25,
      late: false,
    });
    expect(r).toEqual({
      title: 'ETH-USDT-PERP 价格提醒',
      body: '上穿 3,000.50 · 现价 3,001.25\nBITGET（模拟盘）',
    });
  });

  test("the user's name leads; note and late in English", () => {
    const r = renderPriceAlertFired('en', {
      alert: alert({
        name: 'Breakout',
        note: 'check volume',
        env: 'live',
        condition: 'below',
      }),
      direction: 'down',
      level: 3000.5,
      price: 2999,
      late: true,
    });
    expect(r.title).toBe('Breakout');
    expect(r.body).toBe(
      'Below 3,000.50 · Now 2,999.00\ncheck volume\nThe price feed had dropped; this alert may be late\nBITGET',
    );
  });

  test('channel bounds and decimals from the saved levels', () => {
    const a = alert({
      target: { kind: 'channel', lower: '0.1234', upper: '0.2' },
      condition: 'exitChannel',
    });
    expect(alertDecimals(a)).toBe(4);
    const r = renderPriceAlertFired('zh', {
      alert: a,
      direction: 'up',
      level: 0.2,
      price: 0.20051,
      late: false,
    });
    expect(r.body.split('\n')[0]).toBe(
      '离开通道 0.1234 – 0.2000 · 现价 0.2005',
    );
  });
});
