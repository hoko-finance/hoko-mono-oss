import type { NormalizedError } from './errors';
import type { ConnectionStatus } from './subscription';

/**
 * Public WS connection base (reused by the adapters):
 * - auto-reconnect: exponential backoff + full jitter (reconnect-storm
 *   protection from day one — when many connections drop at once, rebuild
 *   timing is spread out so we don't hit the exchange's per-IP
 *   connections-per-second limit);
 * - heartbeat keepalive: the adapter defines the ping payload and idle
 *   threshold (OKX text 'ping', Deribit JSON-RPC heartbeat); any received
 *   message counts as the link being alive;
 * - auto-resubscribe after reconnect: the adapter replays its subscription
 *   table in the onOpen callback, transparent to consumers;
 * - status stream: connecting/connected/degraded/disconnected notified on
 *   each change (the data source for watchStatus).
 *
 * Transport only; doesn't understand business messages. Subscription
 * tables, message routing and model mapping live in each adapter's
 * ws-public.ts.
 */

export interface ReconnectingWsOptions {
  url: string;
  /**
   * Called after the connection is established (reconnects included): replay
   * subscriptions, send heartbeat config, etc.
   */
  onOpen: () => void;
  onMessage: (text: string) => void;
  onStatus?: (status: ConnectionStatus) => void;
  /**
   * Heartbeat interval (ms); 0 = no active ping. Meaning depends on
   * {@link ReconnectingWsOptions.pingMode}: under `idle` it is "send only
   * after this much silence", under `interval` it is "always send every this
   * often".
   */
  pingIdleMs?: number;
  /**
   * Heartbeat semantics. **The two exchanges' conventions differ and can't
   * share one scheme.**
   *
   * - `'idle'` (default, OKX / Deribit): "send ping only if no new message
   *   has been received within N seconds" (okx-api/references/overview.md).
   *   While data is flowing, no ping is needed at all.
   * - `'interval'` (Bitget): "the user sets a timer and sends `"ping"` every
   *   30 seconds; **if the server receives no ping within 2 minutes, it
   *   disconnects automatically**" (bitget-api/references/overview.md ›
   *   WebSocket › connection). The criterion here is **whether the server
   *   received a ping**, unrelated to inbound data — wiring Bitget with idle
   *   semantics, once books (50ms pushes) is subscribed the silence never
   *   reaches the threshold and not a single ping goes out, so it gets kicked
   *   every 2 minutes, reconnects and resubscribes the whole table, each
   *   round eating into the "240/hour/connection" subscription quota, and
   *   after about half an hour subscriptions start failing and the book goes
   *   silent (audit 2026-09-09 H2).
   */
  pingMode?: 'idle' | 'interval';
  /**
   * How long after the last inbound message, with no further message, the
   * link is declared dead and rebuilt (ms, on top of pingIdleMs)
   */
  pongTimeoutMs?: number;
  /** Adapter-defined ping payload (none sent by default) */
  buildPing?: () => string;
  label?: string; // Log label
}

const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 30_000;

export class ReconnectingWs {
  private ws?: WebSocket;
  private closed = false;
  private attempt = 0;
  private lastMessageAt = 0;
  /** Last time a ping was actively sent (the beat source in interval mode) */
  private lastPingAt = 0;
  private pingTimer?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private status: ConnectionStatus = { state: 'connecting', since: Date.now() };

  constructor(private readonly opts: ReconnectingWsOptions) {
    this.connect();
  }

  get currentStatus(): ConnectionStatus {
    return this.status;
  }

  private setStatus(
    state: ConnectionStatus['state'],
    lastError?: NormalizedError,
  ): void {
    if (this.status.state === state) return;
    this.status = { state, since: Date.now(), lastError };
    this.opts.onStatus?.(this.status);
  }

