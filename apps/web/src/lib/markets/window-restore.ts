import { marketsLayoutId } from '@hoko/schemas';
import { modeScopedKey } from '@/lib/paper-mode';

/**
 * The 「行情」 layout windows of an installed web app come back when the app
 * is opened again (#2554). The desktop app's shell does this itself; a
 * browser doesn't, so the windows keep a record in localStorage: one key per
 * open layout, per account and live / paper.
 *
 * "Open when the app quit" has to be told from "closed by the user" without
 * any event for it. Quitting Chromium doesn't get a page's last writes into
 * storage (measured, Chrome 159: what `pagehide` wrote was gone), so the
 * record is written while the window is open and **staying** is the default:
 *
 * - a window that closes marks its record `closedAt`;
 * - any other window of the app still there `FORGET_MS` later deletes it.
 *
 * Quitting takes all windows within moments, so nobody is left to delete;
 * a crash leaves the records unmarked. One key per window rather than one
 * list: they are all written at once then, from different processes.
 */

export interface WindowBounds {
  x: number;
  y: number;
  /** Outer size */
  w: number;
  h: number;
}

interface WindowRecord {
  /** Differs on every write: an unchanged value fires no `storage` event */
  at: number;
  bounds?: WindowBounds;
  closedAt?: number;
}

/** Closed this long with the app still running = closed on purpose */
export const FORGET_MS = 5000;
/**
 * Before opening anything: a browser that restores its own session may be
 * bringing the windows back itself
 */
export const SETTLE_MS = 1500;
/** No window reported in for this long: the browser refused the rest */
export const BLOCKED_MS = 6000;
/** The same once one has: they load side by side */
export const NEXT_MS = 3000;
/** Moving a window fires no event; how much of a move a quit can lose */
const BOUNDS_POLL_MS = 3000;
/** This tab still has windows to offer: a refresh must not lose the offer */
const PENDING_KEY = 'hoko-markets-restore-pending';

type RecordStore = Pick<
  Storage,
  'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'
>;
type Locks = Pick<LockManager, 'request' | 'query'>;

export interface WindowRestoreEnv {
  /** The account (Privy DID); `local` when there's none */
  scope: string;
  store: RecordStore | null;
  session: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  locks: Locks | undefined;
  now: () => number;
  schedule: (fn: () => void, ms: number) => () => void;
  /** Other windows' writes; returns the stop */
  onStorage: (cb: (key: string, value: string | null) => void) => () => void;
  /** The page was refreshed, not opened */
  reloaded: boolean;
  /** Asks the browser for a window; it may refuse without a word */
  open: (layout: string | null, bounds: WindowBounds | undefined) => void;
  paperOnLiveHost?: boolean;
}

export interface RestoreState {
  /** Windows still to come back */
  missing: number;
  /** `blocked`: the browser refused; `opening`: asked, waiting for them */
  phase: 'idle' | 'opening' | 'blocked';
}

const IDLE: RestoreState = { missing: 0, phase: 'idle' };

const isNumber = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v);

function parseBounds(v: unknown): WindowBounds | undefined {
  const b = v as Partial<WindowBounds> | null | undefined;
  return b &&
    isNumber(b.x) &&
    isNumber(b.y) &&
    isNumber(b.w) &&
    isNumber(b.h) &&
    b.w > 0 &&
    b.h > 0
    ? { x: b.x, y: b.y, w: b.w, h: b.h }
    : undefined;
}

function parseRecord(raw: string | null): WindowRecord | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as Partial<WindowRecord> | null;
    if (typeof v !== 'object' || v === null) return null;
    const bounds = parseBounds(v.bounds);
    return {
      at: isNumber(v.at) ? v.at : 0,
      ...(bounds ? { bounds } : {}),
      ...(isNumber(v.closedAt) ? { closedAt: v.closedAt } : {}),
    };
  } catch {
    return null;
  }
}

const sameBounds = (a: WindowBounds | undefined, b: WindowBounds) =>
  a !== undefined && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

