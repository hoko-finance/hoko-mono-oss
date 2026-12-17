import type { UseMarketsAccess } from './types';

/**
 * Markets access seam · public edition (`oss:export` overwrites access.ts
 * with this): open to everyone — a self-hosted copy's users are its owner,
 * and the paper edition is the public paper trading service
 */
export const useMarketsAccess: UseMarketsAccess = () => true;
