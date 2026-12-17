import { Settings2 } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ActionHint } from '@/components/hint';
import { TradeSettingsDialog } from '@/components/trade-settings-dialog';
import { t } from '@/i18n';
import { useAuth } from '@/lib/auth';
import { IS_PAPER_ON_LIVE_HOST } from '@/lib/paper-mode';
import { ChartLayersSync } from '@/lib/vela/chart-layers-sync';
import {
  ChartLayoutSync,
  type LayoutDoc,
  sharedChartLayoutState,
} from '@/lib/vela/chart-layout-sync';
import {
  browserStore,
  type KeyValueStore,
  scopedStore,
} from '@/lib/vela/chart-persistence';
import {
  ChartPrefsSync,
  PREFS_MIGRATED_KEY,
} from '@/lib/vela/chart-prefs-sync';
import {
  type SyncedRemoteChartStore,
  sharedRemoteChartStore,
} from '@/lib/vela/chart-remote';
import { resolveSessionMode } from '@/lib/vela/chart-session';
import type { ChartShortcuts } from '@/lib/vela/chart-shortcuts';
import type { ChartVisibility } from '@/lib/vela/chart-visibility';
import {
  QuickTradePrefsSync,
  useQuickTradePrefsStore,
} from '@/lib/vela/quick-trade-prefs';
import {
  perpChartPrefsOf,
  resolvePerpChartLayers,
  useUiStore,
} from '@/stores/ui';

/**
 * Gear at the right end of the basic chart toolbar (desktop panel and the
 * small-screen chart page): opens the trade settings dialog (#1817) on its
 * 图表 (Chart) tab — overlay layers and quick trade. The rows themselves
 * live in trade-settings-dialog.tsx, shared with the order panel's gear;
 * this file keeps the gear and the hooks that sync those settings with the
 * account.
 */
export function PerpChartSettings({
  sheet,
  visibility,
  shortcuts,
}: {
  sheet?: boolean;
  visibility?: ChartVisibility;
  shortcuts?: ChartShortcuts;
}) {
  /**
   * Open, and from where: the gear lands on 图表 (Chart); `?` on the chart
   * and the panel's ⌨ land on 快捷键 (Shortcuts, #1820) and hand focus
   * back to the chart on close, as the standalone dialog did — the keymap
   * only hears keys while a chart has focus, so the keys just set work
   * right away
   */
  const [open, setOpen] = useState<'gear' | 'shortcuts' | null>(null);
  useEffect(
    () => shortcuts?.setOpener(() => setOpen('shortcuts')),
    [shortcuts],
  );
  const label = t('perp-chart-settings');
  return (
    <>
      <ActionHint text={label}>
        <button
          type='button'
          aria-label={label}
          onClick={() => setOpen('gear')}
          className='tap-area hover:text-foreground'
        >
          <Settings2 size={sheet ? 14 : 12} />
        </button>
      </ActionHint>
      {open ? (
        <TradeSettingsDialog
          initialTab={open === 'shortcuts' ? 'shortcuts' : 'chart'}
          chart={{ sheet: Boolean(sheet), visibility, shortcuts }}
          onClose={() => {
            setOpen(null);
            if (open === 'shortcuts') shortcuts?.refocus();
          }}
        />
      ) : null}
    </>
  );
}

/**
 * Toggles follow the account (#1009, definition in
 * lib/vela/chart-layers-sync.ts): mounted on the basic chart panel, pulls
 * from the server once on entry, then writes back on every user change.
 * Cache and pending markers are per account (same as drawings, #1006)
 */
export function useChartLayersSync(): void {
  useAccountSync((remote) => {
    const sync = new ChartLayersSync(
      {
        get: () =>
          resolvePerpChartLayers(useUiStore.getState().perpChartLayers),
        set: (layers) => useUiStore.setState({ perpChartLayers: layers }),
        onChange: (cb) =>
          useUiStore.subscribe((st, prev) => {
            if (st.perpChartLayers !== prev.perpChartLayers) {
              cb(resolvePerpChartLayers(st.perpChartLayers));
            }
          }),
      },
      remote,
    );
    return sync;
  });
}

/**
 * Default interval / chart type / pinned intervals follow the account
 * (#1027, definition in lib/vela/chart-prefs-sync.ts), mounted the same way
 * as useChartLayersSync
 */
