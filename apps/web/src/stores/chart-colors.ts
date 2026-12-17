import {
  CHART_COLORS_KEY,
  type ChartColorsDoc,
  chartColorsDoc,
} from '@hoko/schemas';
import { useEffect, useMemo } from 'react';
import { create } from 'zustand';
import { useAuth } from '@/lib/auth';
import { type ChartUpDownPref, resolveChartUpDown } from '@/lib/chart-up-down';
import {
  browserStore,
  type KeyValueStore,
  type RemoteChartStore,
  scopedStore,
} from '@/lib/vela/chart-persistence';
import { sharedRemoteChartStore } from '@/lib/vela/chart-remote';

/**
 * Candle up / down colors on the charts (settings page; see
 * lib/chart-up-down.ts).
 *
 * Follows the account like the order preferences (lib/trade-prefs.ts, the
 * same rules and the same channel): stored as `colors:v1` in
 * `/preferences/chart-states`, local cache split per account, the server
 * wins, local changes not yet confirmed written win locally. Only what the
 * user changed is stored.
 *
 * Its own module rather than a field on stores/ui: `lib/chart-theme.ts`
 * reads it, and stores/ui imports the chart edition seam, which reaches
 * back to chart-theme through the TradingView chart — an import cycle
 */

export const EMPTY_CHART_COLORS: ChartColorsDoc = {};

/** Server / cached value → document; unrecognizable = never set */
export function resolveChartColorsDoc(raw: unknown): ChartColorsDoc {
  const parsed = chartColorsDoc.safeParse(raw);
  return parsed.success ? parsed.data : EMPTY_CHART_COLORS;
}

const useChartColorsStore = create<{ doc: ChartColorsDoc }>(() => ({
  doc: EMPTY_CHART_COLORS,
}));

/**
 * The current account's read/write channel, attached by useChartColorsSync;
 * when not attached only memory changes
 */
let channel: {
  cache: KeyValueStore | null;
  remote: RemoteChartStore | null;
  /** User changed something after the pull started: the pull won't overwrite */
  touched: boolean;
} | null = null;

/** The only read entry point: the document goes through resolveChartUpDown */
export function useChartUpDown(): ChartUpDownPref {
  const doc = useChartColorsStore((s) => s.doc);
  return useMemo(() => resolveChartUpDown(doc), [doc]);
}

/**
 * Change the colors: takes effect at once, written to the cache and queued
 * for the server. Not flushed per call: dragging in the color area fires
 * onChange every frame, and chart-remote's per-key debounce turns that drag
 * into one write (it still goes out on pagehide)
 */
export function updateChartColors(patch: Partial<ChartUpDownPref>): void {
  const doc = resolveChartColorsDoc({
    ...useChartColorsStore.getState().doc,
    ...patch,
  });
  useChartColorsStore.setState({ doc });
  if (!channel) return;
  channel.touched = true;
  writeCache(channel.cache, doc);
  channel.remote?.write(CHART_COLORS_KEY, doc);
}

/**
 * Replace the whole preference: a chart's own settings dialog was used and
 * its six colors were mapped back (lib/chart-up-down.ts docFromCandleColors).
 * Written like updateChartColors
 */
export function replaceChartColors(pref: ChartUpDownPref): void {
  const doc = resolveChartColorsDoc(pref);
  useChartColorsStore.setState({ doc });
  if (!channel) return;
  channel.touched = true;
  writeCache(channel.cache, doc);
  channel.remote?.write(CHART_COLORS_KEY, doc);
}

/** Read on the spot outside render (the charts' edit callbacks) */
export function chartUpDownNow(): ChartUpDownPref {
  return resolveChartUpDown(useChartColorsStore.getState().doc);
}

function readCache(cache: KeyValueStore | null): ChartColorsDoc {
  try {
    const raw = cache?.getItem(CHART_COLORS_KEY);
    return raw == null
      ? EMPTY_CHART_COLORS
      : resolveChartColorsDoc(JSON.parse(raw));
  } catch {
    return EMPTY_CHART_COLORS;
  }
}

function writeCache(cache: KeyValueStore | null, doc: ChartColorsDoc): void {
  try {
    cache?.setItem(CHART_COLORS_KEY, JSON.stringify(doc));
  } catch {
    // Storage disabled: defaults until the server's copy is pulled
  }
}

/**
 * Pull the server's copy (pure logic, tested directly); the same rules as
 * pullTradePrefs. Returns the document to apply; `undefined` = leave as is
 */
export async function pullChartColors(
  remote: RemoteChartStore,
  local: ChartColorsDoc,
  stillWanted: () => boolean,
): Promise<ChartColorsDoc | undefined> {
  if (remote.pending(CHART_COLORS_KEY)) {
    remote.write(CHART_COLORS_KEY, local);
    remote.flush();
    return undefined;
  }
  let got: Map<string, unknown>;
  try {
    got = await remote.read([CHART_COLORS_KEY]);
  } catch {
    return undefined;
  }
  if (!stillWanted() || remote.pending(CHART_COLORS_KEY)) return undefined;
  if (got.has(CHART_COLORS_KEY)) {
    return resolveChartColorsDoc(got.get(CHART_COLORS_KEY));
  }
  if (Object.keys(local).length > 0) {
    remote.write(CHART_COLORS_KEY, local);
    remote.flush();
  }
  return undefined;
}

/**
 * Mounted once at the App root, beside useTradePrefsSync: switching
 * accounts switches the document (local cache first, then the server's)
 */
export function useChartColorsSync(): void {
  const { ready, authenticated, did } = useAuth();
  const scope = did ?? 'local';
  const online = ready && authenticated;
  useEffect(() => {
    const raw = browserStore();
    const cache = raw ? scopedStore(raw, scope) : null;
    const remote = online ? sharedRemoteChartStore(scope, cache) : null;
    const mine = { cache, remote, touched: false };
    channel = mine;
    const local = readCache(cache);
    useChartColorsStore.setState({ doc: local });
    if (remote) {
      void pullChartColors(
        remote,
        local,
        () => channel === mine && !mine.touched,
      ).then((doc) => {
        if (!doc || channel !== mine || mine.touched) return;
        writeCache(cache, doc);
        useChartColorsStore.setState({ doc });
      });
    }
    return () => {
      if (channel === mine) channel = null;
    };
  }, [scope, online]);
}
