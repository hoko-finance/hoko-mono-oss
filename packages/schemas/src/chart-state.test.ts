import { describe, expect, test } from 'bun:test';
import {
  CHART_COLORS_KEY,
  CHART_STATE_MAX_BYTES,
  CHART_STATES_GET_MAX,
  CONFIRM_PREFS_KEY,
  chartStateKey,
  chartStateValue,
  DRAFT_RISK_ACCOUNT_BALANCE_DEFAULT,
  DRAFT_RISK_COST_PCT_DEFAULT,
  DRAFT_RISK_LOSS_AMOUNT_DEFAULT,
  DRAFT_RISK_REWARD_RISK_DEFAULT,
  DRAFT_RISK_RISK_PCT_DEFAULT,
  parseChartStateKeys,
  SLIPPAGE_PCT_MAX,
  setChartStateRequest,
  TRADE_PREFS_KEY,
  tradePrefsDoc,
} from './user';

/**
 * Chart drawings / indicators follow the account (#1006): keys are
 * user-controlled and only two shapes are accepted; values aren't parsed,
 * only size-checked.
 */

describe('chartStateKey: accepts only drawing and indicator keys', () => {
  test('drawing keys: v2 environment + perp, v1 exchange + environment + perp; indicator key: one global', () => {
    for (const k of [
      'drawings:v2:live:BTC-USDT-PERP',
      'drawings:v2:demo:ETH-USDT-PERP',
      'drawings:v1:okx:live:BTC-USDT-PERP',
      'drawings:v1:bitget:demo:ETH-USDT-PERP',
      'indicators:v1',
      'option-indicators:v1',
      'layers:v1',
      'prefs:v1',
      'confirm:v1',
      'trade:v1',
      'quicktrade:v1',
      'tv-studies:v1',
      'tv-drawings:v1:live:BTC-USDT-PERP',
      'tv-drawings:v1:demo:ETH-USDT-PERP',
    ]) {
      expect(chartStateKey.safeParse(k).success).toBe(true);
    }
  });

  test('rejects a wrong prefix, version, exchange, environment or contract shape', () => {
    for (const k of [
      'hoko-vela-drawings:v1:okx:live:BTC-USDT-PERP', // has localStorage prefix
      'drawings:v2:okx:live:BTC-USDT-PERP', // v2 has no exchange
      'drawings:v2:prod:BTC-USDT-PERP',
      'drawings:v2:live:btc-usdt-perp',
      'drawings:v2:live:BTC-USDT-SWAP',
      'drawings:v2:live:BTC-USDT-PERP:extra',
      'drawings:v3:live:BTC-USDT-PERP',
      'drawings:v1:live:BTC-USDT-PERP', // v1 must include the exchange
      'layers:v2',
      'prefs:v2',
      'prefs',
      'confirm:v2',
      'trade:v2',
      'drawings:v1:kraken:live:BTC-USDT-PERP',
      'drawings:v1:okx:prod:BTC-USDT-PERP',
      'drawings:v1:okx:live:btc-usdt-perp',
      'drawings:v1:okx:live:BTC-USDT-SWAP',
      'drawings:v1:okx:live:BTC-USDT-PERP:extra',
      'indicators:v2',
      'tv-studies:v2',
      'tv-drawings:v1:okx:live:BTC-USDT-PERP', // per environment, not exchange
      'tv-drawings:v1:prod:BTC-USDT-PERP',
      'tv-drawings:v1:live:btc-usdt-perp',
      'anything',
      '',
    ]) {
      expect(chartStateKey.safeParse(k).success).toBe(false);
    }
  });
});

