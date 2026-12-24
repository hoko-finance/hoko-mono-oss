import {
  type Candle,
  candle,
  type OptionQuote,
  type OrderBook,
  optionQuote,
  orderBook,
  type Ticker,
  ticker,
} from '@hoko/schemas';
import { useEffect } from 'react';
import { apiWebSocketUrl } from '@/lib/api-origin';
import { marketWsPath, PAGE_API_ROUTING } from '@/lib/api-routing';
import { AUTH_ENABLED, notifyUnauthorized } from '@/lib/auth';
import type { MarketEnv } from '@/lib/market-live';
import { getAccessToken } from '@/lib/privy-token';
import { type Keyed, liveKey, useMarketStore } from '@/stores/market';

/**
 * Push client for api /api/ws (module-level singleton): auth → subscribe to
 * md:* channels as pages need → pushes are zod-validated and dispatched into
 * the market store. Pages pair this with slowed-down REST polling as fallback
 * (see lib/market-live.ts): when the WS drops or the engine is down, data
 * automatically falls back to REST, so every failure path here is "silent +
 * reconnect", without bothering the user.
 *
 * Server protocol (api/src/ws/hub.ts):
 *   Upstream   {op:'auth',token} / {op:'subscribe'|'unsubscribe',channel}
 *   Downstream {op:'auth',ok} / {op:'subscribe'|'unsubscribe',channel,ok}
 *              {op:'push',channel,data} / {op:'error',error}
 *              {op:'connections',count,max}: the account's connections now;
 *              the first one comes before the auth ok
 */

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
/** The server's refusal when the account has too many connections */
const OVER_CAP = 'connection limit reached';
/**
 * Refused for that, the next try waits 15–30s: the socket did open, which
 * resets the backoff, so a refused window came back about every second —
 * and handshakes are limited per IP (60 a minute, wsHandshakeRateLimit), so
 * two or three such windows locked the accepted ones out of reconnecting
 */
const OVER_CAP_RETRY_MS = 15_000;
/**
 * Disconnect the WS once a tab has been hidden this long; reconnect on return
 * to the foreground.
 *
 * Every tab with this site open holds one connection, and the server's
 * `WS_MAX_CONNECTIONS` is a global quota (default 512; when full, everyone
 * gets 503). Without disconnecting, that wall is hit by "number of tabs"
 * rather than "number of active users": with two forgotten background tabs
 * per person, 512 only covers 250 online users.
 *
 * 5 minutes is set by "the cost of returning to the foreground": while
 * disconnected, market data falls back to REST (one round per HIDDEN_MS while
 * hidden); on return, reconnect + resubscribe takes about one RTT, and the
 * user wasn't looking during that time anyway. Shorter than this would make
 * common actions like "switch away to reply to a message" disconnect and
 * reconnect repeatedly, which costs more.
 */
const HIDDEN_DISCONNECT_MS = 5 * 60_000;
/**
 * Cadence for flushing coalesced pushes to the store: the option chain pushes
 * per contract at high volume, and writing the store per message would cause
 * a render storm
 */
const FLUSH_MS = 200;

type PushFrame = {
  op: string;
  channel?: string;
  ok?: boolean;
  data?: unknown;
  error?: string;
  count?: number;
  max?: number;
};

/**
 * md:{kind}:{exchange}:{env}:… → env (unrecognized channel shapes return
 * undefined and are dropped)
 */
function channelEnv(channel: string): MarketEnv | undefined {
  const env = channel.split(':')[3];
  return env === 'live' || env === 'demo' ? env : undefined;
}

