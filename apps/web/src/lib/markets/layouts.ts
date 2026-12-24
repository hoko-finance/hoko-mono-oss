import {
  MARKETS_LAYOUTS_KEY,
  MARKETS_LAYOUTS_MAX,
  type MarketsLayoutNameProblem,
  type MarketsLayoutsDoc,
  marketsLayoutId,
  marketsLayoutNameProblem,
  marketsLayoutsDoc,
  marketsStateKey,
} from '@hoko/schemas';
import {
  browserStore,
  type KeyValueStore,
  scopedStore,
} from '@/lib/vela/chart-persistence';
import { stableJson } from '@/lib/vela/drawing-templates';
import { type LayoutHub, layoutHub } from './layout-hub';
import {
  accountMarketsRemote,
  type MarketsSaveFailure,
  type MarketsStateRemote,
  marketsLayoutCacheKeys,
  saveFailureOf,
} from './state';

/**
 * The 「行情」 page's layout list (epic #2488, `markets-layouts:v1`): the
 * names and order of the layouts besides the default one. The layouts
 * themselves are state.ts'.
 *
 * The list is one document that every window and device rewrites whole, so
 * each change reads it from the server first and applies to that, never to
 * the copy on screen. Within a browser changes also wait for each other;
 * two devices changing it in the same instant remain last write wins.
 */

const EMPTY: MarketsLayoutsDoc = { version: 1, items: [] };

export interface MarketsLayoutsSnapshot {
  /**
   * - `loading`: not read yet;
   * - `ready`;
   * - `failed`: couldn't be read (offline / 5xx), `doc` is the last known
   *   list: a layout missing from it may well exist;
   * - `unreadable`: the server has a list this version doesn't understand
   *   (a newer version's). Not changed from here, that would drop it
   */
  status: 'loading' | 'ready' | 'failed' | 'unreadable';
  doc: MarketsLayoutsDoc;
}

export type MarketsLayoutsFailure =
  /** The name can't be used; `problem` says why */
  | { ok: false; reason: 'name'; problem: MarketsLayoutNameProblem }
  /** `MARKETS_LAYOUTS_MAX` reached */
  | { ok: false; reason: 'limit' }
  /** The layout to rename was deleted meanwhile */
  | { ok: false; reason: 'missing' }
  /** See `MarketsLayoutsSnapshot.status` */
  | { ok: false; reason: 'unreadable' }
  /** `retry` = network / 5xx; `rejected` = the server won't take it */
  | { ok: false; reason: MarketsSaveFailure };

export type MarketsLayoutsResult<T = object> =
  | ({ ok: true } & T)
  | MarketsLayoutsFailure;

export interface MarketsLayouts {
  /** Stable between changes (`useSyncExternalStore`) */
  get(): MarketsLayoutsSnapshot;
  subscribe(cb: () => void): () => void;
  /** Reads the list again; also done when another window changes it */
  refresh(): Promise<void>;
  /**
   * A new layout at the end of the list: a copy of `from` (a store's
   * `current()`), or a blank one for null
   */
  create(
    name: string,
    from: string | null,
  ): Promise<MarketsLayoutsResult<{ id: string }>>;
  /** null = the default layout */
  rename(id: string | null, name: string): Promise<MarketsLayoutsResult>;
  /**
   * Deletes a layout and its document. Windows showing it stop saving it
   * (`deleted`). The default one can't be: older versions read and write it
   */
  remove(id: string): Promise<MarketsLayoutsResult>;
  dispose(): void;
}

const failure = (reason: MarketsSaveFailure): MarketsLayoutsFailure => ({
  ok: false,
  reason,
});

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
function newLayoutId(): string {
  return [...crypto.getRandomValues(new Uint8Array(8))]
    .map((b) => ID_CHARS[b % ID_CHARS.length])
    .join('');
}

