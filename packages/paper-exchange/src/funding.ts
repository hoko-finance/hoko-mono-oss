/**
 * Funding settlement for paper positions, at the source venue's **live**
 * rate (Discussion #1895): paper uses Hoko's fees and margin tiers, but
 * funding is market data — a long paying 0.03% every 8h is part of what
 * holding the position costs, and inventing a rate would hide it.
 */

import type { PerpMarginMode } from '@hoko/schemas';
import type { PositionSide } from './matching';
import { roundMoney } from './rules';

/**
 * Funding cash flow of one position at one settlement, from the **account's**
 * perspective: negative = paid, positive = received. Positive rate means
 * longs pay shorts (the convention of `FundingRate.rate`). Notional at mark,
 * like the venues.
 */
export function fundingAmount(params: {
  side: PositionSide;
  qty: number;
  markPrice: number;
  rate: number;
}): number {
  const { side, qty, markPrice, rate } = params;
  if (!(qty > 0) || !(markPrice > 0) || !Number.isFinite(rate)) return 0;
  const paidByLong = qty * markPrice * rate;
  return roundMoney(side === 'long' ? -paidByLong : paidByLong);
}

/**
 * Idempotency key of one funding settlement: `position + fundingTs`.
 *
 * The engine may evaluate a settlement more than once (restart, leader
 * failover, replay after downtime); the ledger's unique key on this string
 * is what keeps a position from being charged twice. The position id —
 * not the instrument — is part of it so that closing and reopening between
 * two settlements still yields distinct keys for distinct positions.
 */
export function fundingIdempotencyKey(
  positionId: string,
  fundingTs: number,
): string {
  return `funding:${positionId}:${fundingTs}`;
}

/**
 * Whether a position takes part in the settlement at `fundingTs`: it must
 * have been open at that instant (opened at or before it, not closed
 * before it). Same "holding at the timestamp" rule as the venues; a
 * position opened one millisecond after settlement pays nothing.
 */
export function fundingEligible(params: {
  openedAt: number;
  closedAt?: number | null;
  fundingTs: number;
}): boolean {
  const { openedAt, closedAt, fundingTs } = params;
  if (openedAt > fundingTs) return false;
  return closedAt === undefined || closedAt === null || closedAt > fundingTs;
}

/**
 * Where the funding cash flow lands besides the ledger balance: an
 * isolated position's funding also moves its `isolatedMargin` (so its
 * liquidation price reflects what holding it cost), a cross position's
 * only moves the shared wallet.
 */
export function fundingTarget(
  marginMode: PerpMarginMode,
): 'wallet' | 'isolatedMargin' {
  return marginMode === 'isolated' ? 'isolatedMargin' : 'wallet';
}