export function createWindowRestore(env: WindowRestoreEnv) {
  const { store, session, locks, now, schedule } = env;
  const base = modeScopedKey(
    `hoko-markets-window:${env.scope}:`,
    env.paperOnLiveHost,
  );
  const keyOf = (layout: string | null) => `${base}${layout ?? 'default'}`;
  /** Undefined = not a record of this account and mode */
  const layoutOf = (key: string): string | null | undefined => {
    if (!key.startsWith(base)) return undefined;
    const id = key.slice(base.length);
    return id === 'default' ? null : marketsLayoutId.safeParse(id).data;
  };

  const read = (key: string): WindowRecord | null => {
    try {
      return parseRecord(store?.getItem(key) ?? null);
    } catch {
      return null;
    }
  };
  const write = (key: string, record: Omit<WindowRecord, 'at'>) => {
    try {
      store?.setItem(key, JSON.stringify({ at: now(), ...record }));
    } catch {
      // Storage full or blocked: this window won't come back by itself
    }
  };
  const drop = (key: string) => {
    try {
      store?.removeItem(key);
    } catch {
      // As above
    }
  };
  const recordKeys = (): string[] => {
    const keys: string[] = [];
    try {
      for (let i = 0; i < (store?.length ?? 0); i++) {
        const key = store?.key(i);
        if (key && layoutOf(key) !== undefined) keys.push(key);
      }
    } catch {
      // As above
    }
    return keys.sort();
  };

  /** Waits for a lock and keeps it until the returned function is called */
  const hold = (name: string, mode: LockMode, onHeld?: () => void) => {
    const abort = new AbortController();
    let release = () => {};
    void Promise.resolve(
      locks?.request(name, { mode, signal: abort.signal }, () => {
        if (abort.signal.aborted) return undefined;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        onHeld?.();
        return held;
      }),
    ).catch(() => {
      // Let go before it was granted, or no locks for this page
    });
    return () => {
      abort.abort();
      release();
    };
  };

  /** Whether the app was opened with this page, rather than refreshed */
  const launched = () => {
    try {
      return !env.reloaded || session?.getItem(PENDING_KEY) === '1';
    } catch {
      return !env.reloaded;
    }
  };
  const setPending = (pending: boolean) => {
    try {
      if (pending) session?.setItem(PENDING_KEY, '1');
      else session?.removeItem(PENDING_KEY);
    } catch {
      // A refresh won't offer them again; the next launch will
    }
  };

  return {
    hasRecords: () => recordKeys().length > 0,

    /**
     * Keeps this window's record while it shows the layout. `bounds` reads
     * where the window is; `saved` is where the record had it, told once
     */
    track(
      layout: string | null,
      bounds: () => WindowBounds,
      onSaved?: (saved: WindowBounds) => void,
    ): { update: () => void; closing: () => void; stop: () => void } {
      const key = keyOf(layout);
      const before = read(key)?.bounds;
      if (before) onSaved?.(before);
      let last: WindowBounds | undefined;
      const save = () => {
        last = bounds();
        write(key, { bounds: last });
      };
      const update = () => {
        const record = read(key);
        // Gone: another window that showed the layout too went on to another
        if (
          !record ||
          record.closedAt !== undefined ||
          !sameBounds(last, bounds())
        ) {
          save();
        }
      };
      save();
      // Several windows may show one layout, only one of them saving it
      const letGo = hold(key, 'shared');
      let cancel = () => {};
      const poll = () => {
        cancel = schedule(() => {
          update();
          poll();
        }, BOUNDS_POLL_MS);
      };
      poll();
      return {
        update,
        closing: () => write(key, { bounds: bounds(), closedAt: now() }),
        stop() {
          cancel();
          letGo();
          drop(key);
        },
      };
    },

    /**
     * Forgets the windows the user closes while this one stays: every
     * window of the app does it, whichever is left
     */
    watchClosed(): () => void {
      const waiting = new Map<string, () => void>();
      const wait = (key: string, closedAt: number) => {
        waiting.get(key)?.();
        waiting.set(
          key,
          schedule(() => {
            waiting.delete(key);
            // Not if it came back, or was closed again since
            if (read(key)?.closedAt === closedAt) drop(key);
          }, FORGET_MS),
        );
      };
      const stop = env.onStorage((key, value) => {
        if (layoutOf(key) === undefined) return;
        const closedAt = parseRecord(value)?.closedAt;
        if (closedAt !== undefined) wait(key, closedAt);
      });
      for (const key of recordKeys()) {
        const closedAt = read(key)?.closedAt;
        if (closedAt !== undefined) wait(key, closedAt);
      }
      return () => {
        stop();
        for (const cancel of waiting.values()) cancel();
        waiting.clear();
      };
    },

    /**
     * Brings back the windows open when the app quit. Main window only.
     * Without Web Locks nothing tells which are open: does nothing
     */
    restore() {
      let state = IDLE;
      const listeners = new Set<() => void>();
      const missing = new Map<string, WindowBounds | undefined>();
      let cancel = () => {};
      let stopped = false;
      let letGo = () => {};
      const set = (phase: RestoreState['phase']) => {
        const next = missing.size === 0 ? 'idle' : phase;
        if (state.missing === missing.size && state.phase === next) return;
        state = next === 'idle' ? IDLE : { missing: missing.size, phase: next };
        for (const cb of [...listeners]) cb();
      };
      /** The browser doesn't say it refused: nobody shows up is the sign */
      const awaitWindows = (ms: number) => {
        cancel();
        cancel = schedule(() => {
          setPending(missing.size > 0);
          set('blocked');
        }, ms);
      };
      const settled = () => {
        cancel();
        setPending(false);
        set('idle');
        letGo();
      };
      const openAll = () => {
        if (missing.size === 0) return settled();
        for (const [key, bounds] of missing) {
          env.open(layoutOf(key) ?? null, bounds);
        }
        set('opening');
        awaitWindows(BLOCKED_MS);
      };
      const offStorage = env.onStorage((key, value) => {
        // Its window is there and writes its own record, or (null) went
        // elsewhere, or another window's user doesn't want it back
        if (!missing.delete(key)) return;
        if (missing.size === 0) return settled();
        set(state.phase);
        if (state.phase === 'opening' && value !== null) awaitWindows(NEXT_MS);
      });
      const begin = () => {
        // Off the list of the closed at once: other windows would forget
        // them, and quitting before they are back must not lose them
        for (const key of recordKeys()) {
          const record = read(key);
          if (!record) {
            drop(key);
            continue;
          }
          missing.set(key, record.bounds);
          if (record.closedAt !== undefined) {
            write(key, record.bounds ? { bounds: record.bounds } : {});
          }
        }
        if (missing.size === 0) return settled();
        cancel = schedule(async () => {
          try {
            for (const { name } of (await locks?.query())?.held ?? []) {
              if (name) missing.delete(name);
            }
          } catch {
            missing.clear();
          }
          if (!stopped) openAll();
        }, SETTLE_MS);
      };
      // One window at a time: two opened together would both restore. The
      // second finds nothing missing, or takes over if the first is closed
      if (locks && launched()) {
        letGo = hold(`${base}restore`, 'exclusive', () => {
          if (!stopped) begin();
        });
      }
      return {
        get: () => state,
        subscribe(cb: () => void) {
          listeners.add(cb);
          return () => void listeners.delete(cb);
        },
        /** Call it straight from the click, or the browser refuses again */
        retry: openAll,
        /** The user doesn't want them back */
        dismiss() {
          for (const key of missing.keys()) drop(key);
          missing.clear();
          settled();
        },
        dispose() {
          stopped = true;
          cancel();
          offStorage();
          letGo();
        },
      };
    },
  };
}

export type WindowRestore = ReturnType<typeof createWindowRestore>;
export type RestoreRun = ReturnType<WindowRestore['restore']>;