/** Starts reading the list right away (`loading` until then) */
export function openMarketsLayouts(opts: {
  /** The account (Privy DID); `local` when there's none */
  scope: string;
  /** The account's store, by key */
  remote?: (key: string) => MarketsStateRemote;
  store?: KeyValueStore | null;
  hub?: LayoutHub;
}): MarketsLayouts {
  const remoteOf = opts.remote ?? accountMarketsRemote;
  const remote = remoteOf(MARKETS_LAYOUTS_KEY);
  const hub = opts.hub ?? layoutHub(opts.scope);
  const raw = opts.store === undefined ? browserStore() : opts.store;

  let snapshot: MarketsLayoutsSnapshot = { status: 'loading', doc: EMPTY };
  let disposed = false;
  /** Bumped per read and change: a slower, older read doesn't win */
  let turn = 0;
  const watchers = new Set<() => void>();
  const show = (next: MarketsLayoutsSnapshot) => {
    if (disposed) return;
    snapshot = next;
    for (const cb of [...watchers]) cb();
  };

  /** Throws when the server can't be reached; null = not understood */
  const read = async (): Promise<MarketsLayoutsDoc | null> => {
    const value = await remote.get();
    if (value === null || value === undefined) return EMPTY;
    const parsed = marketsLayoutsDoc.safeParse(value);
    return parsed.success ? parsed.data : null;
  };

  const refresh = async () => {
    turn += 1;
    const mine = turn;
    let next: MarketsLayoutsSnapshot;
    try {
      const doc = await read();
      next = doc
        ? { status: 'ready', doc }
        : { status: 'unreadable', doc: snapshot.doc };
    } catch {
      next = { status: 'failed', doc: snapshot.doc };
    }
    if (mine === turn) show(next);
  };
  const onListChange = () => void refresh();
  const offList = hub.onListChange(onListChange);
  onListChange();

  /** null = saved */
  const put = async (
    to: MarketsStateRemote,
    value: unknown,
  ): Promise<MarketsSaveFailure | null> => {
    try {
      const res = await to.put(value, false);
      return res.ok ? null : saveFailureOf(res.status);
    } catch {
      return 'retry';
    }
  };

  /** Saves the list and shows it; null = saved */
  const save = async (doc: MarketsLayoutsDoc) => {
    let failed = await put(remote, doc);
    if (failed === 'retry') {
      // A lost answer is not a lost save: told "failed" for one that landed,
      // the user tries again and hears that the name is taken
      try {
        if (stableJson(await read()) === stableJson(doc)) failed = null;
      } catch {
        // Still unreachable
      }
    }
    if (failed) return failed;
    turn += 1;
    show({ status: 'ready', doc });
    hub.listChanged(onListChange);
    return null;
  };

  /** Runs a change on the server's current list */
  const change = async <T>(
    run: (doc: MarketsLayoutsDoc) => Promise<MarketsLayoutsResult<T>>,
  ): Promise<MarketsLayoutsResult<T>> => {
    try {
      return await hub.serialize(async () => {
        const doc = await read();
        return doc ? await run(doc) : { ok: false, reason: 'unreadable' };
      });
    } catch {
      return failure('retry');
    }
  };

  return {
    get: () => snapshot,
    subscribe(cb) {
      watchers.add(cb);
      return () => void watchers.delete(cb);
    },
    refresh,

    create: (name, from) =>
      change(async (doc) => {
        const problem = marketsLayoutNameProblem(name, doc);
        if (problem) return { ok: false, reason: 'name', problem };
        if (doc.items.length >= MARKETS_LAYOUTS_MAX - 1) {
          return { ok: false, reason: 'limit' };
        }
        let id = newLayoutId();
        while (doc.items.some((l) => l.id === id)) id = newLayoutId();
        const state = remoteOf(marketsStateKey(id));
        // The document before the list: the other way round, a copy that
        // didn't save is a layout that opens empty. A blank layout has
        // nothing to save first, and opens as a fresh chart because no
        // document means exactly that (state.ts `initial`)
        if (from !== null) {
          let value: unknown;
          try {
            value = JSON.parse(from);
          } catch {
            return failure('rejected');
          }
          const failed = await put(state, value);
          if (failed) return failure(failed);
        }
        const failed = await save({
          ...doc,
          items: [...doc.items, { id, name: name.trim() }],
        });
        if (failed) {
          // Not after a lost answer: the list may have been saved with the
          // layout in it. An unlisted document only takes up a row
          if (from !== null && failed === 'rejected') await put(state, null);
          return failure(failed);
        }
        return { ok: true, id };
      }),

    rename: (id, name) =>
      change(async (doc) => {
        if (id !== null && !doc.items.some((l) => l.id === id)) {
          return { ok: false, reason: 'missing' };
        }
        const problem = marketsLayoutNameProblem(name, doc, id);
        if (problem) return { ok: false, reason: 'name', problem };
        const trimmed = name.trim();
        const failed = await save(
          id === null
            ? { ...doc, defaultName: trimmed }
            : {
                ...doc,
                items: doc.items.map((l) =>
                  l.id === id ? { ...l, name: trimmed } : l,
                ),
              },
        );
        return failed ? failure(failed) : { ok: true };
      }),

    remove: (id) =>
      change(async (doc) => {
        // The list first: interrupted here, a document nobody lists is
        // left, not a listed layout that lost its content
        if (doc.items.some((l) => l.id === id)) {
          const failed = await save({
            ...doc,
            items: doc.items.filter((l) => l.id !== id),
          });
          if (failed) return failure(failed);
        }
        // Before the document goes: a window still saving would put it back
        hub.layoutDeleted(id);
        await put(remoteOf(marketsStateKey(id)), null);
        try {
          const cache = raw ? scopedStore(raw, opts.scope) : null;
          for (const key of Object.values(marketsLayoutCacheKeys(id))) {
            cache?.removeItem(key);
          }
        } catch {
          // Storage blocked: nothing was cached either
        }
        if (lastMarketsLayout(opts.scope, raw) === id) {
          rememberMarketsLayout(opts.scope, null, raw);
        }
        return { ok: true };
      }),

    dispose() {
      disposed = true;
      offList();
      watchers.clear();
    },
  };
}

/**
 * The layout last switched to on this device, opened when the page's address
 * names none (what counts as switching: use-markets-layouts.ts). Local on purpose: a phone and a desktop each go back to their own.
 * Kept with the layouts' caches, so per account and per live / paper
 */
const LAST_KEY = 'markets-last-layout';

/** null = the default one. The layout may have been deleted since */
export function lastMarketsLayout(
  scope: string,
  store: KeyValueStore | null = browserStore(),
): string | null {
  try {
    const id = store && scopedStore(store, scope).getItem(LAST_KEY);
    return marketsLayoutId.safeParse(id).data ?? null;
  } catch {
    return null;
  }
}

export function rememberMarketsLayout(
  scope: string,
  id: string | null,
  store: KeyValueStore | null = browserStore(),
): void {
  try {
    const cache = store && scopedStore(store, scope);
    if (id === null) cache?.removeItem(LAST_KEY);
    else cache?.setItem(LAST_KEY, id);
  } catch {
    // Storage blocked: the page opens on the default layout next time
  }
}
