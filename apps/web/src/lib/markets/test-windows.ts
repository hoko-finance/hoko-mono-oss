import type { KeyValueStore } from '@/lib/vela/chart-persistence';
import {
  createLayoutHub,
  type HubChannel,
  type HubLocks,
  type LayoutHub,
} from './layout-hub';
import { type MarketsLayouts, openMarketsLayouts } from './layouts';
import {
  type MarketsLayoutStatus,
  type MarketsSaveFailure,
  type MarketsStateRemote,
  type MarketsStateStore,
  openMarketsState,
} from './state';

/**
 * Several windows of one browser for the layout tests: they share
 * localStorage, Web Locks, BroadcastChannel and the account's server copy,
 * each with its own timers, and can be closed or frozen. Time only moves by
 * `advance`
 */

/** Lets promise chains (and the fakes' async deliveries) run out */
export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

interface Timer {
  at: number;
  fn: () => void;
  win: FakeWindow;
}

interface LockEntry {
  win: FakeWindow;
  name: string;
  run: (lock: Lock | null) => unknown;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

const abortError = () => new DOMException('aborted', 'AbortError');

export class Browser {
  readonly storage = new Map<string, string>();
  readonly server = new Map<string, unknown>();
  /** Every save that reached the server, in order */
  readonly puts: { key: string; value: unknown; from: string }[] = [];
  /** What the server answers; `hang` leaves saves under way */
  network: 'ok' | 'offline' | 'hang' | number = 'ok';
  /** Saves under way since `hang`, to land with `land()` */
  private hanging: (() => void)[] = [];
  now = 0;
  timers: Timer[] = [];
  readonly held = new Map<string, LockEntry>();
  readonly lockQueue: LockEntry[] = [];
  readonly windows: FakeWindow[] = [];

  constructor(readonly has: { locks: boolean; channel: boolean } = both) {}

  window(name: string): FakeWindow {
    const w = new FakeWindow(this, name);
    this.windows.push(w);
    return w;
  }

  async advance(ms: number): Promise<void> {
    const end = this.now + ms;
    await settle();
    for (;;) {
      const next = this.timers
        .filter((t) => t.at <= end && !t.win.frozen)
        .sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.timers = this.timers.filter((t) => t !== next);
      this.now = Math.max(this.now, next.at);
      next.fn();
      await settle();
    }
    this.now = end;
  }

  /** The hanging saves reach the server and are answered */
  async land(): Promise<void> {
    this.network = 'ok';
    for (const fn of this.hanging.splice(0)) fn();
    await settle();
  }

  put(
    key: string,
    value: unknown,
    from: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; status: number }> {
    const arrive = () => {
      this.puts.push({ key, value, from });
      if (value === null) this.server.delete(key);
      else this.server.set(key, value);
      return { ok: true, status: 200 };
    };
    const { network } = this;
    if (network === 'offline') return Promise.reject(new TypeError('offline'));
    if (typeof network === 'number') {
      return Promise.resolve({ ok: false, status: network });
    }
    if (network === 'ok') return Promise.resolve(arrive());
    return new Promise((resolve, reject) => {
      const landing = () => resolve(arrive());
      this.hanging.push(landing);
      signal?.addEventListener('abort', () => {
        this.hanging = this.hanging.filter((f) => f !== landing);
        reject(abortError());
      });
    });
  }

  grantNext(name: string): void {
    if (this.held.has(name)) return;
    const i = this.lockQueue.findIndex((e) => e.name === name);
    const [entry] = i < 0 ? [] : this.lockQueue.splice(i, 1);
    if (entry) this.grant(entry);
  }

  grant(entry: LockEntry): void {
    const { name } = entry;
    this.held.set(name, entry);
    entry.win.deliver(async () => {
      const result = Promise.resolve(entry.run({ name, mode: 'exclusive' }));
      await result.catch(() => {});
      // Released a moment after the callback settles, as in browsers
      await Promise.resolve();
      if (this.held.get(name) === entry) {
        this.held.delete(name);
        this.grantNext(name);
      }
      entry.resolve(result);
    });
  }
}
const both = { locks: true, channel: true };

export class FakeWindow {
  frozen = false;
  closed = false;
  private inbox: (() => void)[] = [];
  private readonly channels = new Map<string, HubChannel>();
  readonly hub: LayoutHub;
  readonly store: KeyValueStore;

  constructor(
    readonly browser: Browser,
    readonly name: string,
  ) {
    const { storage } = browser;
    this.store = {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => {
        if (!this.closed) storage.set(k, v);
      },
      removeItem: (k) => {
        if (!this.closed) storage.delete(k);
      },
    };
    this.hub = this.hubFor('did:a');
  }

  hubFor(scope: string, paperOnLiveHost = false): LayoutHub {
    return createLayoutHub({
      scope,
      paperOnLiveHost,
      locks: this.browser.has.locks ? this.locks() : undefined,
      openChannel: (name) => {
        if (!this.browser.has.channel) throw new ReferenceError('no channel');
        return this.channel(name);
      },
      schedule: this.schedule,
    });
  }

