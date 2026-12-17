import {
  DISPLAY_PREFS_KEY,
  type DisplayPrefsDoc,
  type DisplayTimeZone,
  displayPrefsDoc,
} from '@hoko/schemas';
import { useEffect } from 'react';
import { create } from 'zustand';
import { useAuth } from '@/lib/auth';
import { setDisplayTimeZone } from '@/lib/display-time';
import {
  browserStore,
  type KeyValueStore,
  type RemoteChartStore,
  scopedStore,
} from '@/lib/vela/chart-persistence';
import { sharedRemoteChartStore } from '@/lib/vela/chart-remote';

/**
 * Display time zone (#1872, epic #1877, Discussion #1871).
 *
 * Follows the account the same way as the candle colors
 * (stores/chart-colors.ts — same rules, same channel): stored as
 * `display:v1` in `/preferences/chart-states`, local cache split per
 * account, the server wins, local changes not yet confirmed written win
 * locally. Only what the user changed is stored; never set = `browser`.
 *
 * The formatters read the zone from lib/display-time.ts (a plain module
 * value, so `lib/` and the root tests need no store); every change here is
 * pushed there first, then into the store so React re-renders.
 */

export const EMPTY_DISPLAY_PREFS: DisplayPrefsDoc = {};

/** Server / cached value → document; unrecognizable = never set */
export function resolveDisplayPrefsDoc(raw: unknown): DisplayPrefsDoc {
  const parsed = displayPrefsDoc.safeParse(raw);
  return parsed.success ? parsed.data : EMPTY_DISPLAY_PREFS;
}

const useDisplayPrefsStore = create<{ doc: DisplayPrefsDoc }>(() => ({
  doc: EMPTY_DISPLAY_PREFS,
}));

function apply(doc: DisplayPrefsDoc): void {
  setDisplayTimeZone(doc.timeZone);
  useDisplayPrefsStore.setState({ doc });
}

let channel: {
  cache: KeyValueStore | null;
  remote: RemoteChartStore | null;
  /** User changed something after the pull started: the pull won't overwrite */
  touched: boolean;
} | null = null;

/**
 * The chosen zone (`browser` when never set). Subscribing re-renders the
 * caller when it changes — the App root does, so every formatted time on
 * screen is redrawn
 */
export function useDisplayTimeZoneChoice(): DisplayTimeZone {
  return useDisplayPrefsStore((s) => s.doc.timeZone ?? 'browser');
}

/** Change the zone: takes effect at once, cached and queued for the server */
export function updateDisplayTimeZone(tz: DisplayTimeZone): void {
  // `browser` is the default: store nothing rather than the word, so a
  // future change of default reaches everyone who never picked
  const doc = resolveDisplayPrefsDoc(tz === 'browser' ? {} : { timeZone: tz });
  apply(doc);
  if (!channel) return;
  channel.touched = true;
  writeCache(channel.cache, doc);
  channel.remote?.write(DISPLAY_PREFS_KEY, doc);
  channel.remote?.flush();
}

function readCache(cache: KeyValueStore | null): DisplayPrefsDoc {
  try {
    const raw = cache?.getItem(DISPLAY_PREFS_KEY);
    return raw == null
      ? EMPTY_DISPLAY_PREFS
      : resolveDisplayPrefsDoc(JSON.parse(raw));
  } catch {
    return EMPTY_DISPLAY_PREFS;
  }
}

function writeCache(cache: KeyValueStore | null, doc: DisplayPrefsDoc): void {
  try {
    cache?.setItem(DISPLAY_PREFS_KEY, JSON.stringify(doc));
  } catch {
    // Storage disabled: default until the server's copy is pulled
  }
}

/**
 * Pull the server's copy (pure logic, tested directly); the same rules as
 * pullChartColors. Returns the document to apply; `undefined` = leave as is
 */
export async function pullDisplayPrefs(
  remote: RemoteChartStore,
  local: DisplayPrefsDoc,
  stillWanted: () => boolean,
): Promise<DisplayPrefsDoc | undefined> {
  if (remote.pending(DISPLAY_PREFS_KEY)) {
    remote.write(DISPLAY_PREFS_KEY, local);
    remote.flush();
    return undefined;
  }
  let got: Map<string, unknown>;
  try {
    got = await remote.read([DISPLAY_PREFS_KEY]);
  } catch {
    return undefined;
  }
  if (!stillWanted() || remote.pending(DISPLAY_PREFS_KEY)) return undefined;
  if (got.has(DISPLAY_PREFS_KEY)) {
    return resolveDisplayPrefsDoc(got.get(DISPLAY_PREFS_KEY));
  }
  if (Object.keys(local).length > 0) {
    remote.write(DISPLAY_PREFS_KEY, local);
    remote.flush();
  }
  return undefined;
}

/**
 * Mounted once at the App root, beside useChartColorsSync: switching
 * accounts switches the document (local cache first, then the server's)
 */
export function useDisplayPrefsSync(): void {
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
    apply(local);
    if (remote) {
      void pullDisplayPrefs(
        remote,
        local,
        () => channel === mine && !mine.touched,
      ).then((doc) => {
        if (!doc || channel !== mine || mine.touched) return;
        writeCache(cache, doc);
        apply(doc);
      });
    }
    return () => {
      if (channel === mine) channel = null;
    };
  }, [scope, online]);
}