export function useChartPrefsSync(): void {
  useAccountSync((remote, raw) => {
    const sync = new ChartPrefsSync(
      {
        get: () => perpChartPrefsOf(useUiStore.getState()),
        set: (p) =>
          useUiStore.setState({
            perpDefaultTimeframe: p.defaultTimeframe,
            perpChartStyle: p.chartStyle,
            perpPinnedTimeframes: p.pinnedTimeframes,
            perpCandlePriceType: p.candlePriceType,
            perpChartSession: resolveSessionMode(p.chartSession),
            perpDrawingFavorites: p.drawingFavorites,
            perpIndicatorFavorites: p.indicatorFavorites,
            perpShortcutOverrides: p.shortcutOverrides,
            perpDrawingTemplates: p.drawingTemplates,
            perpIndicatorPresets: p.indicatorPresets,
            perpTpSplitPct: p.tpSplitPct,
          }),
        onChange: (cb) =>
          useUiStore.subscribe((st, prev) => {
            if (
              st.perpDefaultTimeframe !== prev.perpDefaultTimeframe ||
              st.perpChartStyle !== prev.perpChartStyle ||
              st.perpPinnedTimeframes !== prev.perpPinnedTimeframes ||
              st.perpCandlePriceType !== prev.perpCandlePriceType ||
              st.perpChartSession !== prev.perpChartSession ||
              st.perpDrawingFavorites !== prev.perpDrawingFavorites ||
              st.perpIndicatorFavorites !== prev.perpIndicatorFavorites ||
              st.perpShortcutOverrides !== prev.perpShortcutOverrides ||
              st.perpDrawingTemplates !== prev.perpDrawingTemplates ||
              st.perpIndicatorPresets !== prev.perpIndicatorPresets ||
              st.perpTpSplitPct !== prev.perpTpSplitPct
            ) {
              cb(perpChartPrefsOf(st));
            }
          }),
      },
      remote,
      {
        // No localStorage (private mode): treat as migrated — the marker
        // can't be remembered, so it migrates again on every entry.
        // A live-host page switched to paper (#2368) has nothing to move
        // either: the local store holds the live account's settings, and
        // moving them would copy live chart state into the paper copy
        done: () => {
          if (IS_PAPER_ON_LIVE_HOST) return true;
          try {
            return raw == null || raw.getItem(PREFS_MIGRATED_KEY) != null;
          } catch {
            return true;
          }
        },
        mark: () => {
          try {
            raw?.setItem(PREFS_MIGRATED_KEY, '1');
          } catch {
            // If it can't be written, so be it: next time the server already
            // has this row and migration won't run again
          }
        },
      },
    );
    return sync;
  });
}

/**
 * Quick-trade overlay toggle and position follow the account (#1040),
 * mounted the same way as useChartLayersSync
 */
export function useQuickTradePrefsSync(): void {
  useAccountSync(
    (remote) =>
      new QuickTradePrefsSync(
        {
          get: () => useQuickTradePrefsStore.getState().prefs,
          set: (prefs) => useQuickTradePrefsStore.setState({ prefs }),
          onChange: (cb) =>
            useQuickTradePrefsStore.subscribe((st, prev) => {
              if (st.prefs !== prev.prefs) cb(st.prefs);
            }),
        },
        remote,
      ),
  );
}

/**
 * The basic chart's split layout, following the account (#1691, definition
 * in lib/vela/chart-layout-sync.ts): read from the per-account local cache at
 * once — the chart builds from it without waiting on the network — then
 * swapped for the server's copy. `readOnly` (the small-screen chart, always
 * one chart): the layout is read but never written, so it can't wipe the
 * desktop one
 */
export function useChartLayout(
  readOnly: boolean,
): [LayoutDoc, (doc: LayoutDoc) => void] {
  const scope = useAuth().did ?? 'local';
  const state = useMemo(() => {
    const raw = browserStore();
    return sharedChartLayoutState(scope, raw ? scopedStore(raw, scope) : null);
  }, [scope]);
  const doc = useSyncExternalStore(state.subscribe, state.get);
  useAccountSync(
    (remote) =>
      new ChartLayoutSync(
        {
          get: state.get,
          set: (d) => state.set(d),
          onChange: state.subscribe,
        },
        remote,
        { readOnly },
      ),
  );
  const set = useCallback(
    (d: LayoutDoc) => {
      if (!readOnly) state.set(d);
    },
    [state, readOnly],
  );
  return [doc, set];
}

/**
 * Lifecycle of a per-account syncer: pull from the server once on entry; on
 * page close / backgrounding, flush whatever is batched in the debounce
 * window immediately with keepalive (same as drawing persistence); destroy
 * on account switch / unmount
 */
function useAccountSync(
  make: (
    remote: SyncedRemoteChartStore,
    raw: KeyValueStore | null,
  ) => {
    pull(): Promise<void>;
    flush(keepalive: boolean): void;
    dispose(): void;
  },
): void {
  const scope = useAuth().did ?? 'local';
  const makeRef = useRef(make);
  makeRef.current = make;
  useEffect(() => {
    const raw = browserStore();
    // Shared with drawings / indicators (#1022): the top-bar sync icon also
    // counts these settings
    const remote = sharedRemoteChartStore(
      scope,
      raw ? scopedStore(raw, scope) : null,
    );
    const sync = makeRef.current(remote, raw);
    void sync.pull();
    const flush = () => sync.flush(true);
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
      sync.dispose();
    };
  }, [scope]);
}
