import { describe, expect, test } from 'bun:test';
import type { TodayPnlView } from '@hoko/schemas';
import { t } from '../i18n';
import { fmtClock } from './time-format';
import { todayPnlDisplay } from './today-pnl';

const sinceTs = 1_700_000_000_000;
const ok = (over: Partial<Extract<TodayPnlView, { status: 'ok' }>> = {}) =>
  ({
    status: 'ok',
    pnlUsd: '12.34',
    sinceTs,
    transfers: { known: true, netUsd: '0.00' },
    excluded: { added: 0, removed: 0, failed: 0 },
    ...over,
  }) satisfies TodayPnlView;
const time = fmtClock(sinceTs);

describe('today PnL card display (#230)', () => {
  test('deposits/withdrawals deducted with no transfers: only shows the start time', () => {
    expect(todayPnlDisplay(ok())).toEqual({
      pnlUsd: '12.34',
      note: t('positions-since-time', { time }),
    });
  });

  test('deposits/withdrawals deducted with a net transfer in: shows the deducted amount so users can match their own transfers', () => {
    expect(
      todayPnlDisplay(ok({ transfers: { known: true, netUsd: '1000.00' } }))
        .note,
    ).toBe(
      t('positions-since-time-adjusted-amount-net-transfers', {
        time,
        amount: '+$1,000.00',
      }),
    );
  });

  test('transfers unknown: always shows "deposits/withdrawals today not deducted"', () => {
    expect(todayPnlDisplay(ok({ transfers: { known: false } })).note).toBe(
      t('positions-since-time-todays-deposits-withdrawals-not', { time }),
    );
  });

  test('each of the three kinds of excluded accounts is written into the ⓘ; all are mentioned when they occur together', () => {
    const d = todayPnlDisplay(
      ok({ excluded: { added: 1, removed: 2, failed: 1 } }),
    );
    expect(d.tip).toContain(
      t('positions-added-account-linked-today-not-included', { added: 1 }),
    );
    expect(d.tip).toContain(
      t('positions-removed-account-unlinked-today-not-included', {
        removed: 2,
      }),
    );
    expect(d.tip).toContain(
      t('positions-missing-account-unavailable-not-included', { missing: 1 }),
    );
  });

  test('no ⓘ without exclusions', () => {
    expect(todayPnlDisplay(ok()).tip).toBeUndefined();
  });

  test('no pnlUsd without a number (the page shows —, never 0)', () => {
    expect(todayPnlDisplay({ status: 'no_baseline' })).toEqual({
      note: t('positions-todays-baseline-not-captured-yet'),
    });
    expect(todayPnlDisplay({ status: 'no_live' }).pnlUsd).toBeUndefined();
    expect(todayPnlDisplay(undefined)).toEqual({});
  });
});
