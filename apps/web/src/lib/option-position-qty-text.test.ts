import { describe, expect, test } from 'bun:test';
import type { Position } from '@hoko/schemas';
import { t } from '../i18n';
import {
  optionMarketCloseVars,
  optionPositionQtyText,
} from './option-position-close';

/**
 * One unit for an option position's size everywhere it's shown (the row,
 * its hint, the close dialogs, the TP/SL dialog header): 张 only where a lot
 * is a whole number of contracts, coin otherwise (2026-11-13: Deribit read
 * "0.1 张" in one place and "0.1 BTC" in the next).
 */

const okx = {
  ref: { exchange: 'okx', marketType: 'option', symbol: 'BTC-20NOV26-72000-C' },
  side: 'long',
  quantity: '0.03',
  contracts: '3',
  accountId: '00000000-0000-4000-8000-000000000001',
} as unknown as Position & { accountId: string };

const deribit = {
  ref: {
    exchange: 'deribit',
    marketType: 'option',
    symbol: 'BTC-20NOV26-73000-C',
  },
  side: 'long',
  quantity: '0.3',
  contracts: '0.3',
  accountId: '00000000-0000-4000-8000-000000000002',
} as unknown as Position & { accountId: string };

const lots = (v: string) => t('option-v0-contract', { v0: v });

describe('optionPositionQtyText', () => {
  test('whole-contract lots (OKX): 张, whole position and a part of it', () => {
    expect(optionPositionQtyText(okx, undefined, true)).toBe(lots('3'));
    expect(optionPositionQtyText(okx, 0.02, true)).toBe(lots('2'));
  });

  test('fractional lots (Deribit): coin, never "0.3 张"', () => {
    expect(optionPositionQtyText(deribit, undefined, false)).toBe('0.3 BTC');
    expect(optionPositionQtyText(deribit, 0.1, false)).toBe('0.1 BTC');
  });

  test('instrument rules not loaded: the old rule (contracts when given)', () => {
    expect(optionPositionQtyText(deribit, undefined, undefined)).toBe(
      lots('0.3'),
    );
    const noCount = { ...okx, contracts: undefined };
    expect(optionPositionQtyText(noCount, undefined, undefined)).toBe(
      '0.03 BTC',
    );
  });
});

describe('optionMarketCloseVars: text follows the unit, the request does not change', () => {
  test('Deribit full close reads in coin; contracts still sent', () => {
    const r = optionMarketCloseVars(deribit, 0, false);
    expect(r.qtyText).toBe('0.3 BTC');
    expect(r.vars.baseQty).toBe('0.3');
  });

  test('Deribit with 0.1 already resting: closable 0.2 BTC', () => {
    const r = optionMarketCloseVars(deribit, 0.1, false);
    expect(r.qtyText).toBe('0.2 BTC');
    expect(r.vars.baseQty).toBe('0.2');
  });

  test('OKX keeps 张', () => {
    expect(optionMarketCloseVars(okx, 0, true).qtyText).toBe(lots('3'));
    expect(optionMarketCloseVars(okx, 0.01, true).qtyText).toBe(lots('2'));
  });
});
