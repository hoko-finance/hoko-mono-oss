import { pgSchema } from 'drizzle-orm/pg-core';

/** All database objects live in the dedicated schema `hoko` (PRD Tech Stack) */
export const hoko = pgSchema('hoko');

export const exchangeIdEnum = hoko.enum('exchange_id', [
  'okx',
  'bitget',
  'binance',
  'bybit',
  'deribit',
  'hyperliquid',
]);

export const marketTypeEnum = hoko.enum('market_type', [
  'spot',
  'perp',
  'option',
]);

export const orderStatusEnum = hoko.enum('order_status', [
  'pending',
  'open',
  'partiallyFilled',
  'filled',
  'canceled',
  'rejected',
  'expired',
]);

// No "all" scope: trigger values are relative percentages, and options
// (anchored to premium) and perps (anchored to underlying price + leverage)
// use different bases, so sharing across products misrepresents risk
// magnitude. See templateScope in @hoko/schemas.
export const templateScopeEnum = hoko.enum('template_scope', [
  'option',
  'perp',
]);
export const templateModeEnum = hoko.enum('template_mode', [
  'novice',
  'pro',
  'all',
]);

// Platform-side conditional orders (monitored and executed by engine): kinds
// and state machine in @hoko/schemas conditional-order
export const conditionalKindEnum = hoko.enum('conditional_kind', [
  'tp',
  'sl',
  'entry',
  'timed_close',
]);
export const conditionalStatusEnum = hoko.enum('conditional_status', [
  'pending',
  'active',
  'triggered',
  'done',
  'canceled',
  'failed',
  'expired',
]);

/**
 * Notification categories. **Must match `NOTIFICATION_CATEGORIES` in
 * `@hoko/schemas` verbatim** — frontend toggles, send-side filtering and this
 * column share one set of ids; renaming any one of them breaks users' toggles
 * (shows up as "still pushed after turning off" or "nothing after turning on",
 * with no error).
 */
export const notificationCategoryEnum = hoko.enum('notification_category', [
  'fill',
  'tpsl',
  'expiry',
  'liq',
  'copy',
  'market',
  'commission',
  // Account faults (Key invalid / IP not whitelisted): things the user must fix
  // on the exchange (Issue #416)
  'account',
  // Chart price alerts fired by engine (#2025)
  'price',
]);
