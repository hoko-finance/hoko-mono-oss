import type { Messages } from './types';

/**
 * Dictionary seam · open-source edition (#900, epic #891): no hosted /
 * TradingView entries. `oss:export` overwrites the sibling edition.ts with
 * it; the export shape matches (two exports with the same names).
 */
export const editionMessages = {} as const satisfies Messages;

export const EDITION_MESSAGE_MODULES: Readonly<Record<string, Messages>> = {};
