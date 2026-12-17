import { Redis } from 'ioredis';
import { env } from './env';

/**
 * Regular command connection (idempotency locks / copy-trading dedupe,
 * exchange API rate-limit counters, market-data cache)
 */
export const redis = new Redis(env.REDIS_URL, { lazyConnect: true });

/** For pub/sub publishing (market-data fanout to api) */
export const publisher = new Redis(env.REDIS_URL, { lazyConnect: true });
