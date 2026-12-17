import { windowCounter } from '../../middleware/rate-limit';
import { MarketDataError } from './types';

/**
 * Massive's free tier allows 5 requests a minute **per key**, and the 6th is
 * an immediate 429 (#2281). Counting ahead of it here keeps a burst (a chart
 * opening several windows at once) from spending the vendor's quota on
 * requests that would fail anyway, and lets us answer `rate_limited` with a
 * Retry-After the vendor doesn't give. Shared through Redis like the route
 * limits, so several api processes don't each think they have 5.
 *
 * 5 is the free plan's number; a paid key just never comes near it.
 */
const MASSIVE_PER_MINUTE = 5;
const massiveWindow = windowCounter(60_000, MASSIVE_PER_MINUTE);

/** Spends one of the user's Massive calls, or throws `rate_limited` */
export async function spendMassiveCall(userId: string): Promise<void> {
  const retryMs = await massiveWindow(`md:massive:${userId}`, true);
  if (retryMs >= 0) {
    throw new MarketDataError('rate_limited', `retry in ${retryMs}ms`);
  }
}