describe('parseChartStateKeys: comma-separated keys in the query string', () => {
  test('the migration shot: indicator + v2 + v1 of each exchange fits within the limit', () => {
    const keys = [
      'indicators:v1',
      'drawings:v2:live:BTC-USDT-PERP',
      ...['okx', 'bitget', 'binance', 'bybit', 'deribit', 'hyperliquid'].map(
        (e) => `drawings:v1:${e}:live:BTC-USDT-PERP`,
      ),
    ];
    expect(parseChartStateKeys(keys.join(','))).toEqual(keys);
  });

  test('drops empties, deduplicates, keeps order', () => {
    expect(
      parseChartStateKeys(
        'indicators:v1,,drawings:v1:okx:live:BTC-USDT-PERP,indicators:v1',
      ),
    ).toEqual(['indicators:v1', 'drawings:v1:okx:live:BTC-USDT-PERP']);
  });

  test('empty, too many, or containing an unknown key: rejects the whole string', () => {
    expect(parseChartStateKeys('')).toBeNull();
    expect(parseChartStateKeys(',')).toBeNull();
    expect(parseChartStateKeys('indicators:v1,bogus')).toBeNull();
    const many = Array.from(
      { length: CHART_STATES_GET_MAX + 1 },
      (_, i) => `drawings:v1:okx:live:C${i}-USDT-PERP`,
    ).join(',');
    expect(parseChartStateKeys(many)).toBeNull();
  });
});

describe('chartStateValue: does not parse the shape, only checks JSON and size', () => {
  test('Vela drawing documents and indicator ledgers pass through unchanged', () => {
    expect(
      chartStateValue.safeParse({ version: 1, drawings: [{ id: 'a' }] })
        .success,
    ).toBe(true);
    expect(
      chartStateValue.safeParse(['sma', { type: 'rsi', hidden: true }]).success,
    ).toBe(true);
  });

  test('rejects oversize (by UTF-8 bytes, CJK counts as 3 bytes)', () => {
    const fits = 'x'.repeat(CHART_STATE_MAX_BYTES - 2); // +2 quotes = the cap
    expect(chartStateValue.safeParse(fits).success).toBe(true);
    expect(chartStateValue.safeParse(`${fits}x`).success).toBe(false);
    const cjk = '线'.repeat(Math.ceil(CHART_STATE_MAX_BYTES / 3));
    expect(chartStateValue.safeParse(cjk).success).toBe(false);
  });

  test('rejects what cannot be serialized (circular references, BigInt)', () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(chartStateValue.safeParse(loop).success).toBe(false);
    expect(chartStateValue.safeParse(1n).success).toBe(false);
  });

  test('PUT value may be null (= delete this key) but must not be missing', () => {
    expect(
      setChartStateRequest.safeParse({ key: 'indicators:v1', value: null })
        .success,
    ).toBe(true);
    expect(
      setChartStateRequest.safeParse({ key: 'indicators:v1' }).success,
    ).toBe(false);
  });
});

describe('confirm:v1: server checks the shape of the double-confirm toggles (#1039)', () => {
  const put = (value: unknown) =>
    setChartStateRequest.safeParse({ key: CONFIRM_PREFS_KEY, value }).success;

  test('valid: stores only touched items + items whose risk notice was seen; also accepts delete (null)', () => {
    expect(put({ confirm: {}, acked: [] })).toBe(true);
    expect(
      put({
        confirm: { 'cancel-order': false, 'perp-order-panel': true },
        acked: ['cancel-order'],
      }),
    ).toBe(true);
    // The server doesn't know specific actions: web adding an action doesn't
    // require shipping api first
    expect(put({ confirm: { 'some-future-action': false }, acked: [] })).toBe(
      true,
    );
    expect(put(null)).toBe(true);
  });

  test('rejects wrong shapes: non-boolean value, non-slug action id, missing field, too many items', () => {
    expect(put({ confirm: { 'cancel-order': 'no' }, acked: [] })).toBe(false);
    expect(put({ confirm: { 'Cancel Order': false }, acked: [] })).toBe(false);
    expect(put({ confirm: {} })).toBe(false);
    expect(put({ acked: [] })).toBe(false);
    expect(put([])).toBe(false);
    const many = Object.fromEntries(
      Array.from({ length: 33 }, (_, i) => [`a${'b'.repeat(i)}`, false]),
    );
    expect(put({ confirm: many, acked: [] })).toBe(false);
  });

  test('other keys still do not parse the value', () => {
    expect(
      setChartStateRequest.safeParse({ key: 'prefs:v1', value: [1, 2] })
        .success,
    ).toBe(true);
  });
});