  schedule = (fn: () => void, ms: number): (() => void) => {
    const timer = { at: this.browser.now + ms, fn, win: this };
    this.browser.timers.push(timer);
    return () => {
      const { browser } = this;
      browser.timers = browser.timers.filter((t) => t !== timer);
    };
  };

  /** Runs an event of this window: later if frozen, never once closed */
  deliver(fn: () => void): void {
    queueMicrotask(() => {
      if (this.closed) return;
      if (this.frozen) this.inbox.push(fn);
      else fn();
    });
  }

  /**
   * Wakes up in the worst order: timers that came due run before the news
   * of what happened meanwhile
   */
  async thaw(): Promise<void> {
    this.frozen = false;
    const { browser } = this;
    const due = browser.timers.filter(
      (t) => t.win === this && t.at <= browser.now,
    );
    browser.timers = browser.timers.filter((t) => !due.includes(t));
    for (const t of due) t.fn();
    for (const fn of this.inbox.splice(0)) fn();
    await settle();
  }

  /** Closed or crashed: nothing of it runs again, its locks are freed */
  async close(): Promise<void> {
    this.closed = true;
    const { browser } = this;
    browser.timers = browser.timers.filter((t) => t.win !== this);
    for (let i = browser.lockQueue.length - 1; i >= 0; i--) {
      if (browser.lockQueue[i]?.win === this) browser.lockQueue.splice(i, 1);
    }
    for (const [name, entry] of [...browser.held]) {
      if (entry.win !== this) continue;
      browser.held.delete(name);
      browser.grantNext(name);
    }
    await settle();
  }

  remote = (key: string): MarketsStateRemote => ({
    get: async () => {
      await Promise.resolve();
      if (this.browser.network === 'offline') throw new TypeError('offline');
      return this.browser.server.get(key) ?? null;
    },
    put: (value, _keepalive, signal) =>
      this.browser.put(key, value, this.name, signal),
  });

  async open(
    layoutId: string | null,
    extra: { remote?: MarketsStateRemote; hub?: LayoutHub } = {},
  ): Promise<Page> {
    const page: Page = {
      seen: [],
      failures: [],
      unsaved: null,
      state: null as unknown as MarketsStateStore,
    };
    page.state = await openMarketsState({
      scope: 'did:a',
      layoutId,
      remote: extra.remote ?? this.remote(stateKey(layoutId)),
      store: this.store,
      schedule: this.schedule,
      onFailure: (f) => page.failures.push(f),
      exclusive: {
        hub: extra.hub ?? this.hub,
        onStatus: (s) => page.seen.push(s),
        collect: () => {
          const doc = page.unsaved;
          page.unsaved = null;
          if (doc !== null) page.state.storage.set('k', doc);
        },
      },
    });
    return page;
  }

  layouts(remote = this.remote): MarketsLayouts {
    return openMarketsLayouts({
      scope: 'did:a',
      remote,
      store: this.store,
      hub: this.hub,
    });
  }

  private channel(name: string): HubChannel {
    const own: HubChannel = {
      onmessage: null,
      postMessage: (data) => {
        for (const w of this.browser.windows) {
          const other = w.channels.get(name);
          if (w === this || !other) continue;
          w.deliver(() => other.onmessage?.({ data } as MessageEvent));
        }
      },
    };
    this.channels.set(name, own);
    return own;
  }

  private locks(): HubLocks {
    const { browser } = this;
    const request = (
      name: string,
      options: LockOptions,
      run: LockEntry['run'],
    ): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const entry: LockEntry = { win: this, name, run, resolve, reject };
        const { signal } = options;
        if (signal?.aborted) {
          reject(abortError());
          return;
        }
        const taken =
          browser.held.has(name) ||
          browser.lockQueue.some((e) => e.name === name);
        if (options.steal) {
          const old = browser.held.get(name);
          old?.win.deliver(() => old.reject(abortError()));
          browser.grant(entry);
        } else if (options.ifAvailable && taken) {
          this.deliver(async () => resolve(await run(null)));
        } else {
          browser.lockQueue.push(entry);
          signal?.addEventListener('abort', () => {
            const i = browser.lockQueue.indexOf(entry);
            if (i < 0) return;
            browser.lockQueue.splice(i, 1);
            reject(abortError());
          });
          browser.grantNext(name);
        }
      });
    return {
      request: request as HubLocks['request'],
      query: async () => ({
        held: [...browser.held.keys()].map((name) => ({ name })),
        pending: [],
      }),
    };
  }
}

/** An opened 「行情」 page */
export interface Page {
  state: MarketsStateStore;
  /** Statuses reported after opening */
  seen: MarketsLayoutStatus[];
  failures: MarketsSaveFailure[];
  /** An edit the chart hasn't written out yet (Vela's own 500ms wait) */
  unsaved: string | null;
}

export const stateKey = (id: string | null) =>
  id === null ? 'markets:v1' : `markets:v1:${id}`;
export const cacheKey = (id: string | null) =>
  `hoko-vela:u:did:a:${stateKey(id)}`;
/** Draws `n` lines: a document as Vela writes it */
export const lines = (n: number) => JSON.stringify({ lines: n });
