import type { ConnectionStatus } from '../../core/subscription';
import { ReconnectingWs } from '../../core/ws';
import {
  type PendingOp as CorePendingOp,
  drainPending as coreDrainPending,
} from '../../core/ws-pending';
import { WsConnPool } from '../../core/ws-pool';

/**
 * Bitget public WS connection layer (wss://ws.bitget.com/v3/ws/public):
 * - subscription table + message routing: key = instType|topic|symbol;
 *   business mapping lives in rest.ts's watch* methods, and this only
 *   handles "subscribe, route, resubscribe after drops";
 * - subscription placement across connections: each connection has a cap
 *   on subscriptions; overflow automatically opens a new connection, and
 *   overflow connections that empty out are reaped after a hysteresis window
 *   (shares core/ws-pool.ts with okx/ws-public.ts, #385);
 * - heartbeat: text 'ping' → 'pong'; the server disconnects if it gets no
 *   ping within 2 minutes.
 *
 * ⚠️ The protocol resembles OKX's but differs; read these three before
 * copying:
 *   1. subscription args are `{instType, topic, symbol}`, **not** OKX's
 *      `{channel, instId}`;
 *   2. `instType` is lowercase (`usdt-futures`), while REST v3's category is
 *      uppercase (`USDT-FUTURES`) — see map.ts's perpSymbolToBitgetInstType;
 *   3. rate limits are tighter: ≤10 messages/second per connection, and the
 *      official recommendation is <50 channels/connection (OKX uses 200
 *      topics/connection).
 *
 * Demo trading (Demo Trading) is a separate matching book, and **switches
 * host** to wss://wspap.bitget.com/v3/ws/public (passed in by
 * core/market-env); the WS side doesn't send REST's `paptrading` header, and
 * the protocol is otherwise identical.
 */

export interface BitgetWsArg {
  instType: string;
  topic: string;
  symbol: string;
  /**
   * Only `kline` has it: different intervals of the same instrument are
   * different channels
   */
  interval?: string;
}

/**
 * Push frame: the shape of `data` varies by topic; the routing layer doesn't
 * interpret content
 */
export interface BitgetWsMessage {
  arg: BitgetWsArg;
  /**
   * The books channel uses it to tell snapshot / update; always snapshot
   * for ticker
   */
  action?: string;
  data?: Record<string, unknown>[];
  /**
   * Exchange-side send time (ms). Ticker data rows have no timestamp, only
   * this outer field
   */
  ts?: number;
}

type MessageHandler = (msg: BitgetWsMessage) => void;

const DEFAULT_WS = 'wss://ws.bitget.com/v3/ws/public';
/**
 * Per-connection subscription cap (official recommendation <50
 * channels/connection, hard cap 1000).
 *
 * There's also an official **"240 subscriptions/hour/connection"** quota,
 * which isn't budgeted for here: a reconnect resubscribes all of this
 * connection's channels in one batch (40 channels = 2 messages), and we
 * haven't tested whether the quota counts messages or channels. If
 * "subscriptions fail after a few reconnects" ever shows up, check this
 * quota first, not the heartbeat.
 */
export const MAX_TOPICS_PER_CONN = 40;
/**
 * Subscribe/unsubscribe batching cadence.
 *
 * The official limit is **10 messages/second per connection, with `"ping"`
 * counted among those 10** (exceeding it disconnects outright, and "IPs that
 * get disconnected repeatedly may be blocked by the server"). It used to be
 * one 200ms tick × 2 messages = exactly 10/second — the whole allowance, so
 * a heartbeat landing in the same second was the 11th. A 250ms tick leaves
 * that one slot of headroom (8/second + ping); being a bit slower at
 * subscription peaks doesn't matter, getting disconnected does.
 */
const FLUSH_INTERVAL_MS = 250;
const ARGS_PER_MESSAGE = 20;
const MSGS_PER_FLUSH = 2;

function topicKey(arg: BitgetWsArg): string {
  // interval must be in the key (#601): kline subscriptions for 1m / 5m of
  // the same instrument would otherwise route to the same handler set and
  // cross intervals. The arg pushed back by the exchange carries interval
  // verbatim, so both sides build the same key
  return `${arg.instType}|${arg.topic}|${arg.symbol}|${arg.interval ?? ''}`;
}

export type PendingOp = CorePendingOp<BitgetWsArg>;

/**
 * Single-queue batching (shared with OKX, see core/ws-pending.ts); pins this
 * exchange's per-message args cap
 */
export function drainPending(
  pending: PendingOp[],
  maxMessages: number,
  argsPerMessage: number = ARGS_PER_MESSAGE,
): { op: PendingOp['op']; args: BitgetWsArg[] }[] {
  return coreDrainPending(pending, maxMessages, argsPerMessage);
}

/**
 * One physical connection: its own subscription table + pending queue; the
 * whole table is replayed after a reconnect
 */
class BitgetConn {
  readonly ws: ReconnectingWs;
  readonly topics = new Map<string, BitgetWsArg>();
  /**
   * The pending queue is kept **in insertion order**, not split into sub /
   * unsub queues.
   *
   * Splitting reverses the order when, within one tick, a topic is
   * unsubscribed and then resubscribed: book break self-healing takes
   * exactly that path (unsubscribe → resubscribe for a fresh snapshot), yet
   * subscribe would go out first and unsubscribe second, so the exchange,
   * processing in order, ends up **unsubscribed** — while the local topics
   * table still says subscribed, and the stream stays silent until the next
   * reconnect replays the whole table.
   *
   * Nor can the pair be "cancelled out": the whole point of resubscribing is
   * to get a fresh full snapshot from the exchange.
   */
  private pending: PendingOp[] = [];
  private flushTimer?: ReturnType<typeof setInterval>;

