import { describe, expect, test } from 'bun:test';
import { ackedPrice, auditPx } from './executor';

describe('auditPx: the audit line logs the price the exchange took', () => {
  test('tick snap moved it: the sent price first, the computed one beside it', () => {
    // Deribit testnet 2026-11-22: 0.044 × (1 − 2%) = 0.04312, rounded up to
    // the 0.0005 tick, rested and stored at 0.0435
    expect(auditPx('0.04312', { price: '0.0435' })).toBe(
      '0.0435 computed=0.04312',
    );
  });

  test('already on the tick: just the price', () => {
    expect(auditPx('0.0435', { price: '0.0435' })).toBe('0.0435');
  });

  test('no price in the ack: the computed price, as the row keeps it', () => {
    expect(auditPx('0.0435', {})).toBe('0.0435');
    expect(ackedPrice({})).toEqual({});
  });

  test('market order: mkt', () => {
    expect(auditPx(undefined, { price: '90000' })).toBe('mkt');
  });
});
