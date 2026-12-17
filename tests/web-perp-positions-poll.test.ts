import { describe, expect, test } from 'bun:test';
import {
  POSITIONS_POLL_FAST_MS,
  POSITIONS_POLL_MS,
  positionsBeat,
  positionsPoll,
} from '../apps/web/src/lib/perp-positions-poll';

/**
 * The **in-step** agreement between the position snapshot polling tiers
 * (#352) and the server's fast path: the frontend's fast-tier period must be
 * ≥ the server's POSITIONS_STALE_AFTER_MS (3s), or every read lands in "still
 * fresh" and the fast tier is wasted; nor can it be much larger, or the
 * snapshot refresh cadence becomes the polling period instead of 3s.
 */
describe('position polling tiers', () => {
  /**
   * The period is a function (#357: the beat is anchored at send time, see
   * perp-positions-poll.ts); evaluated right at send time it equals the whole
   * period.
   */
  test('fast tier 3s, slow tier 10s, and the staleTime of the fast tier is shorter than its own interval', () => {
    positionsBeat.markSent(Date.now());
    const fast = positionsPoll(true);
    const slow = positionsPoll(false);
    expect(fast.refetchInterval()).toBeGreaterThan(POSITIONS_POLL_FAST_MS - 50);
    expect(fast.refetchInterval()).toBeLessThanOrEqual(POSITIONS_POLL_FAST_MS);
    expect(slow.refetchInterval()).toBeGreaterThan(POSITIONS_POLL_MS - 50);
    expect(slow.refetchInterval()).toBeLessThanOrEqual(POSITIONS_POLL_MS);
    expect(fast.staleTime).toBeLessThan(POSITIONS_POLL_FAST_MS);
    expect(slow.staleTime).toBeLessThan(POSITIONS_POLL_MS);
  });

  /**
   * The anchors are set by the queryFn: missing markSent makes the function
   * always return the "already past" floor, turning the fast tier into one
   * shot per second; missing markSettled breaks the floor for reads slower than
   * the period.
   */
  test('queryFn of the position query sets anchors on dispatch and settle', async () => {
    const src = await Bun.file(
      new URL('../apps/web/src/lib/perp-orders.ts', import.meta.url),
    ).text();
    const fn = src.slice(src.indexOf('export function usePerpPositionsAll'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain('positionsBeat.markSent()');
    expect(body).toContain('positionsBeat.markSettled()');
    expect(body).toContain('...positionsPoll(');
  });

  test('the fast tier interval is in step with the server position staleness threshold', async () => {
    const src = await Bun.file(
      new URL('../apps/api/src/lib/perp-activity.ts', import.meta.url),
    ).text();
    const stale = Number(
      /const POSITIONS_STALE_AFTER_MS = ([\d_]+);/
        .exec(src)?.[1]
        ?.replace(/_/g, ''),
    );
    expect(stale).toBeGreaterThan(0);
    expect(POSITIONS_POLL_FAST_MS).toBeGreaterThanOrEqual(stale);
    expect(POSITIONS_POLL_FAST_MS).toBeLessThanOrEqual(stale * 2);
  });

  test('the panel passes the fast tier only on the positions tab', async () => {
    const panel = await Bun.file(
      new URL(
        '../apps/web/src/components/perp-positions-panel.tsx',
        import.meta.url,
      ),
    ).text();
    expect(panel).toContain("positionsFast: tab === 'positions'");
  });
});