export class MarketWsClient {
  private ws?: WebSocket;
  /**
   * Channel → ref count (multiple components subscribing to the same channel
   * send only one subscribe)
   */
  private wanted = new Map<string, number>();
  /** Authenticated; subscribe can be sent */
  private ready = false;
  /**
   * Consecutive times the server judged the token invalid (reset on
   * successful auth).
   *
   * A single rejection isn't enough to conclude the login is invalid: our
   * token may have just expired (getAccessToken renews it on reconnect), and
   * the server's verification hop to Privy's JWKS can also flake. The server
   * closes the connection after rejecting, so reconnecting naturally gives a
   * second attempt; only two rejections in a row funnel into
   * notifyUnauthorized.
   */
  private tokenRejects = 0;
  private attempts = 0;
  /** The last connection was refused, too many windows are connected */
  private overCap = false;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  /** useMarketWs mount count (React StrictMode calls effects twice) */
  private starts = 0;
  /**
   * Deliberately disconnected because the tab was hidden for long: no
   * reconnects meanwhile; reconnect on return to the foreground
   */
  private suspended = false;
  private hiddenTimer?: ReturnType<typeof setTimeout>;
  /** keepAwake() holders: while any, hiding the tab doesn't suspend */
  private awakeHolds = 0;
  /**
   * Channels the keepAwake() holders need while hidden → how many holders
   * named each
   */
  private awakeChannels = new Map<string, number>();
  /**
   * Hidden past HIDDEN_DISCONNECT_MS while held awake (#2257): instead of
   * dropping the socket, only the holders' channels stay subscribed on the
   * server; every other wanted channel is unsubscribed there and resent on
   * return. `wanted` itself is untouched, so pages subscribing or leaving
   * meanwhile keep their counts and nothing is lost.
   *
   * The price alert tab is the holder (#2255): it needs `acct:me:events`
   * alone, yet kept every ticker / candle / book stream of the page it sat
   * on flowing into a store nobody looked at — and the server counts each
   * as demand (md-quota), so the engine kept fetching them too. The market
   * data of a hidden page then behaves as after a full suspend: the pages'
   * slowed REST fallback (lib/market-live.ts) is all it gets.
   */
  private slim = false;
  private visibilityHandler?: () => void;
  // —— Push coalescing buffers (only the latest value per key, flushed to
  // the store once per FLUSH_MS) ——
  private pendingTickers = new Map<string, Keyed<Ticker>>();
  private pendingQuotes = new Map<string, Keyed<OptionQuote>>();
  private pendingBooks = new Map<string, Keyed<OrderBook>>();
  private pendingChannels = new Set<string>();
  /**
   * Pushes on non-market channels (acct:*) are dispatched straight to
   * listeners, bypassing the coalescing buffer: those frames are "something
   * happened" signals, not data for the store; coalescing within one tick
   * would lose the count, and the listeners (query invalidation) are
   * idempotent anyway, so extra dispatches are harmless
   */
  private readonly pushListeners = new Map<
    string,
    Set<(data: unknown) => void>
  >();
  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: the read at `??=` isn't recognized
  private flushTimer?: ReturnType<typeof setTimeout>;

  start(): void {
    this.starts += 1;
    if (this.starts !== 1) return;
    this.watchVisibility();
    this.connect();
  }

  stop(): void {
    this.starts -= 1;
    if (this.starts > 0) return;
    this.unwatchVisibility();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.suspended = false;
    this.slim = false;
    this.ready = false;
    this.ws?.close();
    this.ws = undefined;
    useMarketStore.getState().setWsStatus('disconnected');
  }

  /**
   * The device's connection just came back (the iOS / Android apps' native
   * network status, #2340): skip what's left of the backoff and connect now.
   * While offline the reconnect attempts failed and the backoff grew towards
   * its 30s cap; waiting it out would leave prices frozen well after the
   * network returned. A socket still in flight keeps going, but its next
   * retry, should it fail, starts from the shortest backoff. Nothing to do
   * while stopped, or suspended in the background (the return to the
   * foreground reconnects).
   */
  reconnectNow(): void {
    if (this.starts === 0 || this.suspended) return;
    this.attempts = 0;
    if (this.ws) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.connect();
  }

  /**
   * Disconnect after being hidden for HIDDEN_DISCONNECT_MS; reconnect
   * immediately on return to the foreground.
   * The subscription table (wanted) is **left untouched**: after reconnect and
   * auth, flushSubscriptions resends it as is, and the pages' refcounts don't
   * need to know anything happened here. Held awake, the timer trims to the
   * holders' channels instead (`slim`), and the return resends the rest.
   */
  private watchVisibility(): void {
    if (typeof document === 'undefined' || this.visibilityHandler) return;
    this.visibilityHandler = () => {
      if (document.visibilityState === 'hidden') {
        this.hiddenTimer ??= setTimeout(
          () => this.suspend(),
          HIDDEN_DISCONNECT_MS,
        );
        return;
      }
      if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
      this.hiddenTimer = undefined;
      if (this.slim) this.leaveSlim();
      if (!this.suspended) return;
      this.suspended = false;
      // Reconnect immediately, no backoff: this isn't a failure, we
      // disconnected ourselves
      this.attempts = 0;
      if (this.starts > 0 && !this.ws) this.connect();
    };
    document.addEventListener('visibilitychange', this.visibilityHandler);
    // Start the timer too if already in the background at mount (e.g. a page
    // reloaded in a background tab)
    this.visibilityHandler();
  }

  private unwatchVisibility(): void {
    if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
    this.hiddenTimer = undefined;
    if (this.visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
    }
    this.visibilityHandler = undefined;
  }

