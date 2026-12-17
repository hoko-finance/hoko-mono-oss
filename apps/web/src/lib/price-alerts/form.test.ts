import { describe, expect, test } from 'bun:test';
import type { PriceAlert } from '@hoko/schemas';
import { t } from '@/i18n';
import {
  alertFormErrors,
  conditionChoices,
  endChoices,
  formRecord,
  frequencyChoices,
  generatedAlertName,
  initialAlertForm,
  windowChoices,
  withLower,
} from './form';
import { T0 } from './test-fixtures';

/**
 * The create / edit dialog's rules (#2052, Discussion #2049), without the
 * dialog: what each choice offers, the defaults, what a form saves as
 */

const PRICE = { kind: 'price', price: '100' } as const;
const CTX = {
  kind: 'price',
  symbol: 'BTC-USDT-PERP',
  timeframe: '15m',
  timeZone: 'Asia/Shanghai',
} as const;
const NOW = T0;

describe('what is offered', () => {
  test('a line takes no channel; per bar needs an interval; a count needs repeats', () => {
    expect(conditionChoices('line')).not.toContain('enterChannel');
    expect(conditionChoices('price')).toContain('outsideChannel');
    expect(frequencyChoices('15m')).toEqual([
      'once',
      'perBar',
      'minute',
      'every',
    ]);
    expect(frequencyChoices(undefined)).toEqual(['once', 'minute', 'every']);
    expect(endChoices('once')).toEqual(['never', 'at']);
    expect(endChoices('every')).toContain('count');
  });

  test('trading hours only on a contract with a session table', () => {
    expect(windowChoices('AAPL-USDT-PERP')).toContain('session');
    expect(windowChoices('BTC-USDT-PERP')).not.toContain('session');
  });
});

describe('defaults', () => {
  test('a new alert: once, always, never; weekdays 09:30–16:00 in the display zone', () => {
    const f = initialAlertForm(PRICE, CTX, undefined, NOW);
    expect(f).toMatchObject({
      condition: 'cross',
      price: '100',
      frequency: 'once',
      window: 'always',
      days: [1, 2, 3, 4, 5],
      startMin: 570,
      endMin: 960,
      timeZone: 'Asia/Shanghai',
      end: 'never',
      nameEdited: false,
    });
    expect(f.endAt).toBeGreaterThan(NOW);
  });

  test('the generated name: contract, condition, level', () => {
    expect(generatedAlertName('BTC-USDT-PERP', 'crossUp', PRICE, '0.1')).toBe(
      `BTCUSDT ${t('price-alert-condition-cross-up')} 100.0`,
    );
  });
});

describe('what a form saves', () => {
  const form = (over = {}) => ({
    ...initialAlertForm(PRICE, CTX, undefined, NOW),
    ...over,
  });

  test('defaults leave the optional fields out', () => {
    expect(formRecord(form(), PRICE, '15m', NOW)).toEqual({
      target: PRICE,
      condition: 'cross',
      frequency: { kind: 'once' },
      name: undefined,
      note: undefined,
      activeWindow: undefined,
      end: undefined,
      // Only in-app by default: push / Telegram wait for a tick
      channels: { push: false, telegram: false },
    });
  });

  test('channels: the form keeps the alert’s choice', () => {
    const f = form({ channels: { push: false, telegram: true } });
    expect(formRecord(f, PRICE, '15m', NOW)?.channels).toEqual({
      push: false,
      telegram: true,
    });
  });

  test('a channel condition turns the level into two bounds, in order', () => {
    const f = form({ condition: 'enterChannel', lower: '90', upper: '110' });
    expect(formRecord(f, PRICE, '15m', NOW)?.target).toEqual({
      kind: 'channel',
      lower: '90',
      upper: '110',
    });
    expect(alertFormErrors({ ...f, upper: '80' }, PRICE, NOW)).toEqual([
      'order',
    ]);
  });

  test('the upper bound starts as the lower bound and follows it until edited', () => {
    // A new alert: both bounds start at the level
    expect(initialAlertForm(PRICE, CTX, undefined, NOW)).toMatchObject({
      lower: '100',
      upper: '100',
    });
    // Untouched (equal or empty): follows
    expect(withLower({ lower: '100', upper: '100' }, '95')).toEqual({
      lower: '95',
      upper: '95',
    });
    expect(withLower({ lower: '', upper: '' }, '9')).toEqual({
      lower: '9',
      upper: '9',
    });
    // Set on its own: stays
    expect(withLower({ lower: '100', upper: '120' }, '95')).toEqual({
      lower: '95',
      upper: '120',
    });
    // Equal bounds are still refused, with the order message
    expect(
      alertFormErrors(
        form({ condition: 'enterChannel', lower: '100', upper: '100' }),
        PRICE,
        NOW,
      ),
    ).toEqual(['order']);
  });

  test('per bar takes the chart interval; once a minute is a 1m bar', () => {
    expect(
      formRecord(form({ frequency: 'perBar' }), PRICE, '4H', NOW)?.frequency,
    ).toEqual({ kind: 'perBar', timeframe: '4H' });
    expect(
      formRecord(form({ frequency: 'minute' }), PRICE, '4H', NOW)?.frequency,
    ).toEqual({ kind: 'perBar', timeframe: '1m' });
  });

  test('custom hours, end time and count', () => {
    const rec = formRecord(
      form({
        window: 'custom',
        days: [5, 1],
        frequency: 'every',
        end: 'count',
        endCount: '4',
        name: ' My alert ',
        nameEdited: true,
      }),
      PRICE,
      '15m',
      NOW,
    );
    expect(rec).toMatchObject({
      name: 'My alert',
      activeWindow: {
        kind: 'custom',
        days: [1, 5],
        startMin: 570,
        endMin: 960,
        timeZone: 'Asia/Shanghai',
      },
      end: { kind: 'count', count: 4 },
    });
    expect(
      formRecord(form({ end: 'at', endAt: NOW + 60_000 }), PRICE, '15m', NOW)
        ?.end,
    ).toEqual({ kind: 'at', at: NOW + 60_000 });
  });

  test('refused: no weekday, an end time already past, a bad count', () => {
    expect(
      alertFormErrors(form({ window: 'custom', days: [] }), PRICE, NOW),
    ).toEqual(['days']);
    expect(
      alertFormErrors(form({ end: 'at', endAt: NOW }), PRICE, NOW),
    ).toEqual(['endAt']);
    expect(
      alertFormErrors(
        form({ frequency: 'every', end: 'count', endCount: '0' }),
        PRICE,
        NOW,
      ),
    ).toEqual(['endCount']);
  });

  test('an existing alert opens as it was saved', () => {
    const saved = {
      target: PRICE,
      condition: 'above',
      frequency: { kind: 'perBar', timeframe: '1m' },
      name: 'x',
      activeWindow: { kind: 'session' },
      end: { kind: 'at', at: NOW + 5 },
    } as unknown as PriceAlert;
    expect(initialAlertForm(PRICE, CTX, saved, NOW)).toMatchObject({
      condition: 'above',
      frequency: 'minute',
      name: 'x',
      nameEdited: true,
      window: 'session',
      end: 'at',
      endAt: NOW + 5,
    });
  });
});
