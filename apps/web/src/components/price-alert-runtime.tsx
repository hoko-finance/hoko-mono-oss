import { ACCOUNT_EVENTS_ALIAS, type PriceAlert } from '@hoko/schemas';
import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'react-toastify';
import { marketWs, useMarketChannels } from '@/hooks/use-market-ws';
import { t } from '@/i18n';
import { useAuth } from '@/lib/auth';
import { holdInOneTab } from '@/lib/one-tab-hold';
import { modeScopedKey } from '@/lib/paper-mode';
import { PERP_TRADE_EXCHANGES, usePerpExchangeChoice } from '@/lib/perp-orders';
import { usePerpSymbolBridge } from '@/lib/perp-symbol-bridge';
import {
  AlertToastSlots,
  maxAlertToasts,
  PRICE_ALERT_TOAST_CONTAINER,
} from '@/lib/price-alerts/alert-toasts';
import { describeFiring, type FiringText } from '@/lib/price-alerts/describe';
import { prependFiring } from '@/lib/price-alerts/log';
import {
  type FiredPriceAlert,
  firedFromEvent,
  logEntryOf,
  watchingAlerts,
} from '@/lib/price-alerts/runtime';
import {
  applyFiredAlert,
  setPriceAlertsTransport,
  usePriceAlertsStore,
  usePriceAlertsUser,
} from '@/lib/price-alerts/store';
import { httpPriceAlertsTransport } from '@/lib/price-alerts/transport';
import { playAlertSound } from '@/lib/sounds';
import { playOnce } from '@/lib/tpsl-sound';
import type { PerpCarryState } from '@/pages/perps';

setPriceAlertsTransport(httpPriceAlertsTransport);

/**
 * Whose alerts: the Privy DID; in the dev fallback (no Privy, everyone is
 * the one local user) a fixed id, so alerts still work in local development
 * and self-hosted `AUTH_MODE=local`. Signed out = nothing is evaluated.
 */
function useAlertUserId(): string | null {
  const { enabled, authenticated, did } = useAuth();
  if (!authenticated) return null;
  if (did) return did;
  return enabled ? null : 'local';
}

/**
 * Opens the alert's chart through the same two paths as the status bar's
 * watchlist (#1855): on the perps page, its own setter (the one the
 * contract picker calls), switching the exchange first like a position
 * row's contract click does; elsewhere, the navigation carry. Not the
 * `?ex=&symbol=` URL: the page reads that only on mount, so it would do
 * nothing when the user is already on /perps.
 */
export function useOpenAlertChart(): (a: PriceAlert) => void {
  const navigate = useNavigate();
  const setExchange = usePerpExchangeChoice();
  return (a) => {
    if (PERP_TRADE_EXCHANGES.includes(a.exchange)) setExchange(a.exchange);
    const select = usePerpSymbolBridge.getState().select;
    if (select) select(a.symbol);
    else {
      void navigate('/perps', {
        state: { symbol: a.symbol } satisfies PerpCarryState,
      });
    }
  };
}

function AlertToast({ text }: { text: FiringText }) {
  return (
    <div className='flex flex-col gap-0.5 text-sm'>
      <div className='font-medium'>{text.title}</div>
      <div className='tabular-nums'>
        {text.what} · {text.now}
      </div>
      {text.note && (
        <div className='break-words text-muted-foreground'>{text.note}</div>
      )}
      {text.late && <div className='text-warning text-xs'>{text.late}</div>}
      <div className='text-muted-foreground text-xs'>
        {t('price-alert-open-chart')}
      </div>
    </div>
  );
}

/**
 * The in-page toast for a firing, in the alerts' own container
 * (components/price-alert-toasts.tsx): one per alert — a later firing
 * refreshes it — and at most a few on screen, the oldest closing first (the
 * firing log keeps every one). Why: lib/price-alerts/alert-toasts.ts.
 */
