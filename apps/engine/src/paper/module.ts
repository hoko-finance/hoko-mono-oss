/**
 * The paper matcher as an engine module (index.ts adds it only in paper
 * mode). Wiring only: its own PriceBus on the live market, the live public
 * clients, and a Redis pattern subscription on the paper account frames —
 * plus the option desk (epic #1997) on the same venue.
 */

import type { InstalledPaperVenue } from '@hoko/paper-venue';
import { getPublicClient } from '../lib/clients';
import { db } from '../lib/db';
import { redis } from '../lib/redis';
import { PriceBus } from '../market-data/price-bus';
import { PaperMatcher, priceBusFeed, watchPaperAccounts } from './matcher';
import { PaperOptionDesk } from './option-desk';

export function createPaperMatcherModule(venue: InstalledPaperVenue): {
  start(): Promise<void>;
  stop(): Promise<void>;
} {
  // Its own bus (#1900): the existing modules' subscriptions follow each
  // account's market env; the paper venue always matches the live book
  const bus = new PriceBus();
  const matcher = new PaperMatcher({
    db,
    bus: venue.bus,
    market: venue.market,
    publicClient: (source) => getPublicClient(source, 'live'),
    feed: priceBusFeed(bus),
    // A dedicated connection: a pattern-subscribed ioredis client cannot
    // run other commands
    watchAccounts: (onUser) => watchPaperAccounts(redis.duplicate(), onUser),
  });
  // Options (epic #1997): resting limits and expiry settlement, on the
  // same venue state (option-desk.ts header: why it is not the matcher)
  const optionDesk = new PaperOptionDesk({
    db,
    bus: venue.bus,
    market: venue.market,
  });
  return {
    async start() {
      await matcher.start();
      await optionDesk.start();
    },
    async stop() {
      await optionDesk.stop();
      await matcher.stop();
      bus.close();
    },
  };
}