describe('trade:v1: server checks the shape of the order preferences (#1166)', () => {
  const put = (value: unknown) =>
    setChartStateRequest.safeParse({ key: TRADE_PREFS_KEY, value }).success;

  test('valid: empty (never set), a slippage within range with up to two decimals, delete (null)', () => {
    expect(put({})).toBe(true);
    expect(SLIPPAGE_PCT_MAX).toBe(5);
    for (const v of [0.01, 0.07, 0.1, 0.25, 1.5, 4.99, SLIPPAGE_PCT_MAX]) {
      expect(put({ slippagePct: v })).toBe(true);
    }
    expect(put(null)).toBe(true);
  });

  test('rejects out of range, more than two decimals, non-numbers and wrong shapes', () => {
    for (const v of [0, -0.1, 0.005, 5.01, 6, 100, 0.123, Number.NaN, '0.1']) {
      expect(put({ slippagePct: v })).toBe(false);
    }
    expect(put([])).toBe(false);
    expect(put(0.1)).toBe(false);
  });
});

describe('trade:v1 pendingOrderTtl: expiry of chart-placed orders', () => {
  const put = (pendingOrderTtl: unknown) =>
    setChartStateRequest.safeParse({
      key: TRADE_PREFS_KEY,
      value: { pendingOrderTtl },
    }).success;

  test('a whole number of minutes or hours, or null for no expiry', () => {
    expect(put(null)).toBe(true);
    expect(put({ value: 15, unit: 'min' })).toBe(true);
    expect(put({ value: 2, unit: 'hour' })).toBe(true);
    // 30 days, in either unit
    expect(put({ value: 43_200, unit: 'min' })).toBe(true);
    expect(put({ value: 720, unit: 'hour' })).toBe(true);
  });

  test('rejects 0, fractions, unknown units, a bare number and over 30 days', () => {
    for (const v of [
      { value: 0, unit: 'min' },
      { value: 1.5, unit: 'hour' },
      { value: 1, unit: 'day' },
      { value: 721, unit: 'hour' },
      { value: 43_201, unit: 'min' },
      { value: 15 },
      15,
    ]) {
      expect(put(v)).toBe(false);
    }
  });
});

