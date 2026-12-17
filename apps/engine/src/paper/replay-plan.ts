/**
 * Downtime replay planning (#1900): which price levels of one wallet on one
 * instrument the missed 1m candles must be walked against, on which price
 * basis. Pure; the matcher fetches the candles and executes the hits.
 *
 * Price basis (paper-exchange replay.ts never mixes them):
 * - **trade** candles: resting limits and `last` triggers;
 * - **mark** candles: `mark` triggers and liquidation levels.
 *
 * Liquidation becomes a level by solving for its price at the state the
 * engine went down with (margin.ts `isolatedLiquidationPrice` /
 * `crossLiquidationPrice`, other cross positions held at their current
 * mark). That is an approximation for cross accounts — the others moved
 * too — but the level only says *when* to look: the hit runs venue.ts
 * `liquidate`, which judges the whole account at that moment's marks, so a
 * level reached without the account being liquidatable books nothing.
 */

import {
  type AdverseMove,
  adverseMoveFor,
  crossLiquidationPrice,
  isolatedLiquidationPrice,
  isPaperTriggerSource,
  type ReplayLevel,
} from '@hoko/paper-exchange';
import { type PaperSource, paperInstrumentKey } from '@hoko/paper-venue';
import {
  isPendingTrigger,
  isRestingLimit,
  triggerDirectionOf,
  type WalletView,
} from './decide';

export type ReplayAction = 'fill' | 'trigger' | 'liquidate';

export interface ReplayPlan {
  trade: ReplayLevel[];
  mark: ReplayLevel[];
  /** Level id → what a hit means */
  actions: Map<string, ReplayAction>;
  /** Which way each candle is assumed to move first (replay.ts) */
  adverse: AdverseMove;
}

/** Level id of a position's liquidation (order ids are uuids: no clash). */
export function liquidationLevelId(positionId: string): string {
  return `liq:${positionId}`;
}

export function replayPlan(
  view: WalletView,
  source: PaperSource,
  symbol: string,
  currentMarks: ReadonlyMap<string, number>,
): ReplayPlan {
  const plan: ReplayPlan = {
    trade: [],
    mark: [],
    actions: new Map(),
    adverse: 'down',
  };
  const on = <T extends { source: PaperSource; symbol: string }>(x: T) =>
    x.source === source && x.symbol === symbol;

  for (const o of view.orders) {
    if (!on(o)) continue;
    if (isRestingLimit(o)) {
      plan.trade.push({
        id: o.id,
        price: o.price as number,
        // A buy limit fills when the price falls through it
        direction: o.side === 'buy' ? 'fall' : 'rise',
        kind: 'limit',
      });
      plan.actions.set(o.id, 'fill');
      continue;
    }
    if (!isPendingTrigger(o)) continue;
    const direction = triggerDirectionOf(o);
    const src = o.triggerSource;
    if (!direction || !src || !isPaperTriggerSource(src)) continue;
    (src === 'mark' ? plan.mark : plan.trade).push({
      id: o.id,
      price: o.triggerPrice as number,
      direction,
      kind: 'trigger',
    });
    plan.actions.set(o.id, 'trigger');
  }

  const isolatedMargin = view.positions.reduce(
    (s, p) =>
      s +
      (p.position.marginMode === 'isolated' ? p.position.isolatedMargin : 0),
    0,
  );
  for (const p of view.positions) {
    if (!on(p)) continue;
    plan.adverse = adverseMoveFor(p.position.side);
    const price =
      p.position.marginMode === 'isolated'
        ? isolatedLiquidationPrice(p.position)
        : crossLiquidationPrice({
            position: p.position,
            crossWallet: view.balance - isolatedMargin,
            others: view.positions
              .filter((q) => q.id !== p.id)
              .map((q) => ({
                position: q.position,
                markPrice:
                  currentMarks.get(paperInstrumentKey(q.source, q.symbol)) ??
                  q.position.entryPrice,
              })),
          });
    if (price === null || !(price > 0)) continue;
    const id = liquidationLevelId(p.id);
    plan.mark.push({
      id,
      price,
      direction: p.position.side === 'long' ? 'fall' : 'rise',
      kind: 'trigger',
    });
    plan.actions.set(id, 'liquidate');
  }
  return plan;
}
