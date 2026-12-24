import {
  type ExchangeId,
  isPriceAlertEnded,
  type PriceAlert,
  type PriceAlertEnv,
  type PriceAlertStatus,
} from '@hoko/schemas';

/**
 * The management panel's rules (#2024), pure so they are tested without a
 * DOM: how alerts are grouped and ordered, and which buttons a row gets.
 */

/** One heading in the panel: an exchange + env + contract */
export interface AlertGroup {
  key: string;
  exchange: ExchangeId;
  env: PriceAlertEnv;
  symbol: string;
  alerts: PriceAlert[];
}

export function alertGroupKey(
  a: Pick<PriceAlert, 'exchange' | 'env' | 'symbol'>,
): string {
  return `${a.exchange}\0${a.env}\0${a.symbol}`;
}

/**
 * Within a group: what still needs attention first — active, then fired
 * (waiting for a re-enable), then paused — and the newest first inside each,
 * so the alert just created is at the top of its kind.
 */
const STATUS_RANK: Record<PriceAlertStatus, number> = {
  active: 0,
  triggered: 1,
  paused: 2,
  expired: 3,
};

/**
 * Groups by contract. Grouped per exchange + env as well, not by symbol
 * alone: an alert is evaluated on one exchange's feed (OKX and Bitget
 * BTC prices differ), and the row's "open chart" goes to that exchange —
 * one heading for both would hide which feed each row listens to.
 *
 * Group order: the chart the user is looking at first (the panel opens from
 * its toolbar, and that is usually what they came to manage), the rest by
 * symbol, then exchange, live before demo — a stable order, so a group
 * doesn't jump when one of its alerts fires.
 */
export function groupAlerts(
  alerts: readonly PriceAlert[],
  current?: Pick<PriceAlert, 'exchange' | 'env' | 'symbol'>,
): AlertGroup[] {
  const byKey = new Map<string, AlertGroup>();
  for (const a of alerts) {
    const key = alertGroupKey(a);
    let g = byKey.get(key);
    if (!g) {
      g = {
        key,
        exchange: a.exchange,
        env: a.env,
        symbol: a.symbol,
        alerts: [],
      };
      byKey.set(key, g);
    }
    g.alerts.push(a);
  }
  const currentKey = current ? alertGroupKey(current) : undefined;
  const groups = [...byKey.values()];
  for (const g of groups) {
    g.alerts.sort(
      (x, y) =>
        STATUS_RANK[x.status] - STATUS_RANK[y.status] ||
        y.createdAt - x.createdAt ||
        x.id.localeCompare(y.id),
    );
  }
  return groups.sort((x, y) => {
    if (x.key === currentKey) return -1;
    if (y.key === currentKey) return 1;
    return (
      x.symbol.localeCompare(y.symbol) ||
      x.exchange.localeCompare(y.exchange) ||
      (x.env === y.env ? 0 : x.env === 'live' ? -1 : 1)
    );
  });
}

/** When an ended alert ended: its last firing, or its end time */
export function alertEndedAt(a: PriceAlert): number {
  if (a.status === 'expired' && a.end?.kind === 'at') return a.end.at;
  return a.triggeredAt ?? a.lastTriggeredAt ?? a.createdAt;
}

/**
 * The panel's two alert tabs: the ones still running (active, or paused and
 * resumable) and the ones that are over (fired their last, or expired). In
 * one list the ended ones, which nobody removes, bury the running ones: the
 * chart's own contract comes first, so a contract with ten fired alerts
 * pushed every other contract's active alert off the panel.
 *
 * Ended ones are a flat list, most recently ended first, not grouped by
 * contract: what the user looks for there is "what just rang", and groups
 * would bury that the same way.
 */
export function splitAlerts(alerts: readonly PriceAlert[]): {
  running: PriceAlert[];
  ended: PriceAlert[];
} {
  return {
    running: alerts.filter((a) => !isPriceAlertEnded(a)),
    ended: alerts
      .filter(isPriceAlertEnded)
      .sort(
        (x, y) => alertEndedAt(y) - alertEndedAt(x) || x.id.localeCompare(y.id),
      ),
  };
}

export type AlertRowAction = 'pause' | 'resume' | 'rearm' | 'edit' | 'delete';

/**
 * A row's buttons, at most three (the card button rule): the state switch
 * first, then edit and delete. A fired `once` alert can't be paused —
 * nothing is running — so its switch is "re-enable".
 */
export function alertRowActions(
  status: PriceAlertStatus,
): readonly AlertRowAction[] {
  switch (status) {
    case 'active':
      return ['pause', 'edit', 'delete'];
    case 'paused':
      return ['resume', 'edit', 'delete'];
    case 'triggered':
      return ['rearm', 'edit', 'delete'];
    // Re-enabling needs a later end time first: edit, then re-enable
    case 'expired':
      return ['rearm', 'edit', 'delete'];
  }
}

/** The toolbar badge: alerts that can still fire */
export function activeAlertCount(alerts: readonly PriceAlert[]): number {
  let n = 0;
  for (const a of alerts) if (a.status === 'active') n++;
  return n;
}