  constructor(
    url: string,
    label: string,
    onMessage: (text: string) => void,
    onStatus: (status: ConnectionStatus) => void,
  ) {
    this.ws = new ReconnectingWs({
      url,
      label,
      onOpen: () => {
        // Replay the whole table after reconnect (first connect included);
        // reset the pending queue to avoid duplicates
        this.pending = [...this.topics.values()].map((arg) => ({
          op: 'subscribe' as const,
          arg,
        }));
        this.flush();
      },
      onMessage,
      onStatus,
      /**
       * Bitget's heartbeat is **timer-based**, not idle-triggered: the
       * official convention is "send `"ping"` every 30 seconds; if the server
       * receives no ping within 2 minutes it disconnects automatically" —
       * the criterion is whether the server received a ping, unrelated to
       * how much market data we receive. Wired with idle semantics (as it
       * once was), once books (50ms pushes) is subscribed the silence never
       * reaches 20s and not a single ping goes out, so it gets kicked every 2
       * minutes, reconnects and resubscribes the whole table, each round
       * eating into the "240/hour/connection" subscription quota, and after
       * about half an hour subscriptions start failing and the book goes
       * silent (audit 2026-09-09 H2).
       * 20s < the officially recommended 30s, leaving a margin; pings count
       * toward the "10 messages/second/connection" limit, and this rate is
       * far within it.
       */
      pingIdleMs: 20_000,
      pingMode: 'interval',
      pongTimeoutMs: 10_000,
      buildPing: () => 'ping',
    });
    this.flushTimer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
  }

  subscribe(arg: BitgetWsArg): void {
    this.topics.set(topicKey(arg), arg);
    this.pending.push({ op: 'subscribe', arg });
  }

  unsubscribe(arg: BitgetWsArg): void {
    this.topics.delete(topicKey(arg));
    this.pending.push({ op: 'unsubscribe', arg });
  }

  private flush(): void {
    if (!this.ws.isOpen) return;
    for (const msg of drainPending(this.pending, MSGS_PER_FLUSH)) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  close(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.ws.close();
  }
}

export class BitgetPublicWs {
  private readonly pool: WsConnPool<BitgetConn>;
  private handlers = new Map<string, Set<MessageHandler>>();

  constructor(
    url: string = DEFAULT_WS,
    /**
     * Only for tests to shorten the hysteresis window; production uses the
     * pool default
     */
    opts: { idleReapMs?: number } = {},
  ) {
    this.pool = new WsConnPool({
      name: 'bitget-public',
      maxTopicsPerConn: MAX_TOPICS_PER_CONN,
      idleReapMs: opts.idleReapMs,
      open: (label, onStatus) =>
        new BitgetConn(url, label, (text) => this.route(text), onStatus),
    });
  }

  /**
   * Subscribe to a topic; multiple consumers of the same topic share one
   * exchange subscription (refcount). Returns an unsubscribe function:
   * unsubscribe is sent to the exchange only when the last consumer
   * unsubscribes.
   */
  subscribe(arg: BitgetWsArg, handler: MessageHandler): () => void {
    const key = topicKey(arg);
    let set = this.handlers.get(key);
    if (!set) {
      set = new Set();
      this.handlers.set(key, set);
      this.pool.pick().subscribe(arg);
    }
    set.add(handler);
    return () => {
      const current = this.handlers.get(key);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.handlers.delete(key);
        for (const conn of this.pool.connections) {
          if (!conn.topics.has(key)) continue;
          conn.unsubscribe(arg);
          this.pool.released(conn);
        }
      }
    };
  }

  onStatus(listener: (s: ConnectionStatus) => void): () => void {
    return this.pool.onStatus(listener);
  }

  get status(): ConnectionStatus {
    return this.pool.status;
  }

  /**
   * Ensure at least one physical connection is running.
   *
   * This class normally "opens connections per subscription": with no topic
   * subscribed, not a single socket is opened. Yet `watchStatus`'s consumer
   * (engine's circuit-breaker flag) needs exactly "is this link dead right
   * now" — with no connection it can only ever report the constructor's
   * `connecting`, so the flag looks present but never becomes
   * `disconnected`, a fake layer of protection. So status subscriptions must
   * explicitly bring up a connection; for the same reason the pool always
   * keeps the last one when reaping empty connections (see core/ws-pool.ts's
   * reap).
   */
  ensureConnected(): void {
    this.pool.pick();
  }

  private route(text: string): void {
    if (text === 'pong') return;
    let msg: BitgetWsMessage & { event?: string; code?: number; msg?: string };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.event) {
      if (msg.event === 'error') {
        console.warn(
          `[bitget-ws] subscribe error code=${msg.code}: ${msg.msg ?? ''}`,
        );
      }
      return;
    }
    if (!msg.arg || !msg.data) return;
    const set = this.handlers.get(topicKey(msg.arg));
    if (!set) return;
    for (const handler of set) {
      try {
        handler(msg);
      } catch (e) {
        console.warn(
          `[bitget-ws] handler failed ${topicKey(msg.arg)}: ${e instanceof Error ? e.message : e}`,
        );
      }
    }
  }

  close(): void {
    this.pool.close();
    this.handlers.clear();
  }
}
