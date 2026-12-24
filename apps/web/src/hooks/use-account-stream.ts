import type { ExchangeId } from '@hoko/schemas';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { invalidateActivity } from '@/lib/activity';
import { usePerpExchange } from '@/lib/perp-orders';
import { useTradeAccountId } from '@/lib/trade-account';
import { marketWs, useMarketChannels } from './use-market-ws';

/**
 * Private push for position changes (Issue #353): `acct:me:positions`.
 *
 * The frontend doesn't use this push as data, only as a "snapshot just
 * refreshed" signal: it invalidates the positions query, and the refetch reads
 * the snapshot the server just wrote from its exchange re-query (api
 * perp-positions-stream refreshes the snapshot before pushing; ordering is
 * guaranteed there). The 3s polling stays: the push only turns "at most 3s"
 * into "a few hundred ms"; disconnects / not connected / pushes the exchange
 * missed all degrade to polling, with no notice shown.
 *
 * `active` = the panel is on the "当前仓位" (Current positions) tab.
 * Subscribing is the demand signal: the hub sets a demand key for the engine
 * from it, and only then does the engine open a private WS for this user's
 * account; leaving the tab unsubscribes, and the engine side has hysteresis,
 * so switching back and forth doesn't repeatedly open and close the
 * exchange-side connection. Background tabs keep the WS client's "disconnect
 * after 5 minutes hidden".
 *
 * The channel name uses the `me` alias: in the dev fallback the frontend has
 * no DID, and the server translates by connection identity.
 *
 * **Subscribed per account** (#837): `acct:me:positions:{accountId}`, with
 * accountId being the order account currently selected on the perps page. The
 * hub sets the demand key for this one account only, and the engine opens
 * just this one private WS. The old per-user channel made the engine open one
 * for each of the user's accounts; with multiple accounts per exchange that's
 * up to 10 per person. The push content is unchanged (position changes on any
 * of the user's accounts are forwarded), and the panel still refetches the
 * whole table; accounts without a stream rely on the 3s polling. With no
 * usable account (that exchange not bound) the positions channel isn't
 * subscribed.
 */
export const ACCOUNT_POSITIONS_CHANNEL_PREFIX = 'acct:me:positions:';
export function accountPositionsChannel(accountId: string): string {
  return `${ACCOUNT_POSITIONS_CHANNEL_PREFIX}${accountId}`;
}
/**
 * Push for order changes (#498): when the server's fast path sees a position's
 * **size** change, it immediately runs a full reconciliation round and sends
 * this once settled. Also used only as a signal: invalidates the whole
 * activity feed (one fewer in-flight row, one more history row) and the
 * account info; the refetch reads the terminal-state rows just written back.
 * Without it the order rows wait for the 10s poll, and the panel first shows
 * a "position is there, order still resting" screen.
 * This channel registers no engine demand key (the hub only sets keys for
 * positions), so subscribing costs nothing.
 */
export const ACCOUNT_ORDERS_CHANNEL = 'acct:me:orders';
const EMPTY: readonly string[] = [];

export function useAccountPositionsStream(
  active: boolean,
  /** The venue whose picked account to follow; absent = the perps page's */
  exchange?: ExchangeId,
): void {
  const queryClient = useQueryClient();
  const perpsExchange = usePerpExchange();
  const accountId = useTradeAccountId(exchange ?? perpsExchange);
  const positionsChannel = accountId
    ? accountPositionsChannel(accountId)
    : undefined;
  const channels = useMemo(
    () =>
      positionsChannel
        ? [positionsChannel, ACCOUNT_ORDERS_CHANNEL]
        : [ACCOUNT_ORDERS_CHANNEL],
    [positionsChannel],
  );
  useMarketChannels(active ? channels : EMPTY);
  useEffect(() => {
    if (!active) return;
    const offPositions = positionsChannel
      ? marketWs.onPush(positionsChannel, () => {
          void queryClient.invalidateQueries({ queryKey: ['perp-positions'] });
        })
      : () => {};
    const offOrders = marketWs.onPush(ACCOUNT_ORDERS_CHANNEL, () => {
      invalidateActivity(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['perp-account'] });
    });
    return () => {
      offPositions();
      offOrders();
    };
  }, [active, positionsChannel, queryClient]);
}