  /**
   * Keeps the connection up while the tab is hidden, until the returned
   * function is called (refcounted).
   *
   * For the price alert firings (#2022; held by `PriceAlertRuntime` since
   * the server evaluates them, #2254): a background tab is exactly where an
   * alert is wanted — the user is in another app waiting for the sound — and
   * suspending after HIDDEN_DISCONNECT_MS would silence every alert five
   * minutes after they looked away. The quota cost the suspend protects
   * against stays bounded: only the one tab holding the alert lock per user,
   * and only while it has active alerts.
   */
  keepAwake(channels: readonly string[] = []): () => void {
    this.awakeHolds += 1;
    for (const c of channels) {
      const n = this.awakeChannels.get(c) ?? 0;
      this.awakeChannels.set(c, n + 1);
      // Trimmed already and this one was cut: it's needed again
      if (n === 0 && this.slim && this.ready && this.wanted.has(c)) {
        this.send({ op: 'subscribe', channel: c });
      }
    }
    if (this.awakeHolds === 1 && this.suspended) {
      this.suspended = false;
      this.attempts = 0;
      // Suspended means hidden past the countdown: come back trimmed, not
      // with every stream of the page (flushSubscriptions honours it)
      this.slim = true;
      if (this.starts > 0 && !this.ws) this.connect();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.awakeHolds -= 1;
      for (const c of channels) {
        const n = this.awakeChannels.get(c) ?? 0;
        if (n > 1) {
          this.awakeChannels.set(c, n - 1);
          continue;
        }
        this.awakeChannels.delete(c);
        if (this.slim && this.ready && this.wanted.has(c)) {
          this.send({ op: 'unsubscribe', channel: c });
        }
      }
      // Still hidden: the usual countdown starts now, as if just hidden
      if (
        this.awakeHolds === 0 &&
        this.starts > 0 &&
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden'
      ) {
        this.hiddenTimer ??= setTimeout(
          () => this.suspend(),
          HIDDEN_DISCONNECT_MS,
        );
      }
    };
  }

  /** Whether the server should have this channel subscribed right now */
  private live(channel: string): boolean {
    return !this.slim || this.awakeChannels.has(channel);
  }

  private enterSlim(): void {
    if (this.slim) return;
    this.slim = true;
    if (!this.ready) return;
    for (const channel of this.wanted.keys()) {
      if (!this.awakeChannels.has(channel)) {
        this.send({ op: 'unsubscribe', channel });
      }
    }
  }

  private leaveSlim(): void {
    this.slim = false;
    if (!this.ready) return;
    let market = false;
    for (const channel of this.wanted.keys()) {
      if (this.awakeChannels.has(channel)) continue;
      this.send({ op: 'subscribe', channel });
      if (channel.startsWith('md:')) market = true;
    }
    // The market streams were silent by our choice, not stale: the status
    // bar measures silence from the later of the last push and this
    if (market) useMarketStore.getState().noteFeedResumed();
  }

  private suspend(): void {
    this.hiddenTimer = undefined;
    if (this.starts === 0) return;
    if (this.awakeHolds > 0) {
      this.enterSlim();
      return;
    }
    this.suspended = true;
    this.slim = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.ready = false;
    this.ws?.close();
    this.ws = undefined;
    useMarketStore.getState().setWsStatus('disconnected');
  }

  /**
   * Listens to a channel's raw pushes (for acct:*); the subscription itself
   * still goes through subscribe
   */
  onPush(channel: string, handler: (data: unknown) => void): () => void {
    let set = this.pushListeners.get(channel);
    if (!set) {
      set = new Set();
      this.pushListeners.set(channel, set);
    }
    set.add(handler);
    return () => {
      set.delete(handler);
      // Only delete our own Set: if the cleanup runs twice, by the second
      // time the map may already hold a newer generation's set
      if (set.size === 0 && this.pushListeners.get(channel) === set) {
        this.pushListeners.delete(channel);
      }
    };
  }

  /**
   * Subscribes to a channel (refcounted); returns the unsubscribe function.
   * When the connection isn't ready it's recorded and sent in bulk after auth
   */
  subscribe(channel: string): () => void {
    const count = this.wanted.get(channel) ?? 0;
    this.wanted.set(channel, count + 1);
    // Trimmed (hidden, held awake): recorded, sent on return
    if (count === 0 && this.ready && this.live(channel)) {
      this.send({ op: 'subscribe', channel });
    }
    return () => {
      const current = this.wanted.get(channel);
      if (current === undefined) return;
      if (current <= 1) {
        this.wanted.delete(channel);
        if (this.ready && this.live(channel)) {
          this.send({ op: 'unsubscribe', channel });
        }
      } else {
        this.wanted.set(channel, current - 1);
      }
    };
  }

