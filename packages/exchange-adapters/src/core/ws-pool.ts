import type { ConnectionStatus } from './subscription';

/**
 * Multi-connection pool for public WS (shared by OKX / Bitget; each
 * exchange's subscription protocol, heartbeat and routing remain in its own
 * ws-public.ts — this only handles "how many to open, which to use, when to
 * close, how to aggregate status").
 *
 * The two exchanges used to each have their own `pickConn`, same shape, same
 * flaws (Issue #385):
 * - **grow-only**: once subscriptions exceed the per-connection cap a new
 *   connection is opened, but unsubscribing removes only the topic, never
 *   the connection. Daytime peaks push it to 3; after demand ebbs at night
 *   `#1` / `#2` sit idle, wasting the exchange's connection quota — and an
 *   idle connection is exactly the sparsest-inbound shape, the only one
 *   where the #384 heartbeat bug showed up.
 * - **duplicate labels**: the label was computed on the fly as
 *   `#${conns.length}`, so once a middle one can be removed, the next new
 *   connection shares a name with a live one — and that label was the only
 *   way to tell "which connection is getting hammered" while investigating
 *   #384. So sequence numbers increase monotonically and are never reused.
 */
export interface PooledConn {
  readonly topics: { readonly size: number };
  readonly ws: { readonly currentStatus: ConnectionStatus };
  close(): void;
}

export interface WsConnPoolOptions<C extends PooledConn> {
  /** Label prefix, e.g. `okx-public`; connection label = `${name}#${seq}` */
  name: string;
  maxTopicsPerConn: number;
  /**
   * How long a connection stays empty before closing (hysteresis window);
   * default {@link DEFAULT_IDLE_REAP_MS}
   */
  idleReapMs?: number;
  /**
   * Open a new connection; `onStatus` is called when its status changes, to
   * recompute the aggregate status
   */
  open: (label: string, onStatus: () => void) => C;
}

/**
 * Hysteresis window for empty connections.
 *
 * Can't close as soon as empty: engine's `sweepDemand` converges the demand
 * set every 5s, and `resilientPump`'s stall self-healing is also "drop one,
 * subscribe one"; these normal fluctuations would make connections thrash
 * closed and open — connecting costs the per-IP connection rate limit,
 * resubscribing costs the per-connection subscription quota (OKX 480/hour,
 * Bitget 240/hour). 60s covers a dozen or so demand sweeps yet is far shorter
 * than the "daytime peak → nighttime ebb" timescale.
 */
export const DEFAULT_IDLE_REAP_MS = 60_000;

const STATUS_RANK: Record<ConnectionStatus['state'], number> = {
  connected: 0,
  connecting: 1,
  degraded: 2,
  disconnected: 3,
};

export class WsConnPool<C extends PooledConn> {
  private conns: C[] = [];
  /**
   * Monotonically increasing, not reclaimed after removal (see "duplicate
   * labels" in the file header)
   */
  private seq = 0;
  private readonly reapTimers = new Map<C, ReturnType<typeof setTimeout>>();
  private readonly statusListeners = new Set<(s: ConnectionStatus) => void>();
  private aggregated: ConnectionStatus = {
    state: 'connecting',
    since: Date.now(),
  };
  private closed = false;

  constructor(private readonly opts: WsConnPoolOptions<C>) {}

  get connections(): readonly C[] {
    return this.conns;
  }

  /**
   * Subscription placement across connections: prefer a connection that
   * **already has subscriptions** and spare room, then reuse an empty one,
   * and only open a new connection when all are full.
   *
   * "Non-empty first, then empty" is what lets the ebb actually converge:
   * taking the first one with room by index would drop new subscriptions
   * into an empty connection awaiting reaping, reviving it, and the pool stays
   * fragmented across two or three half-full connections, none of which ever
   * empties. Conversely, an empty connection is used only once all non-empty
   * ones are full — exactly the kind of fluctuation the hysteresis window is
   * meant to absorb.
   */
  pick(): C {
    if (this.closed) throw new Error(`${this.opts.name} ws closed`);
    const max = this.opts.maxTopicsPerConn;
    const fit =
      this.conns.find((c) => c.topics.size > 0 && c.topics.size < max) ??
      this.conns.find((c) => c.topics.size < max);
    if (fit) return fit;
    const conn = this.opts.open(`${this.opts.name}#${this.seq++}`, () =>
      this.recomputeStatus(),
    );
    this.conns.push(conn);
    return conn;
  }

  /**
   * Call after unsubscribing: if the connection is empty, (re)start the
   * hysteresis timer; it is removed only if still empty when the window
   * expires.
   *
   * The timer counts from "last became empty", so each time it empties the
   * timer resets; being resubscribed within the window needs no explicit
   * cancel — just check `topics.size` when it fires. `pick()` doesn't cancel
   * it either, because Bitget's `ensureConnected()` picks without
   * subscribing, and cancelling there would leave an empty connection with
   * no timer forever.
   */
  released(conn: C): void {
    if (this.closed || conn.topics.size > 0) return;
    const prev = this.reapTimers.get(conn);
    if (prev) clearTimeout(prev);
    this.reapTimers.set(
      conn,
      setTimeout(() => {
        this.reapTimers.delete(conn);
        this.reap(conn);
      }, this.opts.idleReapMs ?? DEFAULT_IDLE_REAP_MS),
    );
  }

  /**
   * Remove an empty connection. **Always keep the last one**: `watchStatus`'s
   * circuit-breaker flag needs "is this exchange's link dead right now"
   * (engine publisher's STATUS_EXCHANGES); with an empty pool the aggregate
   * status could only report a `connected` with no connection to back it,
   * making the gate fake — Bitget's `ensureConnected()` exists precisely for
   * this, so it must not be reaped here.
   */
  private reap(conn: C): void {
    if (this.closed || conn.topics.size > 0) return;
    if (this.conns.length <= 1) return;
    const i = this.conns.indexOf(conn);
    if (i < 0) return;
    // Remove before closing: close() synchronously calls back
    // onStatus(disconnected); with removal first, the aggregate won't count
    // this deliberately closed connection as "link down" and report a false
    // disconnected to the circuit-breaker flag
    this.conns.splice(i, 1);
    conn.close();
    this.recomputeStatus();
  }

  onStatus(listener: (s: ConnectionStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.aggregated);
    return () => this.statusListeners.delete(listener);
  }

  get status(): ConnectionStatus {
    return this.aggregated;
  }

  /**
   * Aggregate status = the worst among connections (any abnormal connection
   * must show up in the circuit-breaker flag)
   */
  private recomputeStatus(): void {
    let worst: ConnectionStatus = { state: 'connected', since: Date.now() };
    for (const conn of this.conns) {
      const s = conn.ws.currentStatus;
      if (STATUS_RANK[s.state] > STATUS_RANK[worst.state]) worst = s;
    }
    if (worst.state === this.aggregated.state) return;
    this.aggregated = worst;
    for (const listener of this.statusListeners) {
      try {
        listener(worst);
      } catch {
        // Exceptions in status listeners don't affect routing
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const timer of this.reapTimers.values()) clearTimeout(timer);
    this.reapTimers.clear();
    for (const conn of this.conns) conn.close();
    this.conns = [];
    this.statusListeners.clear();
  }
}
