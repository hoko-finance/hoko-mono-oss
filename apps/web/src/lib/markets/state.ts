import { marketsStateKey } from '@hoko/schemas';
import { api } from '@/lib/api';
import {
  browserStore,
  type KeyValueStore,
  scopedStore,
} from '@/lib/vela/chart-persistence';
import { stableJson } from '@/lib/vela/drawing-templates';
import { type LayoutHub, layoutHub } from './layout-hub';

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
 *
 * Several named layouts (epic #2488): each is such a document under its own
 * key (`marketsStateKey`), with its own local cache and `pending` flag. The
 * default one keeps `markets:v1` and its old local keys, so edits a previous
 * version left unsent are still sent.
 *
 * One window per layout (`exclusive`): of the windows on the same layout in
 * a browser only the one holding its lock (layout-hub.ts) writes, to the
 * server and to the local cache alike. The cache and `pending` are how a
 * layout changes hands: an edit is in the cache before its upload starts, so
 * the next holder finds the newest document there even if that never
 * landed. The other windows keep their edits in memory (`current`, for
 * "save as a new layout") and never lose the lock's holder an edit.
 */

const DEBOUNCE_MS = 1500;
/** A saved document that couldn't be read is asked for again this often */
const REREAD_MS = 5000;
/** Opening waits this long for the server copy before going with the local one */
const OPEN_TIMEOUT_MS = 4000;
const PUT_TIMEOUT_MS = 10_000;
/**
 * Handing over waits this long for the saves under way: less than the asking
 * window waits (`TAKE_OVER_MS`), as the local cache has the document anyway
 */
const HAND_OVER_SAVE_MS = 2000;

/** Where this browser keeps a layout's document and what goes with it */
export function marketsLayoutCacheKeys(layoutId: string | null) {
  const doc = marketsStateKey(layoutId);
  return {
    doc,
    /** '1' = the document has edits the server hasn't confirmed */
    pending: `${doc}:pending`,
    /** The store writing it (see `mayWrite`) */
    holder: `${doc}:holder`,
  };
}

/** A document's value, key order aside (unparseable text compares as text) */
function docKey(doc: string): string {
  try {
    return stableJson(JSON.parse(doc));
  } catch {
    return doc;
  }
}
const keyOf = (doc: string | null) => (doc === null ? null : docKey(doc));

/**
 * A document's value for "was it edited": which window is selected is part
 * of what Vela saves, but clicking one is looking, not editing
 */
function editKeyOf(doc: string | null): string | null {
  if (doc === null) return null;
  try {
    const value: unknown = JSON.parse(doc);
    if (typeof value !== 'object' || value === null) return docKey(doc);
    return stableJson({ ...value, activeCellId: undefined });
  } catch {
    return doc;
  }
}

/** Server side, swapped for fakes in tests */
export interface MarketsStateRemote {
  /** The saved document, null if none. Throws on failure */
  get(): Promise<unknown>;
  /**
   * null deletes. Throws on network failure or `signal`; otherwise the
   * response status
   */
  put(
    value: unknown,
    keepalive: boolean,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; status: number }>;
}

/**
 * One key of the account's chart-states store (`/preferences/chart-states`,
 * the perps chart's drawings live there too)
 */
export function accountMarketsRemote(key: string): MarketsStateRemote {
  return {
    async get() {
      const res = await api.preferences['chart-states'].$get(
        { query: { keys: key } },
        { init: { signal: AbortSignal.timeout(OPEN_TIMEOUT_MS) } },
      );
      if (!res.ok) throw new Error(`markets state ${res.status}`);
      const { states } = await res.json();
      return states.find((s) => s.key === key)?.value ?? null;
    },
    async put(value, keepalive, signal) {
      // By hand rather than `AbortSignal.any`, which iOS before 17.4 lacks
      const abort = new AbortController();
      const stop = () => abort.abort();
      if (signal?.aborted) stop();
      signal?.addEventListener('abort', stop);
      const timer = setTimeout(stop, PUT_TIMEOUT_MS);
      try {
        return await api.preferences['chart-states'].$put(
          { json: { key, value } },
          { init: { keepalive, signal: abort.signal } },
        );
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
      }
    },
  };
}

/**
 * Why a save didn't land: `retry` = network / 5xx (the next edit or the next
 * open sends again), `rejected` = the server won't take it (too large, key
 * quota full) — sending again gets the same answer
 */
export type MarketsSaveFailure = 'retry' | 'rejected';

export function saveFailureOf(status: number): MarketsSaveFailure {
  return status >= 500 || status === 401 || status === 429
    ? 'retry'
    : 'rejected';
}

/**
 * Whether this window saves the layout:
 * - `writer`: it does;
 * - `readonly`: another window of this browser does; edits here stay in
 *   memory. If that window closes and nothing was edited here, this becomes
 *   `writer` (or `reload`) by itself;
 * - `free`: read-only, but the window that saved it is gone. Something was
 *   edited here, so the user picks: save as a new layout, or `takeOver`;
 * - `reload`: this window has the layout, but shows an older document than
 *   the last saved one: dispose this store and open the layout again. Until
 *   then nothing is saved, by any window;
 * - `unread`: opened blank, because the account's layout couldn't be read
 *   and none is cached. Nothing is saved, a blank document would replace
 *   the layout there may well be. Asked for again until it is known;
 * - `newer`: it turned out there is one, and something was edited here
 *   meanwhile. The user picks: save as a new layout, or `takeOver` to load
 *   it;
 * - `deleted`: the layout was deleted; nothing is saved any more.
 */
export type MarketsLayoutStatus =
  | 'writer'
  | 'readonly'
  | 'free'
  | 'reload'
  | 'unread'
  | 'newer'
  | 'deleted';

export interface MarketsStateStore {
  /**
   * The document Vela restores at construction (null = first visit, or a
   * blank layout nothing was changed in yet)
   */
  readonly initial: string | null;
  /** What Vela's `persist` writes through (VelaStorage: the key is ignored) */
  readonly storage: {
    get(key: string): string | null;
    set(key: string, value: string): void;
  };
  /** What the page shows, edits that aren't saved included */
  current(): string | null;
  status(): MarketsLayoutStatus;
  /** This page shows edits that aren't saved, and `takeOver` would drop */
  edited(): boolean;
  /**
   * Makes this window the layout's writer, taking it from the one that is.
   * Edits made here while read-only are given up: the status becomes
   * `reload`. Takes up to `TAKE_OVER_MS` when that window doesn't answer.
   * False if it didn't happen (this page closed or the layout was deleted)
   */
  takeOver(): Promise<boolean>;
  /** Send what's waiting now (page hidden, unmount) */
  flush(): void;
  /**
   * Saves what's waiting and lets the layout go. The same tab can open it
   * again at once and is still its writer
   */
  dispose(): void;
}

export async function openMarketsState(opts: {
  /** The account (Privy DID); `local` when there's none */
  scope: string;
  /** null / absent = the default layout */
  layoutId?: string | null;
  /**
   * One window per layout: absent, every window on it writes and the last
   * save wins. A page that passes this has to show the status, or a second
   * window drops its edits without a word
   */
  exclusive?: {
    /** Changes after opening; the first status is `status()` */
    onStatus?: (status: MarketsLayoutStatus) => void;
    /**
     * Pushes edits the chart still holds back into `storage.set` (Vela waits
     * 500ms after an edit), called before the layout is handed over or
     * anything is decided on "was it edited"
     */
    collect?: () => void;
    /**
     * Whether the user has done anything in this page since the chart was
     * built (absent = yes). Vela rewrites its document right after opening
     * with nobody touching it: defaults filled in, the page's colors, the
     * high / low layer. Taken for edits, those would be saved over what
     * other devices did, and make every read-only window look edited, so it
     * would never take over by itself
     */
    touched?: () => boolean;
    hub?: LayoutHub;
  };
  remote?: MarketsStateRemote;
  /** The browser's storage; null = memory only (private mode) */
  store?: KeyValueStore | null;
  onFailure?: (f: MarketsSaveFailure) => void;
  /** Injectable timers for tests */
  schedule?: (fn: () => void, ms: number) => () => void;
}): Promise<MarketsStateStore> {
  const layoutId = opts.layoutId ?? null;
  const keys = marketsLayoutCacheKeys(layoutId);
  const remote = opts.remote ?? accountMarketsRemote(keys.doc);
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
  /** False if it isn't stored */
  const write = (k: string, v: string | null) => {
    if (!cache) return false;
    try {
      if (v === null) cache.removeItem(k);
      else cache.setItem(k, v);
      return true;
    } catch {
      // Quota / private mode: the server copy still gets the save
      return false;
    }
  };
  /**
   * A document that doesn't fit (twenty layouts of up to 256KB can fill the
   * browser's ~5MB) must not leave the older one behind: flagged as unsent,
   * that one would open next time and overwrite the server's newer copy
   */
  const cacheDoc = (doc: string | null) => {
    if (!write(keys.doc, doc)) write(keys.doc, null);
  };

  let status: MarketsLayoutStatus = 'readonly';
  let opened = false;
  let disposed = false;
  const setStatus = (next: MarketsLayoutStatus) => {
    if (status === next) return;
    status = next;
    if (opened && !disposed) opts.exclusive?.onStatus?.(next);
  };

  /** What the page shows */
  let current: string | null = null;
  let currentKey: string | null = null;
  /**
   * `current` (`editKeyOf`) when this window last knew it to be the saved
   * one: anything else shown while read-only is an edit only this window has
   */
  let savedKey: string | null = null;
  /** The saved document the page last showed, before Vela tidied it */
  let shownKey: string | null = null;
  /** The lock was taken with an edit neither uploaded nor in the cache */
  let strandedEdit = false;
  /** The latest document Vela gave us, unconfirmed by the server */
  let latest: string | null = null;
  let cancelTimer: (() => void) | null = null;
  /** Saves under way, and the document each carries */
  const inFlight = new Map<Promise<void>, string>();
  let abortSaves = new AbortController();
  /** Between answering a take-over and the lock being taken */
  let handingOver = false;

  const collect = () => {
    try {
      opts.exclusive?.collect?.();
    } catch {
      // A chart that can't be read has nothing more to save
    }
  };
  const edited = () => {
    collect();
    return strandedEdit || editKeyOf(current) !== savedKey;
  };

  /**
   * The document to open: this browser's while it has unsent edits, else the
   * server's, else (offline, never saved) this browser's
   */
  const load = async () => {
    const wasPending = read(keys.pending) === '1';
    let server: unknown = null;
    let serverOk = false;
    try {
      server = await remote.get();
      serverOk = true;
    } catch {
      // Offline / slow / 5xx: open with the local copy; a pending edit is
      // sent with the next save
    }
    // The cache is read again after the wait: the window that has this
    // layout, or had it until a moment ago, may have written it meanwhile
    const local = read(keys.doc);
    const pending = read(keys.pending) === '1';
    if (local !== null && (pending || wasPending)) {
      return { doc: local, push: pending, known: true, settled: true };
    }
    if (serverOk && server !== null && server !== undefined) {
      const doc = JSON.stringify(server);
      return {
        doc,
        push: false,
        known: true,
        settled: true,
        fromServer: true,
      };
    }
    return {
      doc: local,
      // A layout made in this browser before it followed the account. Only
      // the default one can be: another layout the server lacks was deleted
      // on another device, and isn't put back just by looking at it
      push: serverOk && local !== null && layoutId === null,
      /** There is something to go by: the server's answer, or a copy here */
      known: serverOk || local !== null,
      /**
       * Nothing newer can be on the server unnoticed: it answered, or this
       * browser's unsent edits go first anyway
       */
      settled: serverOk,
    };
  };

  /**
   * Whether the server has been heard from. Until then the page may show an
   * older copy than the account's, or nothing (`unread`), and only what the
   * user really changed in a cached copy is saved: selecting another chart
   * (`editKeyOf`) would put the old copy over a newer one
   */
  let settled = false;
  let cancelReread = () => {};
  const reread = () => {
    cancelReread = schedule(async () => {
      const saved = await load();
      if (disposed) return;
      // Handing over: this window may yet go on as the writer (`onResume`),
      // of a document that has to be compared then
      if (!saved.settled || handingOver) return reread();
      // Before `settled`: what the chart still held back is judged like
      // everything it wrote until now
      collect();
      settled = true;
      if (status === 'unread') {
        if (saved.doc !== null) setStatus(edited() ? 'newer' : 'reload');
        else {
          setStatus('writer');
          if (edited() && current !== null) save(current);
        }
        return;
      }
      if (status !== 'writer') return;
      // Edited here: that goes to the server, last write wins
      if (latest !== null) return scheduleSend();
      if (read(keys.pending) === '1') return;
      if (saved.push && current !== null) save(current);
      else if (saved.fromServer && keyOf(saved.doc) !== shownKey) {
        // For the reopening, should its own read fail: the old copy again,
        // and another reload in five seconds
        cacheDoc(saved.doc);
        setStatus('reload');
      }
    }, REREAD_MS);
  };

  /** Names this store in the cache as the one writing (`mayWrite`) */
  const token = crypto.randomUUID();
  let signed = false;
  /** Starts saving, from the document the page shows (`shown`) */
  const beginWriting = (shown: Awaited<ReturnType<typeof load>>) => {
    signed = claim?.locked() === true && write(keys.holder, token);
    claim?.keep();
    if (shown.fromServer) {
      cacheDoc(shown.doc);
      // Left by an edit too large for the cache: it would make this very
      // copy an unsent edit at the next open, and put it over a newer one
      write(keys.pending, null);
    }
    if (shown.push) {
      latest = shown.doc;
      scheduleSend();
    }
  };

  /**
   * The lock came here because its holder left. The page may only go on as
   * the writer with the document that one saved last
   */
  const granted = async () => {
    await opening;
    if (disposed || !claim) return;
    const saved = edited() ? null : await load();
    if (disposed || !claim.held()) return;
    if (!saved?.known || edited()) {
      claim.decline();
      setStatus('free');
    } else if ([shownKey, currentKey].includes(keyOf(saved.doc))) {
      beginWriting(saved);
      setStatus('writer');
      // Not from the server: another device's may be newer, as on opening
      ({ settled } = saved);
      cancelReread();
      if (!settled) reread();
    } else {
      claim.keep();
      setStatus('reload');
    }
  };
  let openingDone = () => {};
  const opening = new Promise<void>((resolve) => {
    openingDone = resolve;
  });

  const stopWriting = () => {
    cancelTimer?.();
    cancelTimer = null;
  };
  /** Set until the lock is lost, even if only while opening */
  let holder = true;
  const claim = opts.exclusive
    ? (opts.exclusive.hub ?? layoutHub(opts.scope)).claim(layoutId, {
        async onHandOver() {
          if (status !== 'writer') return;
          collect();
          if (latest !== null && ![...inFlight.values()].includes(latest)) {
            send(false);
          }
          let cancel = () => {};
          await Promise.race([
            Promise.all(inFlight.keys()),
            new Promise<void>((resolve) => {
              cancel = schedule(resolve, HAND_OVER_SAVE_MS);
            }),
          ]);
          cancel();
          if (status !== 'writer') return;
          // Edits made during the wait: into the cache, for the next holder
          collect();
          stopWriting();
          handingOver = true;
          setStatus('readonly');
        },
        onResume() {
          if (!handingOver || disposed) return;
          handingOver = false;
          setStatus('writer');
          if (editKeyOf(current) !== savedKey && current !== null) {
            save(current);
          } else if (latest !== null) scheduleSend();
        },
        onLost() {
          holder = false;
          handingOver = false;
          stopWriting();
          strandedEdit ||= latest !== null && read(keys.doc) === null;
          // The next holder finds the document in the cache and sends it
          // itself: arriving after that, ours would undo its edits
          if (!strandedEdit) abortSaves.abort();
          abortSaves = new AbortController();
          latest = null;
          setStatus('readonly');
        },
        onGranted: () => void granted(),
        onDeleted() {
          stopWriting();
          abortSaves.abort();
          latest = null;
          setStatus('deleted');
          claim?.end(Promise.resolve());
        },
      })
    : null;

  /**
   * Only the lock's holder writes. The lock being taken reaches this window
   * as an event, and one that was frozen (the usual reason it was taken
   * without an answer) may run its save timer first when it wakes: the name
   * in the cache, read on the spot, already says so
   */
  const mayWrite = () => {
    if (status !== 'writer') return false;
    if (!claim) return true;
    if (!claim.held()) return false;
    const holderName = signed ? read(keys.holder) : null;
    return holderName === null || holderName === token;
  };
  /**
   * A save already on its way still counts: the tab has the layout, and no
   * newer document replaced the one it carries
   */
  const stillOurs = (doc: string) => {
    const cached = read(keys.doc);
    return (claim?.heldByTab() ?? true) && (cached === null || cached === doc);
  };

  function scheduleSend() {
    cancelTimer?.();
    cancelTimer = schedule(() => send(false), DEBOUNCE_MS);
  }

  function send(keepalive: boolean) {
    stopWriting();
    const doc = latest;
    if (doc === null || !mayWrite()) return;
    let value: unknown;
    try {
      value = JSON.parse(doc);
    } catch {
      latest = null;
      return;
    }
    const { signal } = abortSaves;
    // Browsers only allow 64KB keepalive bodies (six windows' drawings can
    // pass that): a refused keepalive goes again as a normal request, as on
    // the perps chart (lib/vela/chart-remote.ts)
    const put = remote.put(value, keepalive, signal).catch((e: unknown) => {
      if (!keepalive || signal.aborted) throw e;
      return stillOurs(doc) ? remote.put(value, false, signal) : null;
    });
    const saving = put.then(
      (res) => {
        if (signal.aborted || res === null) return;
        if (res.ok) {
          // Only clear what this request carried: a newer edit made while
          // it was in flight stays pending and goes with its own save. The
          // flag belongs to the cache's document, which a page opened after
          // this one, or (without locks) another window, may have replaced
          if (latest === doc) latest = null;
          if (stillOurs(doc)) write(keys.pending, null);
          return;
        }
        const failure = saveFailureOf(res.status);
        // 4xx (too large, key quota full, no longer allowed): the same
        // document gets the same answer; it stays in the local cache
        if (failure === 'rejected' && latest === doc) latest = null;
        opts.onFailure?.(failure);
      },
      () => {
        if (!signal.aborted) opts.onFailure?.('retry');
      },
    );
    inFlight.set(saving, doc);
    void saving.finally(() => inFlight.delete(saving));
  }

  function save(doc: string) {
    latest = doc;
    savedKey = editKeyOf(doc);
    shownKey = currentKey;
    cacheDoc(doc);
    write(keys.pending, '1');
    scheduleSend();
  }

  await claim?.ready.then((held) => {
    holder &&= held;
  });
  const first = await load();
  const initial = first.doc;
  current = initial;
  currentKey = keyOf(initial);
  savedKey = editKeyOf(initial);
  shownKey = currentKey;
  const writes = !claim || (holder && claim.held());
  if (writes) {
    setStatus(first.known ? 'writer' : 'unread');
    beginWriting(first);
  }
  ({ settled } = first);
  if (!settled) reread();
  opened = true;
  openingDone();

  const onHide = () => {
    if (document.visibilityState === 'hidden') send(true);
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onHide);
  }

  return {
    initial,
    storage: {
      get: () => current,
      set: (_key, value) => {
        if (disposed) return;
        const key = docKey(value);
        if (key === currentKey) return;
        currentKey = key;
        current = value;
        // Written by Vela with nobody touching anything: never saved. There
        // is nothing in it to keep, and in a window left open for days it
        // would replace what other devices did since
        if (opts.exclusive?.touched?.() === false) {
          savedKey = editKeyOf(value);
          return;
        }
        const edit = settled || editKeyOf(value) !== savedKey;
        if (mayWrite() && edit) save(value);
      },
    },
    current() {
      collect();
      return current;
    },
    status: () => status,
    edited: () => status !== 'writer' && status !== 'reload' && edited(),
    async takeOver() {
      if (disposed || status === 'deleted' || status === 'unread') return false;
      if (status === 'newer') {
        setStatus('reload');
        return true;
      }
      if (status === 'writer' || status === 'reload' || !claim) return true;
      if (!(await claim.takeOver()) || disposed) return false;
      setStatus('reload');
      return true;
    },
    flush: () => send(true),
    dispose: () => {
      if (disposed) return;
      send(true);
      disposed = true;
      cancelReread();
      claim?.end(Promise.all(inFlight.keys()));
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
    current: () => doc,
    status: () => 'writer',
    edited: () => false,
    takeOver: async () => true,
    flush: () => {},
    dispose: () => {},
  };
}