  /**
   * Market channels currently wanted by some page (md:*; acct:* aren't
   * market data). Non-reactive snapshot for the status bar, which polls it
   * on its own 1s clock: "no push for a while" is only a fault when some page
   * is actually waiting for one.
   */
  marketChannels(): string[] {
    return [...this.wanted.keys()].filter(
      (c) => c.startsWith('md:') && this.live(c),
    );
  }

  private connect(): void {
    if (this.suspended) return;
    // `/api/ws`, or `/api-paper/ws` in a live-host page switched to paper:
    // account pushes come from the backend that holds the account (#2349)
    const ws = new WebSocket(
      apiWebSocketUrl(location, undefined, marketWsPath(PAGE_API_ROUTING)),
    );
    this.ws = ws;
    useMarketStore.getState().setWsStatus('connecting');

    ws.onopen = () => {
      this.attempts = 0;
      useMarketStore.getState().setWsStatus('connected');
      if (AUTH_ENABLED) {
        // The server disconnects after 10s without auth; if we can't get a
        // token (not logged in), let it disconnect and retry on reconnect
        void getAccessToken()
          .then((token) => {
            if (this.ws !== ws || !token) return;
            this.send({ op: 'auth', token });
          })
          .catch(() => {});
      } else {
        // dev fallback: when the server has no Privy configured, connecting
        // counts as authenticated (same criterion as REST)
        this.ready = true;
        this.flushSubscriptions();
      }
    };

    ws.onmessage = (evt: MessageEvent) => {
      if (typeof evt.data !== 'string') return;
      let frame: PushFrame;
      try {
        frame = JSON.parse(evt.data) as PushFrame;
      } catch {
        return;
      }
      if (frame.op === 'push' && frame.channel) {
        this.dispatch(frame.channel, frame.data);
      } else if (frame.op === 'auth' && frame.ok) {
        this.ready = true;
        this.tokenRejects = 0;
        this.overCap = false;
        // Let in: an older api doesn't send the count that says so below
        if (useMarketStore.getState().wsQuota?.full) {
          useMarketStore.getState().setWsQuota(undefined);
        }
        this.flushSubscriptions();
      } else if (
        frame.op === 'connections' &&
        typeof frame.count === 'number' &&
        typeof frame.max === 'number'
      ) {
        this.overCap = false;
        useMarketStore
          .getState()
          .setWsQuota({ full: false, count: frame.count, max: frame.max });
      } else if (frame.op === 'error' && frame.error === OVER_CAP) {
        this.overCap = true;
        useMarketStore.getState().setWsQuota({ full: true, max: frame.max });
      } else if (frame.op === 'error' && frame.error === 'invalid token') {
        // Token rejected by the server (expired / Privy app changed): same
        // funnel as REST's 401; otherwise it shows up as "market data frozen +
        // a reconnect every 30s" and the user doesn't know to log in again.
        // But only funnel after one more rejection following the reconnect:
        // the server closes the connection after rejecting (fail in
        // ws/hub.ts), onclose schedules a reconnect and refetches the token,
        // and a transient failure heals itself on that attempt.
        this.tokenRejects += 1;
        if (this.tokenRejects >= 2) notifyUnauthorized();
      }
      // Other subscribe/unsubscribe acks and error frames need no handling:
      // our local wanted is the source of truth for subscriptions
    };

    ws.onclose = () => {
      // Already superseded by stop() / a new connection
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.ready = false;
      useMarketStore.getState().setWsStatus('disconnected');
      // How many are left is no longer known; that there were too many is
      if (!this.overCap) useMarketStore.getState().setWsQuota(undefined);
      if (this.starts > 0 && !this.suspended) this.scheduleReconnect();
    };
  }

  /**
   * Exponential backoff + full jitter (same strategy as adapter WS
   * reconnects), capped at 30s
   */
  private scheduleReconnect(): void {
    if (this.overCap) {
      this.reconnectTimer = setTimeout(
        () => this.connect(),
        OVER_CAP_RETRY_MS * (1 + Math.random()),
      );
      return;
    }
    const cap = Math.min(
      BACKOFF_MAX_MS,
      BACKOFF_BASE_MS * 2 ** Math.min(this.attempts, 10),
    );
    this.attempts += 1;
    this.reconnectTimer = setTimeout(() => this.connect(), Math.random() * cap);
  }