function showAlertToast(
  slots: AlertToastSlots,
  f: FiredPriceAlert,
  text: FiringText,
  open: () => void,
): void {
  const containerId = PRICE_ALERT_TOAST_CONTAINER;
  // The app's md breakpoint (useIsMobile in App.tsx), read at firing time
  const isMobile =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(max-width: 767px)').matches === true;
  const place = slots.place(f.alert.id, maxAlertToasts(isMobile));
  for (const id of place.evict) toast.dismiss({ id, containerId });
  const content = <AlertToast text={text} />;
  if (place.update && toast.isActive(place.toastId, containerId)) {
    toast.update(place.toastId, {
      containerId,
      render: content,
      onClick: open,
    });
    return;
  }
  toast.info(content, {
    containerId,
    toastId: place.toastId,
    // Stays until dismissed: the user is often away when it fires, and a
    // 4 s toast would be gone before they look back
    autoClose: false,
    onClick: open,
    onClose: () => slots.closed(place.toastId),
  });
}

/**
 * Keeps the WebSocket up while this tab is hidden, as long as the user has
 * an active alert — in one tab per user (a Web Lock, `holdInOneTab`).
 *
 * The firing reaches the page only over `acct:me:events`, and the socket
 * drops five minutes after the tab is hidden. A background tab (the user
 * in another app, waiting for the sound) is exactly when an alert matters,
 * so without this every alert went silent five minutes after they looked
 * away. Phase 1 (#2022) held it; #2071 dropped the call when evaluation
 * moved to the server (2026-12-14, a macOS PWA user heard nothing). Only
 * one tab and only while something can fire: the suspend exists to save
 * the per-connection quota.
 */
function useAwakeWhileWatching(userId: string | null): void {
  const watching = usePriceAlertsStore((s) => watchingAlerts(s, userId));
  useEffect(() => {
    if (!userId || !watching) return;
    // Hidden, this tab keeps only the alert channel (#2257); the page's
    // market streams are cut until it's looked at again. One holder per
    // mode (#2362): a live tab and a switched paper tab are on different
    // sockets watching different alerts, so the lock (shared by the origin)
    // must not let one tab's hold leave the other mode's socket to drop
    return holdInOneTab(modeScopedKey(`hoko-price-alert-awake:${userId}`), () =>
      marketWs.keepAwake(EVENT_CHANNELS),
    );
  }, [userId, watching]);
}

/**
 * Price alert runtime, mounted once inside the app shell. Renders nothing.
 *
 * Since #2025 the page doesn't evaluate: it keeps the user's alert list in
 * step with the server (usePriceAlertsUser — load, the phase-1 import,
 * other tabs) and reacts to engine's `price-alert-fired` on
 * `acct:me:events`: every tab shows the toast and takes the alert as
 * recorded; the sound plays in one tab (the same once-per-event guard as
 * the take-profit / stop-loss sounds). The system notification is the
 * server's Web Push now (per alert, "Browser push"), not the page's — so it
 * arrives with every page closed, and never twice.
 *
 * Mounted in Layout rather than at App's top: the toast needs Layout's
 * alert ToastContainer and the click needs the router.
 */
export function PriceAlertRuntime() {
  const userId = useAlertUserId();
  usePriceAlertsUser(userId);
  useMarketChannels(userId ? EVENT_CHANNELS : NO_CHANNELS);
  useAwakeWhileWatching(userId);

  const openChart = useOpenAlertChart();
  // The listener is set up once per user; the handler reads the latest
  const openRef = useRef(openChart);
  openRef.current = openChart;

  useEffect(() => {
    if (!userId) return;
    const slots = new AlertToastSlots();
    return marketWs.onPush(ACCOUNT_EVENTS_ALIAS, (data) => {
      const got = firedFromEvent(data);
      if (!got) return;
      const { event, fired } = got;
      applyFiredAlert(fired.alert);
      prependFiring(logEntryOf(event));
      const text = describeFiring(fired);
      const open = () => openRef.current(fired.alert);
      showAlertToast(slots, fired, text, open);
      void playOnce(event.id, playAlertSound);
    });
  }, [userId]);

  return null;
}

const EVENT_CHANNELS: readonly string[] = [ACCOUNT_EVENTS_ALIAS];
const NO_CHANNELS: readonly string[] = [];
