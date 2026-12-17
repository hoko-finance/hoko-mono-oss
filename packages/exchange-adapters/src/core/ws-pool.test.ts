import { describe, expect, test } from 'bun:test';
import type { ConnectionStatus } from './subscription';
import { type PooledConn, WsConnPool } from './ws-pool';

/**
 * Connection pool reaping and labels (Issue #385). Fake connections here
 * test only the pool's own decisions; wiring on real sockets (the connection
 * closed really is that one, the exchange side really disconnects) is in
 * adapters/ws-public-pool.test.ts.
 */

const MAX = 3;
const IDLE_MS = 40;
/** Wait for "window elapsed": leaves ample margin for timer jitter */
const PAST_WINDOW_MS = IDLE_MS * 3;

/**
 * Behaves like ReconnectingWs: close() **synchronously** calls back
 * disconnected once
 */
class FakeConn implements PooledConn {
  readonly topics = new Set<string>();
  closeCalls = 0;
  ws: { currentStatus: ConnectionStatus } = {
    currentStatus: { state: 'connecting', since: Date.now() },
  };

  constructor(
    readonly label: string,
    private readonly onStatus: () => void,
  ) {}

  setState(state: ConnectionStatus['state']): void {
    this.ws.currentStatus = { state, since: Date.now() };
    this.onStatus();
  }

  close(): void {
    this.closeCalls += 1;
    this.setState('disconnected');
  }
}

function makePool() {
  const opened: FakeConn[] = [];
  const pool = new WsConnPool<FakeConn>({
    name: 'test',
    maxTopicsPerConn: MAX,
    idleReapMs: IDLE_MS,
    open: (label, onStatus) => {
      const conn = new FakeConn(label, onStatus);
      opened.push(conn);
      return conn;
    },
  });
  let n = 0;
  /** Simulates an adapter subscribe: pick one, register the topic */
  const sub = (): { conn: FakeConn; unsub: () => void } => {
    const topic = `t${n++}`;
    const conn = pool.pick();
    conn.topics.add(topic);
    return {
      conn,
      // Simulates an adapter unsubscribe: delete the topic, notify the pool
      unsub: () => {
        conn.topics.delete(topic);
        pool.released(conn);
      },
    };
  };
  const labels = () => pool.connections.map((c) => c.label);
  return { pool, opened, sub, labels };
}

const sleep = (ms: number) => Bun.sleep(ms);

