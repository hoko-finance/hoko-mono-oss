import type { ConnectionStatus } from '../../core/subscription';
import { ReconnectingWs } from '../../core/ws';
import { drainPending, type PendingOp } from '../../core/ws-pending';
import { WsConnPool } from '../../core/ws-pool';
import { OKX_WS_HEARTBEAT } from './ws-heartbeat';

/**
 * OKX public WS connection layer (wss://ws.okx.com:8443/ws/v5/public):
 * - Subscription table + message routing: key = channel|instId (or
 *   instFamily); business mapping is done in rest.ts's watch*, this layer
 *   only handles "subscribe, route, resubscribe on disconnect";
 * - Per-connection subscription allocation: each connection has a
 *   subscription cap, and overflow automatically opens a new connection
 *   (explicitly required by the TODO; no one-connection-per-exchange
 *   assumption); emptied overflow connections are reaped after a lag window
 *   (core/ws-pool.ts, #385); subscribe/unsubscribe are sent in throttled
 *   batches to avoid the per-connection request rate limit;
 * - Heartbeat: text 'ping' / 'pong', cadence shared with the private side
 *   via `OKX_WS_HEARTBEAT` (interval semantics; why idle can't be used is in
 *   that comment).
 *
 * Demo Trading is a separate market-data environment: the URL becomes
 * wss://wspap.okx.com:8443/ws/v5/public (passed in by core/market-env);
 * protocol and subscription are the same as live.
 */

export interface OkxWsArg {
  channel: string;
  instId?: string;
  instFamily?: string;
}

type DataHandler = (data: Record<string, string>[]) => void;

const DEFAULT_WS = 'wss://ws.okx.com:8443/ws/v5/public';
/**
 * Per-connection subscription cap (conservative; OKX publishes no hard cap,
 * rounded based on message volume and fair allocation)
 */
export const MAX_TOPICS_PER_CONN = 200;
/**
 * Subscribe/unsubscribe batch send cadence (subscribe requests are
 * rate-limited themselves; sending one by one gets throttled)
 */
const FLUSH_INTERVAL_MS = 200;
const ARGS_PER_MESSAGE = 20;

function topicKey(arg: OkxWsArg): string {
  return `${arg.channel}|${arg.instId ?? arg.instFamily ?? ''}`;
}

/**
 * One physical connection: its own subscription table + pending queue; the
 * whole table is replayed after a reconnect
 */
class OkxConn {
  readonly ws: ReconnectingWs;
  readonly topics = new Map<string, OkxWsArg>();
  /**
   * The pending queue is in write order, not split into sub / unsub queues
   * (#621). It used to be two queues, with flush sending all subscribes
   * before unsubscribes: "unsubscribe → resubscribe" of the same topic in the
   * same 200ms window (engine resilientPump's rebuild path) reached the
   * exchange as subscribe → unsubscribe, ending unsubscribed while local
   * topics recorded it as subscribed, so the stream went silent until the
   * next reconnect. Bitget switched to a single queue in #593; batching logic
   * is shared in core/ws-pending.ts.
   */
  private pending: PendingOp<OkxWsArg>[] = [];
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
        // Replay the whole table after reconnect (including the first
        // connect); clear the unsent queue to avoid duplicates
        this.pending = [...this.topics.values()].map((arg) => ({
          op: 'subscribe' as const,
          arg,
        }));
        this.flush();
      },
      onMessage,
      onStatus,
      // Heartbeat config shared with the private side (interval semantics;
      // reason in ws-heartbeat.ts). This used to be the default idle + 20s,
      // worst-case ping interval 1.5×20=30s, exactly on OKX's limit: sparse
      // inbound overflow connections got kicked by 4004 every few minutes
      // (Issue #384)
      ...OKX_WS_HEARTBEAT,
    });
    this.flushTimer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
  }

  subscribe(arg: OkxWsArg): void {
    this.topics.set(topicKey(arg), arg);
    this.pending.push({ op: 'subscribe', arg });
  }

  unsubscribe(arg: OkxWsArg): void {
    this.topics.delete(topicKey(arg));
    this.pending.push({ op: 'unsubscribe', arg });
  }

  private flush(): void {
    if (!this.ws.isOpen) return;
    // Drain the queue in one round (same as before the single queue; OKX has
    // no per-second message quota like Bitget that needs multiple rounds)
    const msgs = drainPending(
      this.pending,
      Number.POSITIVE_INFINITY,
      ARGS_PER_MESSAGE,
    );
    for (const msg of msgs) this.ws.send(JSON.stringify(msg));
  }

  close(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.ws.close();
  }
}

export class OkxPublicWs {
  private readonly pool: WsConnPool<OkxConn>;
  private handlers = new Map<string, Set<DataHandler>>();

  constructor(
    url: string = DEFAULT_WS,
    opts: {
      /** Test-only: shortens the lag window; prod uses the pool default */
      idleReapMs?: number;
      /**
       * Connection label prefix (`[ws:<name>#n]` in logs). The business
       * connection (candles, #601) reuses this class; without a rename its
       * disconnect/reconnect logs also print as `okx-public#n`,
       * indistinguishable from public — and debugging "candles stopped" needs
       * exactly to identify which connection first (#632).
       */
      name?: string;
    } = {},
  ) {
    this.pool = new WsConnPool({
      name: opts.name ?? 'okx-public',
      maxTopicsPerConn: MAX_TOPICS_PER_CONN,
      idleReapMs: opts.idleReapMs,
      open: (label, onStatus) =>
        new OkxConn(url, label, (text) => this.route(text), onStatus),
    });
  }

  /**
   * Subscribe to a channel topic; multiple consumers of one topic share a
   * single exchange subscription (refcount). Returns an unsubscribe
   * function: unsubscribe is sent to the exchange only when the last
   * consumer unsubscribes.
   */
  subscribe(arg: OkxWsArg, handler: DataHandler): () => void {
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

  private route(text: string): void {
    if (text === 'pong') return;
    let msg: {
      event?: string;
      code?: string;
      msg?: string;
      arg?: OkxWsArg;
      data?: Record<string, string>[];
    };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.event) {
      if (msg.event === 'error') {
        console.warn(
          `[okx-ws] subscribe error code=${msg.code}: ${msg.msg ?? ''} arg=${JSON.stringify(msg.arg ?? {})}`,
        );
      }
      return;
    }
    if (!msg.arg || !msg.data) return;
    // arg has the same shape as at subscribe time: subscribed by instId comes
    // back with instId, by instFamily with instFamily
    const keys = [
      `${msg.arg.channel}|${msg.arg.instId ?? ''}`,
      `${msg.arg.channel}|${msg.arg.instFamily ?? ''}`,
    ];
    for (const key of keys) {
      const set = this.handlers.get(key);
      if (!set) continue;
      for (const handler of set) {
        try {
          handler(msg.data);
        } catch (e) {
          console.warn(
            `[okx-ws] handler failed key=${key}: ${e instanceof Error ? e.message : e}`,
          );
        }
      }
      break; // instId and instFamily never share a key; stop on the first hit
    }
  }

  close(): void {
    this.pool.close();
    this.handlers.clear();
  }
}
