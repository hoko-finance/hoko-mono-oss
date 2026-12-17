import { MARKETS_STATE_KEY } from '@hoko/schemas';
import { api } from '@/lib/api';
import {
  browserStore,
  type KeyValueStore,
  scopedStore,
} from '@/lib/vela/chart-persistence';
import { stableJson } from '@/lib/vela/drawing-templates';

/**
 * The 「行情」 page's workspace following the account (Vela's whole state
 * document: layout, every window's market, drawings, indicators), so a
 * layout set up on the computer opens the same on the iPad.
 *
 * Same rules as the perps chart's server copy (lib/vela/chart-remote.ts),
 * for one key:
 * - **local first**: a per-account local cache (`hoko-vela:u:{did}:markets:v1`,
 *   `paper:`-prefixed in a live-host page switched to paper, where the
 *   server copy is the paper api's — #2368, `scopedStore`) so the page opens
 *   without waiting on the network when it's slow, and a copy survives a
 *   failed save;
 * - **server wins, unless local has unsent edits**: a `pending` flag is set
 *   before each save and cleared only when the server confirms it, so edits
 *   made right before closing the tab (the keepalive shot may never leave)
 *   aren't overwritten by the older server copy next time;
 * - **last write wins** across devices: two devices editing at once, the
 *   later save replaces the earlier one (no merging of documents);
 * - saves debounced (Vela already waits 500ms after an edit; another 1.5s
 *   here keeps continuous drawing far under the route's limit), flushed when
 *   the page is hidden or the chart unmounts.
 *
 * A write is an edit only if its **value** differs (`sameDoc`), not its
 * text. Vela writes the whole document on every page unload whether or not
 * anything changed (`onUnload` → `persistNow`), and the server copy comes
 * back from a jsonb column with its keys reordered, so the unchanged
 * document never matches the server's text. Compared as text, that unload
 * write set `pending` and its keepalive save's confirmation never ran (the
 * page was gone): the next open let this browser's stale copy win and
 * pushed it over another device's newer layout, with no edit made here.
 */

const PENDING = `${MARKETS_STATE_KEY}:pending`;
const DEBOUNCE_MS = 1500;
/** Opening waits this long for the server copy before going with the local one */
const OPEN_TIMEOUT_MS = 4000;

/** A document's value, key order aside (unparseable text compares as text) */
function docKey(doc: string): string {
  try {
    return stableJson(JSON.parse(doc));
  } catch {
    return doc;
  }
}

/** Server side, swapped for fakes in tests */
export interface MarketsStateRemote {
  /** The saved document, null if none. Throws on failure */
  get(): Promise<unknown>;
  /** Throws on network failure; otherwise the response status */
  put(
    value: unknown,
    keepalive: boolean,
  ): Promise<{ ok: boolean; status: number }>;
}

/**
 * The account's chart-states store (`/preferences/chart-states`, the perps
 * chart's drawings live there too), under the page's own key
 */
export const accountMarketsRemote: MarketsStateRemote = {
  async get() {
    const res = await api.preferences['chart-states'].$get(
      { query: { keys: MARKETS_STATE_KEY } },
      { init: { signal: AbortSignal.timeout(OPEN_TIMEOUT_MS) } },
    );
    if (!res.ok) throw new Error(`markets state ${res.status}`);
    const { states } = await res.json();
    return states.find((s) => s.key === MARKETS_STATE_KEY)?.value ?? null;
  },
  put: (value, keepalive) =>
    api.preferences['chart-states'].$put(
      { json: { key: MARKETS_STATE_KEY, value } },
      { init: { keepalive, signal: AbortSignal.timeout(10_000) } },
    ),
};

/**
 * Why a save didn't land: `retry` = network / 5xx (the next edit or the next
 * open sends again), `rejected` = the server won't take it (too large, key
 * quota full) — sending again gets the same answer
 */
export type MarketsSaveFailure = 'retry' | 'rejected';

export interface MarketsStateStore {
  /** The document Vela restores at construction (null = first visit) */
  readonly initial: string | null;
  /** What Vela's `persist` writes through (VelaStorage: the key is ignored) */
  readonly storage: {
    get(key: string): string | null;
    set(key: string, value: string): void;
  };
  /** Send what's waiting now (page hidden, unmount) */
  flush(): void;
  dispose(): void;
}

