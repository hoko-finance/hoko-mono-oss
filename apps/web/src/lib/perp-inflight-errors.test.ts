import { describe, expect, test } from 'bun:test';
import { t } from '../i18n';
import {
  inflightOutcomeUnknown,
  newInflightIdempotencyKey,
  PerpRequestError,
  perpErrorTextOf,
} from './perp-orders';

/**
 * Every code `PUT /perps/orders/protection` (#1666) answers with has copy:
 * the chart's in-flight edits (#1667) toast the server's reason, and a code
 * missing here reaches the user bare ("已拒绝：source_partially_filled")
 */
describe('in-flight protection set error copy', () => {
  test.each([
    'protection_stale',
    'amend_in_progress',
    'idempotency_conflict',
    'source_partially_filled',
    'source_triggered',
    'migrate_failed',
    'migrate_unknown',
    'order_not_found',
    'order_gone',
    'plan_order_unverifiable',
    'plan_tpsl_amend_not_supported',
    'tp_trigger_side_invalid',
    'sl_trigger_side_invalid',
    'breakeven_without_tp',
    'breakeven_tp_closes_all',
    'qty_below_min_size',
    'carrier_conflict_native',
    'carrier_conflict_platform',
    'carrier_check_unavailable',
    'trigger_source_not_supported',
    'tpsl_anchor_unavailable',
    'tpsl_reduce_only_unsupported',
    'lock_unavailable',
    'limit_price_beyond_trigger',
    'limit_offset_beyond_zero',
    'contract_not_found',
    'inverse_contract_not_supported',
    'exchange_not_supported',
    'trade_permission_missing',
  ])('%s', (code) => {
    const text = perpErrorTextOf(code);
    expect(text).toBeTruthy();
    expect(text).not.toContain(code);
  });

  test('the key conflict also has the in-flight wording (the table one is about orders)', () => {
    const text = t('perp-inflight-idempotency-conflict');
    expect(text).toBeTruthy();
    expect(text).not.toBe(perpErrorTextOf('idempotency_conflict'));
  });
});

/**
 * #1674: which failures leave the outcome open (→ a "retry" the user has to
 * press, same key) and which are settled answers
 */
describe('in-flight protection set: outcome unknown', () => {
  const err = (status: number, code?: string) =>
    new PerpRequestError('x', {
      status,
      ...(code ? { code } : {}),
      ackUnknown: false,
    });

  test('keys are fresh per confirmation and fit the schema', () => {
    const a = newInflightIdempotencyKey();
    expect(a).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(newInflightIdempotencyKey()).not.toBe(a);
  });

  test('no response, a gateway page, a 5xx (but 501) leave the outcome open', () => {
    expect(inflightOutcomeUnknown(new TypeError('Failed to fetch'))).toBe(true);
    expect(inflightOutcomeUnknown(err(504))).toBe(true);
    expect(inflightOutcomeUnknown(err(502, 'plan_order_unverifiable'))).toBe(
      true,
    );
    expect(inflightOutcomeUnknown(err(503, 'lock_unavailable'))).toBe(true);
    expect(inflightOutcomeUnknown(err(501, 'exchange_not_supported'))).toBe(
      false,
    );
  });

  test('amend_in_progress is unknown only right after an open answer for the same key', () => {
    expect(inflightOutcomeUnknown(err(409, 'amend_in_progress'))).toBe(false);
    expect(inflightOutcomeUnknown(err(409, 'amend_in_progress'), true)).toBe(
      true,
    );
  });

  test('settled answers stay settled', () => {
    for (const e of [
      err(409, 'protection_stale'),
      err(409, 'idempotency_conflict'),
      err(422, 'tp_trigger_side_invalid'),
    ]) {
      expect(inflightOutcomeUnknown(e)).toBe(false);
      expect(inflightOutcomeUnknown(e, true)).toBe(false);
    }
  });
});
