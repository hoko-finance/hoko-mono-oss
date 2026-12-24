import { IS_PAPER_ON_LIVE_HOST, modeScopedKey } from '@/lib/paper-mode';

/**
 * What the windows of one browser agree on about the 「行情」 page's layouts
 * (epic #2488): who saves a layout, and that the layout list changed.
 *
 * Every window saves a layout's **whole** document, so two windows on the
 * same layout would overwrite each other's edits without a word. Each layout
 * therefore has one writer per browser: the window holding its Web Lock.
 * The browser frees the lock when that window closes or crashes, which a
 * flag in localStorage can't promise. Windows talk over a BroadcastChannel;
 * without one the locks alone still decide (a take-over then always waits
 * out its timeout).
 *
 * The rules of saving are in state.ts; this file only moves the lock.
 *
 * Without Web Locks every window writes, as before layouts existed: the last
 * save wins, which beats a page that never saves.
 */

/** How long a take-over waits for the holder before going ahead without it */
export const TAKE_OVER_MS = 3000;
/**
 * A page that let go keeps the lock this long for the same tab to pick up:
 * StrictMode's second mount, or leaving the page and coming straight back,
 * must neither find its own old lock in the way nor lose its place to
 * another window waiting
 */
export const PARK_MS = 500;
/** A closed window can't say so: a watched "in use" list is re-read this often */
const IN_USE_POLL_MS = 2000;
/** A list change waiting longer than this for another window's gives up */
const LIST_WAIT_MS = 10_000;

type LayoutId = string | null;

type Message =
  /** `from` wants the layout: finish, stop saving, answer `ready` */
  | { type: 'take-over'; layout: LayoutId; from: string }
  | { type: 'ready'; layout: LayoutId; to: string }
  /** The layout got a writer, or lost it */
  | { type: 'use'; layout: LayoutId; held: boolean }
  | { type: 'deleted'; layout: LayoutId }
  | { type: 'list' };

export interface HubChannel {
  postMessage(message: unknown): void;
  onmessage: ((e: MessageEvent) => void) | null;
}

export type HubLocks = Pick<LockManager, 'request' | 'query'>;

/** What the page that opened a layout is told about its lock */
export interface LayoutClaimHandlers {
  /**
   * Another window takes the layout over: save what's left and stop writing.
   * The lock goes once this resolves
   */
  onHandOver(): Promise<void>;
  /** The window that asked never took it: this one still writes */
  onResume(): void;
  /** Another window has the lock now: nothing may be written from here on */
  onLost(): void;
  /** The holder left and the lock came here: `keep` or `decline` it */
  onGranted(): void;
  /** The layout was deleted, here or in another window */
  onDeleted(): void;
}

export interface LayoutClaim {
  /**
   * Once known: whether this page got the lock right away (false = another
   * window has it, and this one waits in line)
   */
  readonly ready: Promise<boolean>;
  /** This page has the lock and is the tab's current one for the layout */
  held(): boolean;
  /**
   * This tab has the lock, for this page or a later one of the same layout
   * (a save sent while closing is confirmed after the page let go)
   */
  heldByTab(): boolean;
  /** `held`, by a real lock: false where every window writes */
  locked(): boolean;
  /**
   * Gets the lock whoever has it: asks the holder to hand over, and after
   * `TAKE_OVER_MS` without an answer takes it anyway. False if the page
   * closed meanwhile
   */
  takeOver(): Promise<boolean>;
  /** This page saves the layout from now on: tells the other windows */
  keep(): void;
  /** Leaves it for others; `takeOver` still works */
  decline(): void;
  /** The page is done, once `settled` (its last saves) is */
  end(settled: Promise<unknown>): void;
}

export interface LayoutHub {
  /**
   * Claims a layout for this page. A page of the same tab that still had it
   * is told `onLost` and its lock passes on without being released
   */
  claim(layout: LayoutId, handlers: LayoutClaimHandlers): LayoutClaim;
  /**
   * The layouts **other** windows of this browser are saving (null = the
   * default one). Empty without Web Locks: nobody can tell
   */
  inUse(): Promise<ReadonlySet<LayoutId>>;
  /** Calls back with `inUse` now and on every change; returns the stop */
  watchInUse(cb: (inUse: ReadonlySet<LayoutId>) => void): () => void;
  /** Runs layout list changes one at a time across windows */
  serialize<T>(run: () => Promise<T>): Promise<T>;
  /** The layout list changed: tells everyone but `self` */
  listChanged(self?: () => void): void;
  onListChange(cb: () => void): () => void;
  /** The layout is gone: whoever shows it stops saving it */
  layoutDeleted(layout: string): void;
}

