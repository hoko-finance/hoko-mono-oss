import { z } from 'zod';
import { decimal, timestampMs } from './common';
import { exchangeId } from './exchange';

/**
 * Lead/copy trading (P1): native copy-trading APIs preferred within the same
 * exchange; cross-exchange executed by engine syncing signals
 */

export const traderProfile = z.object({
  id: z.uuid(),
  displayName: z.string(),
  exchange: exchangeId, // source exchange
  stats: z.object({
    returnPct: decimal,
    maxDrawdownPct: decimal,
    winRatePct: decimal,
    tradeCount: z.number().int(),
    followerCount: z.number().int(),
    riskLevel: z.enum(['low', 'medium', 'high']),
  }),
  profitShareBps: z.number().int(), // profit-share rule (basis points)
});
export type TraderProfile = z.infer<typeof traderProfile>;

export const copyFollowSettings = z.object({
  traderId: z.uuid(),
  // Follower's execution exchange account (may be on a different exchange
  // than the leader)
  exchangeAccountId: z.uuid(),
  sizingMode: z.enum(['fixed_amount', 'ratio']),
  amount: decimal.optional(),
  ratio: decimal.optional(),
  maxLossPerTrade: decimal,
  maxDailyLoss: decimal,
  autoStopLoss: z.boolean(),
});
export type CopyFollowSettings = z.infer<typeof copyFollowSettings>;

export const copyExecutionStatus = z.enum(['executed', 'failed', 'skipped']);

/**
 * Copy record: source, instrument, execution price, fee and PnL; failures
 * state the reason
 */
export const copyExecution = z.object({
  id: z.uuid(),
  followId: z.uuid(),
  leaderFillId: z.string(),
  symbol: z.string(),
  status: copyExecutionStatus,
  failReason: z.string().optional(),
  executedPrice: decimal.optional(),
  fee: decimal.optional(),
  pnl: decimal.optional(),
  ts: timestampMs,
});
export type CopyExecution = z.infer<typeof copyExecution>;

/**
 * Threshold of consecutive copy failures for auto-termination (configurable,
 * default 3)
 */
export const DEFAULT_MAX_CONSECUTIVE_COPY_FAILURES = 3;
