import type { MarketDataAccessSeam } from './cloud-seam-types';

/**
 * Market-data access seam · public edition: open to every logged-in user,
 * like the 「行情」 page itself (a self-hosted copy's user is its owner).
 * Overwrites market-data-access.ts on `oss:export`.
 */
export const canUseMarketData: MarketDataAccessSeam['canUseMarketData'] =
  async () => true;