  private flushSubscriptions(): void {
    for (const channel of this.wanted.keys()) {
      if (this.live(channel)) this.send({ op: 'subscribe', channel });
    }
  }

  private send(msg: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  /**
   * Dispatches into the coalescing buffers by channel prefix (zod validation
   * failures are silently dropped, so old frontends don't crash as the
   * protocol evolves); only the latest value per key is kept, and batching
   * every FLUSH_MS = at most one render per flush for subscribed pages.
   * Only the channel name knows the environment (live/demo): the push body
   * has no such dimension, so it's parsed here and passed along.
   */
  private dispatch(channel: string, data: unknown): void {
    if (channel.startsWith('acct:')) {
      const listeners = this.pushListeners.get(channel);
      if (listeners) for (const fn of listeners) fn(data);
      return;
    }
    const env = channelEnv(channel);
    if (!env) return;
    if (channel.startsWith('md:candle:')) {
      // Candles (#601) **bypass the coalescing buffer**: the buffer keeps only
      // the latest value per key, and at a bar boundary the previous bar's
      // closing frame and the new bar's first frame can land in the same
      // 200ms — what gets coalesced away is exactly the previous bar's final
      // price. Hand them straight to subscribers (the chart merges by ts
      // itself); the buffer only records channel freshness
      const parsed = candle.safeParse(data);
      if (!parsed.success) return;
      const listeners = this.pushListeners.get(channel);
      if (listeners) for (const fn of listeners) fn(parsed.data);
      this.pendingChannels.add(channel);
      this.flushTimer ??= setTimeout(() => this.flushPending(), FLUSH_MS);
      return;
    }
    if (channel.startsWith('md:ticker:')) {
      const parsed = ticker.safeParse(data);
      if (!parsed.success) return;
      const msg = parsed.data;
      this.pendingTickers.set(liveKey(msg.ref.exchange, env, msg.ref.symbol), {
        env,
        data: msg,
      });
    } else if (channel.startsWith('md:option:')) {
      const parsed = optionQuote.safeParse(data);
      if (!parsed.success) return;
      const q = parsed.data;
      this.pendingQuotes.set(liveKey(q.ref.exchange, env, q.ref.symbol), {
        env,
        data: q,
      });
    } else if (channel.startsWith('md:book:')) {
      const parsed = orderBook.safeParse(data);
      if (!parsed.success) return;
      const b = parsed.data;
      this.pendingBooks.set(liveKey(b.ref.exchange, env, b.ref.symbol), {
        env,
        data: b,
      });
    } else {
      return;
    }
    this.pendingChannels.add(channel);
    this.flushTimer ??= setTimeout(() => this.flushPending(), FLUSH_MS);
  }

  private flushPending(): void {
    this.flushTimer = undefined;
    useMarketStore.getState().applyBatch({
      tickers: [...this.pendingTickers.values()],
      optionQuotes: [...this.pendingQuotes.values()],
      books: [...this.pendingBooks.values()],
      channels: [...this.pendingChannels],
    });
    this.pendingTickers.clear();
    this.pendingQuotes.clear();
    this.pendingBooks.clear();
    this.pendingChannels.clear();
  }
}

export const marketWs = new MarketWsClient();

/**
 * Subscribes to one candle push stream (#601): channel registration and
 * frame listener are opened and closed together. Frames already passed the
 * candle schema in dispatch, so what arrives here is a Candle.
 */
export function subscribeCandles(
  channel: string,
  onCandle: (c: Candle) => void,
): () => void {
  const off = marketWs.onPush(channel, (d) => onCandle(d as Candle));
  const unsubscribe = marketWs.subscribe(channel);
  return () => {
    unsubscribe();
    off();
  };
}

/**
 * Connects to the api's WebSocket push (/api/ws); mounted once for the whole
 * app (Layout)
 */
export function useMarketWs() {
  useEffect(() => {
    marketWs.start();
    return () => marketWs.stop();
  }, []);
}

/**
 * Subscribes to a single channel (undefined = don't subscribe this time, e.g.
 * Deribit demo trading goes through REST)
 */
export function useMarketChannel(channel: string | undefined) {
  useEffect(() => {
    if (!channel) return;
    return marketWs.subscribe(channel);
  }, [channel]);
}

/**
 * Subscribes to a set of channels (unstable array identity is fine; the
 * joined content is the dependency key)
 */
export function useMarketChannels(channels: readonly string[]) {
  const key = channels.join(',');
  useEffect(() => {
    if (!key) return;
    const unsubs = key.split(',').map((c) => marketWs.subscribe(c));
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [key]);
}
