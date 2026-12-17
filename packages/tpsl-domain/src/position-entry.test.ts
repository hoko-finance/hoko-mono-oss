import { describe, expect, test } from 'bun:test';
import type { Db } from '@hoko/db';
import { positionCloseBasis } from './position-entry';

/**
 * This pins the check **"the previous round's snapshot" ≠ "the snapshot
 * before the close"**.
 *
 * Its failure mode isn't an error but the notification's PnL line becoming a
 * **confidently wrong number**: the fill happens at T and isn't discovered
 * until T + a round or two (terminal-status re-check, late claim, engine
 * down for a while), and meanwhile the user added to the position or closed
 * and reopened — the snapshot's average price has already changed, and it's
 * computed anyway.
 *
 * A stub db rather than a real one: the check rests entirely on "which of
 * two timestamps is larger", and a real-DB beforeAll would only turn it into
 * a sea of false reds on machines without DATABASE_URL.
 */
type Row = { data: unknown; syncedAt: Date };

function fakeDb(rows: Row[]): Db {
  return {
    query: {
      perpPositions: { findMany: async () => rows },
      optionPositions: { findFirst: async () => rows[0] },
    },
  } as unknown as Db;
}

const T = Date.UTC(2026, 8, 17, 12, 0, 0);
const base = {
  exchangeAccountId: 'acct-1',
  symbol: 'BTC-USDT-PERP',
  side: 'long' as const,
};
const perp = { ...base, marketType: 'perp' as const };

describe('positionCloseBasis snapshot freshness check', () => {
  test('snapshot older than this close: takes its average price', async () => {
    const db = fakeDb([
      { data: { entryPrice: '60000' }, syncedAt: new Date(T - 30_000) },
    ]);
    await expect(
      positionCloseBasis(db, { ...perp, notAfter: T }),
    ).resolves.toEqual({ entryPrice: 60000 });
  });

  test('snapshot newer than this close: omitted — it may already include this close', async () => {
    const db = fakeDb([
      // After the close the user added to the position; the average price
      // changed entirely
      { data: { entryPrice: '64000' }, syncedAt: new Date(T + 5_000) },
    ]);
    await expect(
      positionCloseBasis(db, { ...perp, notAfter: T }),
    ).resolves.toBeUndefined();
  });

  test('no fill time given: no freshness check (old call sites still work)', async () => {
    const db = fakeDb([
      { data: { entryPrice: '64000' }, syncedAt: new Date(T + 5_000) },
    ]);
    await expect(positionCloseBasis(db, perp)).resolves.toEqual({
      entryPrice: 64000,
    });
  });

  test('options use the same check', async () => {
    const db = fakeDb([
      { data: { entryPrice: '100' }, syncedAt: new Date(T + 1) },
    ]);
    await expect(
      positionCloseBasis(db, {
        exchangeAccountId: 'acct-1',
        marketType: 'option',
        symbol: 'BTC_USDC-26DEC25-100000-C',
        side: 'long',
        notAfter: T,
      }),
    ).resolves.toBeUndefined();
  });

  /**
   * Cross and isolated rows on the same contract and side: their average
   * prices differ, and the notification layer doesn't know which one was
   * closed. Unrelated to the freshness check, pinned here too — it and the
   * one above express the same stance in two ways.
   */
  test('two coexisting perp rows: no guessing', async () => {
    const db = fakeDb([
      { data: { entryPrice: '60000' }, syncedAt: new Date(T - 1) },
      { data: { entryPrice: '61000' }, syncedAt: new Date(T - 1) },
    ]);
    await expect(
      positionCloseBasis(db, { ...perp, notAfter: T }),
    ).resolves.toBeUndefined();
  });

  /**
   * Leverage feeds ROE: same snapshot as the average price, returned together
   * only after passing the freshness check
   */
  test('snapshot with leverage: returned too; non-positive treated as absent', async () => {
    await expect(
      positionCloseBasis(
        fakeDb([
          {
            data: { entryPrice: '60000', leverage: 10 },
            syncedAt: new Date(T - 1),
          },
        ]),
        { ...perp, notAfter: T },
      ),
    ).resolves.toEqual({ entryPrice: 60000, leverage: 10 });
    await expect(
      positionCloseBasis(
        fakeDb([
          {
            data: { entryPrice: '60000', leverage: 0 },
            syncedAt: new Date(T - 1),
          },
        ]),
        { ...perp, notAfter: T },
      ),
    ).resolves.toEqual({ entryPrice: 60000 });
  });
});