export interface LayoutHubEnv {
  /** The account (Privy DID); `local` when there's none */
  scope: string;
  locks: HubLocks | undefined;
  openChannel: (name: string) => HubChannel | null;
  schedule: (fn: () => void, ms: number) => () => void;
  /** Live and paper pages of one origin show different layouts */
  paperOnLiveHost?: boolean;
}

/** One layout's lock in this tab, passed between the pages that open it */
interface Slot {
  owner: LayoutClaimHandlers | null;
  hold: { release: () => void } | null;
  /**
   * Settles once the last lock held here is really released, a moment after
   * letting go: asked for sooner, our own lock would still be in the way
   */
  gone: Promise<unknown>;
  /** Waiting in line for the holder to leave */
  wait: AbortController | null;
  starting: Promise<boolean> | null;
  taking: Promise<boolean> | null;
  /** Bumped when the tab lets the layout go: what was under way is void */
  generation: number;
  /** No Web Locks, or not for this page (sandboxed): write anyway */
  unusable: boolean;
  /** The last page's saves, still on their way */
  settled: Promise<unknown>;
  cancelPark: () => void;
  cancelResume: () => void;
}

const isAbort = (e: unknown) =>
  (e as { name?: string } | null)?.name === 'AbortError';

export function createLayoutHub(env: LayoutHubEnv): LayoutHub {
  const { locks, schedule } = env;
  const paper = env.paperOnLiveHost ?? IS_PAPER_ON_LIVE_HOST;
  // Account and mode, as the local cache the lock guards (`scopedStore`)
  const base = modeScopedKey(`hoko-markets-layout:${env.scope}`, paper);
  const lockName = (layout: LayoutId) => `${base}:${layout ?? 'default'}`;
  const listLock = modeScopedKey(`hoko-markets-layouts:${env.scope}`, paper);

  /** This window, in messages */
  const me = crypto.randomUUID();
  const slots = new Map<LayoutId, Slot>();
  /** Take-overs waiting for the holder's answer */
  const asks = new Map<LayoutId, () => void>();
  const useWatchers = new Set<() => void>();
  const listWatchers = new Set<() => void>();

  let channel: HubChannel | null = null;
  try {
    channel = env.openChannel(base);
  } catch {
    // No BroadcastChannel: see the file comment
  }
  const post = (m: Message) => {
    try {
      channel?.postMessage(m);
    } catch {
      // Closed under us: the others find out from the locks
    }
  };
  const announceUse = (layout: LayoutId, held: boolean) => {
    post({ type: 'use', layout, held });
    for (const cb of [...useWatchers]) cb();
  };

  /** Asks for the lock; true once it is held here */
  const request = (
    layout: LayoutId,
    slot: Slot,
    options: LockOptions,
  ): Promise<boolean> => {
    if (!locks) return Promise.resolve(false);
    const { generation } = slot;
    return new Promise((resolve) => {
      let mine: Slot['hold'] = null;
      const done = Promise.resolve(
        locks.request(lockName(layout), options, (lock) => {
          // Granted too late: the page is gone, or another request of ours
          // got it first
          if (!lock || slot.hold || slot.generation !== generation) {
            resolve(false);
            return undefined;
          }
          return new Promise<void>((letGo) => {
            mine = { release: letGo };
            slot.hold = mine;
            resolve(true);
          });
        }),
      ).catch((e: unknown) => {
        if (mine) {
          if (slot.hold === mine) lost(layout, slot);
        } else if (options.ifAvailable && !isAbort(e)) {
          slot.unusable = true;
        }
        resolve(false);
      });
      slot.gone = Promise.all([slot.gone, done]);
    });
  };

  const queue = (layout: LayoutId, slot: Slot) => {
    if (slot.hold || slot.wait || slot.unusable) return;
    const abort = new AbortController();
    slot.wait = abort;
    void request(layout, slot, { signal: abort.signal }).then((ok) => {
      if (slot.wait === abort) slot.wait = null;
      // A take-over under way reports it itself
      if (ok && !slot.taking) slot.owner?.onGranted();
    });
  };

  const release = (slot: Slot) => {
    const { hold } = slot;
    slot.hold = null;
    slot.cancelResume();
    hold?.release();
  };

  /** Another window took the lock from under us */
  const lost = (layout: LayoutId, slot: Slot) => {
    slot.hold = null;
    slot.cancelResume();
    if (!slot.owner) return;
    // Back in line before the page hears of it: it may close in response
    queue(layout, slot);
    slot.owner.onLost();
  };

  const start = (layout: LayoutId, slot: Slot) => {
    const { generation } = slot;
    const starting = slot.gone
      .then(() => request(layout, slot, { ifAvailable: true }))
      .then((ok) => {
        if (slot.starting === starting) slot.starting = null;
        if (slot.generation !== generation) return false;
        if (!ok && !slot.taking) queue(layout, slot);
        return ok || slot.unusable;
      });
    slot.starting = starting;
  };

  /** The tab lets the layout go */
  const shut = (layout: LayoutId, slot: Slot) => {
    slot.generation += 1;
    slot.starting = null;
    slot.wait?.abort();
    slot.wait = null;
    if (!slot.hold) return;
    release(slot);
    announceUse(layout, false);
  };

  /** Resolves when the holder has handed over or left, or didn't answer */
  const ask = (layout: LayoutId) =>
    new Promise<void>((resolve) => {
      const answer = () => {
        asks.delete(layout);
        cancel();
        resolve();
      };
      // Waited out without a channel too: the holder can't hear us, but its
      // chart writes an edit to the shared local cache within half a second
      const cancel = schedule(answer, TAKE_OVER_MS);
      asks.set(layout, answer);
      post({ type: 'take-over', layout, from: me });
    });

  const take = async (layout: LayoutId, slot: Slot): Promise<boolean> => {
    const { generation } = slot;
    const current = () => slot.generation === generation;
    await slot.starting;
    if (slot.hold || slot.unusable) return current();
    slot.wait?.abort();
    slot.wait = null;
    await request(layout, slot, { ifAvailable: true });
    if (!slot.hold && current()) {
      await ask(layout);
      // Taken rather than waited for, after a `ready` too: other read-only
      // windows are in line before us
      if (!slot.hold && current()) {
        await request(layout, slot, { steal: true });
      }
    }
    if (!current()) return false;
    if (slot.hold) announceUse(layout, true);
    else queue(layout, slot);
    return slot.hold !== null;
  };

  /**
   * The holder's side of a take-over. The lock isn't released but left to be
   * taken: released, it would go to whichever window is first in line. If
   * the one that asked closed meanwhile, this window goes on as the writer
   */
  const handOver = async (layout: LayoutId, from: string) => {
    const slot = slots.get(layout);
    const hold = slot?.hold;
    if (!slot || !hold) return;
    const { owner } = slot;
    if (owner) await owner.onHandOver();
    else {
      await new Promise<void>((resolve) => {
        const cancel = schedule(resolve, TAKE_OVER_MS);
        void slot.settled.then(() => {
          cancel();
          resolve();
        });
      });
    }
    if (slot.hold !== hold) return;
    slot.cancelResume();
    slot.cancelResume = schedule(() => {
      if (slot.hold === hold) slot.owner?.onResume();
    }, TAKE_OVER_MS);
    post({ type: 'ready', layout, to: from });
  };

  if (channel) {
    channel.onmessage = (e) => {
      const m = e.data as Message;
      switch (m?.type) {
        case 'take-over':
          void handOver(m.layout, m.from);
          break;
        case 'ready':
          if (m.to === me) asks.get(m.layout)?.();
          break;
        case 'use': {
          const slot = slots.get(m.layout);
          if (!m.held) asks.get(m.layout)?.();
          // Left free by us, taken by them: wait in line again
          else if (slot?.owner && !slot.unusable && idle(slot)) {
            queue(m.layout, slot);
            slot.owner.onLost();
          }
          for (const cb of [...useWatchers]) cb();
          break;
        }
        case 'deleted':
          slots.get(m.layout)?.owner?.onDeleted();
          break;
        case 'list':
          for (const cb of [...listWatchers]) cb();
          break;
      }
    };
  }

  /** Neither holding the lock nor after it */
  const idle = (slot: Slot) =>
    !slot.hold && !slot.wait && !slot.starting && !slot.taking;

  const inUse = async (): Promise<ReadonlySet<LayoutId>> => {
    const used = new Set<LayoutId>();
    try {
      for (const { name } of (await locks?.query())?.held ?? []) {
        if (!name?.startsWith(`${base}:`)) continue;
        const id = name.slice(base.length + 1);
        const layout = id === 'default' ? null : id;
        if (!slots.get(layout)?.hold) used.add(layout);
      }
    } catch {
      // Can't tell: no marks
    }
    return used;
  };

  /** Without locks: list changes of this window at least don't overlap */
  let listTail: Promise<unknown> = Promise.resolve();

  return {
    claim(layout, handlers) {
      let slot = slots.get(layout);
      if (!slot) {
        slot = {
          owner: null,
          hold: null,
          gone: Promise.resolve(),
          wait: null,
          starting: null,
          taking: null,
          generation: 0,
          unusable: !locks,
          settled: Promise.resolve(),
          cancelPark: () => {},
          cancelResume: () => {},
        };
        slots.set(layout, slot);
      }
      const s = slot;
      s.cancelPark();
      const previous = s.owner;
      s.owner = handlers;
      previous?.onLost();
      if (!s.unusable && idle(s)) start(layout, s);
      const mine = () => s.owner === handlers;
      const heldByTab = () => s.unusable || s.hold !== null;
      return {
        ready: Promise.resolve(s.starting).then(() => heldByTab()),
        held: () => mine() && heldByTab(),
        heldByTab,
        locked: () => mine() && s.hold !== null,
        async takeOver() {
          if (!mine()) return false;
          s.taking ??= take(layout, s).finally(() => {
            s.taking = null;
          });
          const ok = await s.taking;
          if (mine()) return ok;
          // The tab reopened the layout while we were asking for it
          if (ok) s.owner?.onGranted();
          return false;
        },
        keep() {
          if (mine() && s.hold) announceUse(layout, true);
        },
        decline() {
          if (!mine() || !s.hold) return;
          release(s);
          // Announced so that a take-over waiting on us goes ahead; not
          // before: another window with the same choice to offer would line
          // up again and the lock go back and forth between the two
          announceUse(layout, false);
        },
        end(settled) {
          if (!mine()) return;
          s.owner = null;
          s.settled = settled;
          let parked = true;
          let cancelTimer = () => {};
          s.cancelPark = () => {
            parked = false;
            cancelTimer();
          };
          // The lock outlives the last saves: confirmed after another
          // window had it, they could neither clear the pending flag nor be
          // ordered before that window's
          void settled.then(() => {
            if (parked) cancelTimer = schedule(() => shut(layout, s), PARK_MS);
          });
        },
      };
    },
    inUse,
    watchInUse(cb) {
      let stopped = false;
      let last: string | null = null;
      let cancel = () => {};
      const check = async () => {
        cancel();
        const now = await inUse();
        if (stopped) return;
        const key = JSON.stringify([...now].map(String).sort());
        if (key !== last) {
          last = key;
          cb(now);
        }
        cancel();
        cancel = schedule(check, IN_USE_POLL_MS);
      };
      const onUse = () => void check();
      useWatchers.add(onUse);
      void check();
      return () => {
        stopped = true;
        cancel();
        useWatchers.delete(onUse);
      };
    },
    async serialize(run) {
      const next = listTail.then(async () => {
        if (!locks) return run();
        const abort = new AbortController();
        const cancel = schedule(() => abort.abort(), LIST_WAIT_MS);
        let started = false;
        try {
          return await locks.request(listLock, { signal: abort.signal }, () => {
            started = true;
            cancel();
            return run();
          });
        } catch (e) {
          if (started || isAbort(e)) throw e;
          // Locks can't be used here: this window's own order will do
          return run();
        } finally {
          cancel();
        }
      });
      listTail = next.catch(() => {});
      return next;
    },
    listChanged(self) {
      post({ type: 'list' });
      for (const cb of [...listWatchers]) if (cb !== self) cb();
    },
    onListChange(cb) {
      listWatchers.add(cb);
      return () => void listWatchers.delete(cb);
    },
    layoutDeleted(layout) {
      post({ type: 'deleted', layout });
      slots.get(layout)?.owner?.onDeleted();
    },
  };
}

const hubs = new Map<string, LayoutHub>();

/** This window's hub for an account: one, so its pages share their locks */
export function layoutHub(scope: string): LayoutHub {
  let hub = hubs.get(scope);
  if (!hub) {
    const { navigator } = globalThis as {
      navigator?: { locks?: LockManager };
    };
    hub = createLayoutHub({
      scope,
      locks: navigator?.locks,
      openChannel: (name) =>
        typeof BroadcastChannel === 'undefined'
          ? null
          : new BroadcastChannel(name),
      schedule: (fn, ms) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
      },
    });
    hubs.set(scope, hub);
  }
  return hub;
}
