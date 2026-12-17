import { beforeEach, expect, test } from 'bun:test';
import {
  FIRING_LOG_MAX,
  type FiringLogEntry,
  prependFiring,
  setFiringLog,
  useFiringLogStore,
} from './log';
import { T0 } from './test-fixtures';

/** The firing log, fed by the server (#2025) */

const entry = (
  n: number,
  over: Partial<FiringLogEntry> = {},
): FiringLogEntry => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  alertId: '00000000-0000-4000-8000-000000000001',
  firedAt: T0 + n,
  exchange: 'okx',
  env: 'live',
  symbol: 'BTC-USDT-PERP',
  price: 101,
  level: 100,
  direction: 'up',
  late: false,
  ...over,
});

beforeEach(() => setFiringLog([]));

test('a pushed firing goes first; the same one twice stays one line', () => {
  setFiringLog([entry(1)]);
  prependFiring(entry(2));
  prependFiring({ ...entry(2), id: 'another-local-id' });
  expect(useFiringLogStore.getState().log.map((e) => e.firedAt)).toEqual([
    T0 + 2,
    T0 + 1,
  ]);
});

test('kept to FIRING_LOG_MAX, oldest dropped', () => {
  setFiringLog(Array.from({ length: FIRING_LOG_MAX }, (_, i) => entry(i)));
  prependFiring(entry(999));
  const log = useFiringLogStore.getState().log;
  expect(log).toHaveLength(FIRING_LOG_MAX);
  expect(log[0]?.firedAt).toBe(T0 + 999);
});