  private connect(): void {
    if (this.closed) return;
    this.setStatus(this.attempt === 0 ? 'connecting' : 'degraded');
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.opts.url);
    } catch (e) {
      this.scheduleReconnect(e);
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.closed) return;
      this.attempt = 0;
      this.lastMessageAt = Date.now();
      this.lastPingAt = Date.now();
      this.setStatus('connected');
      this.startPing();
      try {
        this.opts.onOpen();
      } catch (e) {
        console.warn(`[ws:${this.label}] onOpen handler failed: ${msg(e)}`);
      }
    };
    ws.onmessage = (evt) => {
      this.lastMessageAt = Date.now();
      if (typeof evt.data !== 'string') return;
      try {
        this.opts.onMessage(evt.data);
      } catch (e) {
        console.warn(`[ws:${this.label}] onMessage handler failed: ${msg(e)}`);
      }
    };
    ws.onerror = () => {
      // All errors go through onclose's rebuild path (Bun always fires close
      // for a failed connection)
    };
    ws.onclose = (evt) => {
      if (this.ws !== ws) return; // Replaced by a newer connection
      // Keep the code/reason in the log when the peer closes the connection:
      // without this line, "reconnects once a minute" is pure guesswork (wrong
      // heartbeat? connection-limited? peer upgrade?)
      if (!this.closed) {
        console.warn(
          `[ws:${this.label}] closed by peer code=${evt.code} reason=${evt.reason || '-'}`,
        );
      }
      this.stopPing();
      this.scheduleReconnect();
    };
  }

  private startPing(): void {
    this.stopPing();
    const idle = this.opts.pingIdleMs ?? 0;
    if (!idle) return;
    const pongTimeout = this.opts.pongTimeoutMs ?? 10_000;
    const mode = this.opts.pingMode ?? 'idle';
    this.pingTimer = setInterval(
      () => {
        const now = Date.now();
        const silence = now - this.lastMessageAt;
        if (silence >= idle + pongTimeout) {
          // Still no message long after the ping: declare dead and rebuild
          // (the close event triggers backoff reconnect)
          console.warn(`[ws:${this.label}] heartbeat timeout, reconnecting`);
          this.terminate();
          return;
        }
        // Interval mode's beat looks at "how long since the last ping",
        // regardless of inbound messages; idle mode looks at silence. The
        // death check is shared by both modes (both based on inbound
        // messages).
        const due =
          mode === 'interval' ? now - this.lastPingAt >= idle : silence >= idle;
        if (due) {
          const ping = this.opts.buildPing?.();
          if (ping !== undefined && this.send(ping)) this.lastPingAt = now;
        }
      },
      Math.max(1_000, Math.floor(idle / 2)),
    );
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = undefined;
  }

  /**
   * Exponential backoff + full jitter:
   * delay = rand(0, min(cap, base × 2^attempt))
   */
  private scheduleReconnect(err?: unknown): void {
    if (this.closed || this.reconnectTimer) return;
    this.setStatus(this.attempt >= 3 ? 'disconnected' : 'degraded');
    const cap = Math.min(
      BACKOFF_CAP_MS,
      BACKOFF_BASE_MS * 2 ** Math.min(this.attempt, 10),
    );
    const delay = Math.floor(Math.random() * cap);
    this.attempt += 1;
    if (err) {
      console.warn(
        `[ws:${this.label}] connect failed (attempt ${this.attempt}): ${msg(err)}`,
      );
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  /**
   * Send a text frame; returns false when not connected (subscription replay
   * relies on onOpen, nothing is queued here)
   */
  send(text: string): boolean {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(text);
      return true;
    }
    return false;
  }

  get isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * Force-close the current connection and take the reconnect path
   * (heartbeat timeout)
   */
  private terminate(): void {
    const ws = this.ws;
    if (!ws) return;
    try {
      ws.close();
    } catch {
      // If close itself fails, onclose/reconnect still covers it
    }
  }

  close(): void {
    this.closed = true;
    this.stopPing();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.setStatus('disconnected');
    try {
      this.ws?.close();
    } catch {
      // Exceptions while closing need no handling
    }
    this.ws = undefined;
  }

  private get label(): string {
    return this.opts.label ?? this.opts.url;
  }
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
