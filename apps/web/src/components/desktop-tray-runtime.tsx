import { useEffect, useMemo } from 'react';
import { useWatchedContracts } from '@/components/perp-symbol-picker';
import { pickTrayRow, trayTickOf, useTrayChoice } from '@/lib/desktop-tray';
import { usePerpExchange, usePerpSimulated } from '@/lib/perp-orders';
import { STRIP_QUOTE_POLL_MS } from '@/lib/statusbar-watchlist';
import { usePerpWatchlist } from '@/lib/user-preferences';
import { hasTrayPrice, isPrimaryAppWindow, setTrayPrice } from '@/platform';

/**
 * Feeds the desktop app's menu bar / tray price (#2338). Renders nothing;
 * a no-op outside the desktop app's main window.
 *
 * The quotes are the status bar watchlist strip's query — same exchange,
 * same environment, same symbols, same 10s poll — so react-query shares
 * one request between the two and the tray costs nothing extra. Sent only
 * when the text changes; the shell coalesces anything faster than once a
 * second anyway. The main window keeps polling while hidden: the shell
 * turns its background throttling off (#2336), so the page stays visible.
 */
export function DesktopTrayRuntime() {
  const on = hasTrayPrice() && isPrimaryAppWindow();
  return on ? <TrayFeed /> : null;
}

function TrayFeed() {
  const choice = useTrayChoice();
  const watchQ = usePerpWatchlist();
  const watched = useMemo(() => watchQ.data?.symbols ?? [], [watchQ.data]);
  const exchange = usePerpExchange();
  const simulated = usePerpSimulated(exchange);
  const quotesQ = useWatchedContracts(
    exchange,
    simulated,
    watched,
    choice !== 'off' && watched.length > 0,
    STRIP_QUOTE_POLL_MS,
  );
  const rows = useMemo(() => {
    const bySymbol = new Map((quotesQ.data ?? []).map((r) => [r.symbol, r]));
    return watched.flatMap((s) => {
      const r = bySymbol.get(s);
      return r ? [r] : [];
    });
  }, [quotesQ.data, watched]);
  const tick = trayTickOf(pickTrayRow(rows, choice));
  const text = tick ? `${tick.symbol} ${tick.price} ${tick.change ?? ''}` : '';

  // Keyed on the text: a refetch that changes nothing shown sends nothing
  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` is derived from `text`'s inputs every render; the text is the identity that matters
  useEffect(() => {
    setTrayPrice(tick);
  }, [text]);
  // Cleared when the feed stops (signed out, unmounted)
  useEffect(() => () => setTrayPrice(null), []);
  return null;
}
