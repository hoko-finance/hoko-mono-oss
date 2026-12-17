import {
  accountEvent,
  type PriceAlert,
  type PriceAlertFiredEvent,
} from '@hoko/schemas';
import { WS_TICKER_EXCHANGES } from '@/lib/market-live';
import type { FiringLogEntry } from './log';

/**
 * What the page does with a firing (#2025). Since phase 2 the page no
 * longer evaluates (#2022 did, in the tab holding a Web Lock): engine
 * evaluates the server's alerts and pushes `price-alert-fired` on
 * `acct:me:events` once the notification is recorded. Every open tab gets
 * the frame; each shows the toast, one plays the sound
 * (components/price-alert-runtime.tsx).
 */

/**
 * Whether alerts on this exchange can fire: engine needs its public ticker
 * feed, the same set the page's live prices come from.
 */
export function priceAlertSupported(a: Pick<PriceAlert, 'exchange'>): boolean {
  return WS_TICKER_EXCHANGES.has(a.exchange);
}

/** One firing, as the toast and the log read it */
export interface FiredPriceAlert {
  /** The alert as recorded after firing */
  alert: PriceAlert;
  direction: 'up' | 'down';
  level: number;
  price: number;
  /** The ticks straddling the level were far apart (the feed had dropped) */
  late: boolean;
}

/** A pushed frame → the firing it reports, or undefined (another event) */
export function firedFromEvent(
  data: unknown,
): { event: PriceAlertFiredEvent; fired: FiredPriceAlert } | undefined {
  const parsed = accountEvent.safeParse(data);
  if (!parsed.success || parsed.data.type !== 'price-alert-fired')
    return undefined;
  const e = parsed.data;
  return {
    event: e,
    fired: {
      alert: e.alert,
      direction: e.direction,
      level: e.level,
      price: e.price,
      late: e.late,
    },
  };
}

/** The log line for a pushed firing (its row id isn't sent: a local one) */
export function logEntryOf(
  e: PriceAlertFiredEvent,
  id: string = crypto.randomUUID(),
): FiringLogEntry {
  return {
    id,
    alertId: e.alert.id,
    firedAt: e.ts,
    exchange: e.alert.exchange,
    env: e.alert.env,
    symbol: e.alert.symbol,
    price: e.price,
    level: e.level,
    direction: e.direction,
    late: e.late,
  };
}

/**
 * Whether the page has something that can still fire for this user, i.e.
 * whether a hidden tab must keep its socket (PriceAlertRuntime,
 * `marketWs.keepAwake`). Paused, triggered and expired alerts can't fire;
 * a list loaded for another user (the switch in flight) doesn't count
 */
export function watchingAlerts(
  s: { userId: string | null; alerts: readonly Pick<PriceAlert, 'status'>[] },
  userId: string | null,
): boolean {
  return (
    userId !== null &&
    s.userId === userId &&
    s.alerts.some((a) => a.status === 'active')
  );
}
