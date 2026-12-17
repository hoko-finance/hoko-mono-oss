import { describe, expect, test } from 'bun:test';
import type { Position, Ticker } from '@hoko/schemas';
import type { LiveEntry } from '@/stores/market';
import {
  isInversePerp,
  LIVE_MARK_MAX_AGE_MS,
  livePositionPnl,
} from './perp-live-pnl';

/**
 * Four checks for position-row PnL "computed live / falling back to the
 * snapshot" (Issue #351).
 *
 * Snapshot values are deliberately far from what live prices yield
 * (snapshot mark 60_000 / pnl +100 / ratio 0.10; live mark 61_000), so any
 * regression that "is actually still reading the snapshot" shows up in the
 * numbers instead of matching by coincidence.
 */

const NOW = 1_700_000_000_000;

const SNAP: Pick<
  Position,
  | 'ref'
  | 'side'
  | 'quantity'
  | 'entryPrice'
  | 'markPrice'
  | 'unrealizedPnl'
  | 'unrealizedPnlUsd'
  | 'unrealizedPnlRatio'
  | 'marginUsed'
> = {
  ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
  side: 'long',
  quantity: '0.5',
  entryPrice: '59000',
  markPrice: '60000',
  unrealizedPnl: '100',
  unrealizedPnlUsd: '100',
  unrealizedPnlRatio: '0.10',
  marginUsed: '2950',
};

function tick(
  markPrice: string | undefined,
  at: number = NOW,
): LiveEntry<Ticker> {
  const data: Ticker = {
    ref: SNAP.ref,
    last: '60990',
    bid: '60989',
    ask: '60991',
    volume24h: '1',
    change24hPct: '0',
    ts: at,
    ...(markPrice !== undefined ? { markPrice } : {}),
  };
  return { data, at };
}

describe('livePositionPnl', () => {
  test('fresh ticker: mark price / PnL / ROE all computed from the live price', () => {
    const v = livePositionPnl(SNAP, tick('61000'), NOW);
    expect(v.live).toBe(true);
    expect(v.markPrice).toBe('61000');
    // (61000 − 59000) × 0.5, long
    expect(v.unrealizedPnl).toBeCloseTo(1000, 6);
    // The denominator is margin, not notional (that would be
    // 1000 / 30500 ≈ 0.033)
    expect(v.ratio).toBeCloseTo(1000 / 2950, 9);
  });

  test('short side flips the sign', () => {
    const v = livePositionPnl({ ...SNAP, side: 'short' }, tick('61000'), NOW);
    expect(v.unrealizedPnl).toBeCloseTo(-1000, 6);
    expect(v.ratio).toBeCloseTo(-1000 / 2950, 9);
  });

  test('stale ticker: falls back to the snapshot, all three numbers identical to the values before the change', () => {
    const stale = tick('61000', NOW - LIVE_MARK_MAX_AGE_MS);
    const v = livePositionPnl(SNAP, stale, NOW);
    expect(v).toEqual({
      markPrice: '60000',
      unrealizedPnl: 100,
      ratio: 0.1,
      live: false,
    });
    // Other side of the boundary: 1ms short still counts as fresh
    expect(
      livePositionPnl(SNAP, tick('61000', NOW - LIVE_MARK_MAX_AGE_MS + 1), NOW)
        .live,
    ).toBe(true);
  });

  test('no ticker: snapshot', () => {
    expect(livePositionPnl(SNAP, undefined, NOW).live).toBe(false);
  });

  test('ticker without markPrice: last is not substituted, falls back to the snapshot', () => {
    const v = livePositionPnl(SNAP, tick(undefined), NOW);
    expect(v.live).toBe(false);
    expect(v.markPrice).toBe('60000');
  });

  test('inverse (coin-margined) contracts are not computed live', () => {
    const inverse = {
      ...SNAP,
      ref: { ...SNAP.ref, symbol: 'BTC-USD-PERP' },
    };
    expect(isInversePerp('BTC-USD-PERP')).toBe(true);
    expect(isInversePerp('BTC-USDT-PERP')).toBe(false);
    expect(isInversePerp('BTC-USDC-PERP')).toBe(false);
    const v = livePositionPnl(inverse, tick('61000'), NOW);
    expect(v.live).toBe(false);
    expect(v.unrealizedPnl).toBe(100);
  });

  test('margin absent: PnL still live, ROE falls back to the snapshot value', () => {
    const noMargin = { ...SNAP, marginUsed: undefined };
    const v = livePositionPnl(noMargin, tick('61000'), NOW);
    expect(v.live).toBe(true);
    expect(v.unrealizedPnl).toBeCloseTo(1000, 6);
    expect(v.ratio).toBe(0.1);
    // Snapshot has no ROE either → absent; the panel prints "—"
    const nothing = { ...noMargin, unrealizedPnlRatio: undefined };
    expect(livePositionPnl(nothing, tick('61000'), NOW).ratio).toBeUndefined();
  });

  test('snapshot without unrealizedPnlUsd falls back to unrealizedPnl (the ?? chain from before the change)', () => {
    const v = livePositionPnl(
      { ...SNAP, unrealizedPnlUsd: undefined, unrealizedPnl: '77' },
      undefined,
      NOW,
    );
    expect(v.unrealizedPnl).toBe(77);
  });
});