describe('idle connection reaping', () => {
  test('a second connection opened past the cap → unsubscribed to empty → closed and removed after the window', async () => {
    const { pool, sub, labels } = makePool();
    for (let i = 0; i < MAX; i++) sub();
    const overflow = sub();
    expect(labels()).toEqual(['test#0', 'test#1']);
    expect(overflow.conn.label).toBe('test#1');

    overflow.unsub();
    // Still there within the window (hysteresis, not closed as soon as empty)
    expect(pool.connections).toContain(overflow.conn);
    await sleep(PAST_WINDOW_MS);
    expect(overflow.conn.closeCalls).toBe(1);
    expect(labels()).toEqual(['test#0']);
    pool.close();
  });

  test('connections opened after removal never reuse the name of a live connection (monotonic sequence, not computed from index)', async () => {
    const { pool, sub, labels } = makePool();
    // Grow to three: #0 / #1 / #2
    const all = Array.from({ length: MAX * 2 + 1 }, () => sub());
    expect(labels()).toEqual(['test#0', 'test#1', 'test#2']);

    // Remove the **middle** one — the old `#${conns.length}` would open
    // another #2 after this
    for (const s of all.filter((s) => s.conn.label === 'test#1')) s.unsub();
    await sleep(PAST_WINDOW_MS);
    expect(labels()).toEqual(['test#0', 'test#2']);

    // #0 full, #2 has only one topic: fill #2 first to force a new connection
    for (let i = 0; i < MAX - 1; i++) sub();
    const fresh = sub();
    expect(fresh.conn.label).toBe('test#3');
    expect(new Set(labels()).size).toBe(labels().length);
    pool.close();
  });

  /**
   * Anti-thrash control: "drop one, subscribe one" on the same connection
   * (the shape of engine's demand sweeps and stall self-healing) must not
   * close the connection. Placement follows pick's rule: #0 is full, so the
   * new subscription can only go to #1.
   */
  test('"unsubscribe one, subscribe one" within the hysteresis window does not trigger a close', async () => {
    const { pool, opened, sub, labels } = makePool();
    for (let i = 0; i < MAX; i++) sub();
    const overflow = sub();

    overflow.unsub();
    await sleep(IDLE_MS / 2);
    const again = sub();
    expect(again.conn).toBe(overflow.conn);
    await sleep(PAST_WINDOW_MS);

    expect(overflow.conn.closeCalls).toBe(0);
    expect(labels()).toEqual(['test#0', 'test#1']);
    expect(opened).toHaveLength(2); // No "close then reopen"
    pool.close();
  });

  test('timer starts from the last time it became empty: resubscribed then emptied midway resets the window', async () => {
    const { pool, sub } = makePool();
    for (let i = 0; i < MAX; i++) sub();
    const a = sub();
    a.unsub();
    await sleep(IDLE_MS * 0.6);
    const b = sub();
    b.unsub();
    // Past the window since it first became empty, not yet since the last
    // time
    await sleep(IDLE_MS * 0.6);
    expect(a.conn.closeCalls).toBe(0);
    await sleep(PAST_WINDOW_MS);
    expect(a.conn.closeCalls).toBe(1);
    pool.close();
  });

  test('always keeps the last one (watchStatus needs a connection as witness)', async () => {
    const { pool, sub, labels } = makePool();
    const only = sub();
    only.unsub();
    await sleep(PAST_WINDOW_MS);
    expect(only.conn.closeCalls).toBe(0);
    expect(labels()).toEqual(['test#0']);
    pool.close();
  });

  test('when everything is unsubscribed it converges to one connection, not zero', async () => {
    const { pool, sub } = makePool();
    const all = Array.from({ length: MAX * 2 + 1 }, () => sub());
    for (const s of all) s.unsub();
    await sleep(PAST_WINDOW_MS);
    expect(pool.connections).toHaveLength(1);
    pool.close();
  });

  /**
   * Reaping is a deliberate close by us, not a broken link. close()
   * synchronously calls back disconnected; closing before removing would
   * flash disconnected in the aggregate status — and engine's
   * circuit-breaker flag would pause ordering.
   */
  test('reaping never makes the aggregate status flash disconnected', async () => {
    const { pool, sub } = makePool();
    for (let i = 0; i < MAX; i++) sub();
    const overflow = sub();
    for (const c of pool.connections) c.setState('connected');
    const seen: ConnectionStatus['state'][] = [];
    pool.onStatus((s) => seen.push(s.state));

    overflow.unsub();
    await sleep(PAST_WINDOW_MS);
    expect(overflow.conn.closeCalls).toBe(1);
    expect(seen).not.toContain('disconnected');
    expect(pool.status.state).toBe('connected');
    pool.close();
  });

  /**
   * Whether the ebb converges depends on where new subscriptions land:
   * taking the first one with room by index lands in an empty connection
   * awaiting reaping and revives it, so the pool stays fragmented across two
   * half-full connections.
   */
  test('new subscriptions go to connections that already have subscriptions, not reviving empty ones awaiting reaping', async () => {
    const { pool, sub, labels } = makePool();
    const first = Array.from({ length: MAX }, () => sub()); // #0 full
    sub(); // #1 has one
    for (const s of first) s.unsub(); // #0 empty, #1 non-empty
    const next = sub();
    expect(next.conn.label).toBe('test#1');
    await sleep(PAST_WINDOW_MS);
    expect(labels()).toEqual(['test#1']);
    pool.close();
  });

  test('close() clears pending reap timers and never closes an already closed connection again', async () => {
    const { pool, sub } = makePool();
    for (let i = 0; i < MAX; i++) sub();
    const overflow = sub();
    overflow.unsub();
    pool.close();
    await sleep(PAST_WINDOW_MS);
    expect(overflow.conn.closeCalls).toBe(1);
    expect(() => pool.pick()).toThrow('test ws closed');
  });
});