describe('trade:v1 draftRisk: chart draft order stop-loss & sizing preset (#1818)', () => {
  const put = (draftRisk: unknown) =>
    setChartStateRequest.safeParse({
      key: TRADE_PREFS_KEY,
      value: { draftRisk },
    }).success;

  test('every field optional: empty, partial, and the defaults themselves', () => {
    expect(put({})).toBe(true);
    expect(put({ enabled: true })).toBe(true);
    expect(put({ mode: 'costPct' })).toBe(true);
    expect(
      put({
        enabled: false,
        mode: 'amount',
        lossAmount: DRAFT_RISK_LOSS_AMOUNT_DEFAULT,
        costPct: DRAFT_RISK_COST_PCT_DEFAULT,
        rewardRisk: DRAFT_RISK_REWARD_RISK_DEFAULT,
      }),
    ).toBe(true);
    // Beside the existing fields
    expect(
      setChartStateRequest.safeParse({
        key: TRADE_PREFS_KEY,
        value: { slippagePct: 0.1, fillSound: false, draftRisk: {} },
      }).success,
    ).toBe(true);
  });

  test('reward:risk: 1–10, at most one decimal', () => {
    for (const v of [1, 1.5, 2, 3.3, 9.9, 10]) {
      expect(put({ rewardRisk: v })).toBe(true);
    }
    for (const v of [0.9, 0, -2, 1.55, 10.1, 11, Number.NaN, '2']) {
      expect(put({ rewardRisk: v })).toBe(false);
    }
  });

  test('cost percent: whole numbers 1–80', () => {
    for (const v of [1, 50, 80]) expect(put({ costPct: v })).toBe(true);
    for (const v of [0, 81, 50.5, -1, 100, '50']) {
      expect(put({ costPct: v })).toBe(false);
    }
  });

  test('ATR stop (#2514): basis, multiple, length and interval', () => {
    expect(
      put({ stopBasis: 'atr', atrMult: 1.5, atrLength: 14, atrInterval: '1H' }),
    ).toBe(true);
    for (const v of [0.5, 2, 10]) expect(put({ atrMult: v })).toBe(true);
    for (const v of [0, 0.4, 10.1, 1.55, '2'])
      expect(put({ atrMult: v })).toBe(false);
    for (const v of [2, 50]) expect(put({ atrLength: v })).toBe(true);
    for (const v of [1, 51, 14.5]) expect(put({ atrLength: v })).toBe(false);
    for (const v of ['1h', '1D', '1m'])
      expect(put({ atrInterval: v })).toBe(false);
    expect(put({ stopBasis: 'percent' })).toBe(false);
    // Not a third mode: an older web build would drop the whole document
    expect(put({ mode: 'atr' })).toBe(false);
  });

  test('loss amount: > 0, at most two decimals, no upper bound', () => {
    for (const v of [0.01, 0.07, 1, 100, 100.5, 1234.56, 1_000_000]) {
      expect(put({ lossAmount: v })).toBe(true);
    }
    for (const v of [0, -1, 100.001, 0.001, Number.POSITIVE_INFINITY, '100']) {
      expect(put({ lossAmount: v })).toBe(false);
    }
  });

  test('loss fill (#2075): actual | manual, balance whole 1…1e12, risk % (0, 100] one decimal', () => {
    expect(
      put({
        lossFill: 'manual',
        accountBalance: DRAFT_RISK_ACCOUNT_BALANCE_DEFAULT,
        riskPct: DRAFT_RISK_RISK_PCT_DEFAULT,
        lossAmount: DRAFT_RISK_LOSS_AMOUNT_DEFAULT,
      }),
    ).toBe(true);
    expect(put({ lossFill: 'actual' })).toBe(true);
    for (const lossFill of ['equity', 'balance', '', 0])
      expect(put({ lossFill })).toBe(false);
    for (const v of [1, 10_000, 1e12])
      expect(put({ accountBalance: v })).toBe(true);
    for (const v of [0, -1, 1.5, 1e12 + 1, Number.NaN, '10000'])
      expect(put({ accountBalance: v })).toBe(false);
    for (const v of [0.1, 0.3, 1, 2.5, 100])
      expect(put({ riskPct: v })).toBe(true);
    for (const v of [0, -1, 0.05, 1.25, 100.1, '1'])
      expect(put({ riskPct: v })).toBe(false);
  });

  test('fields this build does not know pass through: a newer build’s field survives an older rewrite', () => {
    const parsed = tradePrefsDoc.parse({
      draftRisk: { lossAmount: 50, someLaterField: { a: 1 } },
    });
    expect(parsed.draftRisk).toEqual({
      lossAmount: 50,
      someLaterField: { a: 1 },
    });
  });

  test('rejects unknown modes and wrong shapes', () => {
    for (const mode of ['percent', 'cost', '', 1]) {
      expect(put({ mode })).toBe(false);
    }
    expect(put({ enabled: 'true' })).toBe(false);
    expect(put(true)).toBe(false);
    expect(put([])).toBe(false);
  });
});

describe('colors:v1: server checks the shape of the candle colors', () => {
  const put = (value: unknown) =>
    setChartStateRequest.safeParse({ key: CHART_COLORS_KEY, value }).success;

  test('valid: empty, each mode, #rrggbb colors in either case, delete (null)', () => {
    expect(put({})).toBe(true);
    for (const mode of ['green-up', 'red-up', 'custom']) {
      expect(put({ mode })).toBe(true);
    }
    expect(put({ mode: 'custom', up: '#3B82F6', down: '#f0a840' })).toBe(true);
    expect(put(null)).toBe(true);
  });

  test('rejects unknown modes, non-hex colors and wrong shapes', () => {
    expect(put({ mode: 'blue-up' })).toBe(false);
    for (const c of ['red', '#abc', '#11223344', 'rgb(0,0,0)', 'url(x)', 1]) {
      expect(put({ up: c })).toBe(false);
      expect(put({ wickDown: c })).toBe(false);
    }
    expect(put([])).toBe(false);
    expect(put('custom')).toBe(false);
  });
});