export async function openMarketsState(opts: {
  /** The account (Privy DID); `local` when there's none */
  scope: string;
  remote?: MarketsStateRemote;
  /** The browser's storage; null = memory only (private mode) */
  store?: KeyValueStore | null;
  onFailure?: (f: MarketsSaveFailure) => void;
  /** Injectable timers for tests */
  schedule?: (fn: () => void, ms: number) => () => void;
}): Promise<MarketsStateStore> {
  const remote = opts.remote ?? accountMarketsRemote;
  const raw = opts.store === undefined ? browserStore() : opts.store;
  const cache = raw ? scopedStore(raw, opts.scope) : null;
  const schedule =
    opts.schedule ??
    ((fn, ms) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    });
  const read = (k: string) => {
    try {
      return cache?.getItem(k) ?? null;
    } catch {
      return null;
    }
  };
  const write = (k: string, v: string | null) => {
    try {
      if (v === null) cache?.removeItem(k);
      else cache?.setItem(k, v);
    } catch {
      // Quota / private mode: the server copy still gets the save
    }
  };

  const local = read(MARKETS_STATE_KEY);
  const pending = read(PENDING) === '1';
  let server: unknown = null;
  let serverOk = false;
  try {
    server = await remote.get();
    serverOk = true;
  } catch {
    // Offline / slow / 5xx: open with the local copy; a pending edit is
    // sent with the next save
  }

  let initial: string | null;
  /** Local holds what the server lacks: send it once the page is up */
  let pushInitial = false;
  if (pending && local !== null) {
    initial = local;
    pushInitial = true;
  } else if (serverOk && server !== null && server !== undefined) {
    initial = JSON.stringify(server);
    write(MARKETS_STATE_KEY, initial);
  } else {
    initial = local;
    // A layout made in this browser before it followed the account
    pushInitial = serverOk && local !== null;
  }

  /** The latest document Vela gave us, unconfirmed by the server */
  let latest: string | null = pushInitial ? initial : null;
  /** `initial`'s value, to tell an edit from a rewrite of the same document */
  let currentKey = initial === null ? null : docKey(initial);
  let cancelTimer: (() => void) | null = null;
  let disposed = false;

  const send = (keepalive: boolean) => {
    cancelTimer?.();
    cancelTimer = null;
    const doc = latest;
    if (doc === null) return;
    let value: unknown;
    try {
      value = JSON.parse(doc);
    } catch {
      latest = null;
      return;
    }
    // Browsers only allow 64KB keepalive bodies (six windows' drawings can
    // pass that): a refused keepalive goes again as a normal request, as on
    // the perps chart (lib/vela/chart-remote.ts)
    const put = remote
      .put(value, keepalive)
      .catch((e: unknown) =>
        keepalive ? remote.put(value, false) : Promise.reject(e),
      );
    void put.then(
      (res) => {
        if (res.ok) {
          // Only clear what this request carried: a newer edit made while
          // it was in flight stays pending and goes with its own save
          if (latest === doc) {
            latest = null;
            write(PENDING, null);
          }
          return;
        }
        if (res.status >= 500 || res.status === 401 || res.status === 429) {
          opts.onFailure?.('retry');
          return;
        }
        // 4xx (too large, key quota full, no longer allowed): the same
        // document gets the same answer; it stays in the local cache
        if (latest === doc) latest = null;
        opts.onFailure?.('rejected');
      },
      () => opts.onFailure?.('retry'),
    );
  };

  const onHide = () => {
    if (document.visibilityState === 'hidden') send(true);
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onHide);
  }
  if (pushInitial) cancelTimer = schedule(() => send(false), DEBOUNCE_MS);

  return {
    initial,
    storage: {
      get: () => initial,
      set: (_key, value) => {
        if (disposed) return;
        const key = docKey(value);
        if (key === currentKey) return;
        currentKey = key;
        initial = value;
        latest = value;
        write(MARKETS_STATE_KEY, value);
        write(PENDING, '1');
        cancelTimer?.();
        cancelTimer = schedule(() => send(false), DEBOUNCE_MS);
      },
    },
    flush: () => send(true),
    dispose: () => {
      if (disposed) return;
      send(true);
      disposed = true;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onHide);
      }
    },
  };
}

/**
 * A popped-out window's workspace (#2338, the desktop app): kept in the
 * page's memory only. The account's 「行情」 document belongs to the main
 * window's page — a second window saving it too would overwrite that
 * layout with its single chart (last write wins). Drawings made in a
 * popped-out window go with it when it closes
 */
export function memoryMarketsState(): MarketsStateStore {
  let doc: string | null = null;
  return {
    initial: null,
    storage: {
      get: () => doc,
      set: (_key, value) => {
        doc = value;
      },
    },
    flush: () => {},
    dispose: () => {},
  };
}
