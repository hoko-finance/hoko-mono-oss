import { z } from 'zod';

/**
 * Tracking Plan (PRD Success Metrics). The hosted edition has two more
 * exclusive events, in cloud/ (#897).
 */
export const trackingEvent = z.enum([
  'user_registered',
  'api_key_connected',
  'api_permission_check_passed',
  'fiat_deposit_started',
  'fiat_deposit_completed',
  'options_market_viewed',
  'option_auto_match_succeeded',
  'option_auto_match_rejected',
  'option_style_tier_changed',
  'option_order_submitted',
  'perpetual_order_submitted',
  'position_closed',
  'copy_trading_started',
  'copy_trading_paused',
  'copy_trading_failed',
  'copy_trading_auto_terminated',
  'risk_warning_confirmed',
]);
export type TrackingEvent = z.infer<typeof trackingEvent>;
