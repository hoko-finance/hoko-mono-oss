import { describe, expect, test } from 'bun:test';
import type { PositionHistoryRecord } from '@hoko/exchange-adapters';
import {
  POSITION_HISTORY_SYNC_MIN_INTERVAL_MS,
  positionHistoryRow,
  positionHistorySyncGeneration,
  positionHistorySyncSince,
  resetPositionHistorySync,
  withAbortTimeout,
} from './exchange-position-history';

const DAY = 86_400_000;

describe('positionHistorySyncSince: throttle and lookback', () => {
  const now = 1_793_000_000_000;
  const later = now - POSITION_HISTORY_SYNC_MIN_INTERVAL_MS;

  test('no successful pull yet in the process → the whole retention', () => {
    expect(positionHistorySyncSince(undefined, undefined, now)).toBe(
      now - 90 * DAY,
    );
  });

  test('a failed pull is retried in full, not narrowed', () => {
    expect(positionHistorySyncSince(later, undefined, now)).toBe(
      now - 90 * DAY,
    );
  });

  test('recent success → at least the 7-day window', () => {
    expect(positionHistorySyncSince(later, later, now)).toBe(now - 7 * DAY);
  });

  test('last success weeks ago (account unvisited since its last TP/SL) → back to it, with an hour of overlap', () => {
    const lastOk = now - 20 * DAY;
    expect(positionHistorySyncSince(lastOk, lastOk, now)).toBe(
      lastOk - 3_600_000,
    );
  });

  test('attempted within the throttle (success or failure) → skip', () => {
    expect(positionHistorySyncSince(now - 1, now - 1, now)).toBeUndefined();
    expect(positionHistorySyncSince(now - 1, undefined, now)).toBeUndefined();
  });

  test('recent window is far wider than the throttle: a few failed rounds leave no gap', () => {
    expect(7 * DAY).toBeGreaterThan(10 * POSITION_HISTORY_SYNC_MIN_INTERVAL_MS);
  });
});

describe('positionHistoryRow', () => {
  const account = {
    id: 'acc',
    userId: 'u',
    exchange: 'okx' as const,
    simulated: true,
  };
  const rec: PositionHistoryRecord = {
    ref: { exchange: 'okx', marketType: 'perp', symbol: 'ETH-USDT-PERP' },
    recordKey: '4048594264708730881:1793159911493',
    side: 'long',
    marginMode: 'cross',
    closed: true,
    openedAt: 1793159911493,
    updatedAt: 1793159926545,
    openQuantity: '0.002',
    pnl: '-0.00104',
    fee: '-0.00471894',
    funding: '-0.01',
    currency: 'USDT',
  };

  test('signed money passes through; missing optionals become NULL', () => {
    const row = positionHistoryRow(account, rec);
    expect(row).toMatchObject({
      exchangeAccountId: 'acc',
      simulated: true,
      symbol: 'ETH-USDT-PERP',
      recordKey: rec.recordKey,
      funding: '-0.01',
      fee: '-0.00471894',
      openQuantity: '0.002',
      closedQuantity: null,
      netPnl: null,
    });
    expect(row?.openedAt.getTime()).toBe(rec.openedAt);
    expect(row?.exchangeUpdatedAt.getTime()).toBe(rec.updatedAt);
  });

  test.each<[string, Partial<PositionHistoryRecord>]>([
    ['empty key', { recordKey: '' }],
    ['non-numeric funding', { funding: 'x' }],
    ['empty fee', { fee: '' }],
    ['NaN time', { updatedAt: Number.NaN }],
  ])('%s → skipped', (_, patch) => {
    expect(positionHistoryRow(account, { ...rec, ...patch })).toBeNull();
  });
});

describe('reset generation: a pull that overlaps a rebind must not record its success', () => {
  test('reset bumps the generation; a pull compares what it started under', () => {
    const before = positionHistorySyncGeneration('acc-gen');
    resetPositionHistorySync('acc-gen');
    expect(positionHistorySyncGeneration('acc-gen')).toBe(before + 1);
    resetPositionHistorySync('acc-gen');
    expect(positionHistorySyncGeneration('acc-gen')).toBe(before + 2);
    // Other accounts are untouched
    expect(positionHistorySyncGeneration('acc-other')).toBe(0);
  });
});

describe('withAbortTimeout: a timeout also stops the pull', () => {
  test('on timeout the signal is aborted and the caller gets the timeout error', async () => {
    let seen: AbortSignal | undefined;
    const err = await withAbortTimeout(
      (signal) =>
        new Promise<never>((_, reject) => {
          seen = signal;
          // Mimic the adapters: give up when told to
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
      10,
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(seen?.aborted).toBeTrue();
    expect((err as Error).message).toBe('timeout after 10ms');
  });

  test('a read that finishes in time resolves and leaves the signal alone', async () => {
    let seen: AbortSignal | undefined;
    const out = await withAbortTimeout(async (signal) => {
      seen = signal;
      return 'ok';
    }, 1_000);
    expect(out).toBe('ok');
    expect(seen?.aborted).toBeFalse();
  });
});
